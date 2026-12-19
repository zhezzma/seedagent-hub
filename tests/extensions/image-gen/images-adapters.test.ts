import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { generateOpenai } from "@/extensions/image-gen/generate-openai.js";
import { generateGeminiChat } from "@/extensions/image-gen/generate-gemini-chat.js";
import { generateOpenaiChat } from "@/extensions/image-gen/generate-openai-chat.js";
import {
    IMAGE_API_BY_GENERATE_TYPE,
    findRegisteredImageEntry,
    generateGeminiChatImages,
    generateOpenaiChatImages,
    generateOpenaiImages,
    imageGenImagesCapability,
    registerImageGenAdapters,
    splitContextInput,
} from "@/extensions/image-gen/images-adapters.js";
import { initImageGenTestContext } from "./setup-ctx.js";

const warnSpy = vi.fn();

vi.mock("@/extensions/image-gen/generate-openai.js", () => ({ generateOpenai: vi.fn() }));
vi.mock("@/extensions/image-gen/generate-gemini-chat.js", () => ({ generateGeminiChat: vi.fn() }));
vi.mock("@/extensions/image-gen/generate-openai-chat.js", () => ({ generateOpenaiChat: vi.fn() }));

const mockGenerateOpenai = vi.mocked(generateOpenai);
const mockGenerateGeminiChat = vi.mocked(generateGeminiChat);
const mockGenerateOpenaiChat = vi.mocked(generateOpenaiChat);

/** 两张输入图（data 为 base64 片段，形态与真实链路一致） */
const TWO_INPUT_IMAGES = [
    { data: "AAA", mimeType: "image/png" },
    { data: "BBB", mimeType: "image/jpeg" },
];

