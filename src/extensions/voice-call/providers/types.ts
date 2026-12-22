/**
 * providers/types.ts — voice-call 可插拔 ASR / TTS 引擎契约。
 *
 * 扩展新引擎只需：
 * 1. 在 AsrEngineId / TtsEngineId 追加引擎标识；
 * 2. 新增 `providers/<vendor>.ts` 实现 VoiceAsrProvider / VoiceTtsProvider；
 * 3. 在 `providers/registry.ts` 注册即可，通话主状态机与路由零改动。
 */
import type { ExtensionHostDomain } from "@seedagent/sdk";

export type AsrEngineId = "deepgram";
export type TtsEngineId = "deepgram";

export interface AsrEngineConfig {
    engine: AsrEngineId;
    apiKey: string;
    endpoint: string;
    model: string;
    language: string;
}

export interface TtsEngineConfig {
    engine: TtsEngineId;
    apiKey: string;
    endpoint: string;
    model: string;
    voice: string;
}

export interface AsrCallbacks {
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
    /** 24kHz linear16 PCM 音频帧（引擎输出统一对齐该格式）。 */
    onAudio?: (pcm24k: Uint8Array) => void;
    onSpeechEnd?: () => void;
    onNoAudio?: () => void;
    onInterrupted?: () => void;
    onError?: (message: string) => void;
    onClose?: (code: number, reason: string) => void;
}

export interface AsrSessionHandle {
    /** 16kHz linear16 PCM 音频帧。 */
    sendAudio(pcm16k: Uint8Array): void;
    forceEndTurn(): void;
    close(): void;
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

export interface PresetOption {
    value: string;
    labelZh: string;
    labelEn: string;
}

export interface AsrProviderMeta {
    id: AsrEngineId;
    labelZh: string;
    labelEn: string;
    endpoints: readonly string[];
    models: readonly PresetOption[];
}

export interface TtsProviderMeta {
    id: TtsEngineId;
    labelZh: string;
    labelEn: string;
    endpoints: readonly string[];
    voices: readonly PresetOption[];
}

export interface VoiceAsrProvider {
    readonly id: AsrEngineId;
    readonly meta: AsrProviderMeta;
    defaultConfig(): AsrEngineConfig;
    normalizeConfig(raw: Record<string, unknown> | undefined, base?: AsrEngineConfig): AsrEngineConfig;
    validateConfig(cfg: AsrEngineConfig): string | null;
    connect(
        createWebSocket: ExtensionHostDomain["createWebSocket"],
        cfg: AsrEngineConfig,
        cb: AsrCallbacks,
    ): AsrSessionHandle;
}

export interface VoiceTtsProvider {
    readonly id: TtsEngineId;
    readonly meta: TtsProviderMeta;
    defaultConfig(): TtsEngineConfig;
    normalizeConfig(raw: Record<string, unknown> | undefined, base?: TtsEngineConfig): TtsEngineConfig;
    validateConfig(cfg: TtsEngineConfig): string | null;
    connect(
        createWebSocket: ExtensionHostDomain["createWebSocket"],
        cfg: TtsEngineConfig,
        cb: TtsCallbacks,
    ): TtsSessionHandle;
    /** 合成一段试听文本为单声道 16-bit linear PCM，用于设置页语音合成真实试听。 */
    synthesize(
        createWebSocket: ExtensionHostDomain["createWebSocket"],
        cfg: TtsEngineConfig,
        text: string,
    ): Promise<TtsSynthesizeResult>;
}
