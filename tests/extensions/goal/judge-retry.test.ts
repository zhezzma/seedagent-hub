import { beforeEach, describe, expect, it, vi } from "vitest";
import { configureGoalJudge, runJudge } from "@/extensions/goal/judge.js";

const state = {
    streamSimple: vi.fn(),
    resolveModel: vi.fn(),
    warn: vi.fn(),
    info: vi.fn(),
};

function makeResolved() {
    return {
        model: { provider: "p", id: "m" },
        models: { streamSimple: state.streamSimple },
    };
}

function textStream(text: string) {
    return (async function* () {
        yield { type: "text_delta", delta: text };
    })();
}

function failingStream(err: Error) {
    return (async function* () {
        throw err;
    })();
}

configureGoalJudge({
    models: {
        resolveModel: (...args: unknown[]) => state.resolveModel(...args),
        resolveDefaultThinkingLevel: () => "off",
        resolveDirectCallModel: ({ model }: { model: unknown }) => model,
    } as never,
    log: { warn: state.warn, info: state.info },
});

const judgeConfig = { enabled: true as const, mode: "explicit" as const, provider: "p", model: "m" };

describe("goal runJudge 重试", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        state.resolveModel.mockResolvedValue(makeResolved());
    });

    it("streamSimple 临时性错误时重试，最终成功", async () => {
        state.streamSimple
            .mockImplementationOnce(() => failingStream(new Error("overloaded_error")))
            .mockImplementationOnce(() => textStream('{"continue": true, "continueMessage": "继续"}'));

        const result = await runJudge(judgeConfig, "上一轮输出", undefined, "session-retry-1");

        expect(result).toEqual({ continue: true, continueMessage: "继续" });
        expect(state.streamSimple).toHaveBeenCalledTimes(2);
        expect(state.streamSimple.mock.calls.every(([, , options]) => options.sessionId === "session-retry-1")).toBe(true);
        expect(state.warn).toHaveBeenCalledTimes(1);
    });

    it("超时（timed out）也按临时性错误重试", async () => {
        state.streamSimple
            .mockImplementationOnce(() => failingStream(new Error("AI call timed out after 60000ms")))
            .mockImplementationOnce(() => textStream('{"continue": false}'));

        const result = await runJudge(judgeConfig, "x");
        expect(result.continue).toBe(false);
        expect(state.streamSimple).toHaveBeenCalledTimes(2);
    });

    it("不可重试错误（额度）不重试，直接抛", async () => {
        state.streamSimple.mockImplementation(() => failingStream(new Error("insufficient_quota")));

        await expect(runJudge(judgeConfig, "x")).rejects.toThrow(/insufficient_quota/);
        expect(state.streamSimple).toHaveBeenCalledTimes(1);
    });

    it("JSON 非法不重试（确定性错误），直接抛", async () => {
        state.streamSimple.mockImplementation(() => textStream("这不是 JSON"));

        await expect(runJudge(judgeConfig, "x")).rejects.toThrow(/裁判未返回 JSON/);
        expect(state.streamSimple).toHaveBeenCalledTimes(1);
    });

    it("临时性错误持续失败：重试耗尽后抛最后一个错误", async () => {
        state.streamSimple.mockImplementation(() => failingStream(new Error("503 service unavailable")));

        await expect(runJudge(judgeConfig, "x")).rejects.toThrow(/503/);
        expect(state.streamSimple).toHaveBeenCalledTimes(3);
    });

    it("将 sessionId 传给 streamSimple，避免 Codex 裁判请求缺失 session affinity", async () => {
        state.streamSimple.mockImplementation(() => textStream('{"continue": false}'));

        await runJudge(judgeConfig, "x", undefined, "session-1");

        expect(state.streamSimple).toHaveBeenCalledWith(
            expect.anything(),
            expect.anything(),
            expect.objectContaining({ sessionId: "session-1" }),
        );
    });

    it("explicit 模式向 resolveModel 传显式 provider+model", async () => {
        state.streamSimple.mockImplementation(() => textStream('{"continue": true}'));

        await runJudge(judgeConfig, "x");

        expect(state.resolveModel).toHaveBeenCalledWith({ provider: "p", model: "m" });
    });

    it("explicit 模型解析失败（resolveModel 返回 null）时直接抛错，绝不执行裁判", async () => {
        state.resolveModel.mockResolvedValue(null);

        await expect(runJudge(judgeConfig, "x")).rejects.toThrow(/无法加载裁判模型/);
        expect(state.streamSimple).not.toHaveBeenCalled();
    });

    it("透传 abortSignal 到 streamSimple，且重试退避期间 abort 立即退出不再重试", async () => {
        const controller = new AbortController();
        state.streamSimple.mockImplementationOnce(async function* (_model: unknown, _ctx: unknown, opts: { signal?: AbortSignal }) {
            expect(opts.signal).toBeDefined();
            setTimeout(() => controller.abort(new Error("user cancelled")), 20);
            throw new Error("503 service unavailable");
        });

        const started = Date.now();
        await expect(runJudge(judgeConfig, "x", undefined, "s1", controller.signal)).rejects.toThrow();
        expect(Date.now() - started).toBeLessThan(300);
        expect(state.streamSimple).toHaveBeenCalledTimes(1);
    });

    it("signal 已 aborted 时立即拒绝，不发起任何 resolveModel / streamSimple", async () => {
        const controller = new AbortController();
        controller.abort();

        await expect(runJudge(judgeConfig, "x", undefined, "s1", controller.signal)).rejects.toThrow();
        expect(state.resolveModel).not.toHaveBeenCalled();
        expect(state.streamSimple).not.toHaveBeenCalled();
    });
});