/** ImageModel 夹具（ModelBridge.applyImageRegistrations 组装形态；baseUrl 等由桥接层解析） */
function imageModelFixture(id: string, api: string, provider: string, baseUrl: string) {
    return {
        type: "image", id, name: id, api, provider, baseUrl,
        input: ["text", "image"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        output: ["image"],
    };
}

/** openai 生成类型的标准 ImageModel 夹具 */
function openaiModel(overrides: Record<string, unknown> = {}) {
    return { ...imageModelFixture("gpt-image-2.5", "openai-images", "image-relay", "https://relay.example/v1"), ...overrides };
}

/** gemini-chat 生成类型的标准 ImageModel 夹具 */
function geminiChatModel() {
    return imageModelFixture("google/gemini-3-pro-image", "gemini-chat-images", "vercel-ai-gateway", "https://gw.example/v1");
}

/** openai-chat 生成类型的标准 ImageModel 夹具 */
function openaiChatModel() {
    return imageModelFixture("gpt-image-2.5", "openai-chat-images", "image-relay", "https://relay.example/v1");
}

/** 标准协议输入：一个 Text + 两张图 */
function standardContext() {
    return {
        input: [
            { type: "text" as const, text: "把这张图变成油画" },
            ...TWO_INPUT_IMAGES.map((img) => ({ type: "image" as const, data: img.data, mimeType: img.mimeType })),
        ],
    };
}

describe("IMAGE_API_BY_GENERATE_TYPE（自 images-protocol 并入）", () => {
    it("三种 generateType 的 api 名与注册名逐字一致（image-gen/ 前缀命名空间）", () => {
        expect(IMAGE_API_BY_GENERATE_TYPE).toEqual({
            "openai": "image-gen/openai-images",
            "gemini-chat": "image-gen/gemini-chat-images",
            "openai-chat": "image-gen/openai-chat-images",
        });
    });

    it("splitContextInput：第一个 Text 是 prompt、全部 Image 是输入图、多 Text 换行拼接、零 Text 抛错", () => {
        const { prompt, inputImages } = splitContextInput({
            input: [
                { type: "text", text: "一只猫" },
                { type: "image", data: "AAA", mimeType: "image/png" },
                { type: "text", text: "油画风" },
            ],
        } as any);
        expect(prompt).toBe("一只猫\n油画风");
        expect(inputImages).toEqual([{ data: "AAA", mimeType: "image/png" }]);
        expect(() => splitContextInput({ input: [{ type: "image", data: "A", mimeType: "image/png" }] } as any)).toThrow(/prompt/);
    });
});

describe("registerImageGenAdapters（向模型层注册）", () => {
    beforeEach(() => {
        warnSpy.mockClear();
        initImageGenTestContext({
            config: {
                imageModels: [
                    { model: "gpt-image-2.5", provider: "image-relay", generateType: "openai" },
                    { model: "gpt-image-2.5-edit", provider: "image-relay", generateType: "openai", editable: true },
                    { model: "gemini-image", provider: "vercel-ai-gateway", generateType: "gemini-chat" },
                ],
            },
            log: { info: () => {}, warn: warnSpy, error: () => {}, debug: () => {}, agent: () => {}, task: () => {} },
        });
    });
    afterEach(() => {
        vi.restoreAllMocks();
    });

    it("images 能力返回窄面纯函数对象（appliesTo/resolve）", () => {
        const cap = registerImageGenAdapters();
        expect(cap).toBe(imageGenImagesCapability);
        expect(Object.keys(imageGenImagesCapability).sort()).toEqual(["appliesTo", "resolve"]);
    });

    it("image 模型条目按 provider 分组注册（id/api/editable 逐字段透传）", () => {
        registerImageGenAdapters();

        // 条目进扩展自持注册表（ImageModelEntry 形状），provider 分组；api 名取
        // IMAGE_API_BY_GENERATE_TYPE 唯一真相；editable 仅显式配置时为 true
        expect(findRegisteredImageEntry("image-relay", "gpt-image-2.5")).toEqual({
            id: "gpt-image-2.5",
            api: "image-gen/openai-images",
        });
        expect(findRegisteredImageEntry("image-relay", "gpt-image-2.5-edit")).toEqual({
            id: "gpt-image-2.5-edit",
            api: "image-gen/openai-images",
            editable: true,
        });
        expect(findRegisteredImageEntry("vercel-ai-gateway", "gemini-image")).toEqual({
            id: "gemini-image",
            api: "image-gen/gemini-chat-images",
        });
    });

    it("重复调用幂等：扩展注册表条目无重复 id；能力分派纯查表（目录结构性不可写）", () => {
        registerImageGenAdapters();
        registerImageGenAdapters();
        registerImageGenAdapters();

        // 扩展自持注册表幂等：重复注册不累积，条目按 provider 全量替换
        expect(findRegisteredImageEntry("image-relay", "gpt-image-2.5")).toBeTruthy();
        expect(findRegisteredImageEntry("image-relay", "no-such-model")).toBeUndefined();
        // 能力分派语义：appliesTo 按 provider 注册表命中；resolve 按 api 命中/未命中
        expect(imageGenImagesCapability.appliesTo("image-relay")).toBe(true);
        expect(imageGenImagesCapability.appliesTo("unknown-provider")).toBe(false);
        expect(imageGenImagesCapability.resolve("image-gen/openai-images")).toBeTypeOf("function");
        expect(imageGenImagesCapability.resolve("image-gen/no-such-api")).toBeUndefined();
        // 内置 api 名（openrouter-images）不命中扩展能力 → 桥回落 base 原生实现
        expect(imageGenImagesCapability.resolve("openrouter-images")).toBeUndefined();
    });

    it("非法 generateType（配置拼错）条目跳过并告警，不产生 api:undefined 坏条目", () => {
        initImageGenTestContext({
            config: {
                imageModels: [
                    { model: "good", provider: "p1", generateType: "openai" },
                    { model: "bad", provider: "p1", generateType: "opeenai" },
                ],
            },
            log: { info: () => {}, warn: warnSpy, error: () => {}, debug: () => {}, agent: () => {}, task: () => {} },
        });
        registerImageGenAdapters();
        expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('generateType "opeenai" 非法'));
    });
});

