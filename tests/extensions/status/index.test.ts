/**
 * status 扩展接线测试（v16 activate(ctx) 形态）：快照线 eventSources / 推送线
 * emitStatusFromHook / 观察者线 sessionObserver/emitStatusFromSession。
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { UsageDoc } from "@earendil-works/pi-durable";
import type { ExtensionContext } from "@seedagent/sdk";

vi.mock("@/extensions/status/metrics.js", () => ({
    readSystemMetrics: vi.fn(async () => ({ cpuPercent: 23, memPercent: 61, diskPercent: 45 })),
}));

import { activate, emitStatusFromHook, emitStatusFromSession } from "@/extensions/status/index.js";

const usageState = {
    models: { "p/m": { input: 1000, output: 500, cacheRead: 200, cacheWrite: 100, reasoning: 50, cost: { total: 0.05 } } },
    tools: {},
};

const entries = [
    { id: "e1", kind: "pi.assistant", model: [{ role: "assistant", usage: { input: 1000, output: 500, cacheRead: 200 } }] },
];

const expectedPayload = {
    lines: [
        "↑1.0k ↓500 T50 R200 W100 $0.050 1%/200k (自动)",
        "p/m · high",
        "CPU 23% · 内存 61% · 磁盘 45%",
    ],
};

function createStatusTestCtx(opts?: {
    display?: Record<string, unknown>;
    agentId?: string;
    scopeId?: string;
}) {
    const emitted: Array<{ sessionId: string; event: string; data: unknown }> = [];
    const withDockedBranchDocs = vi.fn();
    const info = vi.fn(async () => ({ provider: "p", model: "m", thinkingLevel: "high", agentId: "agent-a" }));
    const ctx = {
        id: "status",
        paths: { rootDir: "/data" },
        log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
        config: {
            get: () => (opts?.display === undefined ? {} : { display: opts.display }),
            update: vi.fn(),
        },
        models: {
            ensureBuilt: vi.fn(async () => {}),
            getModel: vi.fn(() => ({ contextWindow: 200000 })),
        },
        agents: {
            has: vi.fn(() => true),
            load: vi.fn(() => ({ compaction: { enabled: true } })),
        },
        sessions: {
            withDockedBranchDocs,
            info,
            readAgentId: vi.fn(async () => opts?.agentId ?? "agent-a"),
            resolveSessionScopeId: vi.fn(async () => opts?.scopeId ?? "1"),
        },
        events: {
            emit: vi.fn((sessionId: string, event: string, data: unknown) => {
                emitted.push({ sessionId, event, data });
            }),
        },
    } as unknown as ExtensionContext;
    return { ctx, emitted, withDockedBranchDocs, info };
}

describe("status 扩展快照线", () => {
    beforeEach(() => {
        vi.clearAllMocks();
    });

    it("snapshot 携带 ext.status_state 全量展示行，且读锚=缝给的停靠分支 id", async () => {
        const { ctx, withDockedBranchDocs } = createStatusTestCtx();
        const activation = activate(ctx);
        const source = activation.contributions!.eventSources![0]!;
        const harness = {
            snapshot: vi.fn(async () => usageState),
            conversation: vi.fn(async () => ({ context: async () => ({ entries }) })),
        };
        withDockedBranchDocs.mockImplementation(async (_sessionId: string, read: (h: unknown, branchId: number) => Promise<unknown>) =>
            read(harness, 7));

        const events = await source.snapshot("agent-a", "agent-a-1");
        expect(events).toEqual([{ event: "ext.status_state", data: expectedPayload }]);
        expect(harness.snapshot).toHaveBeenCalledWith(UsageDoc, 7, expect.anything());
    });

    it("非法编码 sessionId 不产事件", async () => {
        const { ctx } = createStatusTestCtx();
        const activation = activate(ctx);
        const source = activation.contributions!.eventSources![0]!;
        expect(await source.snapshot("agent-a", "bogus")).toBeUndefined();
    });

    it("显示开关全关 → snapshot 仍发合法空载荷 { lines: [] }", async () => {
        const { ctx, withDockedBranchDocs } = createStatusTestCtx({
            display: { tokens: false, model: false, cpu: false, memory: false, disk: false },
        });
        const activation = activate(ctx);
        const source = activation.contributions!.eventSources![0]!;
        const harness = {
            snapshot: vi.fn(async () => usageState),
            conversation: vi.fn(async () => ({ context: async () => ({ entries }) })),
        };
        withDockedBranchDocs.mockImplementation(async (_sessionId: string, read: (h: unknown, branchId: number) => Promise<unknown>) =>
            read(harness, 7));

        const events = await source.snapshot("agent-a", "agent-a-1");
        expect(events).toEqual([{ event: "ext.status_state", data: { lines: [] } }]);
    });
});

describe("status 扩展推送线（afterResponse）", () => {
    function mockApi() {
        return {
            conversationId: 42,
            snapshot: vi.fn(async (doc: unknown) =>
                doc === UsageDoc ? usageState : { model: { provider: "p", modelId: "m" }, thinkingLevel: "high" }),
        } as never;
    }

    it("终态 assistant 消息即扇出服务端拼好的展示行", async () => {
        const { ctx, emitted } = createStatusTestCtx();
        await emitStatusFromHook(ctx, mockApi(), {} as never, { input: 1000, output: 500, cacheRead: 200 } as never);
        expect(emitted).toEqual([{ sessionId: "agent-a-1", event: "ext.status_state", data: expectedPayload }]);
    });

    it("读不出 agentId 时静默不推", async () => {
        const { ctx, emitted } = createStatusTestCtx({ agentId: "" });
        await emitStatusFromHook(ctx, mockApi(), {} as never, {} as never);
        expect(emitted).toHaveLength(0);
    });
});

describe("status 扩展观察者线（run_end / compaction_end 兜底）", () => {
    function mockActive() {
        return {
            id: "agent-a-1",
            snapshot: vi.fn(() => ({ config: { provider: "p", modelId: "m", thinkingLevel: "high" } })),
            snapshotUsage: vi.fn(async () => usageState),
            getBranchEntries: vi.fn(async () => entries),
        } as never;
    }

    const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

    it("emitStatusFromSession 以 SessionObserverHandle 权威面重算并扇出", async () => {
        const { ctx, emitted } = createStatusTestCtx();
        await emitStatusFromSession(ctx, "agent-a", mockActive());
        expect(emitted).toEqual([{ sessionId: "agent-a-1", event: "ext.status_state", data: expectedPayload }]);
    });

    it("sessionObserver 只在 run_end / compaction_end 扇出，其余事件零开销早退", async () => {
        const { ctx, emitted } = createStatusTestCtx();
        const activation = activate(ctx);
        const active = mockActive() as any;
        let listener!: (event: { type: string }) => void;
        active.observe = vi.fn((fn: typeof listener) => {
            listener = fn;
            return () => undefined;
        });
        const dispose = activation.sessionObserver!("agent-a", active);

        listener({ type: "run_end" });
        listener({ type: "compaction_end" });
        listener({ type: "message_end" });
        listener({ type: "text_delta" });
        await flush();

        expect(emitted).toHaveLength(2);
        expect(emitted.every((e) => e.event === "ext.status_state" && e.sessionId === "agent-a-1")).toBe(true);
        dispose();
    });
});
