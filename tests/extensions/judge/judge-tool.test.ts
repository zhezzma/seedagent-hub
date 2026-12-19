import { beforeEach, describe, expect, it, vi } from "vitest";

const { state, loadInputImageBytesAsync, compressImageForUpstream } = vi.hoisted(() => ({
    state: {
        resolveModel: vi.fn(),
        classify: vi.fn(),
        warn: vi.fn(),
        extensionConfig: {} as Record<string, unknown>,
        readAgentId: vi.fn(async () => undefined as string | undefined),
        resolveSessionScopeId: vi.fn(async (_api: unknown, cid: unknown) => String(cid)),
    },
    loadInputImageBytesAsync: vi.fn(),
    compressImageForUpstream: vi.fn(async (image: { data: string | Uint8Array; mimeType: string }) => ({
        data: typeof image.data === "string"
            ? image.data
            : Buffer.from(image.data.buffer, image.data.byteOffset, image.data.byteLength).toString("base64"),
        mimeType: image.mimeType,
    })),
}));

vi.mock("@/extensions/judge/image-upstream.js", () => ({
    compressImageForUpstream: (image: { data: string | Uint8Array; mimeType: string }, limits?: unknown) =>
        compressImageForUpstream(image, limits),
}));

import { configureJudgeConfig } from "@/extensions/judge/provider.js";
import { buildJudgeToolRegistration, configureJudgeTool } from "@/extensions/judge/judge-tool.js";

function classifierResolved(input: string[] = ["text"]) {
    return {
        type: "classifier",
        model: {
            type: "classifier", id: "my-jev", name: "my-jev", api: "typesafe-system-one",
            provider: "my-gateway", baseUrl: "https://x/", input,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 128000,
        },
        models: { classify: state.classify },
    };
}

function getExecute() {
    const tool = buildJudgeToolRegistration() as unknown as {
        execute: (args: unknown, api: unknown, context: unknown) => Promise<Record<string, any>>;
    };
    return tool.execute;
}

function apiFixture() {
    return { conversationId: "7", snapshot: vi.fn(async () => undefined) };
}

const VALID_ARGS = {
    state: "some state",
    questions: { verdict: { type: "bool", instructions: "is it true" } },
};