describe("generateOpenaiImages 签名转换", () => {
    beforeEach(() => {
        mockGenerateOpenai.mockReset();
    });

    it("协议输入与 options 逐字段转换并包装 AssistantImages", async () => {
        const controller = new AbortController();
        mockGenerateOpenai.mockResolvedValue([
            { data: "X1", mimeType: "image/png" },
            { data: "X2", mimeType: "image/jpeg" },
        ]);

        const result = await generateOpenaiImages(
            openaiModel(),
            standardContext(),
            {
                apiKey: "k", signal: controller.signal, n: 2, quality: "high", responseFormat: "url", sizeFormat: "ratio",
                background: "transparent", complexity: "medium", moderation: "low", inputFidelity: "high",
                outputCompression: 80, size: "1536x864", frameCount: 6, frameDurationMs: 100,
            },
        );

        expect(mockGenerateOpenai).toHaveBeenCalledTimes(1);
        const call = mockGenerateOpenai.mock.calls[0] as unknown[];
        expect(call[0]).toEqual({ baseUrl: "https://relay.example/v1", apiKey: "k" });
        expect(call[1]).toMatchObject({ prompt: "把这张图变成油画", n: 2, quality: "high" });
        // 官方可选生成参数逐字段透传（不填默认，缺省归 generateOpenai 内部）
        expect(call[1]).toMatchObject({
            background: "transparent",
            complexity: "medium",
            moderation: "low",
            inputFidelity: "high",
            outputCompression: 80,
            size: "1536x864",
            frameCount: 6,
            frameDurationMs: 100,
        });
        // 未传字段透传 undefined（缺省归 generateOpenai 内部，双份默认会导致配置漂移）
        expect(call[2]).toBe("gpt-image-2.5");
        expect(call[3]).toBeUndefined(); // openai 类型不消费分支（占位参数）
        expect(call[4]).toBe(controller.signal);
        expect(call[5]).toBe("url"); // responseFormat 透传
        expect(call[6]).toEqual(TWO_INPUT_IMAGES);
        expect(call[7]).toBe("ratio"); // sizeFormat 透传

        expect(result.stopReason).toBe("stop");
        expect(result.api).toBe("openai-images");
        expect(result.output).toEqual([
            { type: "image", data: "X1", mimeType: "image/png" },
            { type: "image", data: "X2", mimeType: "image/jpeg" },
        ]);
    });

    it("不填业务默认：options 只传 apiKey 时全部透传 undefined", async () => {
        mockGenerateOpenai.mockResolvedValue([{ data: "X", mimeType: "image/png" }]);

        await generateOpenaiImages(openaiModel(), standardContext(), { apiKey: "k" });

        const params = mockGenerateOpenai.mock.calls[0][1] as Record<string, unknown>;
        expect(params.prompt).toBe("把这张图变成油画");
        expect(params.n).toBeUndefined();
        expect(params.quality).toBeUndefined();
        expect(params.aspectRatio).toBeUndefined();
        expect(params.safetyFilterLevel).toBeUndefined();
        expect(params.outputFormat).toBeUndefined();
        expect(params.safetyTolerance).toBeUndefined();
        // 官方可选生成参数同样不填默认（双份默认会导致配置漂移）
        expect(params.background).toBeUndefined();
        expect(params.complexity).toBeUndefined();
        expect(params.moderation).toBeUndefined();
        expect(params.inputFidelity).toBeUndefined();
        expect(params.outputCompression).toBeUndefined();
        expect(params.size).toBeUndefined();
        expect(params.frameCount).toBeUndefined();
        expect(params.frameDurationMs).toBeUndefined();
    });

    it("底层 reject 归一 error result；signal 已 abort 时归一 aborted", async () => {
        mockGenerateOpenai.mockRejectedValue(new Error("boom"));

        const failed = await generateOpenaiImages(openaiModel(), standardContext(), { apiKey: "k" });
        expect(failed.stopReason).toBe("error");
        expect(failed.errorMessage).toContain("boom");
        expect(failed.output).toEqual([]);

        const controller = new AbortController();
        controller.abort();
        mockGenerateOpenai.mockRejectedValue(new Error("boom"));
        const aborted = await generateOpenaiImages(openaiModel(), standardContext(), { apiKey: "k", signal: controller.signal });
        expect(aborted.stopReason).toBe("aborted");
        expect(aborted.errorMessage).toContain("boom");
    });

    it("apiKey 缺失返回 error result 而非向上抛", async () => {
        const result = await generateOpenaiImages(openaiModel(), standardContext(), {} as any);
        expect(result.stopReason).toBe("error");
        expect(result.errorMessage).toMatch(/No API key/);
        expect(mockGenerateOpenai).not.toHaveBeenCalled();
    });

    it("context 无文本 prompt 时归一 error result 而非向上抛", async () => {
        const result = await generateOpenaiImages(
            openaiModel(),
            { input: [{ type: "image", data: "A", mimeType: "image/png" }] },
            { apiKey: "k" },
        );
        expect(result.stopReason).toBe("error");
        expect(result.errorMessage).toMatch(/prompt/);
        expect(mockGenerateOpenai).not.toHaveBeenCalled();
    });
});

