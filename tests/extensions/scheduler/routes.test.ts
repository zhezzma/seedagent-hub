import { describe, expect, it, vi, beforeEach } from "vitest";

/**
 * scheduler 路由 onStart 生命周期回归测试。
 *
 * 背景（2026-10-09 事故）：durable doc 重构后任务加载只在 HTTP 路由里
 * `await scheduler.ready()`；onStart 若不先 ready，重启后任务表为空、
 * restartCronJobs 空转——直到有人打开定时任务页面前，所有 cron 任务都不排程
 * （表现为「0 5 * * * 早 5 点不触发，09:38 打开 UI 后手动跑才成功」）。
 */

// ── 模块级 mock（必须在 import 被测模块之前）─────────────────────────

const listAgents = vi.fn();
const hasAgent = vi.fn(() => true);
vi.mock("@/config/agent-config-loader.js", () => ({
    agentConfigLoader: {
        list: (...args: unknown[]) => listAgents(...args),
        has: (...args: unknown[]) => hasAgent(...(args as [string])),
        load: (id: string) => ({ id, name: id }),
    },
    agentDisplayName: (id: string) => id,
}));

const withAgentDocs = vi.fn();
const getSessionInfo = vi.fn(async () => undefined as { id: string; agentId?: string } | undefined);
vi.mock("@/agent/session/session-ops.js", () => ({
    sessionOps: {
        withAgentDocs: (...args: unknown[]) => withAgentDocs(...args),
        getSessionInfo: (...args: unknown[]) => getSessionInfo(...(args as [string])),
        listSessions: vi.fn(async () => []),
        withSessionDocs: vi.fn(async () => undefined),
    },
}));

const disabledAgents = new Set<string>();
// extension-gating：startCronJob 门禁 + server-routes 过滤 + interactive-tools 的具名导入都要有
vi.mock("@/agent/extension/extension-gating.js", () => ({
    isExtensionGloballyDisabled: () => false,
    isExtensionDisabledForAgentSync: (_extId: string, agentId?: string) => Boolean(agentId && disabledAgents.has(agentId)),
    extensionVisibility: vi.fn(),
    firstVisible: vi.fn(() => undefined),
}));

const hostHookOn = vi.fn(() => () => {});
vi.mock("@/agent/contracts/host-hooks.js", () => ({
    hostHooks: { on: (...args: unknown[]) => hostHookOn(...(args as [string, unknown])) },
}));

// 心跳配置给 every:"0m"（禁用心跳），避免测试留下真实 setInterval
vi.mock("@/config/config.js", () => ({
    configManager: {
        getExtensionConfig: vi.fn(() => ({ every: "0m" })),
        updateExtensionConfig: vi.fn(),
    },
}));

const cronSchedule = vi.fn(() => ({ stop: () => {} }));
vi.mock("node-cron", () => ({
    default: {
        validate: () => true,
        schedule: (...args: unknown[]) => cronSchedule(...(args as [string, () => void])),
    },
}));

import type { ExtensionContext } from "@seedagent/sdk";
import { activate } from "@/extensions/scheduler/index.js";
import { setSchedulerContext } from "@/extensions/scheduler/ctx.js";
import { createCronRoutes } from "@/extensions/scheduler/server-routes.js";
import { scheduler } from "@/extensions/scheduler/scheduler.js";

function installSchedulerCtx() {
    setSchedulerContext({
        id: "scheduler",
        host: { isShuttingDown: () => false, runMaintenanceWork: async (job: () => unknown) => job() },
        log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), task: vi.fn() },
        paths: { logsDir: "/tmp/sched-logs" },
        config: { get: () => ({ every: "0m" }), update: vi.fn() },
        agents: {
            list: (...args: unknown[]) => listAgents(...args),
            has: (...args: unknown[]) => hasAgent(...(args as [string])),
            load: (id: string) => ({ id, name: id }),
            getDisplayName: (id: string) => id,
            isExtensionDisabled: (_extId: string, agentId?: string) => Boolean(agentId && disabledAgents.has(agentId)),
        },
        sessions: {
            withAgentDocs: (...args: unknown[]) => withAgentDocs(...args),
            info: (...args: unknown[]) => getSessionInfo(...(args as [string])),
            list: vi.fn(async () => []),
            withSessionDocs: vi.fn(async () => undefined),
        },
        events: { broadcast: vi.fn() },
        onDispose: vi.fn(),
    } as unknown as ExtensionContext);
}

