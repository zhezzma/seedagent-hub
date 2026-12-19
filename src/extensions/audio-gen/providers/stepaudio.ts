/**
 * StepAudio（阶跃星辰）音频生成适配器（人声/音效/环境音/BGM 统一生成）。
 *
 * POST {baseUrl}/v1/audio/generate
 *   - 认证头：Authorization: Bearer <apiKey>
 *   - 请求体：model / task=text_to_audio / scripts[] / roles[] / instruction /
 *     response_format / speed / volume / sample_rate / text_normalization /
 *     pronunciation_map
 *   - 成功响应：响应体即音频字节（stream_format 默认 audio）；return_url / 中转
 *     形态的 JSON 响应由共享的 readSoundResponse 兜底下载
 *
 * prompt 映射为单条 script；提供 scripts 时替代（多角色场景配合 roles）。
 * 台词用（圆括号）描述语气，音效/BGM 用 [方括号] 包裹。
 * 文档：https://platform.stepfun.com/docs/zh/api-reference/audio/generate
 */
import type { SoundGenerationRequest, SoundGenerationResult, SoundProvider, SoundProviderSettings } from "./types.js";
import { joinUrl, readSoundResponse, soundFormatMeta, withFetchTimeout } from "./response.js";

/** StepAudio 同步生成单次上游超时（毫秒） */
const STEPAUDIO_FETCH_TIMEOUT_MS = 120_000;

export const STEPAUDIO_PROVIDER_ID = "stepaudio";

/** 官方默认端点；可被配置 baseUrl 覆盖 */
export const STEPAUDIO_DEFAULT_BASE_URL = "https://api.stepfun.com";

/** 当前官方支持的模型（枚举形式便于未来扩充；配置仍接受任意字符串） */
export const STEPAUDIO_SOUND_MODELS = ["stepaudio-3-gen-preview"] as const;
export const STEPAUDIO_DEFAULT_MODEL: string = STEPAUDIO_SOUND_MODELS[0];

/** 表单可选的响应格式（pcm 为裸流无容器头、浏览器不可播，不提供；手改配置会在生成期报错） */
export const STEPAUDIO_RESPONSE_FORMATS = ["mp3", "wav", "flac", "opus"] as const;
export const STEPAUDIO_DEFAULT_RESPONSE_FORMAT: string = STEPAUDIO_RESPONSE_FORMATS[1];

/** 官方支持的采样率（默认 24000）；越高音质越好、文件体积越大 */
export const STEPAUDIO_SAMPLE_RATES = [8000, 16000, 22050, 24000, 48000] as const;
export const STEPAUDIO_DEFAULT_SAMPLE_RATE: number = 24000;

/** 文本归一化策略：standard 实时对话友好；enhanced 对数字/单位/英文读法处理更充分（播报类） */
export const STEPAUDIO_TEXT_NORMALIZATIONS = ["standard", "enhanced"] as const;
export const STEPAUDIO_DEFAULT_TEXT_NORMALIZATION: string = STEPAUDIO_TEXT_NORMALIZATIONS[0];

/** 解析后的有效配置（缺省/非法值回默认，绝不抛错——设置表单与生成共用） */
export interface StepAudioSettings {
    baseUrl: string;
    apiKey: string;
    model: string;
    responseFormat: string;
    sampleRate: number;
    textNormalization: string;
}

export function resolveStepAudioSettings(raw: SoundProviderSettings | undefined): StepAudioSettings {
    const str = (v: unknown): string => (typeof v === "string" ? v.trim() : "");
    const num = (v: unknown): number | undefined =>
        typeof v === "number" && Number.isFinite(v) ? v : undefined;
    const sampleRate = num(raw?.sampleRate);
    return {
        baseUrl: str(raw?.baseUrl) || STEPAUDIO_DEFAULT_BASE_URL,
        apiKey: str(raw?.apiKey),
        model: str(raw?.model) || STEPAUDIO_DEFAULT_MODEL,
        responseFormat: str(raw?.responseFormat).toLowerCase() || STEPAUDIO_DEFAULT_RESPONSE_FORMAT,
        sampleRate:
            sampleRate != null && (STEPAUDIO_SAMPLE_RATES as readonly number[]).includes(sampleRate)
                ? sampleRate
                : STEPAUDIO_DEFAULT_SAMPLE_RATE,
        textNormalization: (STEPAUDIO_TEXT_NORMALIZATIONS as readonly string[]).includes(str(raw?.textNormalization))
            ? str(raw?.textNormalization)
            : STEPAUDIO_DEFAULT_TEXT_NORMALIZATION,
    };
}

