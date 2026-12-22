/**
 * providers/deepgram.ts — Deepgram ASR（Flux v2 / Nova-3 v1）与 Flux TTS（/v2/speak）Provider 实现。
 *
 * 关键协议细节（已对照 Deepgram 官方文档核验）：
 * - Flux STT (/v2/listen) 与 Flux TTS (/v2/speak) 严禁发 JSON `KeepAlive`，必须使用 RFC 6455 Ping 帧保活（每 20s）。
 * - Nova-3 (/v1/listen) 静音期间发送 JSON `{"type":"KeepAlive"}`，收尾发送 `{"type":"Finalize"}`。
 * - Flux STT 拒绝裸 `zh`（400），自动规范为 `zh-CN`。
 */
import type { ExtensionHostDomain } from "@seedagent/sdk";
import type {
    AsrCallbacks,
    AsrEngineConfig,
    AsrSessionHandle,
    PresetOption,
    TtsCallbacks,
    TtsEngineConfig,
    TtsSessionHandle,
    TtsSynthesizeResult,
    VoiceAsrProvider,
    VoiceTtsProvider,
} from "./types.js";

const PING_INTERVAL_MS = 20_000;
const SYNTHESIZE_TIMEOUT_MS = 15_000;
const MAX_SYNTHESIZE_PCM_BYTES = 4 * 1024 * 1024;
const DEEPGRAM_TTS_SAMPLE_RATE = 24_000;

export type DeepgramEndpoint = "api.deepgram.com" | "api.eu.deepgram.com" | "api.au.deepgram.com";

export const DEEPGRAM_ENDPOINTS: readonly DeepgramEndpoint[] = [
    "api.deepgram.com",
    "api.eu.deepgram.com",
    "api.au.deepgram.com",
];

export const DEFAULT_DEEPGRAM_ENDPOINT: DeepgramEndpoint = "api.deepgram.com";
/** Flux v1.5 才含中文（v1.0 别名 flux-general-multi 仅 10 语种不含中文）。 */
export const DEFAULT_DEEPGRAM_ASR_MODEL = "flux-general-multi-v1.5";
export const DEFAULT_DEEPGRAM_ASR_LANGUAGE = "zh-CN,en";
export const DEFAULT_DEEPGRAM_TTS_VOICE = "flux-lijuan-zh";

export const DEEPGRAM_ASR_MODELS: readonly PresetOption[] = [
    {
        value: "flux-general-multi-v1.5",
        labelZh: "flux-general-multi-v1.5（推荐 · 中英低延迟）",
        labelEn: "flux-general-multi-v1.5 (Recommended · Low-latency Multi)",
    },
    {
        value: "nova-3",
        labelZh: "nova-3（传统多语种）",
        labelEn: "nova-3 (Multilingual)",
    },
];

export const DEEPGRAM_TTS_VOICES: readonly PresetOption[] = [
    { value: "flux-lijuan-zh", labelZh: "丽娟 · 普通话女声（清晰自然）", labelEn: "Lijuan · Mandarin (Female)" },
    { value: "flux-wenjing-zh", labelZh: "文静 · 普通话女声（温和亲切）", labelEn: "Wenjing · Mandarin (Female)" },
    { value: "flux-haoran-zh", labelZh: "浩然 · 普通话男声（清晰沉稳）", labelEn: "Haoran · Mandarin (Male)" },
    { value: "flux-wenbo-zh", labelZh: "文博 · 普通话男声（耐心从容）", labelEn: "Wenbo · Mandarin (Male)" },
    { value: "flux-chiaying-zh", labelZh: "佳颖 · 台湾国语女声", labelEn: "Chiaying · Taiwanese (Female)" },
    { value: "flux-kuanyu-zh", labelZh: "冠宇 · 台湾国语男声", labelEn: "Kuanyu · Taiwanese (Male)" },
    { value: "flux-manlok-zh", labelZh: "文乐 · 粤语男声", labelEn: "Manlok · Cantonese (Male)" },
    { value: "flux-sienna-en", labelZh: "Sienna · 美式英语女声", labelEn: "Sienna · US English (Female)" },
    { value: "flux-jordan-en", labelZh: "Jordan · 美式英语男声", labelEn: "Jordan · US English (Male)" },
];

