/**
 * deepgram-client.ts — Deepgram STT（Flux v2 / Nova-3 v1）与 Flux TTS（/v2/speak）薄封装。
 *
 * 关键协议细节（已对照 Deepgram 官方文档核验）：
 * - Flux STT (/v2/listen) 与 Flux TTS (/v2/speak) 严禁发 JSON `KeepAlive`（会报错误断连），
 *   必须使用 RFC 6455 Ping 帧保活（60s 空闲超时，这里每 20s 发一次 Ping）。
 * - Nova-3 (/v1/listen) 静音期间可发 JSON `{"type":"KeepAlive"}`。
 * - Flux TTS (/v2/speak) 原生支持流式 `Speak` → `Flush`（单轮结束）与 `Interrupt`（打断）。
 */
import type { ExtensionHostDomain, OutboundWebSocketClient } from "@seedagent/sdk";
import { parseLanguageHints, validateApiKeyFormat, type VoiceCallConfig } from "./config.js";

const PING_INTERVAL_MS = 20_000;
const PROBE_TIMEOUT_MS = 10_000;

export interface SttCallbacks {
    onReady?: () => void;
    /** 用户开始开口说话（含非空转写），用于语义级 Barge-in。 */
    onSpeechStart?: (transcript: string) => void;
    /** 实时字幕增量更新。 */
    onTranscriptUpdate?: (transcript: string) => void;
    /** 确认一句话说完，提交给 Agent。 */
    onTurnEnd?: (transcript: string) => void;
    onError?: (message: string) => void;
    onClose?: (code: number, reason: string) => void;
}

export interface TtsCallbacks {
    onReady?: () => void;
    onSpeechStart?: () => void;
    onAudio?: (pcm24k: Uint8Array) => void;
    onSpeechEnd?: () => void;
    onInterrupted?: () => void;
    onError?: (message: string) => void;
    onClose?: (code: number, reason: string) => void;
}

export interface DeepgramSttHandle {
    sendAudio(pcm16k: Uint8Array): void;
    forceEndTurn(): void;
    close(): void;
}

export interface DeepgramTtsHandle {
    readonly isOpen: boolean;
    speak(text: string): void;
    flush(): void;
    interrupt(playbackOffsetMs?: number): void;
    close(): void;
}

export function buildSttUrl(cfg: VoiceCallConfig): { url: string; isFlux: boolean } {
    const isFlux = cfg.listenModel.toLowerCase().startsWith("flux");
    const params = new URLSearchParams();
    params.set("model", cfg.listenModel);
    params.set("encoding", "linear16");
    params.set("sample_rate", "16000");

    const hints = parseLanguageHints(cfg.language);
    if (isFlux) {
        params.set("eot_threshold", "0.7");
        params.set("eot_timeout_ms", "3500");
        if (cfg.listenModel.toLowerCase().includes("multi")) {
            for (const hint of hints) {
                params.append("language_hint", hint);
            }
        }
        return { url: `wss://${cfg.endpoint}/v2/listen?${params.toString()}`, isFlux: true };
    }

    // Nova-3 (/v1/listen)
    params.set("interim_results", "true");
    params.set("smart_format", "true");
    params.set("utterance_end_ms", "1200");
    params.set("endpointing", "400");
    params.set("vad_events", "true");
    if (hints.length === 1) {
        params.set("language", hints[0]!);
    } else {
        params.set("language", "multi");
    }
    return { url: `wss://${cfg.endpoint}/v1/listen?${params.toString()}`, isFlux: false };
}

export function buildTtsUrl(cfg: VoiceCallConfig): string {
    const params = new URLSearchParams({
        model: cfg.voice,
        encoding: "linear16",
        sample_rate: "24000",
    });
    return `wss://${cfg.endpoint}/v2/speak?${params.toString()}`;
}