export const stepaudioProvider: SoundProvider = {
    id: STEPAUDIO_PROVIDER_ID,
    label: "StepAudio",
    defaultBaseUrl: STEPAUDIO_DEFAULT_BASE_URL,
    description: "统一生成人声台词、音效、环境音与背景音乐；prompt 中 [方括号] 标记音效/BGM、（圆括号）描述语气，中文效果最佳；多角色对白可用 roles+scripts 编排",
    isConfigured(settings) {
        return resolveStepAudioSettings(settings).apiKey !== "";
    },
    async generate(
        request: SoundGenerationRequest,
        settings: SoundProviderSettings | undefined,
        signal?: AbortSignal,
    ): Promise<SoundGenerationResult> {
        const config = resolveStepAudioSettings(settings);
        if (!config.apiKey) {
            throw new Error("StepAudio 未配置 API 密钥。请在「扩展管理 → 声音生成 → 设置」的 StepAudio 页填写。");
        }
        const format = soundFormatMeta(config.responseFormat);
        if (!format) {
            throw new Error(
                `StepAudio 响应格式无效：${config.responseFormat}。仅支持 ${STEPAUDIO_RESPONSE_FORMATS.join(" / ")}（pcm 为裸流无法直接播放）。`,
            );
        }

        // ── scripts：结构化序列优先，否则 prompt 映射单条 script ──
        if (!request.prompt.trim() && !(request.scripts && request.scripts.length > 0)) {
            throw new Error("声音描述（prompt）或结构化台词（scripts）至少提供其一。");
        }
        const scripts: Array<{ speaker?: string; text: string }> =
            request.scripts && request.scripts.length > 0
                ? request.scripts.map((s) => ({ ...(s.speaker ? { speaker: s.speaker } : {}), text: s.text }))
                : [{ text: request.prompt }];

        // ── roles：name 与 description 必须同填（官方约束），合计 ≤500 字符；
        //    null 条目（LLM 产出防御）与全空条目（无信息量）直接过滤 ──
        const roles = (request.roles ?? [])
            .filter((r) => r != null)
            .map((r) => ({
                name: typeof r.name === "string" ? r.name.trim() : "",
                description: typeof r.description === "string" ? r.description.trim() : "",
            }))
            .filter((r) => r.name || r.description);
        if (roles.some((r) => (r.name || r.description) && !(r.name && r.description))) {
            throw new Error("roles 条目的 name 与 description 必须同时填写（官方约束），收到只填其一的条目。");
        }
        const rolesChars = roles.reduce((sum, r) => sum + r.name.length + r.description.length, 0);
        if (rolesChars > 500) {
            throw new Error(`roles 的 name 与 description 合计最多 500 字符，当前 ${rolesChars}。`);
        }
        const scriptsChars = scripts.reduce((sum, s) => sum + (s.speaker?.length ?? 0) + s.text.length, 0);
        if (scriptsChars > 1000) {
            throw new Error(`scripts 文本合计最多 1000 字符，当前 ${scriptsChars}。`);
        }
        // speaker 必须能在 roles 里找到（防拼错名字被上游 400）
        const roleNames = new Set(roles.map((r) => r.name));
        const unknownSpeaker = scripts.find((s) => s.speaker && !roleNames.has(s.speaker));
        if (unknownSpeaker) {
            throw new Error(`scripts 条目的 speaker「${unknownSpeaker.speaker}」未在 roles 中定义。`);
        }

        const body: Record<string, unknown> = {
            model: config.model,
            task: "text_to_audio",
            scripts,
            response_format: config.responseFormat,
        };
        if (roles.length > 0) body.roles = roles;
        if (request.instruction && request.instruction.trim()) body.instruction = request.instruction.trim();
        if (request.speed !== undefined) body.speed = request.speed;
        if (request.volume !== undefined) body.volume = request.volume;
        if (config.sampleRate !== STEPAUDIO_DEFAULT_SAMPLE_RATE) body.sample_rate = config.sampleRate;
        if (config.textNormalization === "enhanced") body.text_normalization = "enhanced";
        if (request.pronunciationMap && request.pronunciationMap.tone.length > 0) {
            body.pronunciation_map = { tone: request.pronunciationMap.tone };
        }

        const response = await fetch(joinUrl(config.baseUrl, "/v1/audio/generate"), {
            method: "POST",
            headers: {
                Authorization: `Bearer ${config.apiKey}`,
                "Content-Type": "application/json",
            },
            body: JSON.stringify(body),
            signal: withFetchTimeout(signal, STEPAUDIO_FETCH_TIMEOUT_MS),
        });
        return readSoundResponse(response, { ...format, provider: "StepAudio" }, { signal });
    },
};