describe("judge 工具（structuredOutput 契约现场）", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        state.extensionConfig = {};
        state.readAgentId.mockResolvedValue(undefined);
        state.resolveSessionScopeId.mockImplementation(async (_api, cid) => String(cid));
        compressImageForUpstream.mockImplementation(async (image: { data: string | Uint8Array; mimeType: string }) => ({
            data: typeof image.data === "string"
                ? image.data
                : Buffer.from(image.data.buffer, image.data.byteOffset, image.data.byteLength).toString("base64"),
            mimeType: image.mimeType,
        }));
        configureJudgeConfig({
            get: () => state.extensionConfig.judge,
            update: (updater) => {
                const next = updater(state.extensionConfig.judge ?? {});
                state.extensionConfig.judge = next;
                return next;
            },
        } as never);
        configureJudgeTool({
            models: { resolveModel: state.resolveModel } as never,
            sessions: {
                readAgentId: state.readAgentId,
                resolveSessionScopeId: state.resolveSessionScopeId,
            } as never,
            host: {
                media: { loadInputImageBytesAsync },
            } as never,
            log: { warn: state.warn } as never,
        });
    });

    it("成功：structuredOutput 携带 model/provider/answers/usage，output 同内容 JSON", async () => {
        state.extensionConfig.judge = { defaultModel: "my-gateway/my-jev" };
        state.resolveModel.mockResolvedValue(classifierResolved());
        state.classify.mockResolvedValue({
            api: "typesafe-system-one",
            provider: "my-gateway",
            model: "my-jev",
            answers: { verdict: { type: "bool", probability: 0.9 } },
            usage: { input: 42, output: 7 },
            stopReason: "stop",
            timestamp: Date.now(),
        });

        const result = await getExecute()(VALID_ARGS, apiFixture(), { abortSignal: undefined });

        expect(result.isError).toBeUndefined();
        expect(result.structuredOutput).toEqual({
            model: "my-jev",
            provider: "my-gateway",
            answers: { verdict: { type: "bool", probability: 0.9 } },
            usage: { input: 42, output: 7 },
        });
        expect(JSON.parse((result.output as Array<{ text: string }>)[0].text)).toEqual(result.structuredOutput);
    });

    it("sessionId：api 身份可解时透传 classify options（会话亲和）；身份缺失不传", async () => {
        state.extensionConfig.judge = { defaultModel: "my-gateway/my-jev" };
        state.resolveModel.mockResolvedValue(classifierResolved());
        state.classify.mockResolvedValue({
            api: "typesafe-system-one",
            provider: "my-gateway",
            model: "my-jev",
            answers: { verdict: { type: "bool", probability: 1 } },
            usage: { input: 1, output: 1 },
            stopReason: "stop",
            timestamp: Date.now(),
        });

        state.readAgentId.mockResolvedValueOnce("agent-1");
        await getExecute()(VALID_ARGS, apiFixture(), { abortSignal: undefined });
        expect(state.resolveSessionScopeId).toHaveBeenCalledWith(
            expect.objectContaining({ conversationId: "7" }),
            "7",
            expect.anything(),
        );
        expect(state.classify).toHaveBeenCalledWith(
            expect.anything(),
            expect.anything(),
            { sessionId: "agent-1-7" },
        );

        state.classify.mockClear();
        const result = await getExecute()(VALID_ARGS, apiFixture(), { abortSignal: undefined });
        expect(result.isError).toBeUndefined();
        expect(state.classify).toHaveBeenCalledWith(
            expect.anything(),
            expect.anything(),
            undefined,
        );
    });

    it("缺默认模型：isError + no_model（结构化契约完备）", async () => {
        const result = await getExecute()({ state: "s", questions: VALID_ARGS.questions }, apiFixture(), { abortSignal: undefined });

        expect(result.isError).toBe(true);
        expect(result.details).toMatchObject({ reason: "no_model" });
        expect(result.structuredOutput).toBeUndefined();
    });

    it("model 引用格式错误：isError + bad_model_ref", async () => {
        const result = await getExecute()({ ...VALID_ARGS, model: "no-slash" }, apiFixture(), { abortSignal: undefined });

        expect(result.isError).toBe(true);
        expect(result.details).toMatchObject({ reason: "bad_model_ref" });
    });

    it("模型解析失败：isError + model_unavailable（显式 provider+model 默认 fail-fast）", async () => {
        state.resolveModel.mockResolvedValue(null);

        const result = await getExecute()({ ...VALID_ARGS, model: "my-gateway/missing" }, apiFixture(), { abortSignal: undefined });

        expect(result.isError).toBe(true);
        expect(result.details).toMatchObject({ reason: "model_unavailable" });
        expect(state.resolveModel).toHaveBeenCalledWith({ provider: "my-gateway", model: "missing" });
    });

    it("classify 抛错：isError + classify_error", async () => {
        state.extensionConfig.judge = { defaultModel: "my-gateway/my-jev" };
        state.resolveModel.mockResolvedValue(classifierResolved());
        state.classify.mockRejectedValue(new Error("upstream 500"));

        const result = await getExecute()(VALID_ARGS, apiFixture(), { abortSignal: undefined });

        expect(result.isError).toBe(true);
        expect(result.details).toMatchObject({ reason: "classify_error" });
        expect((result.output as Array<{ text: string }>)[0].text).toContain("upstream 500");
    });

    it("images：text-only 裁判模型 → isError model_no_image_input（预检，不发请求）", async () => {
        state.extensionConfig.judge = { defaultModel: "my-gateway/my-jev" };
        state.resolveModel.mockResolvedValue(classifierResolved());

        const result = await getExecute()({ ...VALID_ARGS, images: ["/assets/a.png"] }, apiFixture(), { abortSignal: undefined });

        expect(result.isError).toBe(true);
        expect(result.details).toMatchObject({ reason: "model_no_image_input" });
        expect((result.output as Array<{ text: string }>)[0].text).toContain("不支持图片输入");
        expect(state.classify).not.toHaveBeenCalled();
        expect(loadInputImageBytesAsync).not.toHaveBeenCalled();
    });

    it("images：图片输入模型 → loadInputImageBytesAsync 异步加载原始字节后过压缩再随 context 透传 classify", async () => {
        const bytesA = new Uint8Array(Buffer.from("data-a"));
        const bytesB = new Uint8Array(Buffer.from("data-b"));
        state.extensionConfig.judge = { defaultModel: "my-gateway/my-jev" };
        state.resolveModel.mockResolvedValue(classifierResolved(["text", "image"]));
        state.classify.mockResolvedValue({
            api: "typesafe-system-one",
            provider: "my-gateway",
            model: "my-jev",
            answers: { verdict: { type: "bool", probability: 0.9 } },
            stopReason: "stop",
            timestamp: Date.now(),
        });
        loadInputImageBytesAsync.mockImplementation(async (url: string) => {
            if (url === "/assets/a.png") return { data: bytesA, mimeType: "image/png" };
            if (url === "/assets/b.jpg") return { data: bytesB, mimeType: "image/jpeg" };
            throw new Error(`找不到图片文件：${url}`);
        });
        compressImageForUpstream.mockImplementation(async (image: { data: string | Uint8Array; mimeType: string }) => ({
            data: image.data === bytesA ? "compressed-a" : "compressed:data-b",
            mimeType: image.mimeType,
        }));
        const result = await getExecute()({ ...VALID_ARGS, images: ["/assets/a.png", "/assets/b.jpg"] }, apiFixture(), { abortSignal: undefined });

        expect(result.isError).toBeUndefined();
        expect(compressImageForUpstream).toHaveBeenCalledTimes(2);
        expect(compressImageForUpstream).toHaveBeenCalledWith({ data: bytesA, mimeType: "image/png" }, expect.anything());
        const [, context] = state.classify.mock.calls[0];
        expect(context.images).toEqual([
            { type: "image", data: "compressed-a", mimeType: "image/png" },
            { type: "image", data: "compressed:data-b", mimeType: "image/jpeg" },
        ]);
    });

    it("images：加载失败 → isError classify_error 带原始地址（模型可纠正路径）", async () => {
        state.extensionConfig.judge = { defaultModel: "my-gateway/my-jev" };
        state.resolveModel.mockResolvedValue(classifierResolved(["text", "image"]));
        loadInputImageBytesAsync.mockRejectedValue(new Error("找不到图片文件：/assets/missing.png"));

        const result = await getExecute()({ ...VALID_ARGS, images: ["/assets/missing.png"] }, apiFixture(), { abortSignal: undefined });

        expect(result.isError).toBe(true);
        expect(result.details).toMatchObject({ reason: "classify_error" });
        expect((result.output as Array<{ text: string }>)[0].text).toContain("找不到图片文件：/assets/missing.png");
        expect(state.classify).not.toHaveBeenCalled();
    });
});
