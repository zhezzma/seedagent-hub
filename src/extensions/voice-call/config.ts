/**
 * config.ts — voice-call 配置读写、默认值与严格规范化。
 */
import type { ExtensionContext } from "@seedagent/sdk";

export type DeepgramEndpoint = "api.deepgram.com" | "api.eu.deepgram.com" | "api.au.deepgram.com";

export interface VoiceCallConfig {
    apiKey: string;
    endpoint: DeepgramEndpoint;
    listenModel: string;
    language: string;
    voice: string;
    autoInterrupt: boolean;
    voicePrompt: boolean;
    idleTimeoutSec: number;
    maxSpeakChars: number;
}

export const DEEPGRAM_ENDPOINTS: readonly DeepgramEndpoint[] = [
    "api.deepgram.com",
    "api.eu.deepgram.com",
    "api.au.deepgram.com",
];

export const DEFAULT_ENDPOINT: DeepgramEndpoint = "api.deepgram.com";
/** Flux v1.5 才含中文（v1.0 别名 flux-general-multi 仅 10 语种不含中文）。 */
export const DEFAULT_LISTEN_MODEL = "flux-general-multi-v1.5";
export const DEFAULT_LANGUAGE = "zh-CN,en";
export const DEFAULT_VOICE = "flux-lijuan-zh";
export const DEFAULT_IDLE_TIMEOUT_SEC = 180;
export const DEFAULT_MAX_SPEAK_CHARS = 800;

export const VOICE_PRESETS = [
    { value: "flux-lijuan-zh", labelZh: "丽娟 · 普通话女声（清晰自然）", labelEn: "Lijuan · Mandarin (Female)" },
    { value: "flux-wenjing-zh", labelZh: "文静 · 普通话女声（温和亲切）", labelEn: "Wenjing · Mandarin (Female)" },
    { value: "flux-haoran-zh", labelZh: "浩然 · 普通话男声（清晰沉稳）", labelEn: "Haoran · Mandarin (Male)" },
    { value: "flux-wenbo-zh", labelZh: "文博 · 普通话男声（耐心从容）", labelEn: "Wenbo · Mandarin (Male)" },
    { value: "flux-chiaying-zh", labelZh: "佳颖 · 台湾国语女声", labelEn: "Chiaying · Taiwanese (Female)" },
    { value: "flux-kuanyu-zh", labelZh: "冠宇 · 台湾国语男声", labelEn: "Kuanyu · Taiwanese (Male)" },
    { value: "flux-manlok-zh", labelZh: "文乐 · 粤语男声", labelEn: "Manlok · Cantonese (Male)" },
    { value: "flux-sienna-en", labelZh: "Sienna · 美式英语女声", labelEn: "Sienna · US English (Female)" },
    { value: "flux-jordan-en", labelZh: "Jordan · 美式英语男声", labelEn: "Jordan · US English (Male)" },
] as const;

export function strOr(value: unknown, fallback: string): string {
    return typeof value === "string" && value.trim() ? value.trim() : fallback;
}

export function normalizeEndpoint(value: unknown): DeepgramEndpoint {
    if (typeof value === "string") {
        const trimmed = value.trim().toLowerCase();
        if ((DEEPGRAM_ENDPOINTS as readonly string[]).includes(trimmed)) {
            return trimmed as DeepgramEndpoint;
        }
    }
    return DEFAULT_ENDPOINT;
}

export function clampInt(value: unknown, fallback: number, min: number, max: number): number {
    const n = typeof value === "number" ? value : typeof value === "string" ? Number(value) : Number.NaN;
    if (!Number.isFinite(n)) return fallback;
    return Math.min(max, Math.max(min, Math.round(n)));
}

/** Deepgram API Key 仅允许可见 ASCII（HTTP Authorization Header 规范要求，禁止中文/空格/控制字符）。 */
export const VALID_API_KEY_RE = /^[\x21-\x7e]+$/;

export function validateApiKeyFormat(apiKey: string): string | null {
    if (!apiKey) return "尚未填写 Deepgram API Key";
    if (!VALID_API_KEY_RE.test(apiKey)) {
        return "Deepgram API Key 格式无效：包含中文、空格或非法字符（请只粘贴纯 ASCII 密钥，不要夹带备注文字）";
    }
    return null;
}

export function readConfig(ctx: ExtensionContext): VoiceCallConfig {
    const raw = ctx.config.get<Record<string, unknown>>() ?? {};
    return {
        apiKey: strOr(raw.apiKey, ""),
        endpoint: normalizeEndpoint(raw.endpoint),
        listenModel: strOr(raw.listenModel, DEFAULT_LISTEN_MODEL),
        language: strOr(raw.language, DEFAULT_LANGUAGE),
        voice: strOr(raw.voice, DEFAULT_VOICE),
        autoInterrupt: typeof raw.autoInterrupt === "boolean" ? raw.autoInterrupt : true,
        voicePrompt: typeof raw.voicePrompt === "boolean" ? raw.voicePrompt : true,
        idleTimeoutSec: clampInt(raw.idleTimeoutSec, DEFAULT_IDLE_TIMEOUT_SEC, 0, 3600),
        maxSpeakChars: clampInt(raw.maxSpeakChars, DEFAULT_MAX_SPEAK_CHARS, 100, 4000),
    };
}

/** 解析逗号分隔的语言提示；Flux STT 拒绝裸 `zh`（400），自动规范为 `zh-CN`。 */
export function parseLanguageHints(language: string): string[] {
    const out: string[] = [];
    for (const raw of language.split(/[,;\s]+/)) {
        const token = raw.trim();
        if (!token || token.toLowerCase() === "auto" || token.toLowerCase() === "multi") continue;
        const normalized = token.toLowerCase() === "zh" ? "zh-CN" : token;
        if (!out.includes(normalized)) out.push(normalized);
    }
    return out;
}
