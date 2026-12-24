/**
 * audio-gen 设置 REST 路由测试（GET / PUT /settings）：
 * - GET：四渠道默认值、三个默认提供商候选（声效不含 stepmusic/fishaudio）、未配置标注、
 *   密钥掩码不回显明文、存量裸流/废弃/非法值标记、大小写归一；
 * - PUT：默认提供商严格分族校验、掩码保持已存密钥、空 Base URL 回默认、
 *   部分提交缺 defaultSpeechProvider / fishaudio 直接 400 拒绝、合并写保留未知切片与字段、
 *   非法枚举/URL/码率/采样率全部 400 拒绝、磁盘异常转 500。
 */
import { Hono } from "hono";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { SECRET_FIELD_MASK } from "@/shared/model-selection.js";
import {
    createAudioGenSettingsRoutes,
    type AudioGenSettingsPayload,
} from "@/extensions/audio-gen/settings-routes.js";

const state = { config: {} as Record<string, any> };
const updateSpy = vi.fn();
const logError = vi.fn();

const app = new Hono();
app.route(
    "/",
    createAudioGenSettingsRoutes({
        host: { authPrincipal: (req: Request) => req.headers.get("x-device") ? {kind:"device"} : req.headers.get("x-deny") ? undefined : {kind:"owner"} } as never,
        config: {
            get: <T>() => state.config as T,
            update: (updater: (cur: any) => any) => {
                updateSpy("audio-gen", updater);
                state.config = updater(state.config);
                return state.config;
            },
        } as never,
        log: { error: logError, warn: vi.fn(), info: vi.fn(), debug: vi.fn() } as never,
    }),
);

async function getSettings(): Promise<{ status: number; body: { ok: true; payload: AudioGenSettingsPayload } }> {
    const res = await app.request("/settings");
    return { status: res.status, body: await res.json() };
}

async function putSettings(body: unknown): Promise<{ status: number; body: any }> {
    const res = await app.request("/settings", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
    });
    return { status: res.status, body: await res.json() };
}

const BASE_PUT_BODY = {
    defaultProvider: "",
    defaultMusicProvider: "",
    defaultSpeechProvider: "",
    providers: {
        elevenlabs: {
            baseUrl: "",
            apiKey: "",
            model: "eleven_text_to_sound_v3",
            outputFormat: "mp3_44100_128",
            enableLogging: true,
        },
        stepaudio: {
            baseUrl: "",
            apiKey: "",
            model: "stepaudio-3-gen-preview",
            responseFormat: "mp3",
            sampleRate: "24000",
            textNormalization: "standard",
        },
        stepmusic: {
            baseUrl: "",
            apiKey: "",
            model: "stepaudio-3-music-preview",
            responseFormat: "mp3",
        },
        fishaudio: {
            baseUrl: "",
            apiKey: "",
            model: "s3-pro-free",
            defaultVoice: "",
            format: "mp3",
            mp3Bitrate: "128",
            normalize: true,
        },
    },
};

