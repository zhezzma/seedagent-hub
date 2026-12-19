/**
 * audio-gen 三工具 execute 层测试（官方 defineTool 形态，D09 + F17e/F22e）：
 * - generate_sound（同步声效/人声）：ElevenLabs / StepAudio 真实适配器、缺省默认/随机、
 *   显式默认失效直接报错（不换别家）、拒绝音乐提供商、存盘失败降级、身份缺失；
 * - generate_music（异步音乐）：StepMusic 提交即返回 + durable 后台任务登记、
 *   长风格描述不截断、采样/改写参数透传、缺省默认/随机、显式默认失效直接报错、
 *   拒绝声效提供商、参数互斥与身份缺失预检；
 * - extension 装配：同时注册 generate_sound 与 generate_music 两工具。
 */

import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
    config: {} as any,
    saveSessionAudio: vi.fn(),
    /** generate_music 的 tx.createTask 桩（单个测试注入；返回假任务 id） */
    createTaskMock: undefined as undefined | ((...args: unknown[]) => Promise<string>),
}));

const fetchMock = vi.fn<(input: string | URL | Request, init?: RequestInit) => Promise<Response>>();

vi.mock("@/extensions/audio-gen/audio-storage.js", () => ({
    saveSessionAudio: (_paths: unknown, ...rest: unknown[]) => state.saveSessionAudio(...rest),
}));

import { encodeSessionId, type ExtensionContext } from "@seedagent/sdk";
import { activate, createGenerateMusicTool as _createGenerateMusicTool, createGenerateSoundTool as _createGenerateSoundTool } from "@/extensions/audio-gen/index.js";
import { createMusicTaskSupport } from "@/extensions/audio-gen/music-task.js";

const mockCtx = {
    config: {
        get: () => state.config,
        update: vi.fn(),
        host: () => ({ disabledExtensions: [], serverPort: 3000 }),
        onChange: () => () => {},
    },
    log: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
    paths: {
        sessionMediaDir: (sid: string, kind: string) => `/tmp/audio-gen-tool-test-root/sessions/${sid}/${kind}`,
        assetUrl: (abs: string) => `/assets/${abs}`,
    },
    sessions: {
        readAgentId: async (api: { snapshot: (token: unknown) => Promise<{ agentId?: string } | undefined> }) =>
            (await api.snapshot({ definition: { kind: "seed.agentIdentity" } }))?.agentId,
        resolveSessionScopeId: async (_api: unknown, convId: unknown) => convId,
        getSessionId: (agentId: string, convId: number | string) => encodeSessionId(agentId, convId),
        withDockedBranchDocs: async () => undefined,
    },
    events: { emit: vi.fn(), broadcast: vi.fn() },
} as unknown as ExtensionContext;

const musicSupport = createMusicTaskSupport(mockCtx);
const extension = activate(mockCtx).extension!;
const createGenerateSoundTool = () => _createGenerateSoundTool(mockCtx);
const createGenerateMusicTool = () => _createGenerateMusicTool(mockCtx, musicSupport);

/** 官方 ToolExecutionApi 桩（sessionId 自 api.conversationId；进度经 output/details）。 */
function makeApi(options?: { identity?: "none" }) {
    return {
        conversationId: "test-sid",
        async snapshot(token: unknown) {
            if (options?.identity === "none") return undefined; // 身份缺失分支
            if ((token as any)?.definition?.kind === "seed.agentIdentity") return { agentId: "snd-agent" };
            return undefined;
        },
        output: vi.fn(),
        details: vi.fn(async () => {}),
        agent: vi.fn(async () => ({ model: undefined, thinkingLevel: "off", extensions: [], tools: [], sections: [] })),
        // generate_music 的 createTask 通道：commit 执行 change 并把 tx.createTask 捕获进 state
        commit: async (change: (tx: unknown) => unknown, _context: unknown) =>
            change({
                createTask: state.createTaskMock ?? (() => { throw new Error("createTask 桩未配置"); }),
                scanTasks: async () => ({ items: [] }),
            }),
    } as never;
}

const CTX = {} as never;

