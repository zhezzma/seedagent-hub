/**
 * Fish Audio 语音合成（TTS）适配器。
 *
 * POST {baseUrl}/v1/tts
 *   - 认证头：Authorization: Bearer <apiKey>
 *   - 模型头：model: <name>（绝不能放进 JSON body；缺失或拼错会被上游静默回退到收费 s3-pro！）
 *   - 请求体：text / reference_id / format / mp3_bitrate / normalize / prosody / temperature / top_p
 *   - 响应体：音频字节（复用 readSoundResponse 做魔数校验与 25MB 上限；402 单独给出额度/header 引导）
 *
 * 文档：https://docs.fish.audio/api-reference/endpoint/openapi-v1/text-to-speech.md
 */
import type { SoundGenerationResult, SoundProviderSettings, SpeechProvider, SpeechRequest } from "./types.js";
import { joinUrl, readBodyCapped, readSoundResponse, soundFormatMeta, withFetchTimeout } from "./response.js";

export const FISHAUDIO_PROVIDER_ID = "fishaudio";

/** Fish Audio 同步 TTS 单次上游超时（毫秒） */
const FISHAUDIO_FETCH_TIMEOUT_MS = 120_000;

/** 官方默认端点；可被配置 baseUrl 覆盖（中转站须透传 model 请求头） */
export const FISHAUDIO_DEFAULT_BASE_URL = "https://api.fish.audio";

/** 官方 /v1/tts model 请求头白名单（顺序即表单展示序；首项为默认免费档） */
export const FISHAUDIO_SPEECH_MODELS = [
    "s3-pro-free",
    "s3-pro",
    "s2.1-pro-free",
    "s2.1-pro",
    "s2-pro",
    "drama-3",
    "s1",
] as const;
export const FISHAUDIO_DEFAULT_MODEL: string = FISHAUDIO_SPEECH_MODELS[0];

/** 可播放容器格式（不含 pcm 裸流）；官方默认 mp3 */
export const FISHAUDIO_FORMATS = ["mp3", "wav", "opus"] as const;
export const FISHAUDIO_DEFAULT_FORMAT: string = FISHAUDIO_FORMATS[0];

/** MP3 码率（kbps，仅 format === "mp3" 时随请求发送） */
export const FISHAUDIO_MP3_BITRATES = [64, 128, 192] as const;
export const FISHAUDIO_DEFAULT_MP3_BITRATE = 128;

/** 解析后的有效配置（空值回默认；非法的 model / format 原样保留供表单警示与生成期显式拦截，绝不静默纠正） */
export interface FishAudioSettings {
    baseUrl: string;
    apiKey: string;
    model: string;
    defaultVoice: string;
    format: string;
    mp3Bitrate: number;
    normalize: boolean;
}

export function resolveFishAudioSettings(raw: SoundProviderSettings | undefined): FishAudioSettings {
    const str = (v: unknown): string => (typeof v === "string" ? v.trim() : "");
    const num = (v: unknown): number | undefined =>
        typeof v === "number" && Number.isFinite(v) ? v : undefined;
    const mp3Bitrate = num(raw?.mp3Bitrate);
    return {
        baseUrl: str(raw?.baseUrl) || FISHAUDIO_DEFAULT_BASE_URL,
        apiKey: str(raw?.apiKey),
        // model / format 仅在为空时回退默认；非空非法值原样保留，由表单警示并在生成期强阻断
        model: str(raw?.model) || FISHAUDIO_DEFAULT_MODEL,
        defaultVoice: str(raw?.defaultVoice),
        format: str(raw?.format).toLowerCase() || FISHAUDIO_DEFAULT_FORMAT,
        mp3Bitrate:
            mp3Bitrate != null && (FISHAUDIO_MP3_BITRATES as readonly number[]).includes(mp3Bitrate)
                ? mp3Bitrate
                : FISHAUDIO_DEFAULT_MP3_BITRATE,
        normalize: raw?.normalize !== false,
    };
}

/** 解析并校验可选数值参数：undefined / null 按未提供忽略；非有限数字或越界在发请求前抛中文错 */
function validateOptionalNumber(
    value: unknown,
    name: string,
    min: number,
    max: number,
): number | undefined {
    if (value === undefined || value === null) return undefined;
    if (typeof value !== "number" || !Number.isFinite(value) || value < min || value > max) {
        throw new Error(`Fish Audio 参数 ${name} 无效：必须是 ${min} 到 ${max} 之间的有限数字。`);
    }
    return value;
}