/** HTTP Authorization Header 仅允许可见 ASCII（禁止中文、空格与控制字符）。 */
const VALID_API_KEY_RE = /^[\x21-\x7e]+$/;

export function validateDeepgramApiKey(apiKey: string, scopeLabel: "ASR" | "TTS"): string | null {
    if (!apiKey) return `尚未填写 ${scopeLabel} Deepgram API Key`;
    if (!VALID_API_KEY_RE.test(apiKey)) {
        return `${scopeLabel} Deepgram API Key 格式无效：包含中文、空格或非法字符（请只粘贴纯 ASCII 密钥）`;
    }
    return null;
}

export function normalizeDeepgramEndpoint(value: unknown, fallback: DeepgramEndpoint = DEFAULT_DEEPGRAM_ENDPOINT): DeepgramEndpoint {
    if (typeof value === "string") {
        const trimmed = value.trim().toLowerCase();
        if ((DEEPGRAM_ENDPOINTS as readonly string[]).includes(trimmed)) {
            return trimmed as DeepgramEndpoint;
        }
    }
    return fallback;
}

function strOr(value: unknown, fallback: string): string {
    return typeof value === "string" && value.trim() ? value.trim() : fallback;
}

/** 解析逗号分隔的语言提示；Flux STT 拒绝裸 `zh`（400），自动规范为 `zh-CN`。 */
export function parseDeepgramLanguageHints(language: string): string[] {
    const out: string[] = [];
    for (const raw of language.split(/[,;\s]+/)) {
        const token = raw.trim();
        if (!token || token.toLowerCase() === "auto" || token.toLowerCase() === "multi") continue;
        const normalized = token.toLowerCase() === "zh" ? "zh-CN" : token;
        if (!out.includes(normalized)) out.push(normalized);
    }
    return out;
}

export function buildDeepgramAsrUrl(cfg: AsrEngineConfig): { url: string; isFlux: boolean } {
    const endpoint = normalizeDeepgramEndpoint(cfg.endpoint);
    const model = strOr(cfg.model, DEFAULT_DEEPGRAM_ASR_MODEL);
    const isFlux = model.toLowerCase().startsWith("flux");
    const params = new URLSearchParams();
    params.set("model", model);
    params.set("encoding", "linear16");
    params.set("sample_rate", "16000");

    const hints = parseDeepgramLanguageHints(cfg.language);
    if (isFlux) {
        params.set("eot_threshold", "0.7");
        params.set("eot_timeout_ms", "3500");
        if (model.toLowerCase().includes("multi")) {
            for (const hint of hints) {
                params.append("language_hint", hint);
            }
        }
        return { url: `wss://${endpoint}/v2/listen?${params.toString()}`, isFlux: true };
    }

    // Nova-3 (/v1/listen)
    params.set("interim_results", "true");
    params.set("smart_format", "true");
    params.set("utterance_end_ms", "1200");
    params.set("endpointing", "400");
    params.set("vad_events", "true");
    params.set("language", hints.length === 1 ? hints[0]! : "multi");
    return { url: `wss://${endpoint}/v1/listen?${params.toString()}`, isFlux: false };
}

