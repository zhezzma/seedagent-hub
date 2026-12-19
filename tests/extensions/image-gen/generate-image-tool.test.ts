/**
 * generate_image 工具 images 参数（基于指定路径的图画图）的 execute 层测试：
 * - editable 模型 + images：加载校验后的输入图并透传给生成函数
 * - 非 editable 模型 + images：直接抛错引导换模型
 * - generateType=openai + editable + images：透传给 generateOpenai 走 /images/edits 图生图
 *
 * T11-B 官方形态：工具 defineTool 直出，execute(args, api, context)——sessionId 自
 * api.conversationId；分支上下文经 agentHost 惰性现取（文件级 mock）；进度经
 * api.output/api.details；apiConfig 走 ModelBridge。
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import { initImageGenTestContext } from "./setup-ctx.js";

const { state } = vi.hoisted(() => ({
    state: {
        // 模型列表按用例切换（types mock 在 hoisted 阶段引用 state）；
        models: [
            { model: "gemini-image", provider: "test-provider", generateType: "gemini-chat", description: "editable gemini", editable: true },
            { model: "imagen", provider: "test-provider", generateType: "openai", description: "non-editable imagen", editable: false },
            { model: "weird-editable", provider: "test-provider", generateType: "openai", description: "openai editable", editable: true },
        ] as Array<Record<string, any>>,
        generateGeminiChat: vi.fn(async (): Promise<Array<{ data: string; mimeType: string }>> => [
            { data: "abc", mimeType: "image/png" },
        ]),
        generateOpenai: vi.fn(async (): Promise<Array<{ data: string; mimeType: string }>> => [
            { data: "abc", mimeType: "image/png" },
        ]),
        saveSessionImage: vi.fn(async () => ({
            absPath: "/tmp/test.png",
            url: "/assets/images/session/test-sid/image-test.png",
        })),
        loadInputImageBytesAsync: vi.fn(async () => ({
            data: Buffer.from("aGVsbG8=", "base64"),
            mimeType: "image/png",
        })),
        compressForUpstream: vi.fn(async (image: { data: string | Uint8Array; mimeType: string }) => ({
            data: typeof image.data === "string"
                ? image.data
                : Buffer.from(image.data.buffer, image.data.byteOffset, image.data.byteLength).toString("base64"),
            mimeType: image.mimeType,
        })),
        getAgentImageCompressionConfig: vi.fn(() => ({
            enabled: true,
            maxWidth: 2000,
            maxHeight: 2000,
            maxBytes: 4718592,
        })),
    },
}));

vi.mock("@/extensions/image-gen/generate-openai.js", () => ({
    generateOpenai: state.generateOpenai,
}));
vi.mock("@/extensions/image-gen/image-compress.js", () => ({
    compressForUpstream: state.compressForUpstream,
    getAgentImageCompressionConfig: state.getAgentImageCompressionConfig,
}));
vi.mock("@/extensions/image-gen/generate-gemini-chat.js", () => ({
    generateGeminiChat: state.generateGeminiChat,
}));
vi.mock("@/extensions/image-gen/generate-openai-chat.js", () => ({
    generateOpenaiChat: vi.fn(),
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
        // 复刻真实复合 ID 语义（provider/model，取第一个 "/" 分隔），防止 mock 用旧裸语义遮蔽 execute 层契约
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
const NON_EDITABLE_IMAGEN = {
    model: "imagen",
    provider: "test-provider",
    generateType: "openai",
    description: "non-editable imagen",
    editable: false,
};
/** openai + editable：仅 URL 出图中转站（如 gpt-image 系列）的合法配置，images 参数走 /images/edits 图生图 */
const EDITABLE_OPENAI = { ...NON_EDITABLE_IMAGEN, model: "weird-editable", editable: true };

/** getAgentImageCompressionConfig mock 的固定返回值（对齐 DEFAULT_IMAGE_COMPRESSION） */
const AGENT_COMPRESSION = { enabled: true, maxWidth: 2000, maxHeight: 2000, maxBytes: 4718592 };