describe("generateGeminiChatImages 签名转换", () => {
    beforeEach(() => {
        mockGenerateGeminiChat.mockReset();
        // 隔离配置：defaultContextTurns 未配置（参照 generate-openai.test.ts 的 beforeEach 写法）
        initImageGenTestContext({ config: {} });
    });
    afterEach(() => {
        vi.restoreAllMocks();
    });

    it("branchEntries/contextTurns 原样透传（第 4/5 参）", async () => {
        mockGenerateGeminiChat.mockResolvedValue([{ data: "X", mimeType: "image/png" }]);
        const controller = new AbortController();
        const branchEntries = [{ role: "user" }];

        const result = await generateGeminiChatImages(
            geminiChatModel(),
            standardContext(),
            { apiKey: "k", signal: controller.signal, contextTurns: 3, branchEntries },
        );

        expect(mockGenerateGeminiChat).toHaveBeenCalledTimes(1);
        const call = mockGenerateGeminiChat.mock.calls[0] as unknown[];
        expect(call[0]).toEqual({ baseUrl: "https://gw.example/v1", apiKey: "k" });
        expect(call[1]).toBe("把这张图变成油画");
        expect(call[2]).toBe("google/gemini-3-pro-image");
        expect(call[3]).toBe(branchEntries);
        expect(call[4]).toBe(3);
        expect(call[5]).toBe(controller.signal);
        expect(call[6]).toEqual(TWO_INPUT_IMAGES);
        expect(result.stopReason).toBe("stop");
        expect(result.api).toBe("gemini-chat-images");
        expect(result.output).toEqual([{ type: "image", data: "X", mimeType: "image/png" }]);
    });

    it("contextTurns 缺省时解析扩展配置默认（未配置 → 1）", async () => {
        mockGenerateGeminiChat.mockResolvedValue([{ data: "X", mimeType: "image/png" }]);

        await generateGeminiChatImages(
            geminiChatModel(),
            standardContext(),
            { apiKey: "k", branchEntries: [] },
        );

        const call = mockGenerateGeminiChat.mock.calls[0] as unknown[];
        expect(call[4]).toBe(1);
    });

    it("apiKey 缺失返回 error result 而非向上抛", async () => {
        const result = await generateGeminiChatImages(geminiChatModel(), standardContext(), {} as any);
        expect(result.stopReason).toBe("error");
        expect(result.errorMessage).toMatch(/No API key/);
        expect(mockGenerateGeminiChat).not.toHaveBeenCalled();
    });
});

