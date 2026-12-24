import { DEEPGRAM_ENDPOINTS, DEFAULT_DEEPGRAM_ENDPOINT, DEEPGRAM_TTS_VOICES, DEFAULT_DEEPGRAM_TTS_VOICE, validateDeepgramApiKey } from "../../shared/deepgram-tts.js";
import { resolveDeepgramSettings } from "./providers/deepgram.js";
/**
 * audio-gen 扩展设置 REST 路由（GET / PUT /settings）。
 *
 * 保留全部既有校验、掩码与合并写语义：
 * - 顶部三个默认提供商：声效（同步 SoundProvider）/ 音乐（异步 MusicTaskProvider）/ 语音（同步 SpeechProvider）
 * - provider slices: ElevenLabs / StepAudio / StepMusic / Fish Audio / Deepgram
 * - 密钥掩码：GET 回显 SECRET_FIELD_MASK（不回显明文）；PUT 收到掩码保留旧值
 * - 存量废弃模型 / 裸流格式 / 非法值：GET 原样保留并标记 invalid/deprecated/rawStream
 * - PUT 严格要求全部三个默认提供商字符串与四个渠道对象切片（含 string apiKey 与 boolean 开关）
 * - 合并写：保留未知 provider 切片与切片内未知字段
 */
import { Hono, type Context } from "hono";
import { fail, reply, type ExtensionContext } from "@seedagent/sdk";
import {
    maskSecret,
    parseJsonBody,
    resolveMaskedSecret,
} from "../../shared/model-selection.js";
import {
    getMusicTaskProviders,
    getSoundProviders,
    getSpeechProviders,
} from "./providers/index.js";
import {
    ELEVENLABS_DEFAULT_BASE_URL,
    ELEVENLABS_DEFAULT_MODEL,
    ELEVENLABS_DEFAULT_OUTPUT_FORMAT,
    ELEVENLABS_OUTPUT_FORMATS,
    ELEVENLABS_SOUND_MODELS,
    isElevenLabsRawStreamFormat,
    resolveElevenLabsSettings,
} from "./providers/elevenlabs.js";
import {
    FISHAUDIO_DEFAULT_BASE_URL,
    FISHAUDIO_DEFAULT_FORMAT,
    FISHAUDIO_DEFAULT_MODEL,
    FISHAUDIO_DEFAULT_MP3_BITRATE,
    FISHAUDIO_FORMATS,
    FISHAUDIO_MP3_BITRATES,
    FISHAUDIO_SPEECH_MODELS,
    resolveFishAudioSettings,
} from "./providers/fishaudio.js";
import {
    STEPAUDIO_DEFAULT_BASE_URL,
    STEPAUDIO_DEFAULT_MODEL,
    STEPAUDIO_DEFAULT_RESPONSE_FORMAT,
    STEPAUDIO_RESPONSE_FORMATS,
    STEPAUDIO_SAMPLE_RATES,
    STEPAUDIO_SOUND_MODELS,
    STEPAUDIO_TEXT_NORMALIZATIONS,
    resolveStepAudioSettings,
} from "./providers/stepaudio.js";
import {
    STEPMUSIC_DEFAULT_BASE_URL,
    STEPMUSIC_DEFAULT_MODEL,
    STEPMUSIC_DEFAULT_RESPONSE_FORMAT,
    STEPMUSIC_RESPONSE_FORMATS,
    STEPMUSIC_SOUND_MODELS,
    resolveStepMusicSettings,
} from "./providers/stepmusic.js";
import { getProviderSettings, loadConfig } from "./types.js";

const HTTP_URL_PATTERN = /^https?:\/\/\S+$/i;

function isPlainObject(value: unknown): value is Record<string, unknown> {
    return value != null && typeof value === "object" && !Array.isArray(value);
}

export interface AudioGenProviderOption {
    id: string;
    label: string;
    configured: boolean;
}

export interface AudioGenEnumOption {
    value: string;
    isDefault?: boolean;
    invalid?: boolean;
    deprecated?: boolean;
    rawStream?: boolean;
    tier?: "free" | "paid";
}

