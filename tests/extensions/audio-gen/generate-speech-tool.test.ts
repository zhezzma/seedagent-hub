/**
 * audio-gen generate_speech 工具 execute 层测试：
 * - 文本为空拦截（不发请求）；
 * - 显式指定 / defaultSpeechProvider / 留空随机三种路由；
 * - 显式默认失效或未配置密钥直接报错（不静默换渠道）；
 * - 未知 provider 跨工具提示（elevenlabs/stepaudio → generate_sound；stepmusic → generate_music）；
 * - 完整参数透传（text/voice/speed/volumeDb/temperature/topP）、存盘成功与失败降级、身份缺失、上游 402 透传。
 */

import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
    config: {} as any,
    saveSessionAudio: vi.fn(),
}));

const fetchMock = vi.fn<(input: string | URL | Request, init?: RequestInit) => Promise<Response>>();

vi.mock("@/extensions/audio-gen/audio-storage.js", () => ({
    saveSessionAudio: (_paths: unknown, ...rest: unknown[]) => state.saveSessionAudio(...rest),
}));

import { encodeSessionId, type ExtensionContext } from "@seedagent/sdk";
import { activate, createGenerateSpeechTool as _createGenerateSpeechTool } from "@/extensions/audio-gen/index.js";

const mockCtx = {
    config: {
        get: () => state.config,
        update: vi.fn(),
        host: () => ({ disabledExtensions: [], serverPort: 3000 }),
        onChange: () => () => {},
    },
    log: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
    paths: {
        sessionMediaDir: (sid: string, kind: string) => `/tmp/audio-gen-speech-tool-test-root/sessions/${sid}/${kind}`,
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

const extension = activate(mockCtx).extension!;
const createGenerateSpeechTool = () => _createGenerateSpeechTool(mockCtx);

function makeApi(options?: { identity?: "none" }) {
    return {
        conversationId: "speech-sid",
        async snapshot(token: unknown) {
            if (options?.identity === "none") return undefined;
            if ((token as any)?.definition?.kind === "seed.agentIdentity") return { agentId: "tts-agent" };
            return undefined;
        },
        output: vi.fn(),
        details: vi.fn(async () => {}),
        agent: vi.fn(async () => ({ model: undefined, thinkingLevel: "off", extensions: [], tools: [], sections: [] })),
        commit: vi.fn(),
    } as never;
}

const CTX = {} as never;

async function execSpeech(params: any, options?: { identity?: "none" }) {
    return createGenerateSpeechTool().execute(params, makeApi(options), CTX);
}

/** 最小合法 mp3 字节（ID3 头），过容器魔数校验（Fish Audio 默认格式为 mp3） */
function mp3Bytes(): Uint8Array {
    const buf = Buffer.alloc(64, 1);
    buf.write("ID3", 0, "ascii");
    return new Uint8Array(buf);
}

describe("generate_speech 工具装配", () => {
    it("extension.tools 已挂载 generate_speech 且描述隔离声效/音乐提供商", () => {
        const speechTool = (extension.tools ?? []).find((t) => t.name === "generate_speech");
        expect(speechTool).toBeDefined();
        expect(speechTool!.description).toContain("fishaudio");
        expect(speechTool!.description).toContain("Fish Audio");
        expect(speechTool!.description).not.toContain("elevenlabs");
        expect(speechTool!.description).not.toContain("stepaudio（");
        expect(speechTool!.description).not.toContain("stepmusic");
    });
});

describe("generate_speech（同步语音合成 TTS）", () => {
    beforeEach(() => {
        vi.stubGlobal("fetch", fetchMock);
        fetchMock.mockReset();
        state.config = {};
        state.saveSessionAudio.mockReset().mockResolvedValue({
            absPath: "/tmp/audio-gen-speech-tool-test-root/sessions/tts-agent-speech-sid/audio/sound-1.mp3",
            url: "/assets/agents/tts-agent/sessions/tts-agent-speech-sid/audio/sound-1.mp3",
        });
    });

    afterEach(() => {
        vi.unstubAllGlobals();
    });

    it("空白 text 本地拦截，不发出网络请求", async () => {
        state.config = { providers: { fishaudio: { apiKey: "fa-key" } } };

        await expect(execSpeech({ text: "   " })).rejects.toThrow(/要合成语音的文本（text）不能为空/);
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it("缺省 provider：命中 defaultSpeechProvider 并透传全部参数，存盘返回 /assets 地址", async () => {
        state.config = {
            defaultSpeechProvider: "fishaudio",
            providers: { fishaudio: { apiKey: "fa-secret", model: "s3-pro-free" } },
        };
        fetchMock.mockResolvedValueOnce(
            new Response(mp3Bytes(), { status: 200, headers: { "content-type": "audio/mpeg" } }),
        );

        const result = await execSpeech({
            text: "[whispering] 你好，欢迎使用语音合成。",
            voice: "ref-voice-001",
            speed: 1.2,
            volumeDb: -3,
            temperature: 0.6,
            topP: 0.8,
        });

        const [url, init] = fetchMock.mock.calls[0];
        expect(String(url)).toBe("https://api.fish.audio/v1/tts");
        expect((init as RequestInit).headers).toMatchObject({
            Authorization: "Bearer fa-secret",
            "Content-Type": "application/json",
            model: "s3-pro-free",
        });
        const body = JSON.parse((init as RequestInit).body as string);
        expect(body).toEqual({
            text: "[whispering] 你好，欢迎使用语音合成。",
            reference_id: "ref-voice-001",
            format: "mp3",
            mp3_bitrate: 128,
            normalize: true,
            prosody: { speed: 1.2, volume: -3 },
            temperature: 0.6,
            top_p: 0.8,
        });
        expect(body.model).toBeUndefined();

        expect(state.saveSessionAudio).toHaveBeenCalledTimes(1);
        const [data, ext, sessionId] = state.saveSessionAudio.mock.calls[0];
        expect(ext).toBe("mp3");
        expect(sessionId).toBe("tts-agent-speech-sid");
        expect(data.length).toBe(64);

        const outputText = (result.output as Array<{ text: string }>)[0].text;
        expect(outputText).toContain("通过 Fish Audio 合成语音成功。");
        expect(outputText).toContain("/assets/agents/tts-agent/sessions/tts-agent-speech-sid/audio/sound-1.mp3");
        expect(result.details).toMatchObject({
            provider: "fishaudio",
            url: "/assets/agents/tts-agent/sessions/tts-agent-speech-sid/audio/sound-1.mp3",
            mimeType: "audio/mpeg",
            bytes: 64,
        });
    });

    it("defaultSpeechProvider 留空时随机命中已配置语音提供商；显式 provider 亦可路由", async () => {
        state.config = { providers: { fishaudio: { apiKey: "fa-key" } } };
        fetchMock
            .mockResolvedValueOnce(new Response(mp3Bytes(), { status: 200, headers: { "content-type": "audio/mpeg" } }))
            .mockResolvedValueOnce(new Response(mp3Bytes(), { status: 200, headers: { "content-type": "audio/mpeg" } }));

        const r1 = await execSpeech({ text: "hello" });
        expect(r1.details).toMatchObject({ provider: "fishaudio" });

        const r2 = await execSpeech({ text: "world", provider: "fishaudio" });
        expect(r2.details).toMatchObject({ provider: "fishaudio" });
    });

    it("未知 provider 或传入声效/音乐 provider：抛错并给出跨工具改用提示", async () => {
        state.config = {
            providers: {
                elevenlabs: { apiKey: "el" },
                stepmusic: { apiKey: "sm" },
                fishaudio: { apiKey: "fa" },
            },
        };

        await expect(execSpeech({ text: "hi", provider: "nope" })).rejects.toThrow(
            /未知的语音提供商：nope.*fishaudio/s,
        );
        await expect(execSpeech({ text: "hi", provider: "elevenlabs" })).rejects.toThrow(
            /未知的语音提供商：elevenlabs.*generate_sound.*fishaudio/s,
        );
        await expect(execSpeech({ text: "hi", provider: "stepaudio" })).rejects.toThrow(
            /未知的语音提供商：stepaudio.*generate_sound.*fishaudio/s,
        );
        await expect(execSpeech({ text: "hi", provider: "stepmusic" })).rejects.toThrow(
            /未知的语音提供商：stepmusic.*generate_music.*fishaudio/s,
        );
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it("未配置任何语音提供商 / 显式指定未配置密钥 / defaultSpeechProvider 失效均直接报错", async () => {
        // 仅配置声效提供商，无语音提供商
        state.config = { providers: { elevenlabs: { apiKey: "el" } } };
        await expect(execSpeech({ text: "hi" })).rejects.toThrow(/未配置任何可用的语音提供商.*Fish Audio/);

        // 显式指定未配置密钥的 fishaudio
        await expect(execSpeech({ text: "hi", provider: "fishaudio" })).rejects.toThrow(
            /Fish Audio（fishaudio）未配置 API 密钥/,
        );

        // defaultSpeechProvider 显式指定但未配置密钥
        state.config = { defaultSpeechProvider: "fishaudio", providers: {} };
        await expect(execSpeech({ text: "hi" })).rejects.toThrow(/默认语音提供商 Fish Audio（fishaudio）未配置 API 密钥/);

        // defaultSpeechProvider 显式指定未注册 ID
        state.config = { defaultSpeechProvider: "ghost", providers: { fishaudio: { apiKey: "fa" } } };
        await expect(execSpeech({ text: "hi" })).rejects.toThrow(/默认语音提供商（ghost）未注册/);

        expect(fetchMock).not.toHaveBeenCalled();
    });

    it("存盘失败与身份缺失：不抛错，结果文本如实反馈保存失败且不提供地址", async () => {
        state.config = { providers: { fishaudio: { apiKey: "fa-key" } } };
        state.saveSessionAudio.mockReset().mockRejectedValueOnce(new Error("disk full"));
        fetchMock.mockResolvedValueOnce(
            new Response(mp3Bytes(), { status: 200, headers: { "content-type": "audio/mpeg" } }),
        );

        const r1 = await execSpeech({ text: "保存失败测试" });
        const t1 = (r1.output as Array<{ text: string }>)[0].text;
        expect(t1).toContain("保存失败");
        expect(t1).toContain("disk full");
        expect(t1).not.toContain("/assets/");
        expect(r1.details).toMatchObject({ provider: "fishaudio", url: undefined });

        // 身份缺失
        state.saveSessionAudio.mockReset().mockImplementation(async (_data: unknown, _ext: string, sid: string) => {
            if (!sid) throw new Error('Invalid session id for audio dir: ""');
            return { absPath: "/x", url: "/assets/x.mp3" };
        });
        fetchMock.mockResolvedValueOnce(
            new Response(mp3Bytes(), { status: 200, headers: { "content-type": "audio/mpeg" } }),
        );

        const r2 = await execSpeech({ text: "身份缺失测试" }, { identity: "none" });
        const t2 = (r2.output as Array<{ text: string }>)[0].text;
        expect(t2).toContain("保存失败");
        expect(t2).toContain("Invalid session id");
        expect(t2).not.toContain("/assets/");
    });

    it("上游 HTTP 402 错误直接向 LLM 传播，不触发存盘", async () => {
        state.config = { providers: { fishaudio: { apiKey: "fa-key" } } };
        fetchMock.mockResolvedValueOnce(
            new Response(JSON.stringify({ status: 402, message: "Insufficient credit" }), { status: 402 }),
        );

        await expect(execSpeech({ text: "额度测试" })).rejects.toThrow(/HTTP 402.*s3-pro-free.*Insufficient credit/s);
        expect(state.saveSessionAudio).not.toHaveBeenCalled();
    });

    it("运行时参数防御：非字符串 text/voice 与越界数值拦截；空白 voice 规范化为 undefined", async () => {
        state.config = { providers: { fishaudio: { apiKey: "fa-key" } } };

        await expect(execSpeech({ text: 123 })).rejects.toThrow(/要合成语音的文本（text）不能为空/);
        await expect(execSpeech({ text: "hi", voice: 999 })).rejects.toThrow(/音色 ID（voice）必须是字符串/);
        await expect(execSpeech({ text: "hi", speed: 5 })).rejects.toThrow(/speed.*0\.5 到 2/);
        expect(fetchMock).not.toHaveBeenCalled();

        fetchMock.mockResolvedValueOnce(
            new Response(mp3Bytes(), { status: 200, headers: { "content-type": "audio/mpeg" } }),
        );
        const api = makeApi();
        await createGenerateSpeechTool().execute({ text: "hi", voice: "   " }, api, CTX);
        expect((api as any).details).toHaveBeenCalledWith(
            { provider: "fishaudio", voice: undefined },
            CTX,
        );
        const body = JSON.parse((fetchMock.mock.calls[0][1] as RequestInit).body as string);
        expect("reference_id" in body).toBe(false);
    });
});


it("generate_speech selects Deepgram default, uses host socket and saves WAV through existing media path",async()=>{
    state.config={defaultSpeechProvider:"deepgram",providers:{deepgram:{apiKey:"synthetic-tool-key"},fishaudio:{apiKey:"unused-fish"}}};
    const sent: string[]=[];
    let receive: (data:string|Uint8Array)=>void=()=>{};
    const host={createWebSocket:vi.fn(()=>{
        queueMicrotask(()=>{
            receive('{"type":"Connected"}');
            receive(new Uint8Array([1,2]));
            receive('{"type":"SpeechMetadata"}');
        });
        return {send:(v:string)=>sent.push(v),close:vi.fn(),ping:vi.fn(),onOpen:()=>()=>{},onMessage:(f:typeof receive)=>{receive=f;return ()=>{};},onClose:()=>()=>{},onError:()=>()=>{}};
    })} as unknown as ExtensionContext["host"];
    state.saveSessionAudio.mockResolvedValue({absPath:"/tmp/fixture.wav",url:"/assets/fixture.wav"});
    const tool=_createGenerateSpeechTool({...mockCtx,host});
    await tool.execute({text:"fixture"},makeApi(),CTX);
    expect(host.createWebSocket).toHaveBeenCalledWith(expect.stringContaining("/v2/speak?"),{headers:{Authorization:"Token synthetic-tool-key"}});
    expect(sent).toContain('{"type":"Speak","text":"fixture"}');
    expect(sent).toContain('{"type":"Flush"}');
    expect(state.saveSessionAudio).toHaveBeenCalledWith(expect.anything(),"wav",expect.any(String));
    const bytes=state.saveSessionAudio.mock.calls.at(-1)?.[0] as Buffer;
    expect(bytes.toString("ascii",0,4)).toBe("RIFF");
});
