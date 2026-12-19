import { describe, expect, it } from "vitest";
import { addUsageToStats, aggregateResultUsage, createUsageStats } from "@/extensions/subagents/utils.js";
import type { SingleResult } from "@/extensions/subagents/types.js";

function makeUsage(overrides: Record<string, unknown> = {}) {
    return {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        reasoning: 0,
        reasoningReported: false,
        cost: 0,
        costBreakdown: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextTokens: 0,
        turns: 0,
        ...overrides,
    };
}

function makeResult(overrides: Partial<SingleResult> = {}): SingleResult {
    return {
        agent: "test-agent",
        task: "test task",
        exitCode: 0,
        messages: [],
        usage: makeUsage(),
        ...overrides,
    } as SingleResult;
}

describe("aggregateResultUsage", () => {
    it("returns undefined for empty results", () => {
        expect(aggregateResultUsage([])).toBeUndefined();
    });

    it("aggregates a single result", () => {
        const result = makeResult({
            usage: makeUsage({
                input: 100,
                output: 200,
                cacheRead: 50,
                cacheWrite: 30,
                reasoning: 10,
                reasoningReported: true,
                cost: 0.5,
                costBreakdown: { input: 0.1, output: 0.2, cacheRead: 0.1, cacheWrite: 0.1 },
                contextTokens: 500,
                turns: 3,
            }),
        });
        const usage = aggregateResultUsage([result])!;
        expect(usage.input).toBe(100);
        expect(usage.output).toBe(200);
        expect(usage.cacheRead).toBe(50);
        expect(usage.cacheWrite).toBe(30);
        expect(usage.reasoning).toBe(10);
        expect(usage.totalTokens).toBe(380);
        expect(usage.cost).toEqual({ input: 0.1, output: 0.2, cacheRead: 0.1, cacheWrite: 0.1, total: 0.5 });
    });

    it("aggregates multiple results", () => {
        const results = [
            makeResult({ usage: makeUsage({
                input: 100,
                output: 200,
                cacheRead: 50,
                cacheWrite: 30,
                reasoning: 10,
                reasoningReported: true,
                cost: 0.5,
                costBreakdown: { input: 0.1, output: 0.2, cacheRead: 0.1, cacheWrite: 0.1 },
                contextTokens: 500,
                turns: 3,
            }) }),
            makeResult({ usage: makeUsage({
                input: 200,
                output: 300,
                cacheRead: 60,
                cacheWrite: 40,
                reasoning: 20,
                reasoningReported: true,
                cost: 1.0,
                costBreakdown: { input: 0.2, output: 0.4, cacheRead: 0.2, cacheWrite: 0.2 },
                contextTokens: 600,
                turns: 5,
            }) }),
        ];
        const usage = aggregateResultUsage(results)!;
        expect(usage.input).toBe(300);
        expect(usage.output).toBe(500);
        expect(usage.cacheRead).toBe(110);
        expect(usage.cacheWrite).toBe(70);
        expect(usage.reasoning).toBe(30);
        expect(usage.totalTokens).toBe(980);
        expect(usage.cost.input).toBeCloseTo(0.3);
        expect(usage.cost.output).toBeCloseTo(0.6);
        expect(usage.cost.cacheRead).toBeCloseTo(0.3);
        expect(usage.cost.cacheWrite).toBeCloseTo(0.3);
        expect(usage.cost.total).toBeCloseTo(1.5);
    });

    it("accumulates tokens, costBreakdown, and imageOutput via addUsageToStats", () => {
        const stats = createUsageStats();
        addUsageToStats(stats, {
            input: 10,
            output: 20,
            cacheRead: 1,
            cacheWrite: 2,
            reasoning: 3,
            imageOutput: 7,
            totalTokens: 33,
            cost: { input: 0.1, output: 0.2, cacheRead: 0.05, cacheWrite: 0.05, total: 0.4 },
        });
        addUsageToStats(stats, {
            input: 20,
            output: 40,
            cacheRead: 1,
            cacheWrite: 2,
            reasoning: 4,
            imageOutput: 3,
            totalTokens: 63,
            cost: { input: 0.2, output: 0.4, cacheRead: 0.1, cacheWrite: 0.1, total: 0.8 },
        });

        expect(stats.input).toBe(30);
        expect(stats.output).toBe(60);
        expect(stats.reasoning).toBe(7);
        expect(stats.imageOutput).toBe(10);
        expect(stats.imageOutputReported).toBe(true);
        expect(stats.cost).toBeCloseTo(1.2);
        expect(stats.costBreakdown?.input).toBeCloseTo(0.3);
        expect(stats.costBreakdown?.output).toBeCloseTo(0.6);
        expect(stats.costBreakdown?.cacheRead).toBeCloseTo(0.15);
        expect(stats.costBreakdown?.cacheWrite).toBeCloseTo(0.15);
    });

    it("handles zero-value results", () => {
        const result = makeResult();
        const usage = aggregateResultUsage([result])!;
        expect(usage.input).toBe(0);
        expect(usage.totalTokens).toBe(0);
        expect(usage.cost.total).toBe(0);
    });

    // pi-ai 1.7.0：image usage 区分 image output tokens（output 子集）。
    // 累加面与 reasoning 同模式：任一子结果上报即带出，全部未上报则不带该字段。
    it("aggregates imageOutput when any result reports it", () => {
        const results = [
            makeResult({ usage: makeUsage({ output: 100, imageOutput: 40, imageOutputReported: true }) }),
            makeResult({ usage: makeUsage({ output: 50 }) }),
        ];
        const usage = aggregateResultUsage(results)!;
        expect(usage.imageOutput).toBe(40);
        expect(usage.output).toBe(150);
    });

    it("omits imageOutput when no result reports it", () => {
        const usage = aggregateResultUsage([makeResult({ usage: makeUsage({ output: 80 }) })])!;
        expect("imageOutput" in usage).toBe(false);
    });

    // 0 值上报是真实形态（pi 协议族 imageOutput >= 0 均保留键）：0 表示「报告了拆分、
    // 本次为 0」，须带键输出以区分「不拆分」（undefined 丢键）——上游 openrouter-images
    // 对同字段有同等注释约定。
    it("carries imageOutput: 0 when a result reports an explicit zero", () => {
        const usage = aggregateResultUsage([
            makeResult({ usage: makeUsage({ output: 30, imageOutput: 0, imageOutputReported: true }) }),
        ])!;
        expect("imageOutput" in usage).toBe(true);
        expect(usage.imageOutput).toBe(0);
    });
});