export interface AudioGenSettingsPayload {
    canEdit: boolean;
    defaultProvider: string;
    defaultMusicProvider: string;
    defaultSpeechProvider: string;
    invalidDefaults: {
        defaultProvider: boolean;
        defaultMusicProvider: boolean;
        defaultSpeechProvider: boolean;
    };
    soundProviders: AudioGenProviderOption[];
    musicProviders: AudioGenProviderOption[];
    speechProviders: AudioGenProviderOption[];
    providers: {
        elevenlabs: {
            baseUrl: string;
            apiKey: string;
            model: string;
            outputFormat: string;
            enableLogging: boolean;
        };
        stepaudio: {
            baseUrl: string;
            apiKey: string;
            model: string;
            responseFormat: string;
            sampleRate: string;
            textNormalization: string;
        };
        stepmusic: {
            baseUrl: string;
            apiKey: string;
            model: string;
            responseFormat: string;
        };
        deepgram: { endpoint: string; apiKey: string; defaultVoice: string };
        fishaudio: {
            baseUrl: string;
            apiKey: string;
            model: string;
            defaultVoice: string;
            format: string;
            mp3Bitrate: string;
            normalize: boolean;
        };
    };
    options: {
        elModels: AudioGenEnumOption[];
        elFormats: AudioGenEnumOption[];
        saModels: AudioGenEnumOption[];
        saFormats: AudioGenEnumOption[];
        saSampleRates: AudioGenEnumOption[];
        saTextNormalizations: AudioGenEnumOption[];
        smModels: AudioGenEnumOption[];
        smFormats: AudioGenEnumOption[];
        faModels: AudioGenEnumOption[];
        faFormats: AudioGenEnumOption[];
        faMp3Bitrates: AudioGenEnumOption[];
        dgEndpoints: readonly string[];
        dgVoices: ReadonlyArray<{value:string;labelZh:string;labelEn:string}>;
    };
    defaults: {
        elBaseUrl: string;
        elModel: string;
        elOutputFormat: string;
        saBaseUrl: string;
        saModel: string;
        saResponseFormat: string;
        smBaseUrl: string;
        smModel: string;
        smResponseFormat: string;
        faBaseUrl: string;
        faModel: string;
        faFormat: string;
        faMp3Bitrate: number;
    };
}