describe("audio-gen settings routes", () => {
    beforeEach(() => {
        updateSpy.mockReset();
        logError.mockReset();
        state.config = {};
    });

    it("GET：空配置返回全部默认值与分族提供商清单", async () => {
        const { status, body } = await getSettings();
        expect(status).toBe(200);
        expect(body.ok).toBe(true);
        expect(body.payload).toMatchObject({
            defaultProvider: "",
            defaultMusicProvider: "",
            defaultSpeechProvider: "",
            invalidDefaults: {
                defaultProvider: false,
                defaultMusicProvider: false,
                defaultSpeechProvider: false,
            },
            soundProviders: [
                { id: "elevenlabs", label: "ElevenLabs", configured: false },
                { id: "stepaudio", label: "StepAudio", configured: false },
            ],
            musicProviders: [
                { id: "stepmusic", label: "StepMusic", configured: false },
            ],
            speechProviders: [
                { id: "fishaudio", label: "Fish Audio", configured: false },
                { id: "deepgram", label: "Deepgram Flux", configured: false },
            ],
            providers: {
                elevenlabs: {
                    baseUrl: "https://api.elevenlabs.io",
                    apiKey: "",
                    model: "eleven_text_to_sound_v3",
                    outputFormat: "wav_44100",
                    enableLogging: true,
                },
                stepaudio: {
                    baseUrl: "https://api.stepfun.com",
                    apiKey: "",
                    model: "stepaudio-3-gen-preview",
                    responseFormat: "wav",
                    sampleRate: "24000",
                    textNormalization: "standard",
                },
                stepmusic: {
                    baseUrl: "https://api.stepfun.com",
                    apiKey: "",
                    model: "stepaudio-3-music-preview",
                    responseFormat: "wav",
                },
                fishaudio: {
                    baseUrl: "https://api.fish.audio",
                    apiKey: "",
                    model: "s3-pro-free",
                    defaultVoice: "",
                    format: "mp3",
                    mp3Bitrate: "128",
                    normalize: true,
                },
            },
        });
        expect(body.payload.options.elFormats).toHaveLength(19);
        expect(body.payload.options.elFormats.some((o) => /pcm|ulaw|alaw/.test(o.value))).toBe(false);
        expect(body.payload.options.faModels).toHaveLength(7);
        expect(body.payload.options.faModels[0]).toMatchObject({ value: "s3-pro-free", tier: "free" });
        expect(body.payload.options.faModels[1]).toMatchObject({ value: "s3-pro", tier: "paid" });
    });

    it("GET：存量裸流/废弃模型/非法值原样保留并标记", async () => {
        state.config = {
            defaultProvider: "stepmusic",
            defaultMusicProvider: "elevenlabs",
            defaultSpeechProvider: "elevenlabs",
            providers: {
                elevenlabs: { apiKey: "el-k", model: "eleven_text_to_sound_v2", outputFormat: "pcm_44100" },
                fishaudio: { apiKey: "fa-k", model: "s3_pro_free", format: "pcm" },
            },
        };
        const { body } = await getSettings();
        const p = body.payload;
        expect(p.invalidDefaults).toEqual({
            defaultProvider: true,
            defaultMusicProvider: true,
            defaultSpeechProvider: true,
        });
        expect(p.options.elModels.at(-1)).toMatchObject({ value: "eleven_text_to_sound_v2", deprecated: true, invalid: true });
        expect(p.options.elFormats.at(-1)).toMatchObject({ value: "pcm_44100", rawStream: true, invalid: true });
        expect(p.options.faModels.at(-1)).toMatchObject({ value: "s3_pro_free", invalid: true });
        expect(p.options.faFormats.at(-1)).toMatchObject({ value: "pcm", invalid: true });
    });

    it("GET：已配置密钥掩码回显并大小写归一", async () => {
        state.config = {
            defaultProvider: "stepaudio",
            defaultSpeechProvider: "fishaudio",
            providers: {
                elevenlabs: { apiKey: "sk-el-real", outputFormat: "WAV_44100", enableLogging: false },
                stepaudio: { apiKey: "sk-sa-real", sampleRate: 48000, textNormalization: "enhanced" },
                stepmusic: { apiKey: "sk-sm-real", responseFormat: "flac" },
                fishaudio: { apiKey: "sk-fa-real", format: "OPUS", mp3Bitrate: 192, normalize: false },
            },
        };
        const { body } = await getSettings();
        expect(JSON.stringify(body)).not.toContain("sk-el-real");
        expect(JSON.stringify(body)).not.toContain("sk-fa-real");
        expect(body.payload.providers.elevenlabs).toMatchObject({
            apiKey: SECRET_FIELD_MASK,
            outputFormat: "wav_44100",
            enableLogging: false,
        });
        expect(body.payload.providers.fishaudio).toMatchObject({
            apiKey: SECRET_FIELD_MASK,
            format: "opus",
            mp3Bitrate: "192",
            normalize: false,
        });
        expect(body.payload.soundProviders.every((p) => p.configured)).toBe(true);
        expect(body.payload.musicProviders.every((p) => p.configured)).toBe(true);
        expect(body.payload.speechProviders.map(p => [p.id,p.configured])).toEqual([["fishaudio",true],["deepgram",false]]);
    });

    it("PUT：合法输入合并写入（掩码保旧密钥、未知 provider 切片与未知字段保留）", async () => {
        state.config = {
            defaultProvider: "stepaudio",
            providers: {
                elevenlabs: { apiKey: "sk-el-old", extraField: "keep-me" },
                fishaudio: { apiKey: "sk-fa-old", customFlag: 42 },
                future: { apiKey: "sk-future" },
            },
        };

        const { status, body } = await putSettings({
            defaultProvider: "elevenlabs",
            defaultMusicProvider: "stepmusic",
            defaultSpeechProvider: "fishaudio",
            providers: {
                elevenlabs: {
                    baseUrl: "",
                    apiKey: SECRET_FIELD_MASK,
                    model: "eleven_text_to_sound_v3",
                    outputFormat: "mp3_44100_192",
                    enableLogging: false,
                },
                stepaudio: {
                    baseUrl: "https://relay.example.com",
                    apiKey: "sk-sa-new",
                    model: "stepaudio-3-gen-preview",
                    responseFormat: "flac",
                    sampleRate: "48000",
                    textNormalization: "enhanced",
                },
                stepmusic: {
                    baseUrl: "",
                    apiKey: "sk-sm-new",
                    model: "stepaudio-3-music-preview",
                    responseFormat: "wav",
                },
                fishaudio: {
                    baseUrl: "",
                    apiKey: SECRET_FIELD_MASK,
                    model: "s3-pro",
                    defaultVoice: "  ref-voice-abc  ",
                    format: "wav",
                    mp3Bitrate: "192",
                    normalize: false,
                },
            },
        });
        expect(status).toBe(200);
        expect(body.ok).toBe(true);
        expect(state.config).toEqual({
            defaultProvider: "elevenlabs",
            defaultMusicProvider: "stepmusic",
            defaultSpeechProvider: "fishaudio",
            providers: {
                elevenlabs: {
                    apiKey: "sk-el-old",
                    extraField: "keep-me",
                    baseUrl: "https://api.elevenlabs.io",
                    model: "eleven_text_to_sound_v3",
                    outputFormat: "mp3_44100_192",
                    enableLogging: false,
                },
                stepaudio: {
                    baseUrl: "https://relay.example.com",
                    apiKey: "sk-sa-new",
                    model: "stepaudio-3-gen-preview",
                    responseFormat: "flac",
                    sampleRate: 48000,
                    textNormalization: "enhanced",
                },
                stepmusic: {
                    baseUrl: "https://api.stepfun.com",
                    apiKey: "sk-sm-new",
                    model: "stepaudio-3-music-preview",
                    responseFormat: "wav",
                },
                fishaudio: {
                    apiKey: "sk-fa-old",
                    customFlag: 42,
                    baseUrl: "https://api.fish.audio",
                    model: "s3-pro",
                    defaultVoice: "ref-voice-abc",
                    format: "wav",
                    mp3Bitrate: 192,
                    normalize: false,
                },
                future: { apiKey: "sk-future" },
            },
        });
    });

    it("PUT：缺 defaultSpeechProvider 与 providers.fishaudio 时返回 400 拒绝且不落盘", async () => {
        state.config = {
            defaultSpeechProvider: "fishaudio",
            providers: {
                fishaudio: {
                    baseUrl: "https://relay.fish.test",
                    apiKey: "sk-fa-keep",
                    model: "s3-pro",
                    defaultVoice: "ref-keep",
                    format: "opus",
                    mp3Bitrate: 192,
                    normalize: false,
                    extraKey: "stay",
                },
            },
        };
        const missingDefaultSpeech = {
            defaultProvider: "",
            defaultMusicProvider: "",
            providers: BASE_PUT_BODY.providers,
        };
        expect((await putSettings(missingDefaultSpeech)).status).toBe(400);

        const missingFishaudio = {
            defaultProvider: "",
            defaultMusicProvider: "",
            defaultSpeechProvider: "",
            providers: {
                elevenlabs: BASE_PUT_BODY.providers.elevenlabs,
                stepaudio: BASE_PUT_BODY.providers.stepaudio,
                stepmusic: BASE_PUT_BODY.providers.stepmusic,
            },
        };
        expect((await putSettings(missingFishaudio)).status).toBe(400);
        expect(updateSpy).not.toHaveBeenCalled();
    });

    it("PUT：非法输入逐项 400 拒绝且不落盘", async () => {
        const make = (patch: Partial<typeof BASE_PUT_BODY>, pPatch: Record<string, any> = {}) => ({
            ...BASE_PUT_BODY,
            ...patch,
            providers: {
                ...BASE_PUT_BODY.providers,
                ...pPatch,
            },
        });

        const cases = [
            make({ defaultProvider: "stepmusic" }),
            make({ defaultProvider: "fishaudio" }),
            make({ defaultProvider: "nope" }),
            make({ defaultMusicProvider: "elevenlabs" }),
            make({ defaultMusicProvider: 123 as any }),
            make({ defaultSpeechProvider: "elevenlabs" }),
            make({ defaultSpeechProvider: 123 as any }),
            make({}, { elevenlabs: { ...BASE_PUT_BODY.providers.elevenlabs, baseUrl: "ftp://x" } }),
            make({}, { elevenlabs: { ...BASE_PUT_BODY.providers.elevenlabs, model: "gpt-4o-audio" } }),
            make({}, { elevenlabs: { ...BASE_PUT_BODY.providers.elevenlabs, outputFormat: "ogg_44100" } }),
            make({}, { stepaudio: { ...BASE_PUT_BODY.providers.stepaudio, baseUrl: "not-a-url" } }),
            make({}, { stepaudio: { ...BASE_PUT_BODY.providers.stepaudio, responseFormat: "pcm" } }),
            make({}, { stepaudio: { ...BASE_PUT_BODY.providers.stepaudio, sampleRate: "1234" } }),
            make({}, { stepaudio: { ...BASE_PUT_BODY.providers.stepaudio, textNormalization: "fast" } }),
            make({}, { stepmusic: { ...BASE_PUT_BODY.providers.stepmusic, model: "made-up" } }),
            make({}, { stepmusic: { ...BASE_PUT_BODY.providers.stepmusic, responseFormat: "pcm" } }),
            make({}, { fishaudio: { ...BASE_PUT_BODY.providers.fishaudio, baseUrl: "ftp://fish" } }),
            make({}, { fishaudio: { ...BASE_PUT_BODY.providers.fishaudio, model: "s3_pro_free" } }),
            make({}, { fishaudio: { ...BASE_PUT_BODY.providers.fishaudio, format: "flac" } }),
            make({}, { fishaudio: { ...BASE_PUT_BODY.providers.fishaudio, mp3Bitrate: "320" } }),
            make({}, { fishaudio: { ...BASE_PUT_BODY.providers.fishaudio, mp3Bitrate: "128kbps" } }),
        ];

        for (const payload of cases) {
            expect((await putSettings(payload)).status).toBe(400);
        }
        expect(updateSpy).not.toHaveBeenCalled();
    });

    it("PUT：写入抛错返回 500", async () => {
        updateSpy.mockImplementationOnce(() => {
            throw new Error("disk full");
        });
        const { status, body } = await putSettings(BASE_PUT_BODY);
        expect(status).toBe(500);
        expect(body.error).toContain("保存失败");
        expect(logError).toHaveBeenCalledTimes(1);
    });
});