export function buildDeepgramTtsUrl(cfg: TtsEngineConfig): string {
    const endpoint = normalizeDeepgramEndpoint(cfg.endpoint);
    const voice = strOr(cfg.voice, DEFAULT_DEEPGRAM_TTS_VOICE);
    const params = new URLSearchParams({
        model: voice,
        encoding: "linear16",
        sample_rate: String(DEEPGRAM_TTS_SAMPLE_RATE),
    });
    return `wss://${endpoint}/v2/speak?${params.toString()}`;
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

function concatUint8Arrays(chunks: Uint8Array[], totalLength: number): Uint8Array {
    const out = new Uint8Array(totalLength);
    let offset = 0;
    for (const chunk of chunks) {
        out.set(chunk, offset);
        offset += chunk.byteLength;
    }
    return out;
}

function handleFluxAsrMessage(
    msg: Record<string, unknown>,
    markReady: () => void,
    cb: AsrCallbacks,
): void {
    const type = typeof msg.type === "string" ? msg.type : "";
    if (type === "Connected") {
        markReady();
        return;
    }
    if (type === "Error") {
        cb.onError?.(extractErrorText(msg, "Flux ASR 错误"));
        return;
    }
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

export const deepgramAsrProvider: VoiceAsrProvider = {
    id: "deepgram",
    meta: {
        id: "deepgram",
        labelZh: "Deepgram（Flux / Nova-3）",
        labelEn: "Deepgram (Flux / Nova-3)",
        endpoints: DEEPGRAM_ENDPOINTS,
        models: DEEPGRAM_ASR_MODELS,
    },

    defaultConfig(): AsrEngineConfig {
        return {
            engine: "deepgram",
            apiKey: "",
            endpoint: DEFAULT_DEEPGRAM_ENDPOINT,
            model: DEFAULT_DEEPGRAM_ASR_MODEL,
            language: DEFAULT_DEEPGRAM_ASR_LANGUAGE,
        };
    },

    normalizeConfig(raw, base): AsrEngineConfig {
        const fb = base ?? this.defaultConfig();
        return {
            engine: "deepgram",
            apiKey: typeof raw?.apiKey === "string" ? raw.apiKey.trim() : fb.apiKey,
            endpoint: raw?.endpoint !== undefined
                ? normalizeDeepgramEndpoint(raw.endpoint, normalizeDeepgramEndpoint(fb.endpoint))
                : normalizeDeepgramEndpoint(fb.endpoint),
            model: strOr(raw?.model, fb.model),
            language: strOr(raw?.language, fb.language),
        };
    },

    validateConfig(cfg): string | null {
        return validateDeepgramApiKey(cfg.apiKey, "ASR");
    },

    connect(createWebSocket, cfg, cb): AsrSessionHandle {
        const { url, isFlux } = buildDeepgramAsrUrl(cfg);
        const ws = createWebSocket(url, {
            headers: { Authorization: `Token ${cfg.apiKey}` },
        });

        let closed = false;
        let readyFired = false;
        let pingTimer: ReturnType<typeof setInterval> | null = null;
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
                handleFluxAsrMessage(msg, markReady, cb);
                return;
            }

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
                cb.onError?.(extractErrorText(msg, "ASR 服务错误"));
            }
        });

        ws.onError((err) => {
            if (!closed) cb.onError?.(err.message || "ASR 连接失败");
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
                    // 发送 Finalize 让 Nova-3 吐出缓冲的最终 Results / UtteranceEnd，避免同步提前冲掉未落盘的尾字
                    ws.send(JSON.stringify({ type: "Finalize" }));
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
    },
};

