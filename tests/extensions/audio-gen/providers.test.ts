/**
 * audio-gen provider 适配层测试：ElevenLabs / StepAudio 的请求组装（URL / 认证头 /
 * 请求体）与响应解析（字节直出 / JSON 中转 URL / 错误形态），StepMusic 的提交/
 * 查询纯函数（请求体形态 / 互斥预校验 / 三态解析 / 容量守卫 / 错误透传），以及
 * 共享 response 工具（格式映射 / URL 提取 / 大小与魔数校验）。
 */

import { mkdir, mkdtemp, rm, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const fsPromisesSpies = vi.hoisted(() => ({
    readFile: vi.fn(),
    stat: vi.fn(),
}));

vi.mock("node:fs/promises", async (importOriginal) => {
    const actual = await importOriginal<typeof import("node:fs/promises")>();
    return {
        ...actual,
        readFile: (...args: Parameters<typeof actual.readFile>) => {
            fsPromisesSpies.readFile(...args);
            return actual.readFile(...args);
        },
        stat: (...args: Parameters<typeof actual.stat>) => {
            fsPromisesSpies.stat(...args);
            return actual.stat(...args);
        },
    };
});

import { elevenlabsProvider } from "@/extensions/audio-gen/providers/elevenlabs.js";
import { fishaudioProvider, resolveFishAudioSettings } from "@/extensions/audio-gen/providers/fishaudio.js";
import { stepaudioProvider } from "@/extensions/audio-gen/providers/stepaudio.js";
import {
    MUSIC_MAX_BYTES,
    MUSIC_QUERY_JSON_MAX_BYTES,
    queryMusicTask,
    submitMusicTask,
} from "@/extensions/audio-gen/providers/stepmusic.js";
import {
    AUDIO_MAX_BYTES,
    extractAudioUrlFromJson,
    joinUrl,
    readBodyCapped,
    readSoundResponse,
    soundFormatMeta,
} from "@/extensions/audio-gen/providers/response.js";
import type { SoundProviderSettings } from "@/extensions/audio-gen/providers/types.js";

const fetchMock = vi.fn<(input: string | URL | Request, init?: RequestInit) => Promise<Response>>();

beforeEach(() => {
    vi.stubGlobal("fetch", fetchMock);
    fetchMock.mockReset();
});

afterEach(() => {
    vi.unstubAllGlobals();
});

/** 最小合法 mp3 字节（ID3 头 + 填充），过容器魔数校验 */
function mp3Bytes(): Uint8Array {
    const buf = Buffer.alloc(64, 1);
    buf.write("ID3", 0, "ascii");
    return new Uint8Array(buf);
}

/** 最小合法 wav 字节（RIFF/WAVE 头） */
function wavBytes(): Uint8Array {
    const buf = Buffer.alloc(44, 0);
    buf.write("RIFF", 0, "ascii");
    buf.write("WAVE", 8, "ascii");
    return new Uint8Array(buf);
}

/** 最小合法 ogg/opus 字节（OggS 头） */
function opusBytes(): Uint8Array {
    const buf = Buffer.alloc(32, 0);
    buf.write("OggS", 0, "ascii");
    return new Uint8Array(buf);
}

function audioResponse(bytes: Uint8Array, mimeType: string): Response {
    return new Response(bytes, { status: 200, headers: { "content-type": mimeType } });
}

function jsonResponse(body: unknown, status = 200): Response {
    return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

/** 取 fetch 调用参数（单断言场景） */
function lastCall(): { url: string; init: RequestInit & { headers: Record<string, string> } } {
    const [url, init] = fetchMock.mock.calls[fetchMock.mock.calls.length - 1];
    return { url: String(url), init: init as never };
}

describe("ElevenLabs provider", () => {
    it("组装官方请求：端点 + output_format 查询参数 + xi-api-key 头，可选参数缺省不携带", async () => {
        fetchMock.mockResolvedValueOnce(audioResponse(wavBytes(), "audio/wav"));

        const result = await elevenlabsProvider.generate({ prompt: "thunder rumble" }, { apiKey: "sk-el" });

        const { url, init } = lastCall();
        expect(url).toBe("https://api.elevenlabs.io/v1/sound-generation?output_format=wav_44100");
        expect(init.method).toBe("POST");
        expect(init.headers["xi-api-key"]).toBe("sk-el");
        expect(JSON.parse(init.body as string)).toEqual({
            text: "thunder rumble",
            model_id: "eleven_text_to_sound_v3",
        });

        expect(result.ext).toBe("wav");
        expect(result.mimeType).toBe("audio/wav");
        expect(Buffer.compare(Buffer.from(result.data), Buffer.from(wavBytes()))).toBe(0);
    });

    it("自定义 baseUrl 去尾斜杠，wav 输出格式映射为 wav 容器", async () => {
        fetchMock.mockResolvedValueOnce(audioResponse(wavBytes(), "audio/wav"));

        const settings: SoundProviderSettings = {
            apiKey: "sk-el",
            baseUrl: "http://localhost:9999/",
            outputFormat: "wav_44100",
        };
        const result = await elevenlabsProvider.generate({ prompt: "rain" }, settings);

        expect(lastCall().url).toBe("http://localhost:9999/v1/sound-generation?output_format=wav_44100");
        expect(result.ext).toBe("wav");
        expect(result.mimeType).toBe("audio/wav");
    });

    it("ElevenLabs 专属可选参数透传请求体（snake_case）", async () => {
        fetchMock.mockResolvedValueOnce(audioResponse(wavBytes(), "audio/wav"));

        await elevenlabsProvider.generate(
            { prompt: "ocean waves", durationSeconds: 5, promptInfluence: 0.5, loop: true },
            { apiKey: "sk-el" },
        );

        expect(JSON.parse(lastCall().init.body as string)).toEqual({
            text: "ocean waves",
            model_id: "eleven_text_to_sound_v3",
            duration_seconds: 5,
            prompt_influence: 0.5,
            loop: true,
        });
    });

    it("enable_logging=false 时查询参数携带", async () => {
        fetchMock.mockResolvedValueOnce(audioResponse(wavBytes(), "audio/wav"));

        await elevenlabsProvider.generate(
            { prompt: "retro sfx" },
            { apiKey: "sk-el", enableLogging: false },
        );

        const { url, init } = lastCall();
        expect(url).toBe(
            "https://api.elevenlabs.io/v1/sound-generation?output_format=wav_44100&enable_logging=false",
        );
        expect(JSON.parse(init.body as string)).toEqual({
            text: "retro sfx",
            model_id: "eleven_text_to_sound_v3",
        });
    });

    it("废弃 v2 或非支持模型在校验期显式报错，不静默改写为 v3", async () => {
        await expect(
            elevenlabsProvider.generate(
                { prompt: "retro sfx" },
                { apiKey: "sk-el", model: "eleven_text_to_sound_v2" },
            ),
        ).rejects.toThrow(/ElevenLabs 模型无效：eleven_text_to_sound_v2.*eleven_text_to_sound_v3/);
        await expect(
            elevenlabsProvider.generate(
                { prompt: "retro sfx" },
                { apiKey: "sk-el", model: "unknown_model" },
            ),
        ).rejects.toThrow(/ElevenLabs 模型无效：unknown_model/);
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it("输出格式不在官方枚举（如 ogg_44100）生成期报错；枚举内裸流（pcm_44100）引导改容器格式", async () => {
        await expect(elevenlabsProvider.generate({ prompt: "x" }, { apiKey: "sk-el", outputFormat: "ogg_44100" }))
            .rejects.toThrow(/官方枚举值/);
        await expect(elevenlabsProvider.generate({ prompt: "x" }, { apiKey: "sk-el", outputFormat: "pcm_44100" }))
            .rejects.toThrow(/裸流/);
    });

    it("prompt 为空且无 scripts（StepAudio 专属通道）时报错引导", async () => {
        await expect(elevenlabsProvider.generate({ prompt: "" }, { apiKey: "sk-el" })).rejects.toThrow(/scripts/);
    });

    it("未配置密钥：isConfigured 为 false 且 generate 抛错", async () => {
        expect(elevenlabsProvider.isConfigured(undefined)).toBe(false);
        expect(elevenlabsProvider.isConfigured({ apiKey: "  " })).toBe(false);
        expect(elevenlabsProvider.isConfigured({ apiKey: " sk " })).toBe(true);

        await expect(elevenlabsProvider.generate({ prompt: "x" }, undefined)).rejects.toThrow(/未配置 API 密钥/);
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it("HTTP 错误响应抛出状态码与正文摘录", async () => {
        fetchMock.mockResolvedValueOnce(new Response("quota_exceeded", { status: 429 }));

        await expect(elevenlabsProvider.generate({ prompt: "x" }, { apiKey: "sk-el" })).rejects.toThrow(
            /ElevenLabs 生成失败 \(HTTP 429\).*quota_exceeded/,
        );
    });

    it("裸流输出格式（pcm/ulaw）在生成期拒绝并引导改用容器格式", async () => {
        await expect(
            elevenlabsProvider.generate({ prompt: "x" }, { apiKey: "sk-el", outputFormat: "pcm_16000" }),
        ).rejects.toThrow(/输出格式无效.*mp3_44100_128/);
        expect(fetchMock).not.toHaveBeenCalled();
    });
});

describe("StepAudio provider", () => {
    it("组装官方请求：端点 + Bearer 头 + model/task/scripts 请求体", async () => {
        fetchMock.mockResolvedValueOnce(audioResponse(wavBytes(), "audio/wav"));

        const result = await stepaudioProvider.generate(
            { prompt: "（平静）你好", instruction: "安静的房间", speed: 1.2, volume: 0.8 },
            { apiKey: "sk-sf" },
        );

        const { url, init } = lastCall();
        expect(url).toBe("https://api.stepfun.com/v1/audio/generate");
        expect(init.headers["Authorization"]).toBe("Bearer sk-sf");
        expect(JSON.parse(init.body as string)).toEqual({
            model: "stepaudio-3-gen-preview",
            task: "text_to_audio",
            scripts: [{ text: "（平静）你好" }],
            response_format: "wav",
            instruction: "安静的房间",
            speed: 1.2,
            volume: 0.8,
        });

        expect(result.ext).toBe("wav");
        expect(result.mimeType).toBe("audio/wav");
    });

    it("instruction/speed/volume 缺省不携带；响应格式映射容器", async () => {
        fetchMock.mockResolvedValueOnce(audioResponse(wavBytes(), "audio/wav"));

        const result = await stepaudioProvider.generate(
            { prompt: "（兴奋）太好了" },
            { apiKey: "sk-sf", responseFormat: "wav" },
        );

        expect(JSON.parse(lastCall().init.body as string)).toEqual({
            model: "stepaudio-3-gen-preview",
            task: "text_to_audio",
            scripts: [{ text: "（兴奋）太好了" }],
            response_format: "wav",
        });
        expect(result.ext).toBe("wav");
    });

    it("JSON 中转形态：响应内音频 URL 再下载一次", async () => {
        fetchMock
            .mockResolvedValueOnce(jsonResponse({ url: "https://cdn.example.com/a.wav" }))
            .mockResolvedValueOnce(audioResponse(wavBytes(), "audio/wav"));

        const result = await stepaudioProvider.generate({ prompt: "x" }, { apiKey: "sk-sf" });

        expect(fetchMock).toHaveBeenCalledTimes(2);
        expect(String(fetchMock.mock.calls[1][0])).toBe("https://cdn.example.com/a.wav");
        expect(result.ext).toBe("wav");
        expect(result.data.length).toBe(44);
    });

    it("JSON 响应找不到音频地址时抛错（含正文摘录）", async () => {
        fetchMock.mockResolvedValueOnce(jsonResponse({ error: "bad request" }));

        await expect(stepaudioProvider.generate({ prompt: "x" }, { apiKey: "sk-sf" })).rejects.toThrow(
            /未找到音频地址.*bad request/,
        );
    });

    it("未配置密钥：isConfigured 为 false 且 generate 抛错", async () => {
        expect(stepaudioProvider.isConfigured(undefined)).toBe(false);

        await expect(stepaudioProvider.generate({ prompt: "x" }, undefined)).rejects.toThrow(/未配置 API 密钥/);
        expect(fetchMock).not.toHaveBeenCalled();
    });
});

describe("response 共享工具", () => {
    it("soundFormatMeta：裸容器名与 codec_采样率[_比特率] 前缀均可识别；裸流拒绝", () => {
        expect(soundFormatMeta("mp3")).toEqual({ ext: "mp3", mimeType: "audio/mpeg" });
        expect(soundFormatMeta("mp3_44100_128")).toEqual({ ext: "mp3", mimeType: "audio/mpeg" });
        expect(soundFormatMeta("WAV_44100")).toEqual({ ext: "wav", mimeType: "audio/wav" });
        expect(soundFormatMeta("pcm_16000")).toBeUndefined();
        expect(soundFormatMeta("ulaw_8000")).toBeUndefined();
        expect(soundFormatMeta("")).toBeUndefined();
    });

    it("extractAudioUrlFromJson：常用键与 data/output 嵌套容器递归提取；非 http 字符串忽略", () => {
        expect(extractAudioUrlFromJson({ url: "https://a/x.mp3" })).toBe("https://a/x.mp3");
        expect(extractAudioUrlFromJson({ audioUrl: "https://a/x.mp3" })).toBe("https://a/x.mp3");
        expect(extractAudioUrlFromJson({ data: { output: { file_url: "https://a/x.mp3" } } })).toBe("https://a/x.mp3");
        // return_url：StepAudio 开关式响应键名（中转站兼容）
        expect(extractAudioUrlFromJson({ return_url: "https://a/x.mp3" })).toBe("https://a/x.mp3");
        expect(extractAudioUrlFromJson({ returnUrl: "https://a/x.mp3" })).toBe("https://a/x.mp3");
        expect(extractAudioUrlFromJson({ url: "ftp://a/x.mp3" })).toBeUndefined();
        expect(extractAudioUrlFromJson({ url: 123 })).toBeUndefined();
        expect(extractAudioUrlFromJson({ foo: "bar" })).toBeUndefined();
        expect(extractAudioUrlFromJson(null)).toBeUndefined();
    });

    it("content-length 超上限直接拒绝（不读 body，且 cancel 上游流释放连接）", async () => {
        const cancelMock = vi.fn(async () => undefined);
        const fake = {
            ok: true,
            body: { cancel: cancelMock },
            headers: new Headers({
                "content-type": "audio/mpeg",
                "content-length": String(AUDIO_MAX_BYTES + 1),
            }),
        } as unknown as Response;

        await expect(
            readSoundResponse(fake, { ext: "mp3", mimeType: "audio/mpeg", provider: "Test" }),
        ).rejects.toThrow(/过大/);
        expect(cancelMock).toHaveBeenCalledTimes(1);
    });

    it("readBodyCapped 正常读取与超限/异常读取均释放 reader 锁", async () => {
        const okStream = new ReadableStream<Uint8Array>({
            start(controller) {
                controller.enqueue(new Uint8Array([1, 2, 3]));
                controller.close();
            },
        });
        const okBuf = await readBodyCapped(new Response(okStream), 10, "Test");
        expect(okBuf.length).toBe(3);
        expect(okStream.locked).toBe(false);

        const overStream = new ReadableStream<Uint8Array>({
            start(controller) {
                controller.enqueue(new Uint8Array(16));
                controller.close();
            },
        });
        await expect(readBodyCapped(new Response(overStream), 8, "Test")).rejects.toThrow(/过大/);
        expect(overStream.locked).toBe(false);
    });

    it("实际字节超上限拒绝", async () => {
        const big = new Uint8Array(AUDIO_MAX_BYTES + 1);
        big.set([0x49, 0x44, 0x33]);

        await expect(
            readSoundResponse(audioResponse(big, "audio/mpeg"), { ext: "mp3", mimeType: "audio/mpeg", provider: "Test" }),
        ).rejects.toThrow(/过大/);
    });

    it("魔数不匹配（200 + JSON 错误页伪装音频）拒绝", async () => {
        const response = new Response(JSON.stringify({ error: "oops" }), {
            status: 200,
            headers: { "content-type": "audio/mpeg" },
        });

        await expect(
            readSoundResponse(response, { ext: "mp3", mimeType: "audio/mpeg", provider: "Test" }),
        ).rejects.toThrow(/不是有效的 mp3 音频/);
    });

    it("空音频拒绝；非 2xx 抛 HTTP 状态；JSON 中转只允许一层跳转", async () => {
        await expect(
            readSoundResponse(new Response(new Uint8Array(0), { headers: { "content-type": "audio/mpeg" } }), {
                ext: "mp3",
                mimeType: "audio/mpeg",
                provider: "Test",
            }),
        ).rejects.toThrow(/空音频/);

        await expect(
            readSoundResponse(new Response("nope", { status: 403 }), { ext: "mp3", mimeType: "audio/mpeg", provider: "Test" }),
        ).rejects.toThrow(/HTTP 403/);

        fetchMock
            .mockResolvedValueOnce(jsonResponse({ url: "https://cdn/a.json" }))
            .mockResolvedValueOnce(jsonResponse({ url: "https://cdn/b.json" }));
        await expect(
            readSoundResponse(jsonResponse({ url: "https://cdn/a.json" }), {
                ext: "mp3",
                mimeType: "audio/mpeg",
                provider: "Test",
            }),
        ).rejects.toThrow(/嵌套的 JSON 音频地址/);
    });

    it("joinUrl 容忍尾部斜杠", () => {
        expect(joinUrl("https://a.io/", "/v1/x")).toBe("https://a.io/v1/x");
        expect(joinUrl("https://a.io", "/v1/x")).toBe("https://a.io/v1/x");
        expect(joinUrl("https://a.io///", "/v1/x")).toBe("https://a.io/v1/x");
    });

    it("全部上游 fetch 均携带单次超时 AbortSignal 并传导外部中止", async () => {
        const assertSignalPropagates = (callIndex: number, controller: AbortController) => {
            const init = fetchMock.mock.calls[callIndex][1];
            expect(init?.signal).toBeInstanceOf(AbortSignal);
            expect(init?.signal?.aborted).toBe(false);
            controller.abort();
            expect(init?.signal?.aborted).toBe(true);
        };

        const c1 = new AbortController();
        fetchMock.mockResolvedValueOnce(audioResponse(wavBytes(), "audio/wav"));
        await elevenlabsProvider.generate({ prompt: "boom" }, { apiKey: "sk-el" }, c1.signal);
        assertSignalPropagates(0, c1);

        const c2 = new AbortController();
        fetchMock
            .mockResolvedValueOnce(jsonResponse({ url: "https://cdn.example/a.wav" }))
            .mockResolvedValueOnce(audioResponse(wavBytes(), "audio/wav"));
        await stepaudioProvider.generate({ prompt: "hi" }, { apiKey: "sk-sa" }, c2.signal);
        const saGenSig = fetchMock.mock.calls[1][1]?.signal;
        const saDlSig = fetchMock.mock.calls[2][1]?.signal;
        expect(saGenSig).toBeInstanceOf(AbortSignal);
        expect(saDlSig).toBeInstanceOf(AbortSignal);
        expect(saGenSig?.aborted).toBe(false);
        expect(saDlSig?.aborted).toBe(false);
        c2.abort();
        expect(saGenSig?.aborted).toBe(true);
        expect(saDlSig?.aborted).toBe(true);

        const c3 = new AbortController();
        fetchMock.mockResolvedValueOnce(jsonResponse({ task_id: "t-sig" }));
        await submitMusicTask({ prompt: "jazz" }, { apiKey: "sk-sm" }, c3.signal);
        assertSignalPropagates(3, c3);

        const c4 = new AbortController();
        fetchMock.mockResolvedValueOnce(jsonResponse({ status: "RUNNING" }));
        await queryMusicTask({ apiKey: "sk-sm" }, "t-sig", c4.signal);
        assertSignalPropagates(4, c4);
    });
});

describe("StepMusic submit/query 纯函数", () => {
    it("submitMusicTask 组装官方请求体：task/model_id/caption/response_format + Bearer 头 + charset", async () => {
        fetchMock.mockResolvedValueOnce(jsonResponse({ task_id: "task-001" }));

        const result = await submitMusicTask(
            { prompt: "A soul and R&B song, female vocal, D minor" },
            { apiKey: "sk-sm" },
        );

        const { url, init } = lastCall();
        expect(url).toBe("https://api.stepfun.com/v1/audio/music/submit");
        expect(init.method).toBe("POST");
        expect(init.headers["Authorization"]).toBe("Bearer sk-sm");
        expect(init.headers["Content-Type"]).toBe("application/json; charset=utf-8");
        expect(JSON.parse(init.body as string)).toEqual({
            task: "text_to_music",
            model_id: "stepaudio-3-music-preview",
            caption: "A soul and R&B song, female vocal, D minor",
            response_format: "wav",
        });
        expect(result).toEqual({ taskId: "task-001" });
    });

    it("submitMusicTask：lyrics / instrumental 按需携带；responseFormat 配置透传", async () => {
        fetchMock.mockResolvedValueOnce(jsonResponse({ task_id: "task-002" }));

        await submitMusicTask(
            { prompt: "流行风格古筝曲", lyrics: "[Verse 1]\n青椒还沾着晨露" },
            { apiKey: "sk-sm", responseFormat: "wav" },
        );

        expect(JSON.parse(lastCall().init.body as string)).toEqual({
            task: "text_to_music",
            model_id: "stepaudio-3-music-preview",
            caption: "流行风格古筝曲",
            lyrics: "[Verse 1]\n青椒还沾着晨露",
            response_format: "wav",
        });

        // instrumental 单独携带（不带 lyrics）
        fetchMock.mockResolvedValueOnce(jsonResponse({ task_id: "task-003" }));
        await submitMusicTask({ prompt: "lo-fi BGM", instrumental: true }, { apiKey: "sk-sm" });
        expect(JSON.parse(lastCall().init.body as string)).toMatchObject({ instrumental: true });
    });

    it("submitMusicTask 本地预校验（中文错误）：密钥缺失 / scripts 拒绝 / prompt 空 / lyrics+instrumental 互斥 / 非法格式", async () => {
        await expect(submitMusicTask({ prompt: "x" }, undefined)).rejects.toThrow(/未配置 API 密钥/);
        await expect(
            submitMusicTask({ prompt: "x", scripts: [{ text: "台词" }] }, { apiKey: "sk-sm" }),
        ).rejects.toThrow(/不支持 scripts 结构化台词/);
        await expect(submitMusicTask({ prompt: "  " }, { apiKey: "sk-sm" })).rejects.toThrow(/风格描述/);
        await expect(
            submitMusicTask({ prompt: "x", lyrics: "词", instrumental: true }, { apiKey: "sk-sm" }),
        ).rejects.toThrow(/互斥/);
        await expect(
            submitMusicTask({ prompt: "x" }, { apiKey: "sk-sm", responseFormat: "pcm" }),
        ).rejects.toThrow(/响应格式无效/);
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it("submitMusicTask 非 2xx：error.type 中文标签 + 上游 message 透传", async () => {
        fetchMock.mockResolvedValueOnce(
            jsonResponse({ error: { message: "credit not enough", type: "insufficient_credit" } }, 402),
        );
        await expect(submitMusicTask({ prompt: "x" }, { apiKey: "sk-sm" })).rejects.toThrow(
            /任务提交失败 \(HTTP 402\)：insufficient_credit（Credit 余额不足）：credit not enough/,
        );
    });

    it("submitMusicTask 200 响应缺 task_id 抛错（含正文摘录）", async () => {
        fetchMock.mockResolvedValueOnce(jsonResponse({ foo: "bar" }));
        await expect(submitMusicTask({ prompt: "x" }, { apiKey: "sk-sm" })).rejects.toThrow(/缺少 task_id/);
    });

    it("queryMusicTask 三态：PENDING/RUNNING 进行中；SUCCESS 解 base64（字节与格式元信息）；FAILED 透传 stage/message", async () => {
        // PENDING / RUNNING
        fetchMock.mockResolvedValueOnce(jsonResponse({ status: "PENDING" }));
        expect(await queryMusicTask({ apiKey: "sk-sm" }, "t-1")).toEqual({ status: "PENDING" });
        fetchMock.mockResolvedValueOnce(jsonResponse({ status: "RUNNING", task: "text_to_music" }));
        expect(await queryMusicTask({ apiKey: "sk-sm" }, "t-1")).toEqual({ status: "RUNNING" });

        // SUCCESS：base64 解码为字节 + 配置格式映射 ext/mimeType
        const bytes = mp3Bytes();
        fetchMock.mockResolvedValueOnce(
            jsonResponse({ status: "SUCCESS", audio: Buffer.from(bytes).toString("base64") }),
        );
        const success = await queryMusicTask({ apiKey: "sk-sm", responseFormat: "mp3" }, "t-1");
        expect(success.status).toBe("SUCCESS");
        if (success.status !== "SUCCESS") throw new Error("unreachable");
        expect(Buffer.compare(success.data, Buffer.from(bytes))).toBe(0);
        expect(success.ext).toBe("mp3");
        expect(success.mimeType).toBe("audio/mpeg");

        // FAILED：stage + message 透传
        fetchMock.mockResolvedValueOnce(
            jsonResponse({ status: "FAILED", error: { stage: "censor", message: "blocked" } }),
        );
        const failed = await queryMusicTask({ apiKey: "sk-sm" }, "t-1");
        expect(failed).toEqual({ status: "FAILED", stage: "censor", message: "blocked" });

        // 请求体：task_id + 认证头
        const { url, init } = lastCall();
        expect(url).toBe("https://api.stepfun.com/v1/audio/music/query");
        expect(init.headers["Authorization"]).toBe("Bearer sk-sm");
        expect(JSON.parse(init.body as string)).toEqual({ task_id: "t-1" });
    });

    it("queryMusicTask 字节守卫：空音频 / 超 MUSIC_MAX_BYTES / SUCCESS 无 audio 字段", async () => {
        // 空串 audio = 未携带；纯空白 base64 解码为 0 字节 = 空音频
        fetchMock.mockResolvedValueOnce(jsonResponse({ status: "SUCCESS", audio: "" }));
        await expect(queryMusicTask({ apiKey: "sk-sm" }, "t-1")).rejects.toThrow(/未携带音频/);

        fetchMock.mockResolvedValueOnce(jsonResponse({ status: "SUCCESS", audio: "   " }));
        await expect(queryMusicTask({ apiKey: "sk-sm" }, "t-1")).rejects.toThrow(/空音频/);

        // 超限：base64 解码后超 64MB（用 65MB 缓冲）
        const big = Buffer.alloc(MUSIC_MAX_BYTES + 1, 1);
        fetchMock.mockResolvedValueOnce(jsonResponse({ status: "SUCCESS", audio: big.toString("base64") }));
        await expect(queryMusicTask({ apiKey: "sk-sm" }, "t-1")).rejects.toThrow(/音频过大/);
    });

    it("采样与改写控制参数透传 snake_case；未提供时不携带（官方默认生效）", async () => {
        fetchMock.mockResolvedValueOnce(jsonResponse({ task_id: "task-ctl-1" }));

        await submitMusicTask(
            {
                prompt: "中文武侠民谣，少年男声，E小调",
                lyrics: "[Verse 1]\n三更的客栈",
                temperature: 0.7,
                topP: 0.9,
                topK: 64,
                repetitionPenalty: 1.1,
                maxTokens: 20000,
                disableCaptionRewrite: true,
            },
            { apiKey: "sk-sm" },
        );

        expect(JSON.parse(lastCall().init.body as string)).toMatchObject({
            temperature: 0.7,
            top_p: 0.9,
            top_k: 64,
            repetition_penalty: 1.1,
            max_tokens: 20000,
            disable_caption_rewrite: true,
        });

        // lyricsRewrite 单独透传（与 disableCaptionRewrite 互斥，不能同请求传）
        fetchMock.mockResolvedValueOnce(jsonResponse({ task_id: "task-ctl-1b" }));
        await submitMusicTask(
            { prompt: "x", lyrics: "词", lyricsRewrite: true },
            { apiKey: "sk-sm" },
        );
        expect(JSON.parse(lastCall().init.body as string)).toMatchObject({ lyrics_rewrite: true });

        // 未提供时不携带：请求体与旧行为逐字段一致
        fetchMock.mockResolvedValueOnce(jsonResponse({ task_id: "task-ctl-2" }));
        await submitMusicTask({ prompt: "x" }, { apiKey: "sk-sm" });
        expect(JSON.parse(lastCall().init.body as string)).toEqual({
            task: "text_to_music",
            model_id: "stepaudio-3-music-preview",
            caption: "x",
            response_format: "wav",
        });
    });

    it("temperature=0 本地拒绝（官方暂不支持 0）", async () => {
        await expect(
            submitMusicTask({ prompt: "x", temperature: 0 }, { apiKey: "sk-sm" }),
        ).rejects.toThrow(/temperature/);
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it("disableCaptionRewrite 与 lyricsRewrite 同 true 本地拒绝（官方互斥）", async () => {
        await expect(
            submitMusicTask(
                { prompt: "x", lyrics: "词", disableCaptionRewrite: true, lyricsRewrite: true },
                { apiKey: "sk-sm" },
            ),
        ).rejects.toThrow(/同时/);
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it("queryMusicTask 非法响应：未知状态 / 非 JSON / 非 2xx 带 taskId；密钥缺失报错", async () => {
        fetchMock.mockResolvedValueOnce(jsonResponse({ status: "WEIRD" }));
        await expect(queryMusicTask({ apiKey: "sk-sm" }, "t-9")).rejects.toThrow(/未知的任务状态.*t-9/);

        fetchMock.mockResolvedValueOnce(new Response("<html>gateway</html>", { status: 200 }));
        await expect(queryMusicTask({ apiKey: "sk-sm" }, "t-9")).rejects.toThrow(/不是合法的 JSON/);

        fetchMock.mockResolvedValueOnce(jsonResponse({ error: { message: "no key", type: "not_allowed" } }, 401));
        await expect(queryMusicTask({ apiKey: "sk-sm" }, "t-9")).rejects.toThrow(
            /任务查询失败（task_id：t-9） \(HTTP 401\)：not_allowed（鉴权失败（API 密钥缺失或无效））：no key/,
        );

        await expect(queryMusicTask(undefined, "t-9")).rejects.toThrow(/未配置 API 密钥.*t-9/);
    });

    it("readMusicJson 限流守卫：超限 query 流式响应体触发 cancel 并报错；submit/query 超限 content-length 直接拒读", async () => {
        // 1. query 响应无 content-length 但流式吐出超 MUSIC_QUERY_JSON_MAX_BYTES：readBodyCapped 中途 cancel 上游流并报错
        const cancelMock = vi.fn();
        const chunk = new Uint8Array(4 * 1024 * 1024); // 复用同一 4MB 块，避免测试分配巨量内存
        let emitted = 0;
        const stream = new ReadableStream<Uint8Array>({
            pull(controller) {
                emitted += chunk.length;
                controller.enqueue(chunk);
                if (emitted > MUSIC_QUERY_JSON_MAX_BYTES + 8 * 1024 * 1024) {
                    controller.close();
                }
            },
            cancel: cancelMock,
        });
        fetchMock.mockResolvedValueOnce(new Response(stream, {
            status: 200,
            headers: { "content-type": "application/json" },
        }));

        await expect(queryMusicTask({ apiKey: "sk-sm" }, "t-stream-big")).rejects.toThrow(/过大/);
        expect(cancelMock).toHaveBeenCalledTimes(1);

        // 2. submit content-length 超过 256KB 直接拒读并 cancel body 释放连接
        const submitCancel = vi.fn(async () => undefined);
        const fakeSubmitResp = {
            ok: true,
            status: 200,
            body: { cancel: submitCancel },
            headers: new Headers({
                "content-type": "application/json",
                "content-length": String(256 * 1024 + 1),
            }),
        } as unknown as Response;
        fetchMock.mockResolvedValueOnce(fakeSubmitResp);
        await expect(submitMusicTask({ prompt: "x" }, { apiKey: "sk-sm" })).rejects.toThrow(/响应过大/);
        expect(submitCancel).toHaveBeenCalledTimes(1);

        // 3. query content-length 超过 MUSIC_QUERY_JSON_MAX_BYTES 直接拒读并 cancel body 释放连接
        const queryCancel = vi.fn(async () => undefined);
        const fakeQueryResp = {
            ok: true,
            status: 200,
            body: { cancel: queryCancel },
            headers: new Headers({
                "content-type": "application/json",
                "content-length": String(MUSIC_QUERY_JSON_MAX_BYTES + 1),
            }),
        } as unknown as Response;
        fetchMock.mockResolvedValueOnce(fakeQueryResp);
        await expect(queryMusicTask({ apiKey: "sk-sm" }, "t-cl-big")).rejects.toThrow(/响应过大/);
        expect(queryCancel).toHaveBeenCalledTimes(1);

        // 4. 非 2xx 巨型错误响应体经 readBodyCapped(64KB) 限流并 cancel，不撑爆内存
        const errCancel = vi.fn();
        const errChunk = new Uint8Array(32 * 1024);
        errChunk.fill(0x61);
        let errEmitted = 0;
        const errStream = new ReadableStream<Uint8Array>({
            pull(controller) {
                errEmitted += errChunk.length;
                controller.enqueue(errChunk);
                if (errEmitted > 512 * 1024) controller.close();
            },
            cancel: errCancel,
        });
        fetchMock.mockResolvedValueOnce(new Response(errStream, { status: 502 }));
        await expect(submitMusicTask({ prompt: "x" }, { apiKey: "sk-sm" })).rejects.toThrow(/HTTP 502/);
        expect(errCancel).toHaveBeenCalledTimes(1);
    });
});

describe("StepMusic 参考音频任务（music_cover / vocal_to_music）", () => {
    let dir = "";
    beforeEach(async () => {
        dir = await mkdtemp(join(tmpdir(), "stepmusic-ref-"));
    });
    afterEach(async () => {
        await rm(dir, { recursive: true, force: true });
    });

    it("music_cover：读文件转 base64 作 song_audio，task 切换，歌词携带", async () => {
        const refPath = join(dir, "ref.mp3");
        const bytes = mp3Bytes();
        await writeFile(refPath, bytes);
        fetchMock.mockResolvedValueOnce(jsonResponse({ task_id: "task-cov-1" }));

        await submitMusicTask(
            {
                prompt: "国风民谣翻唱，保留原曲旋律",
                lyrics: "[Verse 1]\n三更的客栈",
                referenceAudioPath: refPath,
                referenceTask: "music_cover",
            },
            { apiKey: "sk-sm" },
        );

        const body = JSON.parse(lastCall().init.body as string);
        expect(body.task).toBe("music_cover");
        expect(body.song_audio).toBe(Buffer.from(bytes).toString("base64"));
        expect(body.lyrics).toBe("[Verse 1]\n三更的客栈");
        expect(body.vocal_audio).toBeUndefined();
        expect(body.instrumental).toBeUndefined();
    });

    it("vocal_to_music：base64 落 vocal_audio（音色保留面）", async () => {
        const refPath = join(dir, "dry.wav");
        const bytes = wavBytes();
        await writeFile(refPath, bytes);
        fetchMock.mockResolvedValueOnce(jsonResponse({ task_id: "task-voc-1" }));

        await submitMusicTask(
            {
                prompt: "民谣伴奏，保留少年干声音色",
                lyrics: "[Verse 1]\n三更的客栈",
                referenceAudioPath: refPath,
                referenceTask: "vocal_to_music",
            },
            { apiKey: "sk-sm" },
        );

        const body = JSON.parse(lastCall().init.body as string);
        expect(body.task).toBe("vocal_to_music");
        expect(body.vocal_audio).toBe(Buffer.from(bytes).toString("base64"));
        expect(body.song_audio).toBeUndefined();
    });

    it("参考音频本地校验：缺 lyrics / 缺 referenceTask / task 缺文件路径 / 文件不存在 / 扩展名非法 / instrumental 冲突", async () => {
        const refPath = join(dir, "ref.mp3");
        await writeFile(refPath, mp3Bytes());

        // 缺 lyrics（两个任务的 lyrics 均官方必填）
        await expect(
            submitMusicTask(
                { prompt: "x", referenceAudioPath: refPath, referenceTask: "music_cover" },
                { apiKey: "sk-sm" },
            ),
        ).rejects.toThrow(/必须提供歌词/);

        // 缺 referenceTask
        await expect(
            submitMusicTask(
                { prompt: "x", lyrics: "词", referenceAudioPath: refPath },
                { apiKey: "sk-sm" },
            ),
        ).rejects.toThrow(/referenceTask/);

        // task 缺文件路径
        await expect(
            submitMusicTask(
                { prompt: "x", lyrics: "词", referenceTask: "vocal_to_music" },
                { apiKey: "sk-sm" },
            ),
        ).rejects.toThrow(/referenceAudioPath/);

        // 文件不存在
        await expect(
            submitMusicTask(
                { prompt: "x", lyrics: "词", referenceAudioPath: join(dir, "nope.mp3"), referenceTask: "music_cover" },
                { apiKey: "sk-sm" },
            ),
        ).rejects.toThrow(/读取失败/);

        // 扩展名非法（官方仅收 wav/flac/opus/mp3）
        const badPath = join(dir, "ref.ogg");
        await writeFile(badPath, mp3Bytes());
        await expect(
            submitMusicTask(
                { prompt: "x", lyrics: "词", referenceAudioPath: badPath, referenceTask: "music_cover" },
                { apiKey: "sk-sm" },
            ),
        ).rejects.toThrow(/仅支持 wav \/ flac \/ opus \/ mp3/);

        // instrumental 与参考任务冲突（官方矩阵：instrumental 仅 text_to_music）
        await expect(
            submitMusicTask(
                {
                    prompt: "x",
                    lyrics: "词",
                    instrumental: true,
                    referenceAudioPath: refPath,
                    referenceTask: "music_cover",
                },
                { apiKey: "sk-sm" },
            ),
        ).rejects.toThrow(/instrumental/);

        expect(fetchMock).not.toHaveBeenCalled();
    });

    it("参考音频在 stat 阶段预检拒读：超 MUSIC_MAX_BYTES / 空文件 / 非普通文件均不触发 readFile", async () => {
        // 1. 超限文件（稀疏文件 > 64MB，不占物理块）在 stat 阶段即拒读
        const oversizedPath = join(dir, "huge.wav");
        await writeFile(oversizedPath, Buffer.alloc(0));
        await truncate(oversizedPath, MUSIC_MAX_BYTES + 1);

        fsPromisesSpies.readFile.mockClear();
        fsPromisesSpies.stat.mockClear();
        await expect(
            submitMusicTask(
                { prompt: "x", lyrics: "词", referenceAudioPath: oversizedPath, referenceTask: "music_cover" },
                { apiKey: "sk-sm" },
            ),
        ).rejects.toThrow(/文件过大/);
        expect(fsPromisesSpies.stat).toHaveBeenCalledWith(oversizedPath);
        expect(fsPromisesSpies.readFile).not.toHaveBeenCalled();

        // 2. 空文件在 stat 阶段拒读
        const emptyPath = join(dir, "empty.mp3");
        await writeFile(emptyPath, Buffer.alloc(0));
        fsPromisesSpies.readFile.mockClear();
        await expect(
            submitMusicTask(
                { prompt: "x", lyrics: "词", referenceAudioPath: emptyPath, referenceTask: "vocal_to_music" },
                { apiKey: "sk-sm" },
            ),
        ).rejects.toThrow(/文件为空/);
        expect(fsPromisesSpies.readFile).not.toHaveBeenCalled();

        // 3. 目录（非普通文件）在 stat 阶段拒读
        const dirAsAudio = join(dir, "fake.wav");
        await mkdir(dirAsAudio);
        fsPromisesSpies.readFile.mockClear();
        await expect(
            submitMusicTask(
                { prompt: "x", lyrics: "词", referenceAudioPath: dirAsAudio, referenceTask: "music_cover" },
                { apiKey: "sk-sm" },
            ),
        ).rejects.toThrow(/不是普通文件/);
        expect(fsPromisesSpies.readFile).not.toHaveBeenCalled();

        expect(fetchMock).not.toHaveBeenCalled();
    });
});

describe("Fish Audio provider (TTS)", () => {
    it("组装官方请求：model 仅走 HTTP header（严禁入 body），默认 s3-pro-free / mp3 / 128kbps / normalize=true", async () => {
        fetchMock.mockResolvedValueOnce(audioResponse(mp3Bytes(), "audio/mpeg"));

        const result = await fishaudioProvider.generate({ text: "你好，世界" }, { apiKey: "fa-sk" });

        const { url, init } = lastCall();
        expect(url).toBe("https://api.fish.audio/v1/tts");
        expect(init.method).toBe("POST");
        expect(init.headers["Authorization"]).toBe("Bearer fa-sk");
        expect(init.headers["Content-Type"]).toBe("application/json");
        expect(init.headers["model"]).toBe("s3-pro-free");

        const body = JSON.parse(init.body as string);
        expect(body).toEqual({
            text: "你好，世界",
            format: "mp3",
            mp3_bitrate: 128,
            normalize: true,
        });
        expect("model" in body).toBe(false);

        expect(result.ext).toBe("mp3");
        expect(result.mimeType).toBe("audio/mpeg");
        expect(Buffer.compare(Buffer.from(result.data), Buffer.from(mp3Bytes()))).toBe(0);
    });

    it("自定义 baseUrl / model / defaultVoice 回退与显式 voice 覆盖 / prosody 与采样参数透传", async () => {
        fetchMock.mockResolvedValueOnce(audioResponse(mp3Bytes(), "audio/mpeg"));

        await fishaudioProvider.generate(
            { text: "测试回退默认音色" },
            {
                apiKey: "fa-sk",
                baseUrl: "https://relay.fish.example///",
                model: "s3-pro",
                defaultVoice: "default-ref-32",
                mp3Bitrate: 192,
                normalize: false,
            },
        );

        let call = lastCall();
        expect(call.url).toBe("https://relay.fish.example/v1/tts");
        expect(call.init.headers["model"]).toBe("s3-pro");
        let body = JSON.parse(call.init.body as string);
        expect(body).toEqual({
            text: "测试回退默认音色",
            reference_id: "default-ref-32",
            format: "mp3",
            mp3_bitrate: 192,
            normalize: false,
        });
        expect("model" in body).toBe(false);

        // 显式 voice 覆盖 defaultVoice；prosody / temperature / top_p 按需携带
        fetchMock.mockResolvedValueOnce(audioResponse(mp3Bytes(), "audio/mpeg"));
        await fishaudioProvider.generate(
            {
                text: "[laughter] 哈哈",
                voice: "explicit-ref-id",
                speed: 1.3,
                volumeDb: 4,
                temperature: 0.8,
                topP: 0.9,
            },
            { apiKey: "fa-sk", defaultVoice: "default-ref-32" },
        );
        body = JSON.parse(lastCall().init.body as string);
        expect(body).toEqual({
            text: "[laughter] 哈哈",
            reference_id: "explicit-ref-id",
            format: "mp3",
            mp3_bitrate: 128,
            normalize: true,
            prosody: { speed: 1.3, volume: 4 },
            temperature: 0.8,
            top_p: 0.9,
        });
        expect("model" in body).toBe(false);
    });

    it("wav 与 opus 格式不发送 mp3_bitrate 且通过对应容器魔数校验", async () => {
        fetchMock.mockResolvedValueOnce(audioResponse(wavBytes(), "audio/wav"));
        const wavRes = await fishaudioProvider.generate(
            { text: "wav test" },
            { apiKey: "fa-sk", format: "WAV", mp3Bitrate: 192 },
        );
        const wavBody = JSON.parse(lastCall().init.body as string);
        expect(wavBody.format).toBe("wav");
        expect(wavBody.mp3_bitrate).toBeUndefined();
        expect(wavRes.ext).toBe("wav");
        expect(wavRes.mimeType).toBe("audio/wav");

        fetchMock.mockResolvedValueOnce(audioResponse(opusBytes(), "audio/opus"));
        const opusRes = await fishaudioProvider.generate(
            { text: "opus test" },
            { apiKey: "fa-sk", format: "opus", mp3Bitrate: 64 },
        );
        const opusBody = JSON.parse(lastCall().init.body as string);
        expect(opusBody.format).toBe("opus");
        expect(opusBody.mp3_bitrate).toBeUndefined();
        expect(opusRes.ext).toBe("opus");
        expect(opusRes.mimeType).toBe("audio/opus");
    });

    it("非法模型名在发请求前硬拦截（0 次 fetch，绝不静默改回默认防误计费）", async () => {
        expect(resolveFishAudioSettings({ model: "s3_pro_free" }).model).toBe("s3_pro_free");

        await expect(
            fishaudioProvider.generate({ text: "hi" }, { apiKey: "fa-sk", model: "s3_pro_free" }),
        ).rejects.toThrow(/Fish Audio 模型无效：s3_pro_free.*s3-pro-free/);
        await expect(
            fishaudioProvider.generate({ text: "hi" }, { apiKey: "fa-sk", model: "unknown-model" }),
        ).rejects.toThrow(/Fish Audio 模型无效：unknown-model/);
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it("pcm 裸流与非法格式在发请求前硬拦截（0 次 fetch）", async () => {
        await expect(
            fishaudioProvider.generate({ text: "hi" }, { apiKey: "fa-sk", format: "pcm" }),
        ).rejects.toThrow(/输出格式无效：pcm.*pcm 为裸流/);
        await expect(
            fishaudioProvider.generate({ text: "hi" }, { apiKey: "fa-sk", format: "flac" }),
        ).rejects.toThrow(/输出格式无效：flac/);
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it("未配置密钥或空白文本：isConfigured 正确判定且 generate 发请求前报错", async () => {
        expect(fishaudioProvider.isConfigured(undefined)).toBe(false);
        expect(fishaudioProvider.isConfigured({ apiKey: "   " })).toBe(false);
        expect(fishaudioProvider.isConfigured({ apiKey: " fa " })).toBe(true);

        await expect(fishaudioProvider.generate({ text: "hi" }, undefined)).rejects.toThrow(/未配置 API 密钥/);
        await expect(fishaudioProvider.generate({ text: "   " }, { apiKey: "fa-sk" })).rejects.toThrow(
            /语音文本（text）不能为空/,
        );
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it("HTTP 402 返回中文诊断（免费额度/余额/中转站丢弃 model 头 + 上游正文摘录）", async () => {
        fetchMock.mockResolvedValueOnce(
            new Response(JSON.stringify({ status: 402, message: "Payment Required", reason: "quota" }), {
                status: 402,
            }),
        );

        await expect(
            fishaudioProvider.generate({ text: "hello" }, { apiKey: "fa-sk", model: "s3-pro-free" }),
        ).rejects.toThrow(/HTTP 402，当前模型 s3-pro-free.*免费额度已用完.*model 请求头.*Payment Required/s);
    });

    it("其余非 2xx 错误交由 readSoundResponse 抛出，且 AbortSignal 正常传导", async () => {
        fetchMock.mockResolvedValueOnce(new Response("upstream boom", { status: 503 }));
        await expect(fishaudioProvider.generate({ text: "hello" }, { apiKey: "fa-sk" })).rejects.toThrow(
            /Fish Audio 生成失败 \(HTTP 503\).*upstream boom/,
        );

        const controller = new AbortController();
        fetchMock.mockResolvedValueOnce(audioResponse(mp3Bytes(), "audio/mpeg"));
        await fishaudioProvider.generate({ text: "abort check" }, { apiKey: "fa-sk" }, controller.signal);
        const signal = lastCall().init.signal;
        expect(signal).toBeInstanceOf(AbortSignal);
        expect(signal?.aborted).toBe(false);
        controller.abort();
        expect(signal?.aborted).toBe(true);
    });

    it("运行时参数防御：null 省略、0 边界值保留、空白 voice 回退，畸形与越界参数发请求前拦截", async () => {
        // 1. 可选数值传 null 按未提供忽略，空白 voice 回退 defaultVoice（均为空则省略）
        fetchMock.mockResolvedValueOnce(audioResponse(mp3Bytes(), "audio/mpeg"));
        await fishaudioProvider.generate(
            {
                text: "null test",
                voice: "   ",
                speed: null as any,
                volumeDb: null as any,
                temperature: null as any,
                topP: null as any,
            },
            { apiKey: "fa-sk", defaultVoice: "fallback-ref" },
        );
        expect(JSON.parse(lastCall().init.body as string)).toEqual({
            text: "null test",
            reference_id: "fallback-ref",
            format: "mp3",
            mp3_bitrate: 128,
            normalize: true,
        });

        fetchMock.mockResolvedValueOnce(audioResponse(mp3Bytes(), "audio/mpeg"));
        await fishaudioProvider.generate({ text: "no voice", voice: "   " }, { apiKey: "fa-sk" });
        expect("reference_id" in JSON.parse(lastCall().init.body as string)).toBe(false);

        // 2. 合法 0 边界值（volumeDb / temperature / topP）不可被 falsy 误丢
        fetchMock.mockResolvedValueOnce(audioResponse(mp3Bytes(), "audio/mpeg"));
        await fishaudioProvider.generate(
            { text: "zero bounds", volumeDb: 0, temperature: 0, topP: 0 },
            { apiKey: "fa-sk" },
        );
        expect(JSON.parse(lastCall().init.body as string)).toEqual({
            text: "zero bounds",
            format: "mp3",
            mp3_bitrate: 128,
            normalize: true,
            prosody: { volume: 0 },
            temperature: 0,
            top_p: 0,
        });

        // 3. 非字符串 text / voice，以及 NaN / Infinity / 字符串 / 越界数值在 fetch 前硬拦截
        fetchMock.mockClear();
        await expect(fishaudioProvider.generate({ text: 123 as any }, { apiKey: "fa-sk" })).rejects.toThrow(
            /语音文本（text）不能为空/,
        );
        await expect(
            fishaudioProvider.generate({ text: "hi", voice: 456 as any }, { apiKey: "fa-sk" }),
        ).rejects.toThrow(/音色 ID（voice）必须是字符串/);
        await expect(
            fishaudioProvider.generate({ text: "hi", speed: Number.NaN }, { apiKey: "fa-sk" }),
        ).rejects.toThrow(/speed.*0\.5 到 2/);
        await expect(
            fishaudioProvider.generate({ text: "hi", speed: Number.POSITIVE_INFINITY }, { apiKey: "fa-sk" }),
        ).rejects.toThrow(/speed.*0\.5 到 2/);
        await expect(
            fishaudioProvider.generate({ text: "hi", speed: "1.2" as any }, { apiKey: "fa-sk" }),
        ).rejects.toThrow(/speed.*0\.5 到 2/);
        await expect(
            fishaudioProvider.generate({ text: "hi", speed: 0 }, { apiKey: "fa-sk" }),
        ).rejects.toThrow(/speed.*0\.5 到 2/);
        await expect(
            fishaudioProvider.generate({ text: "hi", speed: 2.5 }, { apiKey: "fa-sk" }),
        ).rejects.toThrow(/speed.*0\.5 到 2/);
        await expect(
            fishaudioProvider.generate({ text: "hi", volumeDb: 21 }, { apiKey: "fa-sk" }),
        ).rejects.toThrow(/volumeDb.*-20 到 20/);
        await expect(
            fishaudioProvider.generate({ text: "hi", temperature: 1.5 }, { apiKey: "fa-sk" }),
        ).rejects.toThrow(/temperature.*0 到 1/);
        await expect(
            fishaudioProvider.generate({ text: "hi", topP: -0.1 }, { apiKey: "fa-sk" }),
        ).rejects.toThrow(/topP.*0 到 1/);
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it("HTTP 402 超 64KB 流式错误响应体触发 cancel 且仍抛 402 中文诊断", async () => {
        const cancelMock = vi.fn();
        const chunk = new Uint8Array(32 * 1024);
        chunk.fill(0x78);
        let emitted = 0;
        const stream = new ReadableStream<Uint8Array>({
            pull(controller) {
                emitted += chunk.length;
                controller.enqueue(chunk);
                if (emitted > 256 * 1024) controller.close();
            },
            cancel: cancelMock,
        });
        fetchMock.mockResolvedValueOnce(new Response(stream, { status: 402 }));

        await expect(
            fishaudioProvider.generate({ text: "big 402" }, { apiKey: "fa-sk", model: "s3-pro-free" }),
        ).rejects.toThrow(/HTTP 402，当前模型 s3-pro-free.*免费额度已用完/s);
        expect(cancelMock).toHaveBeenCalledTimes(1);
    });
});
