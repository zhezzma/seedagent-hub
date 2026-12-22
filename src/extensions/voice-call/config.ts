/**
 * config.ts — voice-call 配置读写与严格规范化（ASR / TTS 双引擎隔离存储，不兼容旧扁平结构）。
 */
import type { ExtensionContext } from "@seedagent/sdk";
import {
    ASR_ENGINE_IDS,
    DEFAULT_ASR_ENGINE,
    DEFAULT_TTS_ENGINE,
    getAsrProvider,
    getTtsProvider,
    isAsrEngineId,
    isTtsEngineId,
    TTS_ENGINE_IDS,
} from "./providers/registry.js";
import type {
    AsrEngineConfig,
    AsrEngineId,
    TtsEngineConfig,
    TtsEngineId,
} from "./providers/types.js";

export type VoiceDisplayMode = "capsule" | "fullscreen";

export const DEFAULT_DISPLAY_MODE: VoiceDisplayMode = "capsule";
export const DEFAULT_IDLE_TIMEOUT_SEC = 180;
export const DEFAULT_MAX_SPEAK_CHARS = 800;
export const MAX_VOICE_PROMPT_CHARS = 2000;

export const DEFAULT_VOICE_PROMPT = [
    "当前会话正在进行实时语音通话，你的文本回复会被实时合成为语音播报给用户：",
    "- 请使用自然、简洁的口语风格，先给核心结论，再按需补充要点；",
    "- 不要逐字念出代码、长路径、URL 或 Markdown 格式符号；需要展示的代码、命令、链接或表格仍照常写在回复中供用户看屏幕，口头只需简短概括即可。",
].join("\n");

export interface VoiceCallConfig {
    asrEngine: AsrEngineId;
    ttsEngine: TtsEngineId;
    asrConfigs: Record<AsrEngineId, AsrEngineConfig>;
    ttsConfigs: Record<TtsEngineId, TtsEngineConfig>;
    defaultDisplayMode: VoiceDisplayMode;
    autoInterrupt: boolean;
    voiceCommandHangup: boolean;
    aiToolHangup: boolean;
    voicePrompt: boolean;
    voicePromptText: string;
    idleTimeoutSec: number;
    maxSpeakChars: number;
}

export function isVoiceDisplayMode(value: unknown): value is VoiceDisplayMode {
    return value === "capsule" || value === "fullscreen";
}

export function clampInt(value: unknown, fallback: number, min: number, max: number): number {
    const n = typeof value === "number" ? value : typeof value === "string" ? Number(value) : Number.NaN;
    if (!Number.isFinite(n)) return fallback;
    return Math.min(max, Math.max(min, Math.round(n)));
}

export function normalizeVoicePromptText(value: unknown, fallback = DEFAULT_VOICE_PROMPT): string {
    if (typeof value !== "string") return fallback;
    return value.trim().slice(0, MAX_VOICE_PROMPT_CHARS);
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
    return value && typeof value === "object" && !Array.isArray(value)
        ? (value as Record<string, unknown>)
        : undefined;
}

/** 读取配置：仅消费新的 asrEngine/asrConfigs + ttsEngine/ttsConfigs，绝不回落旧扁平字段。 */
export function readConfig(ctx: ExtensionContext): VoiceCallConfig {
    const raw = asRecord(ctx.config.get<Record<string, unknown>>()) ?? {};
    const rawAsrMap = asRecord(raw.asrConfigs);
    const rawTtsMap = asRecord(raw.ttsConfigs);

    const asrConfigs = {} as Record<AsrEngineId, AsrEngineConfig>;
    for (const id of ASR_ENGINE_IDS) {
        const provider = getAsrProvider(id);
        asrConfigs[id] = provider.normalizeConfig(asRecord(rawAsrMap?.[id]));
    }

    const ttsConfigs = {} as Record<TtsEngineId, TtsEngineConfig>;
    for (const id of TTS_ENGINE_IDS) {
        const provider = getTtsProvider(id);
        ttsConfigs[id] = provider.normalizeConfig(asRecord(rawTtsMap?.[id]));
    }

    return {
        asrEngine: isAsrEngineId(raw.asrEngine) ? raw.asrEngine : DEFAULT_ASR_ENGINE,
        ttsEngine: isTtsEngineId(raw.ttsEngine) ? raw.ttsEngine : DEFAULT_TTS_ENGINE,
        asrConfigs,
        ttsConfigs,
        defaultDisplayMode: isVoiceDisplayMode(raw.defaultDisplayMode) ? raw.defaultDisplayMode : DEFAULT_DISPLAY_MODE,
        autoInterrupt: typeof raw.autoInterrupt === "boolean" ? raw.autoInterrupt : true,
        voiceCommandHangup: typeof raw.voiceCommandHangup === "boolean" ? raw.voiceCommandHangup : true,
        aiToolHangup: typeof raw.aiToolHangup === "boolean" ? raw.aiToolHangup : true,
        voicePrompt: typeof raw.voicePrompt === "boolean" ? raw.voicePrompt : true,
        voicePromptText: normalizeVoicePromptText(raw.voicePromptText, DEFAULT_VOICE_PROMPT),
        idleTimeoutSec: clampInt(raw.idleTimeoutSec, DEFAULT_IDLE_TIMEOUT_SEC, 0, 3600),
        maxSpeakChars: clampInt(raw.maxSpeakChars, DEFAULT_MAX_SPEAK_CHARS, 100, 4000),
    };
}

export function getActiveAsrConfig(cfg: VoiceCallConfig): AsrEngineConfig {
    return cfg.asrConfigs[cfg.asrEngine];
}

export function getActiveTtsConfig(cfg: VoiceCallConfig): TtsEngineConfig {
    return cfg.ttsConfigs[cfg.ttsEngine];
}

/** 校验当前激活的 ASR 与 TTS 配置是否均已就绪（两者独立校验，互不借用密钥）。 */
export function validateActiveCallConfig(cfg: VoiceCallConfig): string | null {
    const asrErr = getAsrProvider(cfg.asrEngine).validateConfig(getActiveAsrConfig(cfg));
    if (asrErr) return asrErr;
    const ttsErr = getTtsProvider(cfg.ttsEngine).validateConfig(getActiveTtsConfig(cfg));
    if (ttsErr) return ttsErr;
    return null;
}