async function execSound(params: any, options?: { identity?: "none" }) {
    return createGenerateSoundTool().execute(params, makeApi(options), CTX);
}

async function execMusic(params: any, options?: { identity?: "none" }) {
    return createGenerateMusicTool().execute(params, makeApi(options), CTX);
}

/** 最小合法 wav 字节（RIFF/WAVE 头），过容器魔数校验（默认格式为 wav） */
function wavBytes(): Uint8Array {
    const buf = Buffer.alloc(44, 0);
    buf.write("RIFF", 0, "ascii");
    buf.write("WAVE", 8, "ascii");
    return new Uint8Array(buf);
}

describe("audio-gen extension 工具装配（D09）", () => {
    it("同一扩展内注册 generate_sound（同步声效）、generate_music（异步音乐）与 generate_speech（同步语音）三工具", () => {
        expect(extension.name).toBe("audio-gen");
        // 直接断言 extension.tools 注册面：漏挂任一工具时本用例必红（不能只调用工厂函数）
        const toolNames = (extension.tools ?? []).map((t) => t.name);
        expect(toolNames).toContain("generate_sound");
        expect(toolNames).toContain("generate_music");
        expect(toolNames).toContain("generate_speech");
        expect(toolNames).toHaveLength(3);
        const soundTool = (extension.tools ?? []).find((t) => t.name === "generate_sound")!;
        const musicTool = (extension.tools ?? []).find((t) => t.name === "generate_music")!;
        const speechTool = (extension.tools ?? []).find((t) => t.name === "generate_speech")!;
        expect(soundTool.description).toContain("elevenlabs");
        expect(soundTool.description).toContain("stepaudio");
        expect(soundTool.description).not.toContain("stepmusic");
        expect(soundTool.description).not.toContain("fishaudio");
        expect(musicTool.description).toContain("stepmusic");
        expect(musicTool.description).not.toContain("elevenlabs");
        expect(musicTool.description).not.toContain("stepaudio（");
        expect(musicTool.description).not.toContain("fishaudio");
        expect(speechTool.description).toContain("fishaudio");
        expect(speechTool.description).not.toContain("elevenlabs");
        expect(speechTool.description).not.toContain("stepmusic");
    });
});