export function connectDeepgramStt(
    createWebSocket: ExtensionHostDomain["createWebSocket"],
    cfg: VoiceCallConfig,
    cb: SttCallbacks,
): DeepgramSttHandle {
    const { url, isFlux } = buildSttUrl(cfg);
    const ws = createWebSocket(url, {
        headers: { Authorization: `Token ${cfg.apiKey}` },
    });

    let closed = false;
    let readyFired = false;
    let pingTimer: ReturnType<typeof setInterval> | null = null;
    // Nova-3 聚合同一句内的多个 is_final 段
    let novaBuffer = "";
    let novaSpoken = false;

    const clearPing = () => {
        if (pingTimer) {
            clearInterval(pingTimer);
            pingTimer = null;
        }
    };

    const markReady = () => {
        if (readyFired) return;
        readyFired = true;
        cb.onReady?.();
    };

    ws.onOpen(() => {
        if (!isFlux) markReady();
        pingTimer = setInterval(() => {
            if (closed) return;
            try {
                if (isFlux) ws.ping();
                else ws.send(JSON.stringify({ type: "KeepAlive" }));
            } catch {
                // ignore
            }
        }, PING_INTERVAL_MS);
    });

    ws.onMessage((data) => {
        if (typeof data !== "string") return;
        let msg: Record<string, unknown>;
        try {
            msg = JSON.parse(data) as Record<string, unknown>;
        } catch {
            return;
        }

        if (isFlux) {
            handleFluxSttMessage(msg, markReady, cb);
            return;
        }

        // Nova-3 (/v1/listen)
        const msgType = typeof msg.type === "string" ? msg.type : "";
        if (msgType === "Results") {
            const channel = msg.channel as { alternatives?: Array<{ transcript?: string }> } | undefined;
            const transcript = (channel?.alternatives?.[0]?.transcript ?? "").trim();
            const isFinal = msg.is_final === true;
            const speechFinal = msg.speech_final === true;
            if (transcript) {
                if (!novaSpoken) {
                    novaSpoken = true;
                    cb.onSpeechStart?.(transcript);
                }
                const combined = novaBuffer ? `${novaBuffer} ${transcript}` : transcript;
                cb.onTranscriptUpdate?.(combined);
                if (isFinal) novaBuffer = combined;
            }
            if (speechFinal && novaBuffer.trim()) {
                const finalTurn = novaBuffer.trim();
                novaBuffer = "";
                novaSpoken = false;
                cb.onTurnEnd?.(finalTurn);
            }
        } else if (msgType === "UtteranceEnd") {
            if (novaBuffer.trim()) {
                const finalTurn = novaBuffer.trim();
                novaBuffer = "";
                novaSpoken = false;
                cb.onTurnEnd?.(finalTurn);
            }
        } else if (msgType === "Error") {
            cb.onError?.(extractErrorText(msg, "STT 服务错误"));
        }
    });

    ws.onError((err) => {
        if (!closed) cb.onError?.(err.message || "STT 连接失败");
    });

    ws.onClose((code, reason) => {
        closed = true;
        clearPing();
        cb.onClose?.(code, reason);
    });

    return {
        sendAudio(pcm16k: Uint8Array) {
            if (closed || pcm16k.byteLength === 0) return;
            ws.send(pcm16k);
        },
        forceEndTurn() {
            if (closed) return;
            if (isFlux) {
                ws.send(JSON.stringify({ type: "ForceEndTurn" }));
            } else {
                // Nova-3 `/v1/listen` 用 Finalize 强制结算当前仍在 interim 的话语
                ws.send(JSON.stringify({ type: "Finalize" }));
                if (novaBuffer.trim()) {
                    const finalTurn = novaBuffer.trim();
                    novaBuffer = "";
                    novaSpoken = false;
                    cb.onTurnEnd?.(finalTurn);
                }
            }
        },
        close() {
            if (closed) return;
            closed = true;
            clearPing();
            try {
                ws.send(JSON.stringify({ type: "CloseStream" }));
            } catch {
                // ignore
            }
            ws.close(1000, "Call ended");
        },
    };
}

