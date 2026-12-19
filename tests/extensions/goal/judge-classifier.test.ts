import { beforeEach, describe, expect, it, vi } from "vitest";

const state = {
    streamSimple: vi.fn(),
    resolveModel: vi.fn(),
    classify: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
};

import { configureGoalJudge, runJudge } from "@/extensions/goal/judge.js";

configureGoalJudge({
    models: {
        resolveModel: (...args: unknown[]) => state.resolveModel(...args),
        resolveDefaultThinkingLevel: () => "off",
        resolveDirectCallModel: ({ model }: { model: unknown }) => model,
    } as never,
    log: { info: state.info, warn: state.warn },
});

const judgeConfig = { enabled: true as const, mode: "explicit" as const, provider: "opencode", model: "jev-1.13-free" };

/** classifier ResolvedModel：classify 打在注册表实例上（goal 自含实现，不经 judge 扩展） */
function classifierResolved() {
    return {
        type: "classifier",
        model: { type: "classifier", provider: "opencode", id: "jev-1.13-free" },
        models: { classify: state.classify },
    } as any;
}

describe("goal runJudge classifier 分派（自含实现）", () => {
    beforeEach(() => {
        vi.clearAllMocks();
    });

    it("classifier 裁判：judgePrompt 映射为 bool 问题，概率 ≥0.5 判继续，无 continueMessage", async () => {
        state.resolveModel.mockResolvedValue(classifierResolved());
        state.classify.mockResolvedValue({
            answers: { continue: { type: "bool", probability: 0.9 } },
            stopReason: "stop",
        });

        const result = await runJudge({ ...judgeConfig, judgePrompt: "自定义判断规则" }, "上一轮输出", undefined, "s1");

        expect(result).toEqual({ continue: true, continueMessage: undefined });
        expect(state.streamSimple).not.toHaveBeenCalled();
        const [model, context] = state.classify.mock.calls[0];
        expect(model.id).toBe("jev-1.13-free");
        expect(context.state).toBe("上一轮输出");
        expect(context.questions.continue).toMatchObject({ type: "bool", instructions: "自定义判断规则" });
        expect(state.info).toHaveBeenCalledWith(expect.stringContaining("continue=true"));
    });

    it("classifier 裁判：概率 <0.5 判停止；无 judgePrompt 时用默认规则", async () => {
        state.resolveModel.mockResolvedValue(classifierResolved());
        state.classify.mockResolvedValue({
            answers: { continue: { type: "bool", probability: 0.2 } },
            stopReason: "stop",
        });

        const result = await runJudge(judgeConfig, "上一轮输出");

        expect(result.continue).toBe(false);
        expect(state.classify.mock.calls[0][1].questions.continue.instructions).toContain("是否还有必要继续推进");
    });

    it("classifier 裁判：stopReason 非 stop 抛 errorMessage（不静默当停止）", async () => {
        state.resolveModel.mockResolvedValue(classifierResolved());
        state.classify.mockResolvedValue({
            answers: {},
            stopReason: "error",
            errorMessage: "upstream 500",
        });

        await expect(runJudge(judgeConfig, "上一轮输出")).rejects.toThrow("upstream 500");
    });

    it("classifier 裁判：answers 缺 continue 概率时报错", async () => {
        state.resolveModel.mockResolvedValue(classifierResolved());
        state.classify.mockResolvedValue({ answers: {}, stopReason: "stop" });

        await expect(runJudge(judgeConfig, "上一轮输出")).rejects.toThrow("未返回 continue 概率");
    });

    it("chat 模型仍走 streamSimple 模拟路径（type 缺失按 chat 兼容）", async () => {
        state.resolveModel.mockResolvedValue({
            model: { provider: "p", id: "m" },
            models: {
                streamSimple: state.streamSimple.mockImplementation(async function* () {
                    yield { type: "text_delta", delta: '{"continue": true, "continueMessage": "继续"}' };
                }),
            },
        });

        const result = await runJudge(judgeConfig, "上一轮输出", undefined, "s1");

        expect(result).toEqual({ continue: true, continueMessage: "继续" });
        expect(state.classify).not.toHaveBeenCalled();
        expect(state.streamSimple).toHaveBeenCalledTimes(1);
    });

    it("classifier 裁判透传 signal 到 resolved.models.classify", async () => {
        const controller = new AbortController();
        state.resolveModel.mockResolvedValue(classifierResolved());
        state.classify.mockResolvedValue({
            answers: { continue: { type: "bool", probability: 0.8 } },
            stopReason: "stop",
        });

        await runJudge(judgeConfig, "上一轮输出", undefined, "s1", controller.signal);

        expect(state.classify).toHaveBeenCalledWith(
            expect.anything(),
            expect.anything(),
            { sessionId: "s1", signal: controller.signal },
        );
    });
});
