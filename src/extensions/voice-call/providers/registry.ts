/**
 * providers/registry.ts — ASR / TTS 引擎注册表。
 *
 * 新增厂商时仅需在此文件引入并登记，配置读写、路由分发与前端元数据列表自动生效。
 */
import { deepgramAsrProvider, deepgramTtsProvider } from "./deepgram.js";
import type {
    AsrEngineId,
    AsrProviderMeta,
    TtsEngineId,
    TtsProviderMeta,
    VoiceAsrProvider,
    VoiceTtsProvider,
} from "./types.js";

const ASR_PROVIDERS: Record<AsrEngineId, VoiceAsrProvider> = {
    deepgram: deepgramAsrProvider,
};

const TTS_PROVIDERS: Record<TtsEngineId, VoiceTtsProvider> = {
    deepgram: deepgramTtsProvider,
};

export const ASR_ENGINE_IDS = Object.keys(ASR_PROVIDERS) as AsrEngineId[];
export const TTS_ENGINE_IDS = Object.keys(TTS_PROVIDERS) as TtsEngineId[];

export const DEFAULT_ASR_ENGINE: AsrEngineId = "deepgram";
export const DEFAULT_TTS_ENGINE: TtsEngineId = "deepgram";

export function isAsrEngineId(value: unknown): value is AsrEngineId {
    return typeof value === "string" && Object.hasOwn(ASR_PROVIDERS, value);
}

export function isTtsEngineId(value: unknown): value is TtsEngineId {
    return typeof value === "string" && Object.hasOwn(TTS_PROVIDERS, value);
}

export function getAsrProvider(id: AsrEngineId): VoiceAsrProvider {
    return ASR_PROVIDERS[id];
}

export function getTtsProvider(id: TtsEngineId): VoiceTtsProvider {
    return TTS_PROVIDERS[id];
}

export function listAsrProviderMetas(): AsrProviderMeta[] {
    return ASR_ENGINE_IDS.map((id) => ASR_PROVIDERS[id].meta);
}

export function listTtsProviderMetas(): TtsProviderMeta[] {
    return TTS_ENGINE_IDS.map((id) => TTS_PROVIDERS[id].meta);
}