function handleFluxSttMessage(
    msg: Record<string, unknown>,
    markReady: () => void,
    cb: SttCallbacks,
): void {
    const type = typeof msg.type === "string" ? msg.type : "";
    if (type === "Connected") {
        markReady();
        return;
    }
    if (type === "Error") {
        cb.onError?.(extractErrorText(msg, "Flux STT 错误"));
        return;
    }
    // Flux TurnInfo 事件携带 event 字段（StartOfTurn / Update / EagerEndOfTurn / TurnResumed / EndOfTurn）
    const event = typeof msg.event === "string" ? msg.event : "";
    const transcript = typeof msg.transcript === "string" ? msg.transcript.trim() : "";
    if (!event) return;
    markReady();

    if (event === "StartOfTurn") {
        if (transcript) {
            cb.onSpeechStart?.(transcript);
            cb.onTranscriptUpdate?.(transcript);
        }
    } else if (event === "Update" || event === "EagerEndOfTurn" || event === "TurnResumed") {
        if (transcript) cb.onTranscriptUpdate?.(transcript);
    } else if (event === "EndOfTurn") {
        if (transcript) cb.onTurnEnd?.(transcript);
    }
}

export function connectDeepgramTts(
    createWebSocket: ExtensionHostDomain["createWebSocket"],
    cfg: VoiceCallConfig,
    cb: TtsCallbacks,
): DeepgramTtsHandle {
    const url = buildTtsUrl(cfg);
    const ws = createWebSocket(url, {
        headers: { Authorization: `Token ${cfg.apiKey}` },
    });

    let closed = false;
    let opened = false;
    let awaitingInterrupt = false;
    let pingTimer: ReturnType<typeof setInterval> | null = null;
    // 连接尚未 Connected 前先缓存首批文本，确保首轮文本不丢
    const pendingMessages: string[] = [];

    const clearPing = () => {
        if (pingTimer) {
            clearInterval(pingTimer);
            pingTimer = null;
        }
    };

    const sendJson = (payload: Record<string, unknown>) => {
        if (closed) return;
        const raw = JSON.stringify(payload);
        if (!opened) {
            pendingMessages.push(raw);
            return;
        }
        ws.send(raw);
    };

    ws.onOpen(() => {
        pingTimer = setInterval(() => {
            if (!closed) {
                try { ws.ping(); } catch { /* ignore */ }
            }
        }, PING_INTERVAL_MS);
    });

    ws.onMessage((data) => {
        if (data instanceof Uint8Array) {
            // 发送 Interrupt 后、收到 SpeechInterrupted 之前到达的是在途残帧，直接丢弃
            if (!awaitingInterrupt) cb.onAudio?.(data);
            return;
        }
        let msg: Record<string, unknown>;
        try {
            msg = JSON.parse(data) as Record<string, unknown>;
        } catch {
            return;
        }
        const type = typeof msg.type === "string" ? msg.type : "";
        if (type === "Connected") {
            opened = true;
            for (const raw of pendingMessages.splice(0)) {
                ws.send(raw);
            }
            cb.onReady?.();
        } else if (type === "SpeechStarted") {
            awaitingInterrupt = false;
            cb.onSpeechStart?.();
        } else if (type === "SpeechMetadata") {
            cb.onSpeechEnd?.();
        } else if (type === "SpeechInterrupted") {
            awaitingInterrupt = false;
            cb.onInterrupted?.();
        } else if (type === "Warning") {
            // Interrupt 若遇 NO_AUDIO_GENERATED 等告警不会再发 SpeechInterrupted，需复位拦截位
            const code = typeof msg.code === "string" ? msg.code : "";
            if (code === "NO_AUDIO_GENERATED" || code === "INVALID_INTERRUPT_OFFSET") {
                awaitingInterrupt = false;
            }
        } else if (type === "Error") {
            cb.onError?.(extractErrorText(msg, "Flux TTS 错误"));
        }
    });

    ws.onError((err) => {
        if (!closed) cb.onError?.(err.message || "TTS 连接失败");
    });

    ws.onClose((code, reason) => {
        closed = true;
        opened = false;
        clearPing();
        cb.onClose?.(code, reason);
    });

    return {
        get isOpen() {
            return !closed;
        },
        speak(text: string) {
            if (!text || closed) return;
            awaitingInterrupt = false;
            sendJson({ type: "Speak", text });
        },
        flush() {
            if (closed) return;
            sendJson({ type: "Flush" });
        },
        interrupt(playbackOffsetMs?: number) {
            if (closed) return;
            // 连接尚未 Connected 时只需清空待发缓冲，不要在无 Audio 时排队发 Interrupt
            if (!opened) {
                pendingMessages.length = 0;
                awaitingInterrupt = false;
                return;
            }
            awaitingInterrupt = true;
            const payload: Record<string, unknown> = { type: "Interrupt" };
            if (typeof playbackOffsetMs === "number" && Number.isFinite(playbackOffsetMs) && playbackOffsetMs >= 0) {
                payload.playback_offset = { type: "time_ms", value: Math.round(playbackOffsetMs) };
            }
            sendJson(payload);
        },
        close() {
            if (closed) return;
            closed = true;
            opened = false;
            clearPing();
            try {
                ws.send(JSON.stringify({ type: "Close" }));
            } catch {
                // ignore
            }
            ws.close(1000, "Call ended");
        },
    };
}