describe("generate_sound（同步声效/人声）", () => {
    beforeEach(() => {
        vi.stubGlobal("fetch", fetchMock);
        fetchMock.mockReset();
        state.config = {};
        state.saveSessionAudio.mockReset().mockResolvedValue({
            absPath: "/tmp/audio-gen-tool-test-root/extension-data/audio-gen/session/snd-agent-test-sid/sound-1.wav",
            url: "/assets/extension-data/audio-gen/session/snd-agent-test-sid/sound-1.wav",
        });
        state.createTaskMock = undefined;
    });

    afterEach(() => {
        vi.unstubAllGlobals();
    });

    it("缺省 provider：默认已配置的 ElevenLabs，走真实适配器存盘并返回 /assets 地址", async () => {
        state.config = {
            defaultProvider: "elevenlabs",
            providers: { elevenlabs: { apiKey: "sk-el" } },
        };
        fetchMock.mockResolvedValueOnce(
            new Response(wavBytes(), { status: 200, headers: { "content-type": "audio/wav" } }),
        );

        const result = await execSound({ prompt: "thunder rumble" });

        // 真实 ElevenLabs 适配器的请求形态
        const [url, init] = fetchMock.mock.calls[0];
        expect(String(url)).toBe("https://api.elevenlabs.io/v1/sound-generation?output_format=wav_44100");
        expect((init as RequestInit).headers).toMatchObject({ "xi-api-key": "sk-el" });

        // 存盘锚定 sessionId（agentId-conversationId 编码）
        expect(state.saveSessionAudio).toHaveBeenCalledTimes(1);
        const [data, ext, sessionId] = state.saveSessionAudio.mock.calls[0];
        expect(ext).toBe("wav");
        expect(sessionId).toBe("snd-agent-test-sid");
        expect(data.length).toBe(44);

        // 工具结果：只报 provider 与地址（交付指引常驻工具描述，不随结果重复）
        const text = (result.output as Array<{ text: string }>)[0].text;
        expect(text).toContain("通过 ElevenLabs 生成声音成功。");
        expect(text).toContain("/assets/extension-data/audio-gen/session/snd-agent-test-sid/sound-1.wav");
        expect(text).not.toContain("Markdown");
        expect(text).not.toContain("不要再次调用");
        expect(text).not.toContain("音频已保存到以下地址");
        expect(result.details).toMatchObject({
            provider: "elevenlabs",
            url: "/assets/extension-data/audio-gen/session/snd-agent-test-sid/sound-1.wav",
            mimeType: "audio/wav",
            bytes: 44,
        });
    });

    it("显式指定 stepaudio：走 StepAudio 适配器（Bearer 头 + scripts 请求体）", async () => {
        state.config = { providers: { elevenlabs: { apiKey: "el" }, stepaudio: { apiKey: "sk-sf" } } };
        fetchMock.mockResolvedValueOnce(
            new Response(wavBytes(), { status: 200, headers: { "content-type": "audio/wav" } }),
        );

        const result = await execSound({ prompt: "（平静）你好", provider: "stepaudio", speed: 1.5 });

        const [url, init] = fetchMock.mock.calls[0];
        expect(String(url)).toBe("https://api.stepfun.com/v1/audio/generate");
        expect((init as RequestInit).headers).toMatchObject({ Authorization: "Bearer sk-sf" });
        expect(JSON.parse((init as RequestInit).body as string)).toMatchObject({
            model: "stepaudio-3-gen-preview",
            task: "text_to_audio",
            scripts: [{ text: "（平静）你好" }],
            speed: 1.5,
        });
        expect(result.details.provider).toBe("stepaudio");
    });

    it("未知 provider 或传入异步音乐 provider（stepmusic）：抛错并列出同步可用 id", async () => {
        state.config = { providers: { elevenlabs: { apiKey: "el" }, stepmusic: { apiKey: "sm" } } };

        await expect(execSound({ prompt: "x", provider: "nope" })).rejects.toThrow(
            /未知的声音提供商：nope.*elevenlabs, stepaudio/s,
        );
        await expect(execSound({ prompt: "x", provider: "stepmusic" })).rejects.toThrow(
            /未知的声音提供商：stepmusic.*generate_music.*elevenlabs, stepaudio/s,
        );
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it("未配置任何 provider（defaultProvider 留空）：抛错引导到设置面板", async () => {
        await expect(execSound({ prompt: "x" })).rejects.toThrow(/未配置任何可用的声音提供商/);
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it("defaultProvider 显式配置但失效/未配置密钥：直接报错，绝不静默切换其他已配置渠道", async () => {
        state.config = {
            defaultProvider: "stepaudio",
            providers: { elevenlabs: { apiKey: "sk-el" } },
        };
        await expect(execSound({ prompt: "boom" })).rejects.toThrow(/默认声效提供商 StepAudio（stepaudio）未配置 API 密钥/);
        expect(fetchMock).not.toHaveBeenCalled();

        state.config = {
            defaultProvider: "ghost",
            providers: { elevenlabs: { apiKey: "sk-el" } },
        };
        await expect(execSound({ prompt: "boom" })).rejects.toThrow(/默认声效提供商（ghost）未注册/);
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it("指定了未配置密钥的 provider：抛错引导到对应设置页", async () => {
        state.config = { providers: { elevenlabs: { apiKey: "el" } } };

        await expect(execSound({ prompt: "x", provider: "stepaudio" })).rejects.toThrow(
            /StepAudio（stepaudio）未配置 API 密钥/,
        );
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it("空白 prompt 抛错（scripts 也缺失时；StepAudio 多角色场景可只交 scripts）", async () => {
        state.config = { providers: { elevenlabs: { apiKey: "el" } } };

        await expect(execSound({ prompt: "   " })).rejects.toThrow(/至少提供其一/);
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it("StepAudio 多角色链路：roles + scripts（替代 prompt）+ pronunciationMap 组装进请求体", async () => {
        state.config = { providers: { stepaudio: { apiKey: "sk-sf", sampleRate: 48000, textNormalization: "enhanced" } } };
        fetchMock.mockResolvedValueOnce(
            new Response(wavBytes(), { status: 200, headers: { "content-type": "audio/wav" } }),
        );

        await execSound({
            provider: "stepaudio",
            instruction: "夜间机场停机坪",
            roles: [
                { name: "地勤", description: "三十岁男性，干练利落" },
                { name: "塔台", description: "女性，字正腔圆略带失真" },
            ],
            scripts: [
                { text: "[牵引车低沉的引擎声]" },
                { speaker: "地勤", text: "（略提高音量）检查完毕，可以推出。" },
                { speaker: "塔台", text: "（冷静）同意后推。" },
            ],
            pronunciationMap: ["重/chong2"],
        });

        const body = JSON.parse((fetchMock.mock.calls[0][1] as RequestInit).body as string);
        expect(body).toMatchObject({
            task: "text_to_audio",
            roles: [
                { name: "地勤", description: "三十岁男性，干练利落" },
                { name: "塔台", description: "女性，字正腔圆略带失真" },
            ],
            scripts: [
                { text: "[牵引车低沉的引擎声]" },
                { speaker: "地勤", text: "（略提高音量）检查完毕，可以推出。" },
                { speaker: "塔台", text: "（冷静）同意后推。" },
            ],
            instruction: "夜间机场停机坪",
            pronunciation_map: { tone: ["重/chong2"] },
            sample_rate: 48000,
            text_normalization: "enhanced",
        });
        expect(body.prompt).toBeUndefined();
    });

    it("StepAudio 输入校验：speaker 未在 roles 定义 / name 与 description 只填其一 / scripts 超长", async () => {
        state.config = { providers: { stepaudio: { apiKey: "sk-sf" } } };

        await expect(
            execSound({ provider: "stepaudio", scripts: [{ speaker: "幽灵", text: "谁在说话？" }] }),
        ).rejects.toThrow(/未在 roles 中定义/);
        await expect(
            execSound({ provider: "stepaudio", roles: [{ name: "只有名字" }], scripts: [{ text: "x" }] }),
        ).rejects.toThrow(/必须同时填写/);
        await expect(
            execSound({ provider: "stepaudio", scripts: [{ text: "长".repeat(1001) }] }),
        ).rejects.toThrow(/1000 字符/);
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it("存盘失败：不抛错，结果文本反馈保存失败且不提供地址", async () => {
        state.config = { providers: { elevenlabs: { apiKey: "el" } } };
        state.saveSessionAudio.mockReset().mockRejectedValue(new Error("disk full"));
        fetchMock.mockResolvedValueOnce(
            new Response(wavBytes(), { status: 200, headers: { "content-type": "audio/wav" } }),
        );

        const result = await execSound({ prompt: "boom" });

        const text = (result.output as Array<{ text: string }>)[0].text;
        expect(text).toContain("保存失败");
        expect(text).toContain("disk full");
        expect(text).not.toContain("/assets/");
        expect(result.details).toMatchObject({ provider: "elevenlabs", url: undefined });
    });

    it("身份缺失（snapshot 无 agentIdentity）：sessionId 回退空串，按「保存失败」反馈而非静默丢盘", async () => {
        state.config = { providers: { elevenlabs: { apiKey: "el" } } };
        state.saveSessionAudio.mockReset().mockImplementation(async (_data: unknown, _ext: string, sessionId: string) => {
            if (!sessionId) throw new Error('Invalid session id for audio dir: ""');
            return { absPath: "/x", url: "/assets/extension-data/audio-gen/session/x/y.wav" };
        });
        fetchMock.mockResolvedValueOnce(
            new Response(wavBytes(), { status: 200, headers: { "content-type": "audio/wav" } }),
        );

        const result = await execSound({ prompt: "boom" }, { identity: "none" });

        const text = (result.output as Array<{ text: string }>)[0].text;
        expect(text).toContain("保存失败");
        expect(text).toContain("Invalid session id");
        expect(text).not.toContain("/assets/");
        expect(result.details).toMatchObject({ provider: "elevenlabs", url: undefined });
    });

    it("上游 HTTP 错误：provider 抛出的用户可读错误直接向 LLM 传播", async () => {
        state.config = { providers: { elevenlabs: { apiKey: "bad" } } };
        fetchMock.mockResolvedValueOnce(new Response("invalid_api_key", { status: 401 }));

        await expect(execSound({ prompt: "x" })).rejects.toThrow(/HTTP 401.*invalid_api_key/s);
        expect(state.saveSessionAudio).not.toHaveBeenCalled();
    });
});

describe("generate_music（异步音乐）", () => {
    beforeEach(() => {
        vi.stubGlobal("fetch", fetchMock);
        fetchMock.mockReset();
        state.config = {};
        state.saveSessionAudio.mockReset();
        state.createTaskMock = undefined;
    });

    afterEach(() => {
        vi.unstubAllGlobals();
    });

    it("显式/默认 stepmusic：提交上游任务 → createTask 后台任务 → 立即返回（不等轮询）", async () => {
        state.config = {
            defaultMusicProvider: "stepmusic",
            providers: { stepmusic: { apiKey: "sk-sm" } },
        };
        fetchMock.mockResolvedValueOnce(
            new Response(JSON.stringify({ task_id: "task-abc-001" }), {
                status: 200,
                headers: { "content-type": "application/json" },
            }),
        );
        const createTaskMock = vi.fn(async () => "durable-task-1");
        state.createTaskMock = createTaskMock;

        const result = await execMusic({
            prompt: "A soul and R&B song, female vocal, D minor",
            lyrics: "[Verse 1]\n青椒还沾着晨露",
            temperature: 0.7,
            disableCaptionRewrite: true,
        });

        // 上游提交请求形态：submit 端点 + Bearer + caption/lyrics/采样参数请求体
        const [url, init] = fetchMock.mock.calls[0];
        expect(String(url)).toBe("https://api.stepfun.com/v1/audio/music/submit");
        expect((init as RequestInit).headers).toMatchObject({ Authorization: "Bearer sk-sm" });
        expect(JSON.parse((init as RequestInit).body as string)).toEqual({
            task: "text_to_music",
            model_id: "stepaudio-3-music-preview",
            caption: "A soul and R&B song, female vocal, D minor",
            lyrics: "[Verse 1]\n青椒还沾着晨露",
            response_format: "wav",
            temperature: 0.7,
            disable_caption_rewrite: true,
        });

        // durable 后台任务创建形态（对位 MusicGenTask 契约）
        expect(createTaskMock).toHaveBeenCalledTimes(1);
        const [taskDef, taskInput, taskOptions] = createTaskMock.mock.calls[0];
        expect((taskDef as { definition: { name: string } }).definition.name).toBe("seed.audio.music-gen");
        expect(taskInput).toEqual({
            provider: "stepmusic",
            taskId: "task-abc-001",
            sessionId: "snd-agent-test-sid",
            caption: "A soul and R&B song, female vocal, D minor",
        });
        expect(taskOptions).toEqual({ ownership: { kind: "conversation" }, background: true });

        // 立即返回：不等待轮询；文本引导 LLM 期间正常回应、不谎报状态
        const text = (result.output as Array<{ text: string }>)[0].text;
        expect(text).toContain("已提交到 StepMusic 后台");
        expect(text).toContain("自动把音频链接注入本会话");
        expect(text).toContain("不要声称音乐已生成或已失败");
        expect(result.details).toMatchObject({
            provider: "stepmusic",
            taskId: "task-abc-001",
            background: true,
        });
        expect(fetchMock).toHaveBeenCalledTimes(1);
        expect(state.saveSessionAudio).not.toHaveBeenCalled();
    });

    it("defaultMusicProvider 留空时从已配置音乐提供商随机选择", async () => {
        state.config = { providers: { stepmusic: { apiKey: "sk-sm" } } };
        fetchMock.mockResolvedValueOnce(
            new Response(JSON.stringify({ task_id: "task-rand-001" }), {
                status: 200,
                headers: { "content-type": "application/json" },
            }),
        );
        state.createTaskMock = vi.fn(async () => "durable-task-rand");

        const result = await execMusic({ prompt: "A jazz ballad, slow tempo" });
        expect(result.details).toMatchObject({ provider: "stepmusic", taskId: "task-rand-001", background: true });
    });

    it("长风格描述原样入任务输入（不截断，回执署名行完整）", async () => {
        state.config = { providers: { stepmusic: { apiKey: "sk-sm" } } };
        fetchMock.mockResolvedValueOnce(
            new Response(JSON.stringify({ task_id: "task-long-1" }), {
                status: 200,
                headers: { "content-type": "application/json" },
            }),
        );
        const createTaskMock = vi.fn(async () => "durable-task-long");
        state.createTaskMock = createTaskMock;

        const longCaption =
            "中国古风雪夜狂风曲。乐器：高音笛与二胡颤弓模拟朔风呼啸，古筝密集刮奏如雪粒抽打窗纸，" +
            "大鼓低沉如脚步律动，弦乐紧张织体，尾声一盏炉火般的暖色和弦缓缓亮起。" +
            "中慢板 4/4 约 66 BPM 但织体躁动，五声羽调式";
        expect(longCaption.length).toBeGreaterThan(100);

        await execMusic({ provider: "stepmusic", prompt: longCaption });

        const taskInput = createTaskMock.mock.calls[0]![1] as { caption: string };
        expect(taskInput.caption).toBe(longCaption);
        const submitBody = JSON.parse((fetchMock.mock.calls[0]![1] as RequestInit).body as string);
        expect(submitBody.caption).toBe(longCaption);
    });

    it("未知 provider 或传入同步声效 provider（elevenlabs）：抛错引导改用 generate_sound", async () => {
        state.config = { providers: { elevenlabs: { apiKey: "sk-el" }, stepmusic: { apiKey: "sk-sm" } } };

        await expect(execMusic({ prompt: "x", provider: "nope" })).rejects.toThrow(
            /未知的音乐提供商：nope.*stepmusic/s,
        );
        await expect(execMusic({ prompt: "x", provider: "elevenlabs" })).rejects.toThrow(
            /未知的音乐提供商：elevenlabs.*generate_sound.*stepmusic/s,
        );
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it("defaultMusicProvider 显式配置但失效/未配置密钥：直接报错", async () => {
        state.config = {
            defaultMusicProvider: "stepmusic",
            providers: { stepmusic: {} },
        };
        await expect(execMusic({ prompt: "jazz" })).rejects.toThrow(/默认音乐提供商 StepMusic（stepmusic）未配置 API 密钥/);

        state.config = {
            defaultMusicProvider: "ghost",
            providers: { stepmusic: { apiKey: "sk-sm" } },
        };
        await expect(execMusic({ prompt: "jazz" })).rejects.toThrow(/默认音乐提供商（ghost）未注册/);
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it("未配置任何音乐提供商（defaultMusicProvider 留空）：抛错引导设置面板（不回退声效）", async () => {
        state.config = { providers: { elevenlabs: { apiKey: "sk-el" } } };
        await expect(execMusic({ prompt: "x" })).rejects.toThrow(/未配置任何可用的音乐提供商/);
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it("空白 prompt / 未配置密钥 / lyrics+instrumental 互斥 / 身份缺失预检", async () => {
        state.config = { providers: { stepmusic: { apiKey: "sk-sm" } } };
        await expect(execMusic({ prompt: "   " })).rejects.toThrow(/音乐风格描述（prompt）不能为空/);

        // 显式指定未配置密钥的音乐 provider
        state.config = {};
        await expect(execMusic({ prompt: "x", provider: "stepmusic" })).rejects.toThrow(/StepMusic（stepmusic）未配置 API 密钥/);

        // 参数互斥（本地预校验，不发出 submit）
        state.config = { providers: { stepmusic: { apiKey: "sk-sm" } } };
        await expect(
            execMusic({ prompt: "x", provider: "stepmusic", lyrics: "词", instrumental: true }),
        ).rejects.toThrow(/互斥/);

        // 身份缺失：提交前预检报错
        await expect(
            execMusic({ prompt: "x", provider: "stepmusic" }, { identity: "none" }),
        ).rejects.toThrow(/会话身份缺失/);
        expect(fetchMock).not.toHaveBeenCalled();
    });
});
