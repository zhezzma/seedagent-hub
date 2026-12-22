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

export interface VoiceCallConfig {
    asrEngine: AsrEngineId;
    ttsEngine: TtsEngineId;
    asrConfigs: Record<AsrEngineId, AsrEngineConfig>;
    ttsConfigs: Record<TtsEngineId, TtsEngineConfig>;
    autoInterrupt: boolean;
    voicePrompt: boolean;
    idleTimeoutSec: number;
    maxSpeakChars: number;
}

export const DEFAULT_IDLE_TIMEOUT_SEC = 180;
export const DEFAULT_MAX_SPEAK_CHARS = 800;

export function clampInt(value: unknown, fallback: number, min: number, max: number): number {
    const n = typeof value === "number" ? value : typeof value === "string" ? Number(value) : Number.NaN;
    if (!Number.isFinite(n)) return fallback;
    return Math.min(max, Math.max(min, Math.round(n)));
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
        autoInterrupt: typeof raw.autoInterrupt === "boolean" ? raw.autoInterrupt : true,
        voicePrompt: typeof raw.voicePrompt === "boolean" ? raw.voicePrompt : true,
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
