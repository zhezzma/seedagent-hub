/**
 * status-payload 纯函数面单测：桶累加 / 最近 assistant 上下文占用 / token 短格式 /
 * 展示行拼接（显示开关 × 思考档位 × 系统指标段缺席）。
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { buildStatusPayload, formatTokens, pickContextTokens, sumUsageBuckets, type StatusPayloadDeps } from "@/extensions/status/status-payload.js";

function makeDeps(opts?: {
    display?: Record<string, unknown>;
    hasAgent?: boolean;
    compactionEnabled?: boolean;
}): StatusPayloadDeps {
    return {
        config: {
            get: <T>() => (opts?.display === undefined ? {} : { display: opts.display }) as T,
        } as never,
        log: { warn: vi.fn() } as never,
        models: {
            ensureBuilt: vi.fn(async () => {}),
            getModel: vi.fn(() => ({ contextWindow: 200000 })),
        } as never,
        agents: {
            has: vi.fn(() => opts?.hasAgent ?? true),
            load: vi.fn(() => ({ compaction: { enabled: opts?.compactionEnabled ?? true } })),
        } as never,
    };
}

describe("sumUsageBuckets", () => {
    it("models + tools 两族桶各自累加", () => {
        expect(sumUsageBuckets({
            models: {
                "p/main": { input: 1000, output: 500, cacheRead: 200, cacheWrite: 100, reasoning: 50, cost: { total: 0.05 } },
                "p/summarizer": { reasoning: 20 },
            },
            tools: { subagent: { reasoning: 30 } },
        } as any)).toEqual({
            input: 1000,
            output: 500,
            cacheRead: 200,
            cacheWrite: 100,
            reasoning: 100,
            cost: 0.05,
        });
    });

    it("缺省字段与 undefined 状态归零", () => {
        expect(sumUsageBuckets(undefined)).toEqual({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, cost: 0 });
        expect(sumUsageBuckets({ models: { "p/x": {} }, tools: {} } as any)).toMatchObject({ input: 0, cost: 0 });
    });
});

describe("pickContextTokens", () => {
    it("取最近一条有 usage 的 assistant（input+output+cacheRead）", () => {
        expect(pickContextTokens([
            { id: "e1", kind: "pi.assistant", model: [{ role: "assistant", usage: { input: 100, output: 50, cacheRead: 20 } }] },
            { id: "e2", kind: "pi.user", model: [{ role: "user" }] },
            { id: "e3", kind: "pi.assistant", model: [{ role: "assistant", usage: { input: 1000, output: 500, cacheRead: 200 } }] },
        ] as any)).toBe(1700);
    });

    it("无 usage 的 assistant 跳过不截断（中止 partial 无账，同原路由扫描口径）", () => {
        expect(pickContextTokens([
            { id: "e1", kind: "pi.assistant", model: [{ role: "assistant", usage: { input: 100, output: 0, cacheRead: 0 } }] },
            { id: "e2", kind: "pi.assistant", model: [{ role: "assistant" }] },
        ] as any)).toBe(100);
    });

    it("空/缺分支返回 null", () => {
        expect(pickContextTokens(undefined)).toBeNull();
        expect(pickContextTokens([])).toBeNull();
        expect(pickContextTokens([{ id: "e1", kind: "pi.user", model: [{ role: "user" }] }] as any)).toBeNull();
    });
});

describe("formatTokens（原 seedcode ChatHeader 逐字迁移）", () => {
    it("五段短格式边界", () => {
        expect(formatTokens(0)).toBe("0");
        expect(formatTokens(500)).toBe("500");
        expect(formatTokens(999)).toBe("999");
        expect(formatTokens(1000)).toBe("1.0k");
        expect(formatTokens(9999)).toBe("10.0k");
        expect(formatTokens(10000)).toBe("10k");
        expect(formatTokens(999999)).toBe("1000k");
        expect(formatTokens(1000000)).toBe("1.0M");
        expect(formatTokens(15000000)).toBe("15M");
    });
});

describe("buildStatusPayload", () => {
    let deps: StatusPayloadDeps;

    beforeEach(() => {
        deps = makeDeps();
    });

    it("默认全开：token 行 + 模型·思考行 + 系统行（服务端拼接契约基准）", async () => {
        const payload = await buildStatusPayload(deps, {
            usageState: { models: { "p/m": { input: 1000, output: 500, cacheRead: 200, cacheWrite: 100, reasoning: 50, cost: { total: 0.05 } } }, tools: {} } as any,
            contextTokens: 1700,
            provider: "p",
            modelId: "m",
            thinkingLevel: "high",
            metrics: { cpuPercent: 23, memPercent: 61, diskPercent: 45 },
            agentId: "agent-a",
        });
        expect(payload).toEqual({
            lines: [
                "↑1.0k ↓500 T50 R200 W100 $0.050 1%/200k (自动)",
                "p/m · high",
                "CPU 23% · 内存 61% · 磁盘 45%",
            ],
        });
    });

    it("percent 四舍五入封顶 100", async () => {
        const payload = await buildStatusPayload(deps, {
            usageState: undefined,
            contextTokens: 999999999,
            provider: "p",
            modelId: "m",
            metrics: null,
            agentId: "agent-a",
        });
        expect(payload.lines).toEqual(["100%/200k (自动)", "p/m"]);
    });

    it("思考档位 off → 中文「关闭思考」；缺省 → 只剩模型标签", async () => {
        const off = await buildStatusPayload(deps, {
            contextTokens: null,
            provider: "p",
            modelId: "m",
            thinkingLevel: "off",
            metrics: null,
        });
        expect(off.lines).toEqual(["?/200k (自动)", "p/m · 关闭思考"]);

        const absent = await buildStatusPayload(deps, {
            contextTokens: null,
            provider: "p",
            modelId: "m",
            thinkingLevel: undefined,
            metrics: null,
        });
        expect(absent.lines).toEqual(["?/200k (自动)", "p/m"]);
    });

    it("系统行按开关裁段；采集失败的段缺席；全缺席则整行不显示", async () => {
        const partialDeps = makeDeps({ display: { tokens: false, model: false, cpu: true, memory: false, disk: true } });
        const partial = await buildStatusPayload(partialDeps, {
            contextTokens: null,
            metrics: { cpuPercent: 10, memPercent: 55, diskPercent: null },
        });
        expect(partial.lines).toEqual(["CPU 10%"]);

        const empty = await buildStatusPayload(partialDeps, {
            contextTokens: null,
            metrics: { cpuPercent: null, memPercent: null, diskPercent: null },
        });
        expect(empty.lines).toEqual([]);
    });

    it("无 metrics（扩展采集中）不产系统行", async () => {
        const noMetrics = await buildStatusPayload(deps, {
            usageState: { models: { "p/m": { input: 100 } }, tools: {} } as any,
            contextTokens: 100,
            provider: "p",
            modelId: "m",
            metrics: undefined,
        });
        expect(noMetrics.lines).toEqual(["↑100 0%/200k (自动)", "p/m"]);
    });

    it("无 agent 配置时 autoCompact 默认开；compaction.enabled=false 时无「(自动)」后缀", async () => {
        const noAgentDeps = makeDeps({ hasAgent: false });
        const noAgent = await buildStatusPayload(noAgentDeps, {
            usageState: { models: { "p/m": { input: 100 } }, tools: {} } as any,
            contextTokens: 100,
            provider: "p",
            modelId: "m",
            metrics: null,
            agentId: "agent-a",
        });
        expect(noAgent.lines[0]).toBe("↑100 0%/200k (自动)");

        const disabledDeps = makeDeps({ compactionEnabled: false });
        const disabled = await buildStatusPayload(disabledDeps, {
            usageState: { models: { "p/m": { input: 100 } }, tools: {} } as any,
            contextTokens: 100,
            provider: "p",
            modelId: "m",
            metrics: null,
            agentId: "agent-a",
        });
        expect(disabled.lines[0]).toBe("↑100 0%/200k");
    });

    it("全部开关关闭 → 空行集（合法载荷，客户端收敛为无 tooltip 行）", async () => {
        const allOffDeps = makeDeps({ display: { tokens: false, model: false, cpu: false, memory: false, disk: false } });
        const payload = await buildStatusPayload(allOffDeps, {
            usageState: { models: { "p/m": { input: 100 } }, tools: {} } as any,
            contextTokens: 100,
            provider: "p",
            modelId: "m",
            thinkingLevel: "high",
            metrics: { cpuPercent: 23, memPercent: 61, diskPercent: 45 },
            agentId: "agent-a",
        });
        expect(payload).toEqual({ lines: [] });
    });

    it("无模型身份且零用量 → 空行集", async () => {
        const payload = await buildStatusPayload(deps, { contextTokens: null, metrics: null });
        expect(payload).toEqual({ lines: [] });
    });
});