export const fishaudioProvider: SpeechProvider = {
    id: FISHAUDIO_PROVIDER_ID,
    label: "Fish Audio",
    defaultBaseUrl: FISHAUDIO_DEFAULT_BASE_URL,
    description:
        "多语种高自然度文字转语音（TTS），支持音色 ID（reference_id）、语速/音量控制及 [laughter] / <whisper> 等内联语气标签",
    isConfigured(settings) {
        return resolveFishAudioSettings(settings).apiKey !== "";
    },
    async generate(
        request: SpeechRequest,
        settings: SoundProviderSettings | undefined,
        signal?: AbortSignal,
    ): Promise<SoundGenerationResult> {
        const config = resolveFishAudioSettings(settings);
        if (!config.apiKey) {
            throw new Error("Fish Audio 未配置 API 密钥。请在「扩展管理 → 声音生成 → 设置」的 Fish Audio 页填写。");
        }
        // ── 防线①：model 白名单硬校验（发请求前拦截，杜绝拼错 header 静默回退收费 s3-pro）──
        if (!(FISHAUDIO_SPEECH_MODELS as readonly string[]).includes(config.model)) {
            throw new Error(
                `Fish Audio 模型无效：${config.model}。允许值：${FISHAUDIO_SPEECH_MODELS.join(" / ")}。请前往「扩展管理 → 声音生成 → 设置」的 Fish Audio 页修正（防拼错请求头被静默计费）。`,
            );
        }
        // ── 防线②：容器格式白名单（拒绝 pcm 裸流与非法值）──
        if (!(FISHAUDIO_FORMATS as readonly string[]).includes(config.format)) {
            throw new Error(
                `Fish Audio 输出格式无效：${config.format}。仅支持 ${FISHAUDIO_FORMATS.join(" / ")}（pcm 为裸流无法直接播放）。`,
            );
        }
        const formatMeta = soundFormatMeta(config.format)!;

        const text = typeof request.text === "string" ? request.text.trim() : "";
        if (!text) {
            throw new Error("要合成的语音文本（text）不能为空。");
        }
        if (request.voice !== undefined && request.voice !== null && typeof request.voice !== "string") {
            throw new Error("音色 ID（voice）必须是字符串。");
        }
        const speed = validateOptionalNumber(request.speed, "speed", 0.5, 2);
        const volumeDb = validateOptionalNumber(request.volumeDb, "volumeDb", -20, 20);
        const temperature = validateOptionalNumber(request.temperature, "temperature", 0, 1);
        const topP = validateOptionalNumber(request.topP, "topP", 0, 1);

        // ── 组装请求体（严禁放入 model，model 仅通过 HTTP header 传递）──
        const voice = (typeof request.voice === "string" ? request.voice.trim() : "") || config.defaultVoice;
        const body: Record<string, unknown> = {
            text,
            format: config.format,
            normalize: config.normalize,
        };
        if (voice) body.reference_id = voice;
        if (config.format === "mp3") body.mp3_bitrate = config.mp3Bitrate;
        if (speed !== undefined || volumeDb !== undefined) {
            body.prosody = {
                ...(speed !== undefined ? { speed } : {}),
                ...(volumeDb !== undefined ? { volume: volumeDb } : {}),
            };
        }
        if (temperature !== undefined) body.temperature = temperature;
        if (topP !== undefined) body.top_p = topP;

        const response = await fetch(joinUrl(config.baseUrl, "/v1/tts"), {
            method: "POST",
            headers: {
                Authorization: `Bearer ${config.apiKey}`,
                "Content-Type": "application/json",
                // 必填请求头：决定实际计费档位与模型，绝不可移入 JSON body
                model: config.model,
            },
            body: JSON.stringify(body),
            signal: withFetchTimeout(signal, FISHAUDIO_FETCH_TIMEOUT_MS),
        });

        // ── 防线③：402 专属中文诊断（免费额度用尽 / 余额不足 / 中转丢弃 model 头）──
        if (response.status === 402) {
            const detail = await readBodyCapped(response, 64 * 1024, "Fish Audio", "错误正文")
                .then((b) => b.toString("utf8").slice(0, 300))
                .catch(() => "");
            throw new Error(
                `Fish Audio 拒绝请求 (HTTP 402，当前模型 ${config.model})：免费额度已用完、账户余额不足，或中转站未透传 model 请求头导致回退收费模型。请检查「扩展管理 → 声音生成 → 设置」的 Fish Audio 页的模型、Base URL 与账户额度${detail ? `（上游返回：${detail}）` : ""}。`,
            );
        }

        // 成功字节 + 魔数校验 + 25MB 上限 + 其余非 2xx 统一交给共享 readSoundResponse
        return readSoundResponse(response, { ...formatMeta, provider: "Fish Audio" }, { signal });
    },
};