/** 官方 ToolExecutionApi 桩（sessionId 自 api.conversationId；进度经 output/details）。 */
function makeApi() {
    return {
        conversationId: "test-sid",
        models: {
            // 步骤 2：Models 正门桩——getProvider 查回 provider 桩（dispatchGenerate 自持构造
            // ImageModel，不再目录查询）；generateImages 分派真适配器并模拟 applyAuth 的 apiKey 注入
            getProvider: vi.fn(() => ({ id: "test-provider", baseUrl: "http://localhost", getModels: () => [] })),
            generateImages: vi.fn(async (model: any, context: any, options: any) => {
                const adapters = await import("@/extensions/image-gen/images-adapters.js");
                // api 名带 image-gen/ 前缀（扩展注册表 IMAGE_API_BY_GENERATE_TYPE 的真名）
                const impl = model.api === "image-gen/gemini-chat-images"
                    ? adapters.generateGeminiChatImages
                    : model.api === "image-gen/openai-chat-images"
                        ? adapters.generateOpenaiChatImages
                        : adapters.generateOpenaiImages;
                return impl(model, context, { ...options, apiKey: options?.apiKey ?? "key" });
            }),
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

describe("generate_image images 参数", () => {
    beforeEach(async () => {
        state.models = [EDITABLE_GEMINI, NON_EDITABLE_IMAGEN, EDITABLE_OPENAI];
        const ctx = initImageGenTestContext({
            config: { imageModels: state.models },
            media: {
                loadInputImageBytesAsync: state.loadInputImageBytesAsync,
            },
            sessions: {
                readAgentId: async () => "img-agent",
                resolveSessionScopeId: async (_read: unknown, conversationId: unknown) => String(conversationId),
                branchEntries: async () => [],
                postCustomEntry: async () => undefined,
            },
        });
        await activate(ctx);
    });

    it("editable 模型：异步加载输入图原始字节并经压缩透传给生成函数，details 带原始地址", async () => {
        const rawBytes = Buffer.from("aGVsbG8=", "base64");
        state.models = [EDITABLE_GEMINI];
        state.loadInputImageBytesAsync.mockClear().mockResolvedValue({ data: rawBytes, mimeType: "image/png" });
        state.compressForUpstream.mockClear();
        state.generateGeminiChat.mockClear();

        const result = await exec(
            { prompt: "改成油画风格", model: "test-provider/gemini-image", images: ["/assets/images/session/test-sid/src.png"] },
        );

        // 异步加载校验过的输入图原始字节直接喂进压缩层（跳过双重 base64）
        expect(state.loadInputImageBytesAsync).toHaveBeenCalledWith("/assets/images/session/test-sid/src.png");
        // 工具入口解析 per-agent 压缩配置（AgentConfig.imageCompression 单一事实源）
        expect(state.getAgentImageCompressionConfig).toHaveBeenCalledTimes(1);
        expect(state.compressForUpstream).toHaveBeenCalledWith({ data: rawBytes, mimeType: "image/png" }, AGENT_COMPRESSION);
        expect(state.generateGeminiChat).toHaveBeenCalledTimes(1);
        const inputImagesArg = state.generateGeminiChat.mock.calls[0][6];
        expect(inputImagesArg).toEqual([{ data: "aGVsbG8=", mimeType: "image/png" }]);

        expect(result.details.inputImages).toEqual(["/assets/images/session/test-sid/src.png"]);
        expect(result.details.imageUrls).toBeDefined();
    });

    it("压缩层替换后的图（含 mimeType 转换）进入生成函数，原图不回传", async () => {
        const bigBytes = Buffer.from("big-png-raw");
        state.models = [EDITABLE_GEMINI];
        state.loadInputImageBytesAsync.mockClear().mockResolvedValue({ data: bigBytes, mimeType: "image/png" });
        state.compressForUpstream.mockClear().mockResolvedValueOnce({ data: "small-jpeg-base64", mimeType: "image/jpeg" });
        state.generateGeminiChat.mockClear();

        await exec(
            { prompt: "改成油画风格", model: "test-provider/gemini-image", images: ["/assets/images/session/test-sid/big.png"] },
        );

        expect(state.compressForUpstream).toHaveBeenCalledWith({ data: bigBytes, mimeType: "image/png" }, AGENT_COMPRESSION);
        const inputImagesArg = state.generateGeminiChat.mock.calls[0][6];
        expect(inputImagesArg).toEqual([{ data: "small-jpeg-base64", mimeType: "image/jpeg" }]);
    });

    it("非 editable 模型传 images 直接抛错，不调用任何生成函数", async () => {
        state.models = [NON_EDITABLE_IMAGEN];
        state.loadInputImageBytesAsync.mockClear();

        await expect(exec(
            { prompt: "改成油画风格", model: "test-provider/imagen", images: ["/assets/images/session/test-sid/src.png"] },
        )).rejects.toThrow(/未配置为可编辑模型/);

        expect(state.loadInputImageBytesAsync).not.toHaveBeenCalled();
    });

    it("generateType=openai 且配了 editable：输入图透传给 generateOpenai 走 /images/edits 图生图", async () => {
        state.models = [EDITABLE_OPENAI];
        state.loadInputImageBytesAsync.mockClear().mockResolvedValue({ data: Buffer.from("aGVsbG8=", "base64"), mimeType: "image/png" });
        state.generateOpenai.mockClear();

        const result = await exec(
            { prompt: "改成油画风格", model: "test-provider/weird-editable", images: ["/assets/images/session/test-sid/src.png"] },
        );

        expect(state.loadInputImageBytesAsync).toHaveBeenCalledWith("/assets/images/session/test-sid/src.png");
        expect(state.generateOpenai).toHaveBeenCalledTimes(1);
        const inputImagesArg = state.generateOpenai.mock.calls[0][6];
        expect(inputImagesArg).toEqual([{ data: "aGVsbG8=", mimeType: "image/png" }]);
        expect(result.details.inputImages).toEqual(["/assets/images/session/test-sid/src.png"]);
    });

    it("images 全为空白字符串时抛错而非退化成纯文生图", async () => {
        state.models = [EDITABLE_GEMINI];
        state.loadInputImageBytesAsync.mockClear();
        state.generateGeminiChat.mockClear();

        await expect(exec(
            { prompt: "画一只猫", model: "test-provider/gemini-image", images: ["   "] },
        )).rejects.toThrow(/全部无效/);

        expect(state.loadInputImageBytesAsync).not.toHaveBeenCalled();
        expect(state.generateGeminiChat).not.toHaveBeenCalled();
    });

    it("不传 images 时不加载输入图，行为与原纯文生图一致", async () => {
        state.models = [EDITABLE_GEMINI];
        state.loadInputImageBytesAsync.mockClear();
        state.generateGeminiChat.mockClear();

        const result = await exec(
            { prompt: "画一只猫", model: "test-provider/gemini-image" },
        );

        expect(state.loadInputImageBytesAsync).not.toHaveBeenCalled();
        const inputImagesArg = state.generateGeminiChat.mock.calls[0][6];
        expect(inputImagesArg).toEqual([]);
        expect(result.details.inputImages).toBeUndefined();
    });
});

describe("generate_image 存盘锚定", () => {
    it("存盘锚定 api.conversationId（官方形态：会话 id 恒可得）", async () => {
        state.models = [EDITABLE_GEMINI];
        state.generateGeminiChat.mockClear();
        state.saveSessionImage.mockClear();

        const result = await exec(
            { prompt: "画一只猫", model: "test-provider/gemini-image" },
        );

        expect(state.saveSessionImage).toHaveBeenCalledWith("abc", "image/png", "img-agent-test-sid");
        expect(result.details.savedCount).toBe(1);
        expect(result.details.failedCount).toBe(0);
        expect(String((result.output as Array<{ text: string }>)[0].text)).toContain("/assets/images/session/test-sid/image-test.png");
    });
});
