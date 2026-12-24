import type { ExtensionHostDomain } from "@seedagent/sdk";

const PING_INTERVAL_MS = 20_000;
const SYNTHESIZE_TIMEOUT_MS = 15_000;
const MAX_SYNTHESIZE_PCM_BYTES = 4 * 1024 * 1024;
export const DEEPGRAM_TTS_SAMPLE_RATE = 24_000;
interface DeepgramTtsConfig { apiKey: string; endpoint: string; voice: string }
export interface TtsCallbacks {
    onReady?: () => void;
    onSpeechStart?: () => void;
    /** 24kHz linear16 PCM 音频帧（引擎输出统一对齐该格式）。 */
    onAudio?: (pcm24k: Uint8Array) => void;
    onSpeechEnd?: () => void;
    onNoAudio?: () => void;
    onInterrupted?: () => void;
    onError?: (message: string) => void;
    onClose?: (code: number, reason: string) => void;
}

export interface TtsSessionHandle {
    readonly isOpen: boolean;
    speak(text: string): void;
    flush(): void;
    interrupt(playbackOffsetMs?: number): void;
    close(): void;
}

export type TtsSynthesizeResult =
    | { ok: true; pcm: Uint8Array; sampleRate: number; latencyMs: number }
    | { ok: false; error: string };

export type DeepgramEndpoint = "api.deepgram.com" | "api.eu.deepgram.com" | "api.au.deepgram.com";

export const DEEPGRAM_ENDPOINTS: readonly DeepgramEndpoint[] = [
    "api.deepgram.com",
    "api.eu.deepgram.com",
    "api.au.deepgram.com",
];

export const DEFAULT_DEEPGRAM_ENDPOINT: DeepgramEndpoint = "api.deepgram.com";
export const DEFAULT_DEEPGRAM_TTS_VOICE = "flux-lijuan-zh";

export const DEEPGRAM_TTS_VOICES = [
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

export function buildDeepgramTtsUrl(cfg: DeepgramTtsConfig): string {
    const endpoint = normalizeDeepgramEndpoint(cfg.endpoint);
    const voice = strOr(cfg.voice, DEFAULT_DEEPGRAM_TTS_VOICE);
    const params = new URLSearchParams({
        model: voice,
        encoding: "linear16",
        sample_rate: String(DEEPGRAM_TTS_SAMPLE_RATE),
    });
    return `wss://${endpoint}/v2/speak?${params.toString()}`;
}

export function extractErrorText(msg: Record<string, unknown>, fallback: string): string {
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

function redactCredential(message: string, apiKey: string): string {
    return (apiKey ? message.split(apiKey).join("[redacted]") : message).slice(0, 500);
}

export function connectDeepgramTts(createWebSocket: ExtensionHostDomain["createWebSocket"], cfg: DeepgramTtsConfig, cb: TtsCallbacks): TtsSessionHandle {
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
        if (closed) return;
        pingTimer = setInterval(() => {
            if (!closed) {
                try { ws.ping(); } catch { /* ignore */ }
            }
        }, PING_INTERVAL_MS);
    });

    ws.onMessage((data) => {
        if (closed) return;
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
            cb.onError?.(redactCredential(extractErrorText(msg, "Flux TTS 错误"), cfg.apiKey));
        }
    });

    ws.onError((err) => {
        if (!closed) cb.onError?.(redactCredential(err.message || "TTS 连接失败", cfg.apiKey));
    });

    ws.onClose((code, reason) => {
        closed = true;
        opened = false;
        clearPing();
        cb.onClose?.(code, redactCredential(reason, cfg.apiKey));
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
}

export function synthesizeDeepgramTts(
    createWebSocket: ExtensionHostDomain["createWebSocket"],
    cfg: DeepgramTtsConfig,
    text: string,
    signal?: AbortSignal,
    timeoutMs = SYNTHESIZE_TIMEOUT_MS,
): Promise<TtsSynthesizeResult> {
    const keyErr = validateDeepgramApiKey(cfg.apiKey, "TTS");
    if (keyErr) return Promise.resolve({ ok: false, error: keyErr });
    const sample = text.trim();
    if (!sample) return Promise.resolve({ ok: false, error: "试听文本不能为空" });

    if (signal?.aborted) return Promise.resolve({ ok: false, error: "TTS aborted" });
    const start = Date.now();
    return new Promise((resolve) => {
        let settled = false;
        let totalBytes = 0;
        const chunks: Uint8Array[] = [];
        let handle: TtsSessionHandle | null = null;
        let ready = false;
        let sent = false;

        const finish = (res: TtsSynthesizeResult) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            signal?.removeEventListener("abort", abort);
            try { handle?.close(); } catch { /* ignore */ }
            resolve(res);
        };

        const abort = () => finish({ ok: false, error: "TTS aborted" });
        const timer = setTimeout(() => {
            finish({ ok: false, error: "TTS 合成超时" });
        }, timeoutMs);

        const dispatch = () => {
            if (!ready || !handle || settled || sent) return;
            sent = true;
            try { handle.speak(sample); handle.flush(); }
            catch { finish({ ok: false, error: "TTS send failed" }); }
        };
        signal?.addEventListener("abort", abort, { once: true });
        try {
            handle = connectDeepgramTts(createWebSocket, cfg, {
                onReady: () => {
                    ready = true;
                    dispatch();
                },
                onAudio: (pcm) => {
                    if (settled || pcm.byteLength === 0) return;
                    totalBytes += pcm.byteLength;
                    if (totalBytes > MAX_SYNTHESIZE_PCM_BYTES) {
                        finish({ ok: false, error: "试听音频过长，已中止" });
                        return;
                    }
                    chunks.push(pcm.slice());
                },
                onNoAudio: () => {
                    finish({ ok: false, error: "试听文本无可朗读内容，请换一段包含文字的文本" });
                },
                onSpeechEnd: () => {
                    if (totalBytes === 0 || totalBytes % 2 !== 0) {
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
            if (settled) handle.close();
            else dispatch();
        } catch (err) {
            finish({ ok: false, error: `TTS: ${redactCredential(err instanceof Error ? err.message : String(err), cfg.apiKey)}` });
        }
    });
}
