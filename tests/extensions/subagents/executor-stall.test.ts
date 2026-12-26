/**
 * executor 无进展看门狗测试（durable 前台模式，Task 11c 复活）。
 *
 * durable 前台模式下，轮询子会话最新条目与 LiveDoc 的阻塞压缩进度，
 * 超过无进展阈值才 abort 子会话并归为 error。测试用 pending settlement
 * 模拟 submission 尚未结束，区分真实卡住与正常的压缩重试等待。
 * abort 级联的引擎级断言见 foreground.test.ts（真实 Harness + faux provider）。
 */
import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";

import type { ExtensionContext } from "@seedagent/sdk";
import type { CompactionStatus } from "@earendil-works/pi-durable";
import { setSubagentContext } from "@/extensions/subagents/ctx.js";

const { getAgentMock, loggerMock } = vi.hoisted(() => ({
    getAgentMock: vi.fn(),
    loggerMock: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));

beforeEach(() => {
    setSubagentContext({
        id: "subagents",
        log: loggerMock,
        paths: { rootDir: "/data", dataDir: "/data/subagents", agentWorkspaceDir: (id: string) => `/workspace/${id}`, agentDir: (id: string) => `/agents/${id}` },
        agents: { renderRuntime: (sessionId: string) => `## 运行时\n会话: ${sessionId}\n数据目录: /data`, get: getAgentMock, has: () => true, load: (id: string) => ({ id, name: id }), getSkills: async () => [], getExtensionCatalogGlobal: () => [] },
        models: {
            ensureBuilt: async () => {},
            getModel: () => undefined,
            renderModelSection: () => "",
            resolveEffectiveThinkingLevel: (lvl: string) => lvl,
            thinkingLevels: () => ["off"],
        },
        sessions: { resolveSessionScopeId: async (_a: unknown, id: unknown) => id, readAgentId: async () => "coder", readMeta: () => undefined },
        events: { emit: vi.fn(), broadcast: vi.fn() },
        host: { contracts: { getNoSubsessionExtensionIds: () => [] } },
        config: { get: () => ({}), update: vi.fn(), host: () => ({ disabledExtensions: [] }) },
    } as unknown as ExtensionContext);
});

import { runSingleAgent, runResumedAgent, getStallTimeoutMs, type SubagentTracePushPayload } from "@/extensions/subagents/executor.js";
import { makeFakeApi, assistantEntry, type FakeApi } from "./fixtures/fake-execution-api.js";

const subagent = {
    id: "reviewer",
    name: "Reviewer",
    description: "Reviews code",
    tools: { type: "inherit" },
    skills: { type: "none" },
    systemPrompt: "Review code carefully.",
    filePath: "/agents/coder/subagents/reviewer.md",
} as any;

describe("runSingleAgent 无进展看门狗（durable 前台模式）", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        // 阈值与轮询间隔均在调用时读取 env：测试设小加速收敛
        process.env.SUBAGENT_STALL_TIMEOUT_MS = "200";
        process.env.SUBAGENT_STALL_POLL_MS = "50";
    });

    afterEach(() => {
        delete process.env.SUBAGENT_STALL_TIMEOUT_MS;
        delete process.env.SUBAGENT_STALL_POLL_MS;
    });

    it("子代理卡死（submission 永不 settle、条目零增长）时，看门狗 abort 子会话并返回 error 而非无限挂", async () => {
        // 卡死：settlement pending（wait 挂起）且 entries 恒空（无任何推进）
        const stalled = makeFakeApi({
            agentId: "coder",
            children: [{ id: "child-stalled", settlement: { pending: true } }],
            scanFindsExisting: true,
        });
        const result = await runSingleAgent(
            "coder", undefined, [subagent], "reviewer", "审一下", undefined,
            undefined, undefined, undefined,
            { api: stalled.api, context: stalled.context, slot: "single" },
        );

        expect(result.status).toBe("error");
        expect(result.exitCode).toBe(1);
        expect(result.errorMessage).toContain("长时间无响应");
        const child = stalled.children[0];
        expect(child.aborted).toBe(true);
    }, 10_000);

    it.each(["retry", "stuck", "stuck-after-backoff", "non-blocking"] as const)("压缩看门狗：%s", async (scenario) => {
        vi.useFakeTimers();
        try {
            const fixture = makeFakeApi({
                children: [{ id: "child-blocking-compact", settlement: { pending: true } }],
                scanFindsExisting: true,
            });
            const child = fixture.children[0];
            const result = runSingleAgent(
                "coder", undefined, [subagent], "reviewer", "审一下", undefined,
                undefined, undefined, undefined,
                { api: fixture.api, context: fixture.context, slot: "single" },
            );
            await vi.advanceTimersByTimeAsync(175);
            expect(child.submissions).toHaveLength(1);
            const compaction: CompactionStatus = {
                taskId: 5 as CompactionStatus["taskId"],
                trigger: scenario === "non-blocking" ? "threshold" : "overflow",
                blocking: scenario !== "non-blocking", attempt: 1,
            };
            child.live = { compactions: [compaction] };
            await vi.advanceTimersByTimeAsync(125);
            if (scenario === "non-blocking") {
                expect(child.aborted).toBe(true);
                expect(await result).toMatchObject({ status: "error" });
                return;
            }
            expect(child.aborted).toBe(false);

            if (scenario === "stuck") {
                await vi.advanceTimersByTimeAsync(150);
                expect(child.aborted).toBe(true);
                expect(await result).toMatchObject({ status: "error", stopReason: "error" });
                return;
            }

            compaction.retry = { from: Date.now(), at: Date.now() + 400, error: "503" };
            await vi.advanceTimersByTimeAsync(450);
            expect(child.aborted).toBe(false);
            if (scenario === "stuck-after-backoff") {
                await vi.advanceTimersByTimeAsync(200);
                expect(child.aborted).toBe(true);
                expect(await result).toMatchObject({ status: "error" });
                return;
            }
            compaction.attempt++;
            delete compaction.retry;
            await vi.advanceTimersByTimeAsync(100);
            child.live = {};
            // 超过距上次 attempt 刷新（200ms）的阈值，确保 compaction_finished 刷新成为必要条件
            await vi.advanceTimersByTimeAsync(200);
            expect(child.aborted).toBe(false);
            child.settle({ status: "done" });
            expect(await result).toMatchObject({ status: "completed" });
        } finally {
            vi.useRealTimers();
        }
    });

    it("阻塞压缩失败（无前置错误 assistant 条目）时透传 settled.detail", async () => {
        const failed = makeFakeApi({
            agentId: "coder",
            children: [{
                id: "child-compact-failed",
                settlement: {
                    status: "unanswered",
                    reason: "model_error",
                    detail: "Compaction failed: Summarization produced no text",
                },
            }],
            scanFindsExisting: true,
        });
        const result = await runSingleAgent(
            "coder", undefined, [subagent], "reviewer", "审一下", undefined,
            undefined, undefined, undefined,
            { api: failed.api, context: failed.context, slot: "single" },
        );

        expect(result.status).toBe("error");
        expect(result.exitCode).toBe(1);
        expect(result.errorMessage).toContain("unanswered: model_error");
        expect(result.errorMessage).toContain("Compaction failed: Summarization produced no text");
    });

    it("子会话持续有条目推进时不误杀：正常 settle 后返回 completed", async () => {
        // 创建路径：新 child pending，但每 80ms 追加一条条目（条目数推进重置计时）
        const progress = makeFakeApi({
            agentId: "coder",
            children: [{ id: "child-progress", settlement: { pending: true } }],
            scanFindsExisting: true,
        });
        const child = progress.children[0];
        const ticker = setInterval(() => {
            child.entries.push({ id: `e${child.entries.length}`, model: [] });
        }, 80);
        // 600ms 后放行 settle（远超 200ms 阈值——若无推进重置早已被看门狗杀掉）
        setTimeout(() => child.settle({ status: "done" }), 600);

        const result = await runSingleAgent(
            "coder", undefined, [subagent], "reviewer", "审一下", undefined,
            undefined, undefined, undefined,
            { api: progress.api, context: progress.context, slot: "single" },
        );
        clearInterval(ticker);

        expect(result.status).toBe("completed");
        expect(child.aborted).toBe(false);
    }, 10_000);

    it("A5 进展探针 O(1)：轮询仅调用 scanEntries(..., 1) 探测最新 1 条 entry id，不做分页全表扫", async () => {
        const scanLimits: number[] = [];
        const probe = makeFakeApi({
            agentId: "coder",
            children: [{ id: "child-o1", settlement: { pending: true } }],
            scanFindsExisting: true,
        });
        const origCommit = probe.api.commit;
        probe.api.commit = vi.fn(async (fn: any, ctx: any) =>
            origCommit(async (tx: any) => {
                const origScanEntries = tx.scanEntries;
                const wrappedTx = {
                    ...tx,
                    scanEntries: vi.fn(async (query: any, limit: number, cursor?: any) => {
                        scanLimits.push(limit);
                        return origScanEntries(query, limit, cursor);
                    }),
                };
                return fn(wrappedTx);
            }, ctx),
        ) as any;

        const child = probe.children[0];
        setTimeout(() => child.entries.push({ id: "e-1", model: [] }), 70);
        setTimeout(() => child.entries.push({ id: "e-2", model: [] }), 140);
        setTimeout(() => child.settle({ status: "done" }), 260);

        const result = await runSingleAgent(
            "coder", undefined, [subagent], "reviewer", "审一下", undefined,
            undefined, undefined, undefined,
            { api: probe.api, context: probe.context, slot: "single" },
        );

        expect(result.status).toBe("completed");
        // 至少有多次 limit=1 的 O(1) 探针（基线 + 轮询 ticks）
        expect(scanLimits.filter((n) => n === 1).length).toBeGreaterThanOrEqual(2);
    }, 10_000);

    it("禁用看门狗（SUBAGENT_STALL_TIMEOUT_MS<=0）时不 abort，等待外部 settle", async () => {
        process.env.SUBAGENT_STALL_TIMEOUT_MS = "0";
        const disabled = makeFakeApi({
            agentId: "coder",
            children: [{ id: "child-ok", settlement: { pending: true } }],
            scanFindsExisting: true,
        });
        const child = disabled.children[0];
        setTimeout(() => child.settle({ status: "done" }), 150);

        const result = await runSingleAgent(
            "coder", undefined, [subagent], "reviewer", "审一下", undefined,
            undefined, undefined, undefined,
            { api: disabled.api, context: disabled.context, slot: "single" },
        );

        expect(result.status).toBe("completed");
        expect(child.aborted).toBe(false);
    }, 10_000);

    it("用户主动 abort（signal.aborted）优先于卡死判定，归为 aborted 而非 error", async () => {
        const aborted = makeFakeApi({
            agentId: "coder",
            children: [{ id: "child-abort", settlement: { pending: true } }],
            scanFindsExisting: true,
        });
        const controller = new AbortController();
        setTimeout(() => controller.abort(), 100);

        const result = await runSingleAgent(
            "coder", undefined, [subagent], "reviewer", "审一下", undefined,
            controller.signal, undefined, undefined,
            { api: aborted.api, context: aborted.context, slot: "single" },
        );

        expect(result.status).toBe("aborted");
        expect(result.stopReason).toBe("aborted");
    }, 10_000);

    // 回归锁不变量：定时器启动（needPollTimer）后、submit/wait 抛错路径必须清掉
    // 轮询定时器（外层 try/finally 兑底）——错误转 error result（不 reject），
    // 定时器不得泄漏（fake timer 计数归零）。
    it("submit 抛错：归 error result 且轮询定时器被清理（无泄漏）", async () => {
        vi.useFakeTimers();
        try {
            const broken = makeFakeApi({
                agentId: "coder",
                children: [{ id: "child-throw" }],
                scanFindsExisting: true,
            });
            broken.api.conversation = vi.fn(async () => ({
                submit: vi.fn(async () => { throw new Error("session closed"); }),
                abort: vi.fn(),
            }));

            const result = await runSingleAgent(
                "coder", undefined, [subagent], "reviewer", "审一下", undefined,
                undefined, undefined, undefined,
                { api: broken.api, context: broken.context, slot: "single" },
            );
            expect(result.status).toBe("error");
            expect(result.errorMessage).toContain("session closed");
            expect(vi.getTimerCount()).toBe(0);
        } finally {
            // 断言失败也必须还原真实计时器：泄漏会干扰同文件后续真实计时用例
            vi.useRealTimers();
        }
    }, 10_000);

    it("wait 抛错：归 error result 且轮询定时器被清理（无泄漏）", async () => {
        vi.useFakeTimers();
        try {
            const broken = makeFakeApi({
                agentId: "coder",
                children: [{ id: "child-throw" }],
                scanFindsExisting: true,
            });
            broken.api.conversation = vi.fn(async () => ({
                submit: vi.fn(async () => ({ wait: () => Promise.reject(new Error("ctx died")) })),
                abort: vi.fn(),
            }));

            const result = await runSingleAgent(
                "coder", undefined, [subagent], "reviewer", "审一下", undefined,
                undefined, undefined, undefined,
                { api: broken.api, context: broken.context, slot: "single" },
            );
            expect(result.status).toBe("error");
            expect(result.errorMessage).toContain("ctx died");
            expect(vi.getTimerCount()).toBe(0);
        } finally {
            // 断言失败也必须还原真实计时器：泄漏会干扰同文件后续真实计时用例
            vi.useRealTimers();
        }
    }, 10_000);

    it("stallTimer 重入互斥：慢轮询跨越多拍不并发重入（最大并发=1），且完成后下拍正常推进", async () => {
        process.env.SUBAGENT_STALL_TIMEOUT_MS = "5000";
        process.env.SUBAGENT_STALL_POLL_MS = "25";

        const probe = makeFakeApi({
            agentId: "coder",
            children: [{ id: "child-reentry", settlement: { pending: true } }],
            scanFindsExisting: true,
        });

        let inFlight = 0;
        let maxInFlight = 0;
        let pollScanCount = 0;
        let releaseSlowScan: (() => void) | null = null;
        let baselineDone = false;

        const origCommit = probe.api.commit;
        probe.api.commit = vi.fn(async (fn: any, ctx: any) =>
            origCommit(async (tx: any) => {
                const origScanEntries = tx.scanEntries;
                const wrappedTx = {
                    ...tx,
                    scanEntries: vi.fn(async (query: any, limit: number, cursor?: any) => {
                        if (limit === 1 && baselineDone) {
                            pollScanCount += 1;
                            inFlight += 1;
                            if (inFlight > maxInFlight) maxInFlight = inFlight;
                            try {
                                if (pollScanCount === 1) {
                                    await new Promise<void>((resolve) => { releaseSlowScan = resolve; });
                                }
                                return await origScanEntries(query, limit, cursor);
                            } finally {
                                inFlight -= 1;
                            }
                        }
                        if (limit === 1) baselineDone = true;
                        return origScanEntries(query, limit, cursor);
                    }),
                };
                return fn(wrappedTx);
            }, ctx),
        ) as any;

        const child = probe.children[0];
        const runPromise = runSingleAgent(
            "coder", undefined, [subagent], "reviewer", "审一下", undefined,
            undefined, undefined, undefined,
            { api: probe.api, context: probe.context, slot: "single" },
        );

        // 等待第 1 次轮询进入慢读取，再跨过多轮 interval（25ms * 4 = 100ms）
        await vi.waitFor(() => { expect(releaseSlowScan).not.toBeNull(); }, { timeout: 2_000 });
        await new Promise((resolve) => setTimeout(resolve, 110));
        expect(pollScanCount).toBe(1);
        expect(maxInFlight).toBe(1);

        // 放行第 1 次慢读取后，下拍应恢复正常轮询
        releaseSlowScan!();
        await vi.waitFor(() => { expect(pollScanCount).toBeGreaterThanOrEqual(2); }, { timeout: 2_000 });
        expect(maxInFlight).toBe(1);

        child.settle({ status: "done" });
        const result = await runPromise;
        expect(result.status).toBe("completed");
    }, 10_000);

    it("P-05 增量读取早停：200+ 条目子会话新增 1 条时单次 tick 仅扫 1 页 scanEntries，且进度与 trace 推送与全量一致", async () => {
        process.env.SUBAGENT_STALL_TIMEOUT_MS = "5000";
        process.env.SUBAGENT_STALL_POLL_MS = "30";

        const probe = makeFakeApi({
            agentId: "coder",
            children: [{ id: "child-inc", settlement: { pending: true } }],
            scanFindsExisting: true,
        });
        const child = probe.children[0]!;

        // 真实分页版 scanEntries（newest-first，每页最多 limit 条）
        let pageCallsInCurrentWindow = 0;
        const origCommit = probe.api.commit;
        probe.api.commit = vi.fn(async (fn: any, ctx: any) =>
            origCommit(async (tx: any) => {
                const wrappedTx = {
                    ...tx,
                    scanEntries: vi.fn(async (query: any, limit: number, cursor?: number) => {
                        const target = probe.children.find((c) => c.id === query.conversationId);
                        const desc = target ? [...target.entries].reverse().map((e) => ({ id: e.id, kind: "pi.assistant", ...e })) : [];
                        const offset = typeof cursor === "number" ? cursor : 0;
                        const items = desc.slice(offset, offset + limit);
                        const next = offset + limit < desc.length ? offset + limit : undefined;
                        if (limit === 100) pageCallsInCurrentWindow += 1;
                        return { items, next };
                    }),
                };
                return fn(wrappedTx);
            }, ctx),
        ) as any;

        const traceEvents: SubagentTracePushPayload[] = [];
        const updates: Array<{ status?: string; turns?: number; currentTool?: string }> = [];

        const runPromise = runSingleAgent(
            "coder", undefined, [subagent], "reviewer", "审一下", undefined,
            undefined,
            (partial) => {
                const first = (partial.details as any)?.results?.[0];
                if (first) updates.push({ status: first.status, turns: first.usage?.turns, currentTool: first.currentTool });
            },
            "coder-session-1",
            {
                api: probe.api,
                context: probe.context,
                slot: "single",
                emitTrace: (payload) => traceEvents.push(payload),
            },
        );

        // 等待 driveChildToSettle 完成基线探测与 submit 启动看门狗后再推送条目
        await vi.waitFor(() => {
            expect(child.submissions.length).toBeGreaterThan(0);
        }, { timeout: 2_000 });

        // 先写入 210 条历史条目（3 页），等待第 1 次看门狗建好基线缓存
        for (let i = 1; i <= 210; i += 1) {
            child.entries.push(assistantEntry(`e-${i}`, {
                role: "assistant",
                stopReason: "stop",
                content: [{ type: "text", text: `turn-${i}` }],
            } as any));
        }
        await vi.waitFor(() => {
            expect(traceEvents.some((e) => e.total === 210)).toBe(true);
        }, { timeout: 3_000 });

        // 清零页计数器，追加第 211 条（带 toolCall），观察单次增量 tick 仅执行 1 页 scanEntries
        pageCallsInCurrentWindow = 0;
        child.entries.push(assistantEntry("e-211", {
            role: "assistant",
            stopReason: "toolUse",
            content: [{ type: "toolCall", id: "tc-211", name: "grep", arguments: {} } as any],
        } as any));

        await vi.waitFor(() => {
            expect(traceEvents.some((e) => e.total === 211)).toBe(true);
        }, { timeout: 3_000 });

        // 211 条目全量需要 3 页（100+100+11），按旧锚点 e-210 早停只需 1 页
        expect(pageCallsInCurrentWindow).toBe(1);

        // 校验进度与 trace 增量推送与全量一致
        const delta211 = traceEvents.find((e) => e.total === 211)!;
        expect(delta211.baseOffset).toBe(210);
        expect(delta211.entries).toHaveLength(1);
        expect((delta211.entries[0]!.message as any).stopReason).toBe("toolUse");
        expect(delta211.turns).toBe(211);
        expect(updates.some((u) => u.status === "tool_running" && u.currentTool === "grep" && u.turns === 211)).toBe(true);

        child.settle({ status: "done" });
        const result = await runPromise;
        expect(result.status).toBe("completed");
        expect(result.usage.turns).toBe(211);
    }, 10_000);

    it("P-05 锚点丢失自愈：压缩/回滚导致旧锚点不可见时安全回退一次全量收集", async () => {
        process.env.SUBAGENT_STALL_TIMEOUT_MS = "5000";
        process.env.SUBAGENT_STALL_POLL_MS = "30";

        const probe = makeFakeApi({
            agentId: "coder",
            children: [{ id: "child-compact", settlement: { pending: true } }],
            scanFindsExisting: true,
        });
        const child = probe.children[0]!;
        const traceEvents: SubagentTracePushPayload[] = [];

        const runPromise = runSingleAgent(
            "coder", undefined, [subagent], "reviewer", "审一下", undefined,
            undefined, undefined, "coder-session-2",
            {
                api: probe.api,
                context: probe.context,
                slot: "single",
                emitTrace: (payload) => traceEvents.push(payload),
            },
        );

        // 等待 driveChildToSettle 完成基线探测与 submit 启动看门狗后再推送条目
        await vi.waitFor(() => {
            expect(child.submissions.length).toBeGreaterThan(0);
        }, { timeout: 2_000 });

        child.entries.push(
            assistantEntry("old-1", { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "a" }] } as any),
            assistantEntry("old-2", { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "b" }] } as any),
        );
        await vi.waitFor(() => {
            expect(traceEvents.some((e) => e.total === 2)).toBe(true);
        }, { timeout: 3_000 });

        // 模拟压缩/回滚：旧锚点 old-2 消失，条目被替换为全新序列（且数量增至 3）
        child.entries.splice(
            0,
            child.entries.length,
            assistantEntry("new-1", { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "x" }] } as any),
            assistantEntry("new-2", { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "y" }] } as any),
            assistantEntry("new-3", { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "z" }] } as any),
        );

        await vi.waitFor(() => {
            expect(traceEvents.some((e) => e.total === 3)).toBe(true);
        }, { timeout: 3_000 });

        const latestDelta = traceEvents.find((e) => e.total === 3)!;
        expect(latestDelta.turns).toBe(3);

        child.settle({ status: "done" });
        const result = await runPromise;
        expect(result.status).toBe("completed");
        expect(result.usage.turns).toBe(3);
    }, 10_000);

    it("P-04(漏剪枝)：findRunningResumeFork 跳过无 owner 的主会话，不对其调用 snapshot(SubagentProfile)", async () => {
        const snapshotIds: Array<{ kind: string; id: unknown }> = [];
        const tx = {
            scanConversations: vi.fn(async (query?: { ownerTaskId?: string }) => {
                if (query?.ownerTaskId) return { items: [], next: undefined };
                return {
                    items: [
                        { id: 100, owner: undefined }, // 主会话：无 owner，必须被剪枝
                        { id: 101, owner: undefined }, // 另一主会话：无 owner，必须被剪枝
                        { id: 200, owner: { kind: "task", taskId: "other-task" } }, // 其它任务的恢复 fork
                    ],
                    next: undefined,
                };
            }),
            scanEntries: vi.fn(async () => ({
                // 源会话处于中断态（悬空 user 消息），触发 findRunningResumeFork 守卫
                items: [{ id: "e-1", model: [{ role: "user", content: "Task: continue" }] }],
                next: undefined,
            })),
        };
        const api = {
            taskId: "task-resume-1",
            conversationId: 100,
            commit: vi.fn(async (fn: any) => fn(tx)),
            snapshot: vi.fn(async (token: { definition: { kind: string } }, id: unknown) => {
                snapshotIds.push({ kind: token.definition.kind, id });
                if (token.definition.kind === "seed.subagent.profile" && id === 42) {
                    return {
                        parentSessionId: "coder-100",
                        parentConversationId: "100",
                        parentAgentId: "coder",
                        subagentId: "reviewer",
                        slot: "single",
                        name: "Reviewer",
                        systemPrompt: "",
                        skills: { type: "inherit" },
                    };
                }
                if (token.definition.kind === "seed.subagent.profile" && id === 200) {
                    return {
                        parentSessionId: "coder-100",
                        parentConversationId: "100",
                        parentAgentId: "coder",
                        subagentId: "reviewer",
                        slot: "resume:other-task",
                        name: "Reviewer",
                        systemPrompt: "",
                        skills: { type: "inherit" },
                        resumedFrom: "42",
                    };
                }
                if (token.definition.kind === "pi.live" && id === 200) {
                    return { run: { id: "running" } };
                }
                return undefined;
            }),
            output: vi.fn(),
        } as any;

        const res = await runResumedAgent(
            "coder",
            "42",
            "继续",
            undefined,
            undefined,
            "coder-100",
            { api, context: {} as any },
        );

        expect(res.status).toBe("error");
        expect(res.errorMessage).toContain("进行中的恢复");
        // 无 owner 的主会话 100 / 101 绝不被 snapshot(SubagentProfile) 扫到
        const profiledIds = snapshotIds
            .filter((s) => s.kind === "seed.subagent.profile")
            .map((s) => s.id);
        expect(profiledIds).not.toContain(100);
        expect(profiledIds).not.toContain(101);
        expect(profiledIds).toContain(200);
    });
});