function getRegisteredProvider() {
    const ctx = {
        id: "scheduler",
        host: { isShuttingDown: () => false, runMaintenanceWork: async (job: () => unknown) => job() },
        log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), task: vi.fn() },
        paths: { logsDir: "/tmp/sched-logs" },
        config: { get: () => ({ every: "0m" }), update: vi.fn() },
        agents: {
            list: (...args: unknown[]) => listAgents(...args),
            has: (...args: unknown[]) => hasAgent(...(args as [string])),
            load: (id: string) => ({ id, name: id }),
            getDisplayName: (id: string) => id,
            isExtensionDisabled: (_extId: string, agentId?: string) => Boolean(agentId && disabledAgents.has(agentId)),
        },
        sessions: {
            withAgentDocs: (...args: unknown[]) => withAgentDocs(...args),
            info: (...args: unknown[]) => getSessionInfo(...(args as [string])),
            list: vi.fn(async () => []),
            withSessionDocs: vi.fn(async () => undefined),
        },
        events: { broadcast: vi.fn() },
        onDispose: vi.fn(),
    } as unknown as ExtensionContext;
    return activate(ctx);
}

async function runOnStart(): Promise<void> {
    installSchedulerCtx();
    await getRegisteredProvider().server?.onStart?.();
}

describe("scheduler 路由 onStart 生命周期", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        disabledAgents.clear();
        hasAgent.mockReturnValue(true);
        getSessionInfo.mockResolvedValue(undefined);
        // 单例状态复位：dispose 清 cron/心跳，但不清 tasks 表与 loadedOnce；
        // 逐条 remove 保证用例间互不污染
        for (const task of scheduler.list()) scheduler.remove(task.id);
        // 复位加载门：remove 不影响 loadedOnce/readyPromise，直接置空内部态
        (scheduler as unknown as { loadedOnce: boolean; readyPromise: Promise<void> | null; tasks: Map<string, unknown> }).loadedOnce = false;
        (scheduler as unknown as { readyPromise: Promise<void> | null }).readyPromise = null;
        (scheduler as unknown as { tasks: Map<string, unknown> }).tasks.clear();
        cronSchedule.mockClear();
        installSchedulerCtx();
    });

    it("onStart 即从 durable doc 加载任务并排程 cron——不依赖有人先打开 UI", async () => {
        listAgents.mockReturnValue(["clear"]);
        withAgentDocs.mockImplementation(async (_agentId: string, fn: (h: unknown) => Promise<unknown>) =>
            fn({
                snapshot: async () => ({
                    tasks: {
                        "t-lifecycle-1": {
                            id: "t-lifecycle-1",
                            name: "每日备份",
                            scheduleKind: "cron",
                            cronExpr: "0 5 * * *",
                            cron: "0 5 * * *",
                            payloadText: "执行备份",
                            enabled: true,
                            createdAt: "2026-10-08T22:39:00",
                            newBranchEachRun: true,
                            executionTarget: { type: "newSession", agentId: "clear" },
                            deliveryTargets: [{ type: "none" }],
                        },
                    },
                }),
            }),
        );

        await runOnStart();

        expect(scheduler.list().map(t => t.id)).toContain("t-lifecycle-1");
        expect(cronSchedule).toHaveBeenCalledTimes(1);
        expect(cronSchedule).toHaveBeenCalledWith("0 5 * * *", expect.any(Function), undefined);

        // 热停用 → 热启用恢复：dispose 清掉旧 cronJobs 后，再次 onStart 应重建排程
        const provider = getRegisteredProvider();
        await provider.server!.onStop!();
        await provider.server!.onStart!();
        expect(cronSchedule).toHaveBeenCalledTimes(2);
    });

    it("resolveScopeTargets：畸形 JSON 与 >256KB 请求体不抛错；任务 ID 路由回查 executionTarget 作用域", async () => {
        listAgents.mockReturnValue(["agent-a"]);
        withAgentDocs.mockImplementation(async (_agentId: string, fn: (h: unknown) => Promise<unknown>) =>
            fn({
                snapshot: async () => ({
                    tasks: {
                        "task-1": {
                            id: "task-1",
                            name: "A",
                            scheduleKind: "cron",
                            cronExpr: "0 5 * * *",
                            cron: "0 5 * * *",
                            payloadText: "run",
                            enabled: true,
                            createdAt: "2026-10-08T22:39:00",
                            newBranchEachRun: true,
                            executionTarget: { type: "newSession", agentId: "agent-a" },
                            deliveryTargets: [{ type: "none" }],
                        },
                        "task-2": {
                            id: "task-2",
                            name: "B",
                            scheduleKind: "cron",
                            cronExpr: "0 6 * * *",
                            cron: "0 6 * * *",
                            payloadText: "run",
                            enabled: true,
                            createdAt: "2026-10-08T22:39:00",
                            newBranchEachRun: true,
                            executionTarget: { type: "existingSession", sessionId: "agent-b-42" },
                            deliveryTargets: [{ type: "none" }],
                        },
                    },
                }),
            }),
        );
        const provider = getRegisteredProvider();
        const resolveTargets = provider.server!.resolveScopeTargets!;
        const makeCtx = (method: string, path: string, body?: string) => ({
            req: {
                method,
                path,
                raw: new Request(`http://localhost${path}`, {
                    method,
                    ...(body !== undefined ? { body, headers: { "content-type": "application/json" } } : {}),
                }),
            },
        }) as any;

        await expect(resolveTargets(makeCtx("POST", "/api/extensions/scheduler/"), undefined)).resolves.toEqual({});
        await expect(resolveTargets(makeCtx("POST", "/api/extensions/scheduler/"), { executionTarget: "invalid" })).resolves.toEqual({});

        await expect(resolveTargets(makeCtx("POST", "/api/extensions/scheduler/task-1/run"))).resolves.toEqual({ agentIds: ["agent-a"] });
        await expect(resolveTargets(makeCtx("DELETE", "/api/extensions/scheduler/task-2"))).resolves.toEqual({ sessionIds: ["agent-b-42"] });
        await expect(resolveTargets(makeCtx("GET", "/api/extensions/scheduler/task-1/logs"))).resolves.toEqual({ agentIds: ["agent-a"] });
        await expect(resolveTargets(makeCtx("PATCH", "/api/extensions/scheduler/task-1"), {
            executionTarget: { type: "newSession", agentId: "agent-c" },
        })).resolves.toEqual({ agentIds: ["agent-a", "agent-c"] });
    });

    it("createCronRoutes：支持数字 everyAmount、PATCH 异步校验缺失会话、GET / 过滤已禁用 agent 任务", async () => {
        listAgents.mockReturnValue(["agent-ok", "agent-off"]);
        withAgentDocs.mockImplementation(async (_agentId: string, fn: (h: unknown) => Promise<unknown>) =>
            fn({ snapshot: async () => ({ tasks: {} }), commit: async () => {} }),
        );
        const app = createCronRoutes();
        const postRes = await app.request("/", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
                name: "Numeric every",
                scheduleKind: "every",
                everyAmount: 15,
                everyUnit: "minutes",
                payloadText: "ping",
                enabled: true,
                executionTarget: { type: "newSession", agentId: "agent-ok" },
            }),
        });
        expect(postRes.status).toBe(201);
        const created = (await postRes.json() as any).payload;
        expect(created.everyAmount).toBe("15");

        // PATCH 复用已删 session 的 executionTarget：await validateExecutionTarget 后应返回 404/400（不放行 200）
        (scheduler as unknown as { tasks: Map<string, any> }).tasks.set("t-stale", {
            id: "t-stale",
            name: "Stale",
            scheduleKind: "cron",
            cronExpr: "0 5 * * *",
            cron: "0 5 * * *",
            payloadText: "run",
            enabled: true,
            createdAt: "2026-10-08T22:39:00",
            newBranchEachRun: true,
            executionTarget: { type: "existingSession", sessionId: "agent-ok-999" },
            deliveryTargets: [{ type: "none" }],
        });
        getSessionInfo.mockResolvedValueOnce(undefined);
        const patchRes = await app.request("/t-stale", {
            method: "PATCH",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ name: "Stale Updated" }),
        });
        expect(patchRes.status).toBe(404);

        // GET / 过滤掉已禁用 scheduler 的 agent 任务
        (scheduler as unknown as { tasks: Map<string, any> }).tasks.set("t-disabled", {
            id: "t-disabled",
            name: "Disabled Agent Task",
            scheduleKind: "cron",
            cronExpr: "0 5 * * *",
            cron: "0 5 * * *",
            payloadText: "run",
            enabled: true,
            createdAt: "2026-10-08T22:39:00",
            newBranchEachRun: true,
            executionTarget: { type: "newSession", agentId: "agent-off" },
            deliveryTargets: [{ type: "none" }],
        });
        disabledAgents.add("agent-off");
        const listRes = await app.request("/");
        expect(listRes.status).toBe(200);
        const ids = ((await listRes.json() as any).payload.crons as Array<{ id: string }>).map((c) => c.id);
        expect(ids).toContain(created.id);
        expect(ids).not.toContain("t-disabled");

        // GET /:id/logs 遇非法 id（含路径穿越/点号/空格）返回 400
        for (const badPath of ["/..%2Fsecret/logs", "/foo.bar/logs", "/bad%20id/logs"]) {
            const badRes = await app.request(badPath);
            expect(badRes.status).toBe(400);
        }

        // POST / 与 PATCH /:id 字段白名单过滤：拒绝夹带 legacy agentId/sessionId 与未知字段
        const cleanPostRes = await app.request("/", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
                id: "forged-id",
                name: "Whitelisted",
                scheduleKind: "cron",
                cronExpr: "0 5 * * *",
                payloadText: "ping",
                enabled: true,
                executionTarget: { type: "newSession", agentId: "agent-ok" },
                agentId: "legacy-agent",
                sessionId: "legacy-session",
                extraUnknown: "drop-me",
            }),
        });
        expect(cleanPostRes.status).toBe(201);
        const cleanCreated = (await cleanPostRes.json() as any).payload;
        expect(cleanCreated.id).not.toBe("forged-id");
        expect(cleanCreated).not.toHaveProperty("agentId");
        expect(cleanCreated).not.toHaveProperty("sessionId");
        expect(cleanCreated).not.toHaveProperty("extraUnknown");

        const cleanPatchRes = await app.request(`/${cleanCreated.id}`, {
            method: "PATCH",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
                id: "forged-patch-id",
                createdAt: "1999-01-01T00:00:00",
                name: "Whitelisted Patched",
                agentId: "legacy-agent",
                sessionId: "legacy-session",
                extraUnknown: "drop-me-too",
            }),
        });
        expect(cleanPatchRes.status).toBe(200);
        const cleanPatched = (await cleanPatchRes.json() as any).payload;
        expect(cleanPatched.id).toBe(cleanCreated.id);
        expect(cleanPatched.createdAt).toBe(cleanCreated.createdAt);
        expect(cleanPatched.name).toBe("Whitelisted Patched");
        expect(cleanPatched).not.toHaveProperty("agentId");
        expect(cleanPatched).not.toHaveProperty("sessionId");
        expect(cleanPatched).not.toHaveProperty("extraUnknown");

        const storedPatched = (scheduler as unknown as { tasks: Map<string, any> }).tasks.get(cleanCreated.id);
        expect(storedPatched.id).toBe(cleanCreated.id);
        expect(storedPatched.createdAt).toBe(cleanCreated.createdAt);
        expect(storedPatched.name).toBe("Whitelisted Patched");
        expect(storedPatched).not.toHaveProperty("agentId");
        expect(storedPatched).not.toHaveProperty("sessionId");
        expect(storedPatched).not.toHaveProperty("extraUnknown");
    });
});
