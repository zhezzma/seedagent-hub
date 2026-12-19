/**
 * ElevenLabs 声音生成适配器（文生音效）。
 *
 * POST {baseUrl}/v1/sound-generation
 *   - 认证头：xi-api-key
 *   - 请求体：text / model_id / duration_seconds / prompt_influence / loop
 *   - 查询参数：output_format（官方可播放容器枚举，见 ELEVENLABS_OUTPUT_FORMATS）、
 *     enable_logging=false（零保留模式，仅企业版可用；缺省 true 不发送）
 *   - 成功响应：响应体即音频字节
 *
 * 文档：https://elevenlabs.io/docs/api-reference/text-to-sound-effects/convert
 */
import type { SoundGenerationRequest, SoundGenerationResult, SoundProvider, SoundProviderSettings } from "./types.js";
import { joinUrl, readSoundResponse, soundFormatMeta, withFetchTimeout } from "./response.js";

export const ELEVENLABS_PROVIDER_ID = "elevenlabs";

/** ElevenLabs 同步生成单次上游超时（毫秒） */
const ELEVENLABS_FETCH_TIMEOUT_MS = 120_000;

/** 官方默认端点；可被配置 baseUrl 覆盖（中转站场景） */
export const ELEVENLABS_DEFAULT_BASE_URL = "https://api.elevenlabs.io";

/** 模型（sound-generation 的 model_id 枚举）。非枚举值在校验期显式报错 */
export const ELEVENLABS_SOUND_MODELS = ["eleven_text_to_sound_v3"] as const;
export const ELEVENLABS_DEFAULT_MODEL: string = ELEVENLABS_SOUND_MODELS[0];

/** 默认输出格式（wav / 44.1kHz，无损容器） */
export const ELEVENLABS_DEFAULT_OUTPUT_FORMAT = "wav_44100";

/** 官方可播放容器格式枚举（OpenAPI V1SoundGenerationPostParametersOutputFormat 的
 *  19 个容器值；浏览器 <audio> 可直接消费，设置表单与生成校验共用）。
 *  官方另有 pcm/ulaw/alaw 裸流格式，无容器头不可播，由 isElevenLabsRawStreamFormat
 *  按前缀识别并给出明确引导，不再在代码里平铺 10 个死枚举。 */
export const ELEVENLABS_OUTPUT_FORMATS = [
    "mp3_22050_32",
    "mp3_24000_48",
    "mp3_44100_32",
    "mp3_44100_64",
    "mp3_44100_96",
    "mp3_44100_128",
    "mp3_44100_192",
    "wav_8000",
    "wav_16000",
    "wav_22050",
    "wav_24000",
    "wav_32000",
    "wav_44100",
    "wav_48000",
    "opus_48000_32",
    "opus_48000_64",
    "opus_48000_96",
    "opus_48000_128",
    "opus_48000_192",
] as const;

/** 是否为 ElevenLabs 裸流格式（pcm / ulaw / alaw，无容器头、浏览器不可播） */
export function isElevenLabsRawStreamFormat(format: string): boolean {
    return /^(?:pcm|ulaw|alaw)_/.test(format);
}

/** 解析后的有效配置（缺省值回默认，非枚举/废弃值原样保留供设置表单提示与生成期显式报错，绝不抛错——设置表单与生成共用） */
export interface ElevenLabsSettings {
    baseUrl: string;
    apiKey: string;
    model: string;
    outputFormat: string;
    /** 是否常规日志（默认 true）；false = 零保留模式（仅企业版可用） */
    enableLogging: boolean;
}

export function resolveElevenLabsSettings(raw: SoundProviderSettings | undefined): ElevenLabsSettings {
    const str = (v: unknown): string => (typeof v === "string" ? v.trim() : "");
    return {
        baseUrl: str(raw?.baseUrl) || ELEVENLABS_DEFAULT_BASE_URL,
        apiKey: str(raw?.apiKey),
        model: str(raw?.model) || ELEVENLABS_DEFAULT_MODEL,
        outputFormat: str(raw?.outputFormat).toLowerCase() || ELEVENLABS_DEFAULT_OUTPUT_FORMAT,
        enableLogging: raw?.enableLogging !== false,
    };
}

export const elevenlabsProvider: SoundProvider = {
    id: ELEVENLABS_PROVIDER_ID,
    label: "ElevenLabs",
    defaultBaseUrl: ELEVENLABS_DEFAULT_BASE_URL,
    description: "文生音效（音效、环境音、whoosh 等，最长约 30 秒），英文描述效果最佳",
    isConfigured(settings) {
        return resolveElevenLabsSettings(settings).apiKey !== "";
    },
    async generate(
        request: SoundGenerationRequest,
        settings: SoundProviderSettings | undefined,
        signal?: AbortSignal,
    ): Promise<SoundGenerationResult> {
        const config = resolveElevenLabsSettings(settings);
        if (!config.apiKey) {
            throw new Error("ElevenLabs 未配置 API 密钥。请在「扩展管理 → 声音生成 → 设置」的 ElevenLabs 页填写。");
        }
        if (!request.prompt.trim()) {
            throw new Error("ElevenLabs 不支持 scripts 结构化台词，请用 prompt 描述音效。");
        }
        if (!(ELEVENLABS_SOUND_MODELS as readonly string[]).includes(config.model)) {
            throw new Error(
                `ElevenLabs 模型无效：${config.model}。当前仅支持 ${ELEVENLABS_SOUND_MODELS.join(" / ")}，请在「扩展管理 → 声音生成 → 设置」的 ElevenLabs 页更换模型。`,
            );
        }
        if (isElevenLabsRawStreamFormat(config.outputFormat)) {
            throw new Error(
                `ElevenLabs 输出格式无效：${config.outputFormat}。pcm / ulaw / alaw 为裸流无法直接播放，请改用容器格式（如 mp3_44100_128 / wav_44100）。`,
            );
        }
        if (!(ELEVENLABS_OUTPUT_FORMATS as readonly string[]).includes(config.outputFormat)) {
            throw new Error(
                `ElevenLabs 输出格式无效：${config.outputFormat}。必须是官方枚举值（如 mp3_44100_128 / mp3_44100_192 / wav_44100 / opus_48000_128）；完整清单见 https://elevenlabs.io/docs/api-reference/text-to-sound-effects/convert`,
            );
        }
        const format = soundFormatMeta(config.outputFormat)!;

        const body: Record<string, unknown> = {
            text: request.prompt,
            model_id: config.model,
        };
        if (request.durationSeconds !== undefined) body.duration_seconds = request.durationSeconds;
        if (request.promptInfluence !== undefined) body.prompt_influence = request.promptInfluence;
        if (request.loop !== undefined) body.loop = request.loop;

        const query = new URLSearchParams({ output_format: config.outputFormat });
        // 零保留模式仅在显式关闭常规日志时发送（仅企业版账号可用，非企业版会被上游拒绝）
        if (!config.enableLogging) query.set("enable_logging", "false");
        const url = `${joinUrl(config.baseUrl, "/v1/sound-generation")}?${query.toString()}`;
        const response = await fetch(url, {
            method: "POST",
            headers: {
                "xi-api-key": config.apiKey,
                "Content-Type": "application/json",
            },
            body: JSON.stringify(body),
            signal: withFetchTimeout(signal, ELEVENLABS_FETCH_TIMEOUT_MS),
        });
        return readSoundResponse(response, { ...format, provider: "ElevenLabs" }, { signal });
    },
};
