/**
 * 子代理轨迹增量推送（ext.subagent_trace，两仓契约）单测：
 * - buildTraceDelta 纯函数：侧车同源过滤提取 + 已发计数之上的增量切片
 * - 事件名前缀契约（ext.）
 * 增量语义与只读轨迹路由（server-routes offset/total）严格同源——客户端单一
 * traceOffset 游标同时消费 HTTP 初始载入与推送增量两路。
 */
import { afterEach, beforeEach, describe, expect, expectTypeOf, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { EntryRecord } from "@earendil-works/pi-durable";

import type { ExtensionContext } from "@seedagent/sdk";
import { setSubagentContext } from "@/extensions/subagents/ctx.js";
import { buildTraceDelta, SUBAGENT_TRACE_EVENT } from "@/extensions/subagents/executor.js";

const { getAgentMock } = vi.hoisted(() => ({ getAgentMock: vi.fn() }));

beforeEach(() => {
    setSubagentContext({
        id: "subagents",
        log: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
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

const msg = (text: string) => ({ role: "assistant", content: [{ type: "text", text }] });

describe("buildTraceDelta", () => {
    it("过滤空 model 记录，摊平为 {kind, type:'message', message} 条目（与侧车行同形）", () => {
        const records = [
            { id: "e1", kind: "pi.assistant", model: [msg("hello")] },
            { id: "e2", kind: "pi.user", model: [] }, // 空 model：侧车/推送都跳过
        ] as unknown as readonly EntryRecord[];
        const delta = buildTraceDelta(records, 0);
        expect(delta).not.toBeNull();
        expect(delta!.total).toBe(1);
        expect(delta!.baseOffset).toBe(0);
        expect(delta!.entries).toEqual([{ kind: "entry", type: "message", message: msg("hello") }]);
    });

    it("已发计数之上的增量切片（首条全量，其后只发新增）", () => {
        const records = [
            { id: "e1", model: [msg("a")] },
            { id: "e2", model: [msg("b")] },
            { id: "e3", model: [msg("c")] },
        ] as unknown as readonly EntryRecord[];
        expect(buildTraceDelta(records, 0)!.entries).toHaveLength(3);
        const second = buildTraceDelta(records, 3);
        expect(second).toBeNull(); // 无新条目：null（不空转扇出）
        const records4 = [...records, { id: "e4", model: [msg("d")] }] as unknown as readonly EntryRecord[];
        const delta = buildTraceDelta(records4, 3);
        expect(delta).toEqual({
            total: 4,
            baseOffset: 3,
            entries: [{ kind: "entry", type: "message", message: msg("d") }],
        });
    });

    it("事件名带 ext. 前缀（两仓契约护栏）", () => {
        expect(SUBAGENT_TRACE_EVENT).toBe("ext.subagent_trace");
    });

    it("extractTraceEntries/buildTraceDelta 将 assistant stopReason='error' + AbortError 文案归一为 stopReason='aborted'", () => {
        const abortedMsg = {
            role: "assistant",
            content: [{ type: "text", text: "half" }],
            stopReason: "error",
            errorMessage: "The operation was aborted",
        };
        const errMsg = {
            role: "assistant",
            content: [],
            stopReason: "error",
            errorMessage: "network reset",
        };
        const records = [
            { id: "e1", kind: "pi.assistant", model: [abortedMsg] },
            { id: "e2", kind: "pi.assistant", model: [errMsg] },
        ] as unknown as readonly EntryRecord[];
        const delta = buildTraceDelta(records, 0);
        expect(delta).not.toBeNull();
        expect((delta!.entries[0]!.message as { stopReason?: string }).stopReason).toBe("aborted");
        expect((delta!.entries[1]!.message as { stopReason?: string }).stopReason).toBe("error");
    });
});

// ---------------------------------------------------------------------------
// 推送载荷状态枚举守卫（两仓契约：seedcode SubagentTraceDrawer / useBackgroundAgents）
// ---------------------------------------------------------------------------

import type { AgentTraceDrawerStatus, AgentTraceStatus } from "@seedagent/sdk";
import {
    BACKGROUND_STATE_EVENT,
    type BackgroundAgentStatus,
} from "@/extensions/subagents/background.js";
import {
    deriveSubagentTraceStatus,
    runSingleAgent,
    statusFromRunFailure,
    type SubagentTracePushPayload,
} from "@/extensions/subagents/executor.js";
import { makeFakeApi, type FakeApi, type FakeSettlement } from "./fixtures/fake-execution-api.js";

/** 抽屉标准状态全集（与 AgentTraceDrawerStatus 类型双向钉死：少一个/多一个都红）。 */
const DRAWER_STATUSES = [
    "running", "pending", "working",
    "completed", "error", "aborted", "interrupted", "idle",
] as const satisfies readonly AgentTraceDrawerStatus[];
/** 抽屉终态子集（done: true）。 */
const TERMINAL_DRAWER_STATUSES = ["completed", "error", "aborted", "interrupted", "idle"] as const satisfies readonly AgentTraceDrawerStatus[];
/** 底层任务异常终态：后端必须归一为 error，绝不外泄到推送载荷
 *  （客户端把未知 status 当非终态 → 抽屉退化为永久轮询）。 */
const LEAKY_RAW_STATUSES = ["failed", "orphaned", "faulted"] as const;

function isDrawerStatus(value: unknown): value is AgentTraceDrawerStatus {
    return typeof value === "string" && (DRAWER_STATUSES as readonly string[]).includes(value);
}

function isTerminalDrawerStatus(value: unknown): boolean {
    return typeof value === "string" && (TERMINAL_DRAWER_STATUSES as readonly string[]).includes(value);
}

/** pi-durable RunFailureReason 全集：从上游 d.ts 现读（不手抄，上游扩面自动跟进）。 */
function readRunFailureReasons(): string[] {
    const dts = join(process.cwd(), "node_modules/@earendil-works/pi-durable/dist/harness/live.d.ts");
    const source = readFileSync(dts, "utf8");
    const match = /export type RunFailureReason = ([^;]+);/.exec(source);
    if (!match) throw new Error("RunFailureReason not found in pi-durable live.d.ts");
    const reasons = Array.from(match[1]!.matchAll(/"([^"]+)"/g), (m) => m[1]!);
    expect(reasons.length).toBeGreaterThan(0);
    // 本守卫的靶子必须确实存在于上游枚举（否则「归一」断言空转）
    for (const raw of ["faulted", "orphaned"]) expect(reasons, `上游应含 ${raw}`).toContain(raw);
    return reasons;
}

/** 实跑一次前台子代理，捕获全部 ext.subagent_trace 推送载荷。 */
async function captureTracePushes(
    settlement: FakeSettlement,
    entries: Array<{ model: unknown[] }>,
): Promise<{ pushes: SubagentTracePushPayload[]; fake: FakeApi }> {
    const scripted = makeFakeApi({
        agentId: "coder",
        children: [{
            id: "child-guard",
            settlement,
            entries: entries.map((e, i) => ({ id: `e${i}`, model: e.model as never })),
        }],
        scanFindsExisting: true,
    });
    const pushes: SubagentTracePushPayload[] = [];
    await runSingleAgent(
        "coder", undefined, [guardSubagent], "reviewer", "枚举守卫任务", undefined,
        undefined, undefined, undefined,
        { api: scripted.api, context: scripted.context, slot: "single", emitTrace: (payload) => pushes.push(payload) },
    );
    return { pushes, fake: scripted };
}

const guardSubagent = {
    id: "reviewer",
    name: "Reviewer",
    description: "Reviews code",
    tools: { type: "inherit" },
    skills: { type: "none" },
    systemPrompt: "Review.",
    filePath: "/agents/coder/subagents/reviewer.md",
} as never;

/** 推送载荷单一断言口径（实时 + 终态通用）。 */
function assertPushPayloadConforms(pushes: SubagentTracePushPayload[]): void {
    expect(pushes.length).toBeGreaterThan(0);
    for (const push of pushes) {
        const label = JSON.stringify({ status: push.status, done: push.done, total: push.total });
        // status 必为契约枚举 AgentTraceStatus 的成员，且绝不是底层原始异常终态
        expect(typeof push.status, label).toBe("string");
        expect((DRAWER_STATUSES as readonly string[]).concat(["initializing", "thinking", "tool_running"]), label).toContain(push.status);
        for (const raw of LEAKY_RAW_STATUSES) expect(push.status, label).not.toBe(raw);
        // done 必须显式携带 boolean
        expect(typeof push.done, label).toBe("boolean");
        if (push.done) {
            // 终态推送：status 收敛到抽屉终态子集
            expect(isTerminalDrawerStatus(push.status), label).toBe(true);
        } else {
            // 非终态推送：绝不携带终态 status（否则客户端 done:false + 终态态自相矛盾）
            expect(isTerminalDrawerStatus(push.status), label).toBe(false);
        }
    }
    // 终态推送恰好一条且为最后一条（客户端据此停轮询）
    const terminal = pushes.filter((push) => push.done === true);
    expect(terminal).toHaveLength(1);
    expect(pushes.at(-1)).toBe(terminal[0]);
}

describe("推送载荷状态枚举守卫", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        process.env.SUBAGENT_STALL_TIMEOUT_MS = "0";
        getAgentMock.mockReturnValue({
            config: { defaultProvider: "anthropic", defaultModel: "m", disabledTools: [] },
        });
    });

    afterEach(() => {
        delete process.env.SUBAGENT_STALL_TIMEOUT_MS;
    });

    it("契约类型钉死：AgentTraceDrawerStatus 全集 / AgentTraceStatus 仅多出三个工具卡细粒度态 / done 为 boolean", () => {
        expectTypeOf<AgentTraceDrawerStatus>().toEqualTypeOf<(typeof DRAWER_STATUSES)[number]>();
        // AgentTraceStatus 相对抽屉枚举只允许多出工具卡运行态——新增 failed/orphaned 等到此联合即红
        expectTypeOf<Exclude<AgentTraceStatus, AgentTraceDrawerStatus>>().toEqualTypeOf<"initializing" | "thinking" | "tool_running">();
        expectTypeOf<NonNullable<SubagentTracePushPayload["status"]>>().toEqualTypeOf<AgentTraceStatus>();
        expectTypeOf<NonNullable<SubagentTracePushPayload["done"]>>().toEqualTypeOf<boolean>();
        // ext.subagent_state：agents[].status 联合同样不含底层原始终态
        expectTypeOf<NonNullable<BackgroundAgentStatus["status"]>>().toEqualTypeOf<"working" | "idle" | "completed" | "error" | "aborted">();
        expect(BACKGROUND_STATE_EVENT).toBe("ext.subagent_state");
        expect(SUBAGENT_TRACE_EVENT).toBe("ext.subagent_trace");
    });

    it("statusFromRunFailure：RunFailureReason 全集（含 faulted/orphaned/model_error…）归一为 aborted|interrupted|error|undefined", () => {
        for (const reason of readRunFailureReasons()) {
            const status = statusFromRunFailure({ reason: reason as never });
            expect(
                status === undefined || status === "aborted" || status === "interrupted" || status === "error",
                `reason=${reason} → ${status}`,
            ).toBe(true);
            for (const raw of LEAKY_RAW_STATUSES) expect(status, `reason=${reason}`).not.toBe(raw);
        }
        // 具名钉死：两个最容易被直接透传的底层终态
        expect(statusFromRunFailure({ reason: "faulted" })).toBe("error");
        expect(statusFromRunFailure({ reason: "orphaned" })).toBe("error");
        expect(statusFromRunFailure({ reason: "model_error" })).toBe("error");
        expect(statusFromRunFailure({ reason: "aborted" })).toBe("aborted");
        expect(statusFromRunFailure({ reason: "interrupted" })).toBe("interrupted");
        expect(statusFromRunFailure(undefined)).toBeUndefined();
    });

    it("deriveSubagentTraceStatus（离线/HTTP 轨迹线）：任意条目 × 任意失败原因 → status ∈ 抽屉枚举，done 与终态严格一致", () => {
        const assistant = (partial: Record<string, unknown>) => ({ role: "assistant", content: [], usage: {}, ...partial });
        const recordSets: Array<readonly unknown[]> = [
            [],
            [{ id: "u1", kind: "pi.user", model: [{ role: "user", content: "q" }] }],
            [{ id: "a1", kind: "pi.assistant", model: [assistant({ stopReason: "stop", content: [{ type: "text", text: "ok" }] })] }],
            [{ id: "a1", kind: "pi.assistant", model: [assistant({ stopReason: "error", errorMessage: "boom" })] }],
            [{ id: "a1", kind: "pi.assistant", model: [assistant({ stopReason: "aborted" })] }],
        ];
        const reasons = [...readRunFailureReasons(), undefined];
        for (const records of recordSets) {
            for (const reason of reasons) {
                for (const isRunning of [false, true]) {
                    const label = JSON.stringify({ records: records.length, reason, isRunning });
                    const info = deriveSubagentTraceStatus(records as readonly EntryRecord[], isRunning, reason === undefined ? undefined : { reason: reason as never });
                    expect(isDrawerStatus(info.status), `${label} → ${info.status}`).toBe(true);
                    expect(typeof info.done, label).toBe("boolean");
                    expect(info.done, label).toBe(isTerminalDrawerStatus(info.status));
                    expect(isRunning && info.status !== "running", label).toBe(false);
                }
            }
        }
    });

    it("ext.subagent_trace 实跑：完成 / 模型错误 / 引擎 faulted / 引擎 orphaned / 中止 五类终态推送均收敛抽屉终态且必带 done:true", async () => {
        const text = (t: string) => ({ role: "assistant", content: [{ type: "text", text: t }], usage: {}, stopReason: "stop" });
        const scenarios: Array<{ name: string; settlement: FakeSettlement; entries: Array<{ model: unknown[] }>; terminal: AgentTraceDrawerStatus }> = [
            { name: "completed", settlement: { status: "done" }, entries: [{ model: [text("done")] }], terminal: "completed" },
            { name: "model error", settlement: { status: "done" }, entries: [{ model: [{ role: "assistant", content: [], usage: {}, stopReason: "error", errorMessage: "502" }] }], terminal: "error" },
            { name: "engine faulted", settlement: { status: "unanswered", reason: "faulted" }, entries: [], terminal: "error" },
            { name: "engine orphaned", settlement: { status: "unanswered", reason: "orphaned" }, entries: [], terminal: "error" },
            { name: "aborted", settlement: { status: "unanswered", reason: "aborted" }, entries: [], terminal: "aborted" },
        ];
        for (const scenario of scenarios) {
            const { pushes } = await captureTracePushes(scenario.settlement, scenario.entries);
            assertPushPayloadConforms(pushes);
            const terminal = pushes.at(-1)!;
            expect(terminal.status, scenario.name).toBe(scenario.terminal);
            expect(terminal.done, scenario.name).toBe(true);
            expect(terminal.entries, scenario.name).toEqual([]);
        }
    });
});
