import { describe, expect, it, vi } from "vitest";

import { parseModelRef, runClassifierJudge } from "@/extensions/judge/core.js";
import type { ResolvedModel } from "@/agent/llm/model-resolution.js";

function classifierResolved(overrides?: { classify?: ReturnType<typeof vi.fn> }): ResolvedModel {
    return {
        type: "classifier",
        model: {
            type: "classifier",
            id: "jev-1.13-free",
            name: "jev-1.13-free",
            api: "typesafe-system-one",
            provider: "opencode",
            baseUrl: "https://x/",
            input: ["text"],
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            contextWindow: 262000,
        },
        models: {
            classify: overrides?.classify ?? vi.fn(async () => ({
                api: "typesafe-system-one",
                provider: "opencode",
                model: "jev-1.13-free",
                answers: {
                    continue: { type: "bool", probability: 0.9 },
                },
                stopReason: "stop",
                timestamp: Date.now(),
            })),
        } as unknown as ResolvedModel["models"],
    };
}

describe("runClassifierJudge", () => {
    it("classifier 模型：state/questions 透传 classify，stop=stop 时返回结果", async () => {
        const classify = vi.fn(async () => ({
            api: "typesafe-system-one",
            provider: "opencode",
            model: "jev-1.13-free",
            answers: { ok: { type: "bool", probability: 0.5 } },
            stopReason: "stop",
            timestamp: Date.now(),
        }));
        const resolved = classifierResolved({ classify });

        const result = await runClassifierJudge(resolved, "some state", { ok: { type: "bool", instructions: "i" } });

        expect(result.answers.ok).toMatchObject({ probability: 0.5 });
        const [model, context] = classify.mock.calls[0];
        expect(model.id).toBe("jev-1.13-free");
        expect(context.state).toBe("some state");
    });

    it("bool 问题缺 criteria 时补默认判断标准（pi-ai 类型必填面）", async () => {
        const classify = vi.fn(async () => ({
            api: "typesafe-system-one",
            provider: "p",
            model: "m",
            answers: {},
            stopReason: "stop",
            timestamp: Date.now(),
        }));
        const resolved = classifierResolved({ classify });

        await runClassifierJudge(resolved, "s", { q: { type: "bool", instructions: "i" } });

        const [, context] = classify.mock.calls[0];
        expect(context.questions.q.criteria).toEqual({ true: "The statement is true", false: "The statement is false" });
    });

    it("非 classifier 模型直接拒绝（judge 语义硬边界）", async () => {
        const resolved = {
            type: "chat",
            model: { id: "claude", provider: "anthropic" },
            models: {},
        } as unknown as ResolvedModel;

        await expect(runClassifierJudge(resolved, "s", { q: { type: "bool", instructions: "i" } }))
            .rejects.toThrow("不是 classifier 模型");
    });

    it("空 questions 拒绝", async () => {
        await expect(runClassifierJudge(classifierResolved(), "s", {}))
            .rejects.toThrow("questions 不能为空");
    });

    it("stopReason 非 stop 视为失败，抛 errorMessage", async () => {
        const classify = vi.fn(async () => ({
            api: "typesafe-system-one",
            provider: "p",
            model: "m",
            answers: {},
            stopReason: "error",
            errorMessage: "upstream 500",
            timestamp: Date.now(),
        }));

        await expect(runClassifierJudge(classifierResolved({ classify }), "s", { q: { type: "bool", instructions: "i" } }))
            .rejects.toThrow("upstream 500");
    });

    it("images 透传 classify context（v1.4.0 classifier 图片输入）", async () => {
        const classify = vi.fn(async () => ({
            api: "typesafe-system-one",
            provider: "p",
            model: "m",
            answers: {},
            stopReason: "stop",
            timestamp: Date.now(),
        }));
        const images = [{ type: "image" as const, data: "aGVsbG8=", mimeType: "image/png" }];

        await runClassifierJudge(classifierResolved({ classify }), "s", { q: { type: "bool", instructions: "i" } }, { images });

        const [, context] = classify.mock.calls[0];
        expect(context.images).toEqual(images);
    });

    it("images 缺省/空数组时 context 不带 images 键（旧 wire 形态不变）", async () => {
        const classify = vi.fn(async () => ({
            api: "typesafe-system-one",
            provider: "p",
            model: "m",
            answers: {},
            stopReason: "stop",
            timestamp: Date.now(),
        }));

        await runClassifierJudge(classifierResolved({ classify }), "s", { q: { type: "bool", instructions: "i" } });
        await runClassifierJudge(classifierResolved({ classify }), "s", { q: { type: "bool", instructions: "i" } }, { images: [] });

        for (const call of classify.mock.calls) {
            expect("images" in call[1]).toBe(false);
        }
    });
});

describe("parseModelRef", () => {
    it("中间斜杠解析为 provider/model（含首尾/斜杠两侧空白 trim）", () => {
        expect(parseModelRef("opencode/jev-1.13-free")).toEqual({ provider: "opencode", model: "jev-1.13-free" });
        // 模型 id 可含斜杠之后的部分：首个斜杠切分
        expect(parseModelRef("a/b/c")).toEqual({ provider: "a", model: "b/c" });
        expect(parseModelRef("  opencode / jev-1.13-free  ")).toEqual({ provider: "opencode", model: "jev-1.13-free" });
    });

    it("空段/纯空白/无斜杠拒绝", () => {
        expect(parseModelRef("no-slash")).toBeUndefined();
        expect(parseModelRef("/leading")).toBeUndefined();
        expect(parseModelRef("trailing/")).toBeUndefined();
        expect(parseModelRef("   /model")).toBeUndefined();
        expect(parseModelRef("provider/   ")).toBeUndefined();
        expect(parseModelRef("   ")).toBeUndefined();
    });
});