describe("getStallTimeoutMs 取值分支", () => {
    afterEach(() => {
        delete process.env.SUBAGENT_STALL_TIMEOUT_MS;
    });

    it("未设置 → 默认 10min", () => {
        delete process.env.SUBAGENT_STALL_TIMEOUT_MS;
        expect(getStallTimeoutMs()).toBe(10 * 60 * 1000);
    });

    it("空串 / 纯空白 → 默认（避免 Number('')===0 被误当禁用）", () => {
        process.env.SUBAGENT_STALL_TIMEOUT_MS = " ";
        expect(getStallTimeoutMs()).toBe(10 * 60 * 1000);
    });

    it("非法值（NaN/Infinity）→ 默认，不静默禁用", () => {
        process.env.SUBAGENT_STALL_TIMEOUT_MS = "not-a-number";
        expect(getStallTimeoutMs()).toBe(10 * 60 * 1000);
    });

    it("显式 <=0 → 0（禁用）", () => {
        process.env.SUBAGENT_STALL_TIMEOUT_MS = "-1";
        expect(getStallTimeoutMs()).toBe(0);
    });

    it("正数 → 原样采用（无上限钳制）", () => {
        process.env.SUBAGENT_STALL_TIMEOUT_MS = "12345";
        expect(getStallTimeoutMs()).toBe(12345);
    });
});