describe("generateOpenaiChatImages 签名转换", () => {
    beforeEach(() => {
        mockGenerateOpenaiChat.mockReset();
        initImageGenTestContext({ config: {} });
    });
    afterEach(() => {
        vi.restoreAllMocks();
    });

    it("responseFormat/sizeFormat/quality/aspectRatio 进第 5 参对象，branchEntries 进第 4 参", async () => {
        mockGenerateOpenaiChat.mockResolvedValue([{ data: "X", mimeType: "image/png" }]);
        const controller = new AbortController();
        const branchEntries = [{ role: "user" }];

        const result = await generateOpenaiChatImages(
            openaiChatModel(),
            standardContext(),
            {
                apiKey: "k", signal: controller.signal, quality: "high", aspectRatio: "1:1",
                contextTurns: 2, responseFormat: "url", sizeFormat: "ratio", branchEntries,
                n: 2, size: "1536x864", background: "transparent", complexity: "medium", moderation: "low",
                inputFidelity: "high", outputFormat: "webp", outputCompression: 80, frameCount: 6, frameDurationMs: 100,
            },
        );

        expect(mockGenerateOpenaiChat).toHaveBeenCalledTimes(1);
        const call = mockGenerateOpenaiChat.mock.calls[0] as unknown[];
        expect(call[0]).toEqual({ baseUrl: "https://relay.example/v1", apiKey: "k" });
        expect(call[1]).toBe("把这张图变成油画");
        expect(call[2]).toBe("gpt-image-2.5");
        expect(call[3]).toBe(branchEntries);
        expect(call[4]).toEqual({
            quality: "high",
            aspectRatio: "1:1",
            contextTurns: 2,
            responseFormat: "url",
            sizeFormat: "ratio",
            n: 2,
            size: "1536x864",
            background: "transparent",
            complexity: "medium",
            moderation: "low",
            inputFidelity: "high",
            outputFormat: "webp",
            outputCompression: 80,
            frameCount: 6,
            frameDurationMs: 100,
        });
        expect(call[5]).toBe(controller.signal);
        expect(call[6]).toEqual(TWO_INPUT_IMAGES);
        expect(result.stopReason).toBe("stop");
        expect(result.api).toBe("openai-chat-images");
        expect(result.output).toEqual([{ type: "image", data: "X", mimeType: "image/png" }]);
    });

    it("contextTurns 缺省时解析扩展配置默认（未配置 → 1）", async () => {
        mockGenerateOpenaiChat.mockResolvedValue([{ data: "X", mimeType: "image/png" }]);

        await generateOpenaiChatImages(
            openaiChatModel(),
            standardContext(),
            { apiKey: "k", responseFormat: "url", sizeFormat: "ratio", branchEntries: [] },
        );

        const call = mockGenerateOpenaiChat.mock.calls[0] as unknown[];
        expect((call[4] as Record<string, unknown>).contextTurns).toBe(1);
    });

    it("apiKey 缺失返回 error result 而非向上抛", async () => {
        const result = await generateOpenaiChatImages(openaiChatModel(), standardContext(), {} as any);
        expect(result.stopReason).toBe("error");
        expect(result.errorMessage).toMatch(/No API key/);
        expect(mockGenerateOpenaiChat).not.toHaveBeenCalled();
    });
});

describe("AssistantImages 骨架字段", () => {
    it("model/provider 字段来自 model 对象", async () => {
        mockGenerateOpenai.mockResolvedValue([
            { data: "X1", mimeType: "image/png" },
            { data: "X2", mimeType: "image/jpeg" },
        ]);

        const result = await generateOpenaiImages(openaiModel(), standardContext(), { apiKey: "k" });

        expect(result.model).toBe("gpt-image-2.5");
        expect(result.provider).toBe("image-relay");
        expect(result.timestamp).toBeTypeOf("number");
    });
});