function buildAudioGenSettingsPayload(
    configApi: ExtensionContext["config"],
    canEdit: boolean,
): AudioGenSettingsPayload {
    const config = loadConfig(configApi);
    const el = resolveElevenLabsSettings(getProviderSettings(configApi, "elevenlabs"));
    const sa = resolveStepAudioSettings(getProviderSettings(configApi, "stepaudio"));
    const sm = resolveStepMusicSettings(getProviderSettings(configApi, "stepmusic"));
    const fa = resolveFishAudioSettings(getProviderSettings(configApi, "fishaudio"));

    const dg = resolveDeepgramSettings(getProviderSettings(configApi, "deepgram"));

    const soundProviders = getSoundProviders();
    const musicProviders = getMusicTaskProviders();
    const speechProviders = getSpeechProviders();

    const defaultProvider = typeof config.defaultProvider === "string" ? config.defaultProvider.trim() : "";
    const defaultMusicProvider = typeof config.defaultMusicProvider === "string" ? config.defaultMusicProvider.trim() : "";
    const defaultSpeechProvider = typeof config.defaultSpeechProvider === "string" ? config.defaultSpeechProvider.trim() : "";

    const elModels: AudioGenEnumOption[] = ELEVENLABS_SOUND_MODELS.map((m) => ({
        value: m,
        isDefault: m === ELEVENLABS_DEFAULT_MODEL,
    }));
    if (el.model && !(ELEVENLABS_SOUND_MODELS as readonly string[]).includes(el.model)) {
        elModels.push({ value: el.model, deprecated: true, invalid: true });
    }

    const elFormats: AudioGenEnumOption[] = ELEVENLABS_OUTPUT_FORMATS.map((f) => ({
        value: f,
        isDefault: f === ELEVENLABS_DEFAULT_OUTPUT_FORMAT,
    }));
    if (isElevenLabsRawStreamFormat(el.outputFormat)) {
        elFormats.push({ value: el.outputFormat, rawStream: true, invalid: true });
    } else if (el.outputFormat && !(ELEVENLABS_OUTPUT_FORMATS as readonly string[]).includes(el.outputFormat)) {
        elFormats.push({ value: el.outputFormat, invalid: true });
    }

    const saModels: AudioGenEnumOption[] = STEPAUDIO_SOUND_MODELS.map((m) => ({
        value: m,
        isDefault: m === STEPAUDIO_DEFAULT_MODEL,
    }));
    if (sa.model && !(STEPAUDIO_SOUND_MODELS as readonly string[]).includes(sa.model)) {
        saModels.push({ value: sa.model, invalid: true });
    }

    const saFormats: AudioGenEnumOption[] = STEPAUDIO_RESPONSE_FORMATS.map((f) => ({
        value: f,
        isDefault: f === STEPAUDIO_DEFAULT_RESPONSE_FORMAT,
    }));
    if (sa.responseFormat && !(STEPAUDIO_RESPONSE_FORMATS as readonly string[]).includes(sa.responseFormat)) {
        saFormats.push({ value: sa.responseFormat, invalid: true });
    }

    const saSampleRates: AudioGenEnumOption[] = STEPAUDIO_SAMPLE_RATES.map((r) => ({
        value: String(r),
        isDefault: r === 24000,
    }));

    const saTextNormalizations: AudioGenEnumOption[] = STEPAUDIO_TEXT_NORMALIZATIONS.map((n) => ({
        value: n,
        isDefault: n === "standard",
    }));

    const smModels: AudioGenEnumOption[] = STEPMUSIC_SOUND_MODELS.map((m) => ({
        value: m,
        isDefault: m === STEPMUSIC_DEFAULT_MODEL,
    }));
    if (sm.model && !(STEPMUSIC_SOUND_MODELS as readonly string[]).includes(sm.model)) {
        smModels.push({ value: sm.model, invalid: true });
    }

    const smFormats: AudioGenEnumOption[] = STEPMUSIC_RESPONSE_FORMATS.map((f) => ({
        value: f,
        isDefault: f === STEPMUSIC_DEFAULT_RESPONSE_FORMAT,
    }));
    if (sm.responseFormat && !(STEPMUSIC_RESPONSE_FORMATS as readonly string[]).includes(sm.responseFormat)) {
        smFormats.push({ value: sm.responseFormat, invalid: true });
    }

    const faModels: AudioGenEnumOption[] = FISHAUDIO_SPEECH_MODELS.map((m) => ({
        value: m,
        isDefault: m === FISHAUDIO_DEFAULT_MODEL,
        tier: m === FISHAUDIO_DEFAULT_MODEL ? "free" : m === "s3-pro" ? "paid" : undefined,
    }));
    if (fa.model && !(FISHAUDIO_SPEECH_MODELS as readonly string[]).includes(fa.model)) {
        faModels.push({ value: fa.model, invalid: true });
    }

    const faFormats: AudioGenEnumOption[] = FISHAUDIO_FORMATS.map((f) => ({
        value: f,
        isDefault: f === FISHAUDIO_DEFAULT_FORMAT,
    }));
    if (fa.format && !(FISHAUDIO_FORMATS as readonly string[]).includes(fa.format)) {
        faFormats.push({ value: fa.format, invalid: true });
    }

    const faMp3Bitrates: AudioGenEnumOption[] = FISHAUDIO_MP3_BITRATES.map((b) => ({
        value: String(b),
        isDefault: b === FISHAUDIO_DEFAULT_MP3_BITRATE,
    }));

    const mapProviders = (list: ReadonlyArray<{ id: string; label: string; isConfigured(s: any): boolean }>) =>
        list.map((p) => ({
            id: p.id,
            label: p.label,
            configured: p.isConfigured(getProviderSettings(configApi, p.id)),
        }));

    return {
        canEdit,
        defaultProvider,
        defaultMusicProvider,
        defaultSpeechProvider,
        invalidDefaults: {
            defaultProvider: Boolean(defaultProvider) && !soundProviders.some((p) => p.id === defaultProvider),
            defaultMusicProvider: Boolean(defaultMusicProvider) && !musicProviders.some((p) => p.id === defaultMusicProvider),
            defaultSpeechProvider: Boolean(defaultSpeechProvider) && !speechProviders.some((p) => p.id === defaultSpeechProvider),
        },
        soundProviders: mapProviders(soundProviders),
        musicProviders: mapProviders(musicProviders),
        speechProviders: mapProviders(speechProviders),
        providers: {
            elevenlabs: {
                baseUrl: el.baseUrl,
                apiKey: maskSecret(el.apiKey),
                model: el.model,
                outputFormat: el.outputFormat,
                enableLogging: el.enableLogging,
            },
            stepaudio: {
                baseUrl: sa.baseUrl,
                apiKey: maskSecret(sa.apiKey),
                model: sa.model,
                responseFormat: sa.responseFormat,
                sampleRate: String(sa.sampleRate),
                textNormalization: sa.textNormalization,
            },
            stepmusic: {
                baseUrl: sm.baseUrl,
                apiKey: maskSecret(sm.apiKey),
                model: sm.model,
                responseFormat: sm.responseFormat,
            },
            deepgram: { ...dg, apiKey: maskSecret(dg.apiKey) },
            fishaudio: {
                baseUrl: fa.baseUrl,
                apiKey: maskSecret(fa.apiKey),
                model: fa.model,
                defaultVoice: fa.defaultVoice,
                format: fa.format,
                mp3Bitrate: String(fa.mp3Bitrate),
                normalize: fa.normalize,
            },
        },
        options: {
            elModels,
            elFormats,
            saModels,
            saFormats,
            saSampleRates,
            saTextNormalizations,
            smModels,
            smFormats,
            faModels,
            faFormats,
            faMp3Bitrates,
            dgEndpoints: DEEPGRAM_ENDPOINTS,
            dgVoices: DEEPGRAM_TTS_VOICES,
        },
        defaults: {
            elBaseUrl: ELEVENLABS_DEFAULT_BASE_URL,
            elModel: ELEVENLABS_DEFAULT_MODEL,
            elOutputFormat: ELEVENLABS_DEFAULT_OUTPUT_FORMAT,
            saBaseUrl: STEPAUDIO_DEFAULT_BASE_URL,
            saModel: STEPAUDIO_DEFAULT_MODEL,
            saResponseFormat: STEPAUDIO_DEFAULT_RESPONSE_FORMAT,
            smBaseUrl: STEPMUSIC_DEFAULT_BASE_URL,
            smModel: STEPMUSIC_DEFAULT_MODEL,
            smResponseFormat: STEPMUSIC_DEFAULT_RESPONSE_FORMAT,
            faBaseUrl: FISHAUDIO_DEFAULT_BASE_URL,
            faModel: FISHAUDIO_DEFAULT_MODEL,
            faFormat: FISHAUDIO_DEFAULT_FORMAT,
            faMp3Bitrate: FISHAUDIO_DEFAULT_MP3_BITRATE,
        },
    };
}

