import { DEEPGRAM_ENDPOINTS, DEFAULT_DEEPGRAM_ENDPOINT, DEFAULT_DEEPGRAM_TTS_VOICE, DEEPGRAM_TTS_VOICES, normalizeDeepgramEndpoint, validateDeepgramApiKey, extractErrorText, connectDeepgramTts, synthesizeDeepgramTts, buildDeepgramTtsUrl as sharedBuildDeepgramTtsUrl } from "../../../shared/deepgram-tts.js";
export { DEEPGRAM_ENDPOINTS, DEFAULT_DEEPGRAM_ENDPOINT, DEFAULT_DEEPGRAM_TTS_VOICE, DEEPGRAM_TTS_VOICES, normalizeDeepgramEndpoint, validateDeepgramApiKey } from "../../../shared/deepgram-tts.js";
export type { DeepgramEndpoint } from "../../../shared/deepgram-tts.js";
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
    TtsEngineConfig,
    VoiceAsrProvider,
    VoiceTtsProvider,
} from "./types.js";

const PING_INTERVAL_MS = 20_000;

/** Flux v1.5 才含中文（v1.0 别名 flux-general-multi 仅 10 语种不含中文）。 */
export const DEFAULT_DEEPGRAM_ASR_MODEL = "flux-general-multi-v1.5";
export const DEFAULT_DEEPGRAM_ASR_LANGUAGE = "zh-CN,en";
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

/** HTTP Authorization Header 仅允许可见 ASCII（禁止中文、空格与控制字符）。 */
function strOr(value: unknown, fallback: string): string {
    return typeof value === "string" && value.trim() ? value.trim() : fallback;
}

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

    connect: connectDeepgramTts,
    synthesize: synthesizeDeepgramTts,
};

export function buildDeepgramTtsUrl(cfg: TtsEngineConfig): string { return sharedBuildDeepgramTtsUrl(cfg); }