/** 真实握手探测当前配置的 STT 与 TTS 端点（10 秒超时），用于设置页一键诊断。 */
export async function probeDeepgramConnection(
    createWebSocket: ExtensionHostDomain["createWebSocket"],
    cfg: VoiceCallConfig,
): Promise<{ ok: true; latencyMs: number } | { ok: false; error: string }> {
    const keyErr = validateApiKeyFormat(cfg.apiKey);
    if (keyErr) return { ok: false, error: keyErr };
    const start = Date.now();
    const { url: sttUrl, isFlux } = buildSttUrl(cfg);
    const ttsUrl = buildTtsUrl(cfg);

    const activeSockets: OutboundWebSocketClient[] = [];
    const probeOne = (label: string, url: string, waitConnectedMsg: boolean): Promise<void> =>
        new Promise((resolve, reject) => {
            let settled = false;
            let ws: OutboundWebSocketClient;
            try {
                ws = createWebSocket(url, {
                    headers: { Authorization: `Token ${cfg.apiKey}` },
                    handshakeTimeoutMs: PROBE_TIMEOUT_MS,
                });
                activeSockets.push(ws);
            } catch (err) {
                reject(new Error(`${label}: ${err instanceof Error ? err.message : String(err)}`));
                return;
            }
            const done = (err?: Error) => {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                try { ws.close(1000, "Probe done"); } catch { /* ignore */ }
                if (err) reject(err);
                else resolve();
            };
            const timer = setTimeout(() => done(new Error(`${label} 连接超时`)), PROBE_TIMEOUT_MS);
            ws.onOpen(() => {
                if (!waitConnectedMsg) done();
            });
            ws.onMessage((data) => {
                if (typeof data !== "string") return;
                try {
                    const msg = JSON.parse(data) as Record<string, unknown>;
                    if (msg.type === "Connected") done();
                    else if (msg.type === "Error") done(new Error(`${label}: ${extractErrorText(msg, "连接失败")}`));
                } catch {
                    // ignore
                }
            });
            ws.onError((err) => done(new Error(`${label}: ${err.message || "握手被拒绝（请检查 API Key、节点与模型）"}`)));
            ws.onClose((code, reason) => {
                if (!settled) done(new Error(`${label}: 连接关闭 (${code}${reason ? `: ${reason}` : ""})`));
            });
        });

    try {
        await Promise.all([
            probeOne("STT", sttUrl, isFlux),
            probeOne("TTS", ttsUrl, true),
        ]);
        return { ok: true, latencyMs: Date.now() - start };
    } catch (err) {
        // 任一探测失败时立即收尾对端探测连接，避免等 10 秒超时
        for (const sock of activeSockets) {
            try { sock.close(1000, "Probe aborted"); } catch { /* ignore */ }
        }
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
}

function extractErrorText(msg: Record<string, unknown>, fallback: string): string {
    const desc = typeof msg.description === "string" && msg.description.trim()
        ? msg.description.trim()
        : typeof msg.message === "string" && msg.message.trim()
            ? msg.message.trim()
            : "";
    const code = typeof msg.code === "string" && msg.code.trim() ? msg.code.trim() : "";
    if (desc && code) return `${desc} (${code})`;
    return desc || code || fallback;
}