export const deepgramTtsProvider: VoiceTtsProvider = {
    id: "deepgram",
    meta: {
        id: "deepgram",
        labelZh: "Deepgram（Flux TTS）",
        labelEn: "Deepgram (Flux TTS)",
        endpoints: DEEPGRAM_ENDPOINTS,
        voices: DEEPGRAM_TTS_VOICES,
    },

    defaultConfig(): TtsEngineConfig {
        return {
            engine: "deepgram",
            apiKey: "",
            endpoint: DEFAULT_DEEPGRAM_ENDPOINT,
            model: "",
            voice: DEFAULT_DEEPGRAM_TTS_VOICE,
        };
    },

    normalizeConfig(raw, base): TtsEngineConfig {
        const fb = base ?? this.defaultConfig();
        return {
            engine: "deepgram",
            apiKey: typeof raw?.apiKey === "string" ? raw.apiKey.trim() : fb.apiKey,
            endpoint: raw?.endpoint !== undefined
                ? normalizeDeepgramEndpoint(raw.endpoint, normalizeDeepgramEndpoint(fb.endpoint))
                : normalizeDeepgramEndpoint(fb.endpoint),
            model: typeof raw?.model === "string" ? raw.model.trim() : fb.model,
            voice: strOr(raw?.voice, fb.voice),
        };
    },

    validateConfig(cfg): string | null {
        return validateDeepgramApiKey(cfg.apiKey, "TTS");
    },

    connect(createWebSocket, cfg, cb): TtsSessionHandle {
        const url = buildDeepgramTtsUrl(cfg);
        const ws = createWebSocket(url, {
            headers: { Authorization: `Token ${cfg.apiKey}` },
        });

        let closed = false;
        let opened = false;
        let awaitingInterrupt = false;
        let pingTimer: ReturnType<typeof setInterval> | null = null;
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
                const code = typeof msg.code === "string" ? msg.code : "";
                if (code === "NO_AUDIO_GENERATED") {
                    awaitingInterrupt = false;
                    cb.onNoAudio?.();
                } else if (code === "INVALID_INTERRUPT_OFFSET") {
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
    },

    synthesize(
        createWebSocket: ExtensionHostDomain["createWebSocket"],
        cfg: TtsEngineConfig,
        text: string,
    ): Promise<TtsSynthesizeResult> {
        const keyErr = this.validateConfig(cfg);
        if (keyErr) return Promise.resolve({ ok: false, error: keyErr });
        const sample = text.trim();
        if (!sample) return Promise.resolve({ ok: false, error: "试听文本不能为空" });

        const start = Date.now();
        return new Promise((resolve) => {
            let settled = false;
            let totalBytes = 0;
            const chunks: Uint8Array[] = [];
            let handle: TtsSessionHandle | null = null;

            const finish = (res: TtsSynthesizeResult) => {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                try { handle?.close(); } catch { /* ignore */ }
                resolve(res);
            };

            const timer = setTimeout(() => {
                finish({ ok: false, error: "TTS 合成超时" });
            }, SYNTHESIZE_TIMEOUT_MS);

            try {
                handle = this.connect(createWebSocket, cfg, {
                    onReady: () => {
                        handle?.speak(sample);
                        handle?.flush();
                    },
                    onAudio: (pcm) => {
                        if (settled || pcm.byteLength === 0) return;
                        totalBytes += pcm.byteLength;
                        if (totalBytes > MAX_SYNTHESIZE_PCM_BYTES) {
                            finish({ ok: false, error: "试听音频过长，已中止" });
                            return;
                        }
                        chunks.push(pcm);
                    },
                    onNoAudio: () => {
                        finish({ ok: false, error: "试听文本无可朗读内容，请换一段包含文字的文本" });
                    },
                    onSpeechEnd: () => {
                        if (totalBytes === 0) {
                            finish({ ok: false, error: "TTS 未返回音频数据" });
                            return;
                        }
                        finish({
                            ok: true,
                            pcm: concatUint8Arrays(chunks, totalBytes),
                            sampleRate: DEEPGRAM_TTS_SAMPLE_RATE,
                            latencyMs: Date.now() - start,
                        });
                    },
                    onError: (msg) => {
                        finish({ ok: false, error: `TTS: ${msg}` });
                    },
                    onClose: (code, reason) => {
                        if (!settled) {
                            finish({
                                ok: false,
                                error: `TTS: 连接关闭 (${code}${reason ? `: ${reason}` : ""})`,
                            });
                        }
                    },
                });
            } catch (err) {
                finish({ ok: false, error: `TTS: ${err instanceof Error ? err.message : String(err)}` });
            }
        });
    },
};
