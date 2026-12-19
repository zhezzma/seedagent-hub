/**
 * dispatchGenerate（pi-ai Models 正门）错误路径与输出提取测试：
 * - stopReason "error"（errorMessage "boom"）→ execute 抛 /boom/（LLM 看到失败原因）
 * - stopReason "aborted" → execute 同样抛错（不得返回空数组静默成功——
 *   "用户中止"经 throw + abortSignal 由框架归类 interrupted，语义与迁移前 fetch reject 一致）
 * - stopReason "stop" + output 混合 Text/Image → 只提取 ImageContent 映射存盘
 *
 * mock 面：ToolExecutionApi.models（Models 桩：getProvider/generateImages）——
 * dispatchGenerate 自持构造 ImageModel（findRegisteredImageEntry 查扩展注册表 +
 * buildImageModel 从 provider 桩解析 baseUrl），auth 由 Models.applyAuth 注入
 * （本测试桩不注入，断言 dispatchGenerate 不传 apiKey）；扩展注册表在模块加载期
 * 从 mock 的 getModels() 注册（state.models 初始值即注册快照）。
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import { initImageGenTestContext } from "./setup-ctx.js";

const { state } = vi.hoisted(() => ({
    state: {
        models: [{
            model: "gemini-image",
            provider: "test-provider",
            generateType: "gemini-chat",
            description: "editable gemini",
            editable: true,
        }] as Array<Record<string, any>>,
        getProvider: vi.fn(() => ({
            id: "test-provider",
            baseUrl: "http://localhost",
            getModels: () => [],
        })),
        generateImages: vi.fn(),
        saveSessionImage: vi.fn(async () => ({
            absPath: "/tmp/test.png",
            url: "/assets/images/session/test-sid/image-test.png",
        })),
        loadInputImageBytesAsync: vi.fn(async () => ({ data: Buffer.from("aGVsbG8=", "base64"), mimeType: "image/png" })),
        readBranchEntries: vi.fn(async () => [{ role: "user", content: "branch-sentinel" }]),
    },
}));

vi.mock("@/extensions/image-gen/image-storage.js", async (importOriginal) => {
    const actual = await importOriginal<typeof import("@/extensions/image-gen/image-storage.js")>();
    return {
        ...actual,
        saveSessionImage: state.saveSessionImage,
    };
});
vi.mock("@/extensions/image-gen/types.js", async (importOriginal) => {
    const actual = await importOriginal<typeof import("@/extensions/image-gen/types.js")>();
    return {
        ...actual,
        getModels: () => state.models,
        // 复刻真实复合 ID 语义（provider/model，取第一个 "/" 分隔）
        findModelEntry: (id: string) => {
            const idx = id.indexOf("/");
            if (idx <= 0 || idx === id.length - 1) return undefined;
            return state.models.find((m: any) => m.provider === id.slice(0, idx) && m.model === id.slice(idx + 1));
        },
        pickRandomModel: () => (state.models[0] ? `${state.models[0].provider}/${state.models[0].model}` : undefined),
        buildModelDescription: () => "test",
        buildToolParams: actual.buildToolParams,
    };
});

import { activate, createGenerateImageTool } from "@/extensions/image-gen/index.js";

const EDITABLE_GEMINI = {
    model: "gemini-image",
    provider: "test-provider",
    generateType: "gemini-chat",
    description: "editable gemini",
    editable: true,
};

/** ModelBridge 组装形态的目录 ImageModel 桩（baseUrl 等由桥接层解析） */
const IMAGE_MODEL = {
    type: "image",
    id: "gemini-image",
    name: "gemini-image",
    api: "image-gen/gemini-chat-images",
    provider: "test-provider",
    baseUrl: "http://localhost",
    input: ["text", "image"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    output: ["image"],
};
state.getProvider;

/** 官方 ToolExecutionApi 桩（models 为 pi-ai Models 桩） */
function makeApi() {
    return {
        conversationId: "test-sid",
        models: {
            getProvider: state.getProvider,
            generateImages: state.generateImages,
        },
        async snapshot(token: unknown) {
            if ((token as any)?.definition?.kind === "seed.agentIdentity") return { agentId: "img-agent" };
            return undefined;
        },
        env: { cwd: "D:/tmp/ws" },
        output: vi.fn(),
        details: vi.fn(async () => {}),
        agent: vi.fn(async () => ({ model: undefined, thinkingLevel: "off", extensions: [], tools: [], sections: [] })),
    } as never;
}

const CTX = {} as never;

async function exec(params: any) {
    return createGenerateImageTool().execute(params, makeApi(), CTX);
}

/** 组装一个 AssistantImages 结果 */
function imagesResult(output: unknown[], stopReason: string, errorMessage?: string) {
    return {
        api: "gemini-chat-images",
        provider: "test-provider",
        model: "gemini-image",
        output,
        stopReason,
        ...(errorMessage ? { errorMessage } : {}),
        timestamp: Date.now(),
    };
}

describe("dispatchGenerate（pi-ai Models 正门）", () => {
    beforeEach(async () => {
        const ctx = initImageGenTestContext({
            config: { imageModels: state.models },
            media: {
                loadInputImageBytesAsync: state.loadInputImageBytesAsync,
            },
            sessions: {
                readAgentId: async () => "img-agent",
                resolveSessionScopeId: async (_read: unknown, conversationId: unknown) => String(conversationId),
                branchEntries: state.readBranchEntries,
                postCustomEntry: async () => undefined,
            },
        });
        await activate(ctx);
    });
    it("stopReason=error：execute 抛 errorMessage（LLM 看到失败原因，不静默成功）", async () => {
        state.models = [EDITABLE_GEMINI];
        state.generateImages.mockReset().mockResolvedValue(imagesResult([], "error", "boom"));

        await expect(exec({ prompt: "画一只猫", model: "test-provider/gemini-image" })).rejects.toThrow(/boom/);
    });

    it("stopReason=aborted：execute 同样抛错（不得返回空数组把用户中止变成成功 0 图）", async () => {
        state.models = [EDITABLE_GEMINI];
        state.generateImages.mockReset().mockResolvedValue(imagesResult([], "aborted", "用户中止"));

        await expect(exec({ prompt: "画一只猫", model: "test-provider/gemini-image" })).rejects.toThrow(/用户中止/);
    });

    it("stopReason=stop：组装标准 TextContent/ImageContent 的 ImagesContext 与 options 契约；混合 output 只提取图片存盘", async () => {
        state.models = [EDITABLE_GEMINI];
        state.generateImages.mockReset().mockResolvedValue(imagesResult(
            [
                { type: "text", text: "这是生成的图" },
                { type: "image", data: "IMG1", mimeType: "image/png" },
                { type: "image", data: "IMG2", mimeType: "image/jpeg" },
            ],
            "stop",
        ));
        state.saveSessionImage.mockClear();

        const result = await exec({ prompt: "画一只猫", model: "test-provider/gemini-image" });

        // 模型从目录解析（ModelBridge 组装的 ImageModel），generateImages 只收 ImageModel + context + options
        expect(state.generateImages).toHaveBeenCalledTimes(1);
        const [model, context, options] = state.generateImages.mock.calls[0];
        expect(model).toMatchObject({
            type: "image",
            id: "gemini-image",
            api: "image-gen/gemini-chat-images",
            provider: "test-provider",
            baseUrl: "http://localhost",
            input: ["text", "image"],
            output: ["image"],
        });
        // context.input 必须用标准 TextContent 形态（裸字符串会落到 pi-ai image 分支产出坏 payload）
        expect(context.input[0]).toEqual({ type: "text", text: "画一只猫" });
        // options 契约：不传 apiKey（Models.applyAuth 自动注入）；branchEntries 通道对 gemini-chat 原样透传
        expect(options.apiKey).toBeUndefined();
        expect(options.branchEntries).toEqual([{ role: "user", content: "branch-sentinel" }]);
        expect(options.n).toBeUndefined();
        expect(options.quality).toBeUndefined();

        // 混合 output 中的 TextContent 被丢弃，两张 ImageContent 全部存盘
        expect(state.saveSessionImage).toHaveBeenCalledTimes(2);
        expect(state.saveSessionImage).toHaveBeenCalledWith("IMG1", "image/png", "img-agent-test-sid");
        expect(state.saveSessionImage).toHaveBeenCalledWith("IMG2", "image/jpeg", "img-agent-test-sid");
        expect(result.details.savedCount).toBe(2);
        expect(result.details.failedCount).toBe(0);
    });

    it("目录未命中：execute 期不同步（注册在激活期一次性完成），直接抛明确配置指引", async () => {
        state.models = [EDITABLE_GEMINI];
        state.generateImages.mockReset();
        state.getProvider.mockReset().mockReturnValue(undefined);

        await expect(exec({ prompt: "画一只猫", model: "test-provider/gemini-image" })).rejects.toThrow(/未注册/);
        expect(state.generateImages).not.toHaveBeenCalled();
    });

    it("options 白名单透传 15 个 ToolParams 字段并置 signal 于其后：阻止 params 携带 signal/apiKey/headers 覆盖或越界透传", async () => {
        state.models = [EDITABLE_GEMINI];
        state.getProvider.mockReset().mockReturnValue({
            id: "test-provider",
            baseUrl: "http://localhost",
            getModels: () => [],
        });
        state.generateImages.mockReset().mockResolvedValue(imagesResult(
            [{ type: "image", data: "IMG", mimeType: "image/png" }],
            "stop",
        ));

        const realAbort = new AbortController();
        const forgedAbort = new AbortController();
        const tool = createGenerateImageTool();
        await tool.execute(
            {
                prompt: "画一只猫",
                model: "test-provider/gemini-image",
                contextTurns: 2,
                aspectRatio: "16:9",
                size: "1536x1024",
                quality: "high",
                n: 2,
                background: "transparent",
                complexity: "medium",
                moderation: "low",
                inputFidelity: "high",
                outputFormat: "png",
                outputCompression: 85,
                frameCount: 4,
                frameDurationMs: 120,
                safetyFilterLevel: "block_few",
                safetyTolerance: 3,
                // 越界/恶意注入字段：不得覆盖 signal，也不得透传到 ImagesOptions
                signal: forgedAbort.signal,
                apiKey: "sk-forged-key",
                headers: { Authorization: "Bearer forged" },
                extraArbitrary: "leak",
            } as any,
            makeApi(),
            { abortSignal: realAbort.signal } as never,
        );

        expect(state.generateImages).toHaveBeenCalledTimes(1);
        const [, , options] = state.generateImages.mock.calls[0];
        // 全部 15 个允许字段完整透传
        expect(options).toMatchObject({
            contextTurns: 2,
            aspectRatio: "16:9",
            size: "1536x1024",
            quality: "high",
            n: 2,
            background: "transparent",
            complexity: "medium",
            moderation: "low",
            inputFidelity: "high",
            outputFormat: "png",
            outputCompression: 85,
            frameCount: 4,
            frameDurationMs: 120,
            safetyFilterLevel: "block_few",
            safetyTolerance: 3,
        });
        // signal 来自 context.abortSignal，未被 params.signal 覆盖
        expect(options.signal).toBe(realAbort.signal);
        // 越界字段完全被剥离
        expect("apiKey" in options).toBe(false);
        expect("headers" in options).toBe(false);
        expect("extraArbitrary" in options).toBe(false);
    });
});