export function createAudioGenSettingsRoutes(
    ctx: Pick<ExtensionContext, "config" | "log" | "host">,
): Hono {
    const app = new Hono();
    const { config: configApi, log, host } = ctx;

    app.get("/settings", (c: Context) => {
        c.header("Cache-Control", "no-store");
        const principal = host.authPrincipal(c.req.raw);
        if (!principal) return fail(c, "Unauthorized", 401);
        return reply(c, buildAudioGenSettingsPayload(configApi, principal.kind === "owner"));
    });

    app.put("/settings", async (c: Context) => {
        c.header("Cache-Control", "no-store");
        const principal = host.authPrincipal(c.req.raw);
        if (!principal) return fail(c, "Unauthorized", 401);
        if (principal.kind !== "owner") return fail(c, "Owner credential required", 403);
        const parsed = await parseJsonBody(c);
        if (!parsed.ok) return parsed.response;
        const body = parsed.body;

        const str = (value: unknown): string => (typeof value === "string" ? value.trim() : "");

        // ── 默认提供商校验（声效 / 音乐 / 语音）──
        if (typeof body.defaultProvider !== "string") {
            return fail(c, "defaultProvider 必须是字符串", 400);
        }
        const defaultProvider = body.defaultProvider.trim();
        if (defaultProvider !== "" && !getSoundProviders().some((p) => p.id === defaultProvider)) {
            return fail(c, `未知的声音提供商：${defaultProvider}`, 400);
        }

        if (typeof body.defaultMusicProvider !== "string") {
            return fail(c, "defaultMusicProvider 必须是字符串", 400);
        }
        const defaultMusicProvider = body.defaultMusicProvider.trim();
        if (defaultMusicProvider !== "" && !getMusicTaskProviders().some((p) => p.id === defaultMusicProvider)) {
            return fail(c, `未知的音乐提供商：${defaultMusicProvider}`, 400);
        }

        if (typeof body.defaultSpeechProvider !== "string") {
            return fail(c, "defaultSpeechProvider 必须是字符串", 400);
        }
        const defaultSpeechProvider = body.defaultSpeechProvider.trim();
        if (defaultSpeechProvider !== "" && !getSpeechProviders().some((p) => p.id === defaultSpeechProvider)) {
            return fail(c, `未知的语音提供商：${defaultSpeechProvider}`, 400);
        }

        if (!isPlainObject(body.providers)) {
            return fail(c, "providers 配置必须是对象", 400);
        }
        const pMap = body.providers;

        for (const key of ["elevenlabs", "stepaudio", "stepmusic", "fishaudio"] as const) {
            if (!isPlainObject(pMap[key])) {
                return fail(c, `providers.${key} 配置必须是对象`, 400);
            }
        }

        const elIn = pMap.elevenlabs as Record<string, unknown>;
        const saIn = pMap.stepaudio as Record<string, unknown>;
        const smIn = pMap.stepmusic as Record<string, unknown>;
        const faIn = pMap.fishaudio as Record<string, unknown>;

        for (const key of ["elevenlabs", "stepaudio", "stepmusic", "fishaudio"] as const) {
            if (typeof (pMap[key] as Record<string, unknown>).apiKey !== "string") {
                return fail(c, `providers.${key}.apiKey 必须是字符串`, 400);
            }
        }

        // ── ElevenLabs ──
        const storedEl = resolveElevenLabsSettings(getProviderSettings(configApi, "elevenlabs"));
        const elBaseUrl = str(elIn.baseUrl);
        if (elBaseUrl && !HTTP_URL_PATTERN.test(elBaseUrl)) {
            return fail(c, "ElevenLabs Base URL 必须以 http:// 或 https:// 开头的完整 URL", 400);
        }
        const elModel = str(elIn.model) || ELEVENLABS_DEFAULT_MODEL;
        if (!(ELEVENLABS_SOUND_MODELS as readonly string[]).includes(elModel)) {
            return fail(c, `ElevenLabs 模型必须是 ${ELEVENLABS_SOUND_MODELS.join(" / ")}，收到：${elModel}`, 400);
        }
        const elOutputFormat = (str(elIn.outputFormat) || ELEVENLABS_DEFAULT_OUTPUT_FORMAT).toLowerCase();
        if (!(ELEVENLABS_OUTPUT_FORMATS as readonly string[]).includes(elOutputFormat)) {
            return fail(
                c,
                `ElevenLabs 输出格式无效：${elOutputFormat || "(空)"}。必须是官方可播放容器枚举值（如 mp3_44100_128 / mp3_44100_192 / wav_44100 / opus_48000_128；pcm/ulaw/alaw 为裸流不可播放）`,
                400,
            );
        }
        if (typeof elIn.enableLogging !== "boolean") {
            return fail(c, "providers.elevenlabs.enableLogging 必须是布尔值", 400);
        }
        const elEnableLogging = elIn.enableLogging;

        // ── StepAudio ──
        const storedSa = resolveStepAudioSettings(getProviderSettings(configApi, "stepaudio"));
        const saBaseUrl = str(saIn.baseUrl);
        if (saBaseUrl && !HTTP_URL_PATTERN.test(saBaseUrl)) {
            return fail(c, "StepAudio Base URL 必须以 http:// 或 https:// 开头的完整 URL", 400);
        }
        const saModel = str(saIn.model) || STEPAUDIO_DEFAULT_MODEL;
        if (!(STEPAUDIO_SOUND_MODELS as readonly string[]).includes(saModel)) {
            return fail(c, `StepAudio 模型必须是 ${STEPAUDIO_SOUND_MODELS.join(" / ")}，收到：${saModel}`, 400);
        }
        const saResponseFormat = str(saIn.responseFormat).toLowerCase() || STEPAUDIO_DEFAULT_RESPONSE_FORMAT;
        if (!(STEPAUDIO_RESPONSE_FORMATS as readonly string[]).includes(saResponseFormat)) {
            return fail(
                c,
                `StepAudio 响应格式必须是 ${STEPAUDIO_RESPONSE_FORMATS.join(" / ")}，收到：${saResponseFormat || "(空)"}`,
                400,
            );
        }
        const saSampleRateRaw =
            typeof saIn.sampleRate === "number"
                ? String(saIn.sampleRate)
                : str(saIn.sampleRate);
        const saSampleRate = saSampleRateRaw ? Number(saSampleRateRaw) : 24000;
        if (!Number.isInteger(saSampleRate) || !(STEPAUDIO_SAMPLE_RATES as readonly number[]).includes(saSampleRate)) {
            return fail(
                c,
                `StepAudio 采样率必须是 ${STEPAUDIO_SAMPLE_RATES.join(" / ")}，收到：${saSampleRateRaw || "(空)"}`,
                400,
            );
        }
        const saTextNormalization = str(saIn.textNormalization) || "standard";
        if (!(STEPAUDIO_TEXT_NORMALIZATIONS as readonly string[]).includes(saTextNormalization)) {
            return fail(
                c,
                `StepAudio 文本归一化必须是 ${STEPAUDIO_TEXT_NORMALIZATIONS.join(" / ")}，收到：${saTextNormalization || "(空)"}`,
                400,
            );
        }

        // ── StepMusic ──
        const storedSm = resolveStepMusicSettings(getProviderSettings(configApi, "stepmusic"));
        const smBaseUrl = str(smIn.baseUrl);
        if (smBaseUrl && !HTTP_URL_PATTERN.test(smBaseUrl)) {
            return fail(c, "StepMusic Base URL 必须以 http:// 或 https:// 开头的完整 URL", 400);
        }
        const smModel = str(smIn.model) || STEPMUSIC_DEFAULT_MODEL;
        if (!(STEPMUSIC_SOUND_MODELS as readonly string[]).includes(smModel)) {
            return fail(c, `StepMusic 模型必须是 ${STEPMUSIC_SOUND_MODELS.join(" / ")}，收到：${smModel}`, 400);
        }
        const smResponseFormat = str(smIn.responseFormat).toLowerCase() || STEPMUSIC_DEFAULT_RESPONSE_FORMAT;
        if (!(STEPMUSIC_RESPONSE_FORMATS as readonly string[]).includes(smResponseFormat)) {
            return fail(
                c,
                `StepMusic 响应格式必须是 ${STEPMUSIC_RESPONSE_FORMATS.join(" / ")}，收到：${smResponseFormat || "(空)"}`,
                400,
            );
        }

        // ── Fish Audio ──
        const storedFa = resolveFishAudioSettings(getProviderSettings(configApi, "fishaudio"));
        const faBaseUrl = str(faIn.baseUrl);
        if (faBaseUrl && !HTTP_URL_PATTERN.test(faBaseUrl)) {
            return fail(c, "Fish Audio Base URL 必须以 http:// 或 https:// 开头的完整 URL", 400);
        }
        const faModel = str(faIn.model) || FISHAUDIO_DEFAULT_MODEL;
        if (!(FISHAUDIO_SPEECH_MODELS as readonly string[]).includes(faModel)) {
            return fail(c, `Fish Audio 模型必须是 ${FISHAUDIO_SPEECH_MODELS.join(" / ")}，收到：${faModel}`, 400);
        }
        const faDefaultVoice = str(faIn.defaultVoice);
        const faFormat = str(faIn.format).toLowerCase() || FISHAUDIO_DEFAULT_FORMAT;
        if (!(FISHAUDIO_FORMATS as readonly string[]).includes(faFormat)) {
            return fail(
                c,
                `Fish Audio 输出格式必须是 ${FISHAUDIO_FORMATS.join(" / ")}（pcm 为裸流不可播放），收到：${faFormat || "(空)"}`,
                400,
            );
        }
        const faMp3BitrateRaw =
            typeof faIn.mp3Bitrate === "number"
                ? String(faIn.mp3Bitrate)
                : str(faIn.mp3Bitrate);
        const faMp3Bitrate = faMp3BitrateRaw
            ? /^\d+$/.test(faMp3BitrateRaw)
                ? Number(faMp3BitrateRaw)
                : Number.NaN
            : FISHAUDIO_DEFAULT_MP3_BITRATE;
        if (!Number.isInteger(faMp3Bitrate) || !(FISHAUDIO_MP3_BITRATES as readonly number[]).includes(faMp3Bitrate)) {
            return fail(
                c,
                `Fish Audio MP3 码率必须是 ${FISHAUDIO_MP3_BITRATES.join(" / ")}，收到：${faMp3BitrateRaw || "(空)"}`,
                400,
            );
        }
        if (typeof faIn.normalize !== "boolean") {
            return fail(c, "providers.fishaudio.normalize 必须是布尔值", 400);
        }
        const faNormalize = faIn.normalize;
        // Legacy clients omit the new slice; keep it intact in that case.
        let deepgram: { endpoint: string; defaultVoice: string; apiKey: string } | undefined;
        if (pMap.deepgram !== undefined) {
            const input = pMap.deepgram;
            if (!isPlainObject(input) || typeof input.apiKey !== "string" ||
                typeof input.endpoint !== "string" || typeof input.defaultVoice !== "string") {
                return fail(c, "Invalid Deepgram settings", 400);
            }
            const endpoint = str(input.endpoint) || DEFAULT_DEEPGRAM_ENDPOINT;
            const defaultVoice = str(input.defaultVoice) || DEFAULT_DEEPGRAM_TTS_VOICE;
            if (!(DEEPGRAM_ENDPOINTS as readonly string[]).includes(endpoint) ||
                !DEEPGRAM_TTS_VOICES.some(v => v.value === defaultVoice)) {
                return fail(c, "Invalid Deepgram endpoint or voice", 400);
            }
            const apiKey = resolveMaskedSecret(input.apiKey, resolveDeepgramSettings(getProviderSettings(configApi, "deepgram")).apiKey);
            if (apiKey && validateDeepgramApiKey(apiKey, "TTS")) return fail(c, "Invalid Deepgram API key format", 400);
            deepgram = { endpoint, defaultVoice, apiKey };
        }


        try {
            const elApiKey = resolveMaskedSecret(elIn.apiKey, storedEl.apiKey);
            const saApiKey = resolveMaskedSecret(saIn.apiKey, storedSa.apiKey);
            const smApiKey = resolveMaskedSecret(smIn.apiKey, storedSm.apiKey);
            const faApiKey = resolveMaskedSecret(faIn.apiKey, storedFa.apiKey);

            configApi.update((existing) => {
                const existingProviders = isPlainObject(existing.providers) ? existing.providers : {};
                const existingEl = isPlainObject(existingProviders.elevenlabs) ? existingProviders.elevenlabs : {};
                const existingSa = isPlainObject(existingProviders.stepaudio) ? existingProviders.stepaudio : {};
                const existingSm = isPlainObject(existingProviders.stepmusic) ? existingProviders.stepmusic : {};
                const existingFa = isPlainObject(existingProviders.fishaudio) ? existingProviders.fishaudio : {};
                return {
                    ...existing,
                    defaultProvider,
                    defaultMusicProvider,
                    defaultSpeechProvider,
                    providers: {
                        ...existingProviders,
                        ...(deepgram ? { deepgram: {
                            ...(isPlainObject(existingProviders.deepgram) ? existingProviders.deepgram : {}),
                            ...deepgram,
                        } } : {}),
                        elevenlabs: {
                            ...existingEl,
                            baseUrl: elBaseUrl || ELEVENLABS_DEFAULT_BASE_URL,
                            apiKey: elApiKey,
                            model: elModel,
                            outputFormat: elOutputFormat,
                            enableLogging: elEnableLogging,
                        },
                        stepaudio: {
                            ...existingSa,
                            baseUrl: saBaseUrl || STEPAUDIO_DEFAULT_BASE_URL,
                            apiKey: saApiKey,
                            model: saModel,
                            responseFormat: saResponseFormat,
                            sampleRate: saSampleRate,
                            textNormalization: saTextNormalization,
                        },
                        stepmusic: {
                            ...existingSm,
                            baseUrl: smBaseUrl || STEPMUSIC_DEFAULT_BASE_URL,
                            apiKey: smApiKey,
                            model: smModel,
                            responseFormat: smResponseFormat,
                        },
                        fishaudio: {
                            ...existingFa,
                            baseUrl: faBaseUrl || FISHAUDIO_DEFAULT_BASE_URL,
                            apiKey: faApiKey,
                            model: faModel,
                            defaultVoice: faDefaultVoice,
                            format: faFormat,
                            mp3Bitrate: faMp3Bitrate,
                            normalize: faNormalize,
                        },
                    },
                };
            });
            return reply(c, buildAudioGenSettingsPayload(configApi, true));
        } catch {
            log.error("[audio-gen] Settings persistence failed");
            return fail(c, "保存失败：写入扩展配置时发生意外错误，详见服务端日志", 500);
        }
    });

    return app;
}