describe("Deepgram independent settings", () => {
    it("masks and preserves separate keys, validates bad fields without replacing config", async () => {
        state.config = { providers: { deepgram: { apiKey: "synthetic-dg-secret", endpoint: "api.eu.deepgram.com", defaultVoice: "flux-haoran-zh", custom: 9 } } };
        const legacy = await putSettings(BASE_PUT_BODY);
        expect(legacy.status).toBe(200);
        expect(state.config.providers.deepgram.apiKey).toBe("synthetic-dg-secret");
        expect(JSON.stringify(legacy.body)).not.toContain("synthetic-dg-secret");
        const draft = { ...BASE_PUT_BODY, defaultSpeechProvider: "deepgram", providers: {
            ...BASE_PUT_BODY.providers, fishaudio: {...BASE_PUT_BODY.providers.fishaudio, apiKey:"synthetic-fish"},
            deepgram: { endpoint:"api.au.deepgram.com", defaultVoice:"flux-wenjing-zh", apiKey:SECRET_FIELD_MASK },
        }};
        expect((await putSettings(draft)).status).toBe(200);
        expect(state.config.providers.deepgram).toMatchObject({apiKey:"synthetic-dg-secret", endpoint:"api.au.deepgram.com", defaultVoice:"flux-wenjing-zh", custom:9});
        expect(state.config.providers.fishaudio.apiKey).toBe("synthetic-fish");
        const before = structuredClone(state.config);
        for (const patch of [{endpoint:"attacker.invalid"}, {defaultVoice:"wrong"}, {apiKey:"bad key"}]) {
            expect((await putSettings({...draft,providers:{...draft.providers,deepgram:{...draft.providers.deepgram,...patch}}})).status).toBe(400);
            expect(state.config).toEqual(before);
        }
        const cleared=await putSettings({...draft,providers:{...draft.providers,deepgram:{...draft.providers.deepgram,apiKey:""}}});
        expect(cleared.status).toBe(200);
        expect(cleared.body.payload.providers.deepgram.apiKey).toBe("");
    });
});


it("only owner can write audio credentials, a device sees masked values only", async () => {
    state.config={providers:{deepgram:{apiKey:"synthetic-private"}}};
    const read=await app.request("/settings",{headers:{"x-device":"1"}});
    expect(read.status).toBe(200);
    const data=await read.json();
    expect(data.payload.canEdit).toBe(false);
    expect(JSON.stringify(data)).not.toContain("synthetic-private");
    const write=await app.request("/settings",{method:"PUT",headers:{"x-device":"1","content-type":"application/json"},body:JSON.stringify(BASE_PUT_BODY)});
    expect(write.status).toBe(403);expect(state.config.providers.deepgram.apiKey).toBe("synthetic-private");
    expect((await app.request("/settings",{headers:{"x-deny":"1"}})).status).toBe(401);
});
