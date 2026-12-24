import { beforeEach, describe, expect, it, vi } from "vitest";

const listAgents = vi.fn(() => ["agent-first", "agent-second"]);
vi.mock("@/config/agent-config-loader.js", () => ({
    agentConfigLoader: {
        list: (...args: unknown[]) => listAgents(...(args as [])),
        has: () => true,
        load: (id: string) => ({ id, name: id }),
    },
    agentDisplayName: (id: string) => id,
}));

const withAgentDocs = vi.fn();
vi.mock("@/agent/session/session-ops.js", () => ({
    sessionOps: {
        withAgentDocs: (...args: unknown[]) => withAgentDocs(...args),
        getSessionInfo: vi.fn(async () => undefined),
        listSessions: vi.fn(async () => []),
        withSessionDocs: vi.fn(async () => undefined),
    },
}));

vi.mock("@/agent/extension/extension-gating.js", () => ({
    isExtensionGloballyDisabled: () => false,
    isExtensionDisabledForAgentSync: () => false,
    extensionVisibility: vi.fn(),
    firstVisible: vi.fn(() => undefined),
}));

const loggerError = vi.fn();
const loggerWarn = vi.fn();
vi.mock("@/utils/logger.js", () => ({
    logger: {
        info: vi.fn(),
        warn: (...args: unknown[]) => loggerWarn(...args),
        error: (...args: unknown[]) => loggerError(...args),
        task: vi.fn(),
    },
}));

const cronSchedule = vi.fn(() => ({ stop: vi.fn(), destroy: vi.fn() }));
vi.mock("node-cron", async (importOriginal) => {
    const actual = await importOriginal<typeof import("node-cron")>();
    return {
        ...actual,
        default: {
            ...actual.default,
            schedule: (...args: unknown[]) => cronSchedule(...(args as [])),
        },
    };
});

import type { ExtensionContext } from "@seedagent/sdk";
import { setSchedulerContext } from "@/extensions/scheduler/ctx.js";
import { readAgentTasks, taskShardAgent } from "@/extensions/scheduler/tasks-doc.js";
import { TaskScheduler } from "@/extensions/scheduler/scheduler.js";
import type { CreateCronJobRequest, ScheduledTask } from "@/extensions/scheduler/types.js";

function installCtx() {
    setSchedulerContext({
        id: "scheduler",
        host: { isShuttingDown: () => false, runMaintenanceWork: async (job: () => unknown) => job() },
        log: { info: vi.fn(), warn: loggerWarn, error: loggerError, debug: vi.fn(), task: vi.fn() },
        config: { get: () => ({}), update: vi.fn() },
        agents: {
            list: (...args: unknown[]) => listAgents(...(args as [])),
            has: () => true,
            load: (id: string) => ({ id, name: id }),
            getDisplayName: (id: string) => id,
            isExtensionDisabled: () => false,
        },
        sessions: {
            withAgentDocs: (...args: unknown[]) => withAgentDocs(...args),
            info: vi.fn(async () => undefined),
            list: vi.fn(async () => []),
            withSessionDocs: vi.fn(async () => undefined),
        },
        events: { broadcast: vi.fn() },
        paths: { logsDir: "/tmp/sched-logs" },
    } as unknown as ExtensionContext);
}

function makeTask(over: Partial<ScheduledTask> = {}): ScheduledTask {
    return {
        id: "task-1",
        name: "测试任务",
        description: "",
        enabled: true,
        scheduleKind: "cron",
        scheduleAt: "",
        everyAmount: "",
        everyUnit: "minutes",
        cron: "0 9 * * *",
        cronExpr: "0 9 * * *",
        cronTz: "local",
        payloadText: "run",
        deliveryTargets: [{ type: "none" }],
        executionTarget: { type: "newSession", agentId: "agent-first" },
        createdAt: "2026-01-01T00:00:00+08:00",
        ...over,
    };
}

describe("taskShardAgent 与 fromPersisted 严格校验（C-P1-14 / C-P0-6）", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        listAgents.mockReturnValue(["agent-first", "agent-second"]);
        installCtx();
    });

    it("taskShardAgent：合法归属返回 agentId，无法解码的 existingSession 返回 undefined（无 defaultAgent 兜底）", () => {
        expect(taskShardAgent(makeTask({ executionTarget: { type: "newSession", agentId: "agent-a" } }))).toBe("agent-a");
        expect(taskShardAgent(makeTask({ executionTarget: { type: "newSession", agentId: "   " } }))).toBeUndefined();
        expect(taskShardAgent(makeTask({ executionTarget: { type: "existingSession", sessionId: "agent-a-42" } }))).toBe("agent-a");
        expect(taskShardAgent(makeTask({ executionTarget: { type: "existingSession", sessionId: "wx-abc123-7" } }))).toBe("wx-abc123");

        for (const badSessionId of ["legacy-unencoded", "12345", "agent-007", "agent-abc", "", "   -1", " \t -1"]) {
            expect(
                taskShardAgent(makeTask({ executionTarget: { type: "existingSession", sessionId: badSessionId } })),
            ).toBeUndefined();
        }
    });

    it("fromPersisted：损坏的 deliveryTargets 任务记 logger.error 跳过，不静默改写；合法任务正常读出", async () => {
        const goodOmitted = makeTask({ id: "t-omitted" });
        delete (goodOmitted as { deliveryTargets?: unknown }).deliveryTargets;

        withAgentDocs.mockImplementation(async (_agentId: string, fn: (h: unknown) => Promise<unknown>) =>
            fn({
                snapshot: async () => ({
                    tasks: {
                        "t-good": makeTask({ id: "t-good", deliveryTargets: [{ type: "notification" }] }),
                        "t-omitted": goodOmitted,
                        "t-bad-type": { ...makeTask({ id: "t-bad-type" }), deliveryTargets: [{ type: "bogus" }] },
                        "t-bad-mix": { ...makeTask({ id: "t-bad-mix" }), deliveryTargets: [{ type: "none" }, { type: "notification" }] },
                        "t-bad-email": { ...makeTask({ id: "t-bad-email" }), deliveryTargets: [{ type: "email", to: [] }] },
                        "t-bad-shape": { ...makeTask({ id: "t-bad-shape" }), deliveryTargets: "notification" },
                    },
                }),
            }),
        );

        const loaded = await readAgentTasks("agent-first");
        expect(loaded.map((t) => t.id)).toEqual(["t-good", "t-omitted"]);
        expect(loaded[1]!.deliveryTargets).toEqual([{ type: "none" }]);

        expect(loggerError).toHaveBeenCalledTimes(4);
        expect(loggerError).toHaveBeenCalledWith(expect.stringContaining("t-bad-type"));
        expect(loggerError).toHaveBeenCalledWith(expect.stringContaining("t-bad-mix"));
        expect(loggerError).toHaveBeenCalledWith(expect.stringContaining("t-bad-email"));
        expect(loggerError).toHaveBeenCalledWith(expect.stringContaining("t-bad-shape"));
    });

    it("fromPersisted + 启动加载：无法解码 existingSession 的损坏任务记 logger.error 跳过，不漂移写入默认分片", async () => {
        const commitSpy = vi.fn();
        withAgentDocs.mockImplementation(async (agentId: string, fn: (h: unknown) => Promise<unknown>) =>
            fn({
                snapshot: async () => ({
                    tasks: agentId === "agent-second"
                        ? {
                            "t-bad-session": makeTask({
                                id: "t-bad-session",
                                executionTarget: { type: "existingSession", sessionId: "legacy-raw-id" },
                            }),
                            "t-leading-zero": makeTask({
                                id: "t-leading-zero",
                                executionTarget: { type: "existingSession", sessionId: "agent-second-007" },
                            }),
                            "t-valid": makeTask({
                                id: "t-valid",
                                executionTarget: { type: "existingSession", sessionId: "agent-second-12" },
                            }),
                        }
                        : {},
                }),
                commit: commitSpy,
            }),
        );

        const scheduler = new TaskScheduler();
        await scheduler.ready();

        expect(scheduler.list().map((t) => t.id)).toEqual(["t-valid"]);
        expect(loggerError).toHaveBeenCalledWith(expect.stringContaining("t-bad-session"));
        expect(loggerError).toHaveBeenCalledWith(expect.stringContaining("t-leading-zero"));
        // 绝不向默认分片或任何分片反向落盘
        expect(commitSpy).not.toHaveBeenCalled();
    });

    it("启动加载读到跨分片重复 task.id 时仅 logger.error 跳过重复项，不反向标脏或清空其他分片磁盘", async () => {
        const commitSpy = vi.fn();
        withAgentDocs.mockImplementation(async (agentId: string, fn: (h: unknown) => Promise<unknown>) =>
            fn({
                snapshot: async () => ({
                    tasks: agentId === "agent-first"
                        ? {
                            "dup-id": makeTask({
                                id: "dup-id",
                                name: "首分片副本",
                                executionTarget: { type: "newSession", agentId: "agent-first" },
                            }),
                        }
                        : {
                            "dup-id": makeTask({
                                id: "dup-id",
                                name: "次分片重复副本",
                                executionTarget: { type: "newSession", agentId: "agent-second" },
                            }),
                            "second-only": makeTask({
                                id: "second-only",
                                name: "次分片独有任务",
                                executionTarget: { type: "newSession", agentId: "agent-second" },
                            }),
                        },
                }),
                commit: commitSpy,
            }),
        );

        const scheduler = new TaskScheduler();
        await scheduler.ready();

        // 等待微任务排空，确认未触发异步 persistNow 写盘
        await new Promise((resolve) => setTimeout(resolve, 20));

        expect(scheduler.list().map((t) => t.id)).toEqual(["dup-id", "second-only"]);
        expect(scheduler.list().find((t) => t.id === "dup-id")?.name).toBe("首分片副本");
        expect(loggerError).toHaveBeenCalledWith(expect.stringContaining("dup-id"));
        expect(commitSpy).not.toHaveBeenCalled();
    });

    it("scheduler.add / update 遇非法归属任务由 shardOf fail-fast 抛错且不污染内存任务表或写默认分片", async () => {
        const commitSpy = vi.fn();
        withAgentDocs.mockImplementation(async (_agentId: string, fn: (h: unknown) => Promise<unknown>) =>
            fn({
                snapshot: async () => ({ tasks: {} }),
                commit: commitSpy,
            }),
        );

        const scheduler = new TaskScheduler();
        await scheduler.ready();

        const badInput: CreateCronJobRequest = {
            name: "坏归属任务",
            description: "",
            enabled: true,
            scheduleKind: "cron",
            scheduleAt: "",
            everyAmount: "",
            everyUnit: "minutes",
            cronExpr: "0 9 * * *",
            cronTz: "local",
            payloadText: "hi",
            deliveryTargets: [{ type: "none" }],
            executionTarget: { type: "existingSession", sessionId: "legacy-non-encoded" },
        };

        expect(() => scheduler.add(badInput)).toThrow(/Cannot determine shard agent/);
        expect(scheduler.list()).toHaveLength(0);
        expect(commitSpy).not.toHaveBeenCalled();

        // 合法任务入库后，update 为无法解码的 existingSession 同样 fail-fast 且原任务不受污染
        const added = scheduler.add({
            ...badInput,
            name: "合法任务",
            executionTarget: { type: "newSession", agentId: "agent-second" },
        });
        await new Promise((resolve) => setTimeout(resolve, 20));
        commitSpy.mockClear();

        expect(() =>
            scheduler.update(added.id, {
                executionTarget: { type: "existingSession", sessionId: "not-encoded" },
            }),
        ).toThrow(/Cannot determine shard agent/);
        expect(scheduler.list()[0]?.executionTarget).toEqual({ type: "newSession", agentId: "agent-second" });
        expect(commitSpy).not.toHaveBeenCalled();
    });

    it("P1-8：add / update 启动 cron 失败时零内存污染、零脏分片且完整保留旧任务与旧 cron 调度", async () => {
        const commitSpy = vi.fn();
        withAgentDocs.mockImplementation(async (_agentId: string, fn: (h: unknown) => Promise<unknown>) =>
            fn({
                snapshot: async () => ({ tasks: {} }),
                commit: commitSpy,
            }),
        );

        const scheduler = new TaskScheduler();
        await scheduler.ready();

        const baseInput: CreateCronJobRequest = {
            name: "初始任务",
            description: "",
            enabled: true,
            scheduleKind: "cron",
            scheduleAt: "",
            everyAmount: "",
            everyUnit: "minutes",
            cronExpr: "0 9 * * *",
            cronTz: "local",
            payloadText: "hi",
            deliveryTargets: [{ type: "none" }],
            executionTarget: { type: "newSession", agentId: "agent-second" },
        };

        // 1. add 阶段 startCronJob 抛错：零内存污染、零脏分片、不落盘
        cronSchedule.mockImplementationOnce(() => {
            throw new Error("cron schedule boom on add");
        });
        expect(() => scheduler.add(baseInput)).toThrow("cron schedule boom on add");
        expect(scheduler.list()).toHaveLength(0);
        expect(((scheduler as unknown as { dirtyShards: Map<string, number> }).dirtyShards).size).toBe(0);
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(commitSpy).not.toHaveBeenCalled();

        // 2. 先正常添加一个已启用任务，记录其旧 cron 句柄
        const oldJob = { stop: vi.fn(), destroy: vi.fn() };
        cronSchedule.mockReturnValueOnce(oldJob);
        const added = scheduler.add(baseInput);
        await new Promise((resolve) => setTimeout(resolve, 20));
        commitSpy.mockClear();
        expect(((scheduler as unknown as { dirtyShards: Map<string, number> }).dirtyShards).size).toBe(0);

        // 3. update 阶段 startCronJob 抛错（含跨分片搬家与改名/改 cron）：
        //    必须不污染内存、不标脏新旧分片、且不停止旧 cron 作业
        cronSchedule.mockImplementationOnce(() => {
            throw new Error("cron schedule boom on update");
        });
        expect(() =>
            scheduler.update(added.id, {
                name: "失败的新名",
                cronExpr: "0 10 * * *",
                executionTarget: { type: "newSession", agentId: "agent-first" },
            }),
        ).toThrow("cron schedule boom on update");

        expect(scheduler.list()).toHaveLength(1);
        expect(scheduler.list()[0]).toMatchObject({
            id: added.id,
            name: "初始任务",
            cron: "0 9 * * *",
            enabled: true,
            executionTarget: { type: "newSession", agentId: "agent-second" },
        });
        expect(oldJob.stop).not.toHaveBeenCalled();
        expect(((scheduler as unknown as { cronJobs: Map<string, unknown> }).cronJobs).get(added.id)).toBe(oldJob);
        expect(((scheduler as unknown as { dirtyShards: Map<string, number> }).dirtyShards).size).toBe(0);
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(commitSpy).not.toHaveBeenCalled();

        // 4. 禁用任务在 update 启用且 startCronJob 抛错时，仍保持禁用、零脏分片
        scheduler.disable(added.id);
        await new Promise((resolve) => setTimeout(resolve, 20));
        commitSpy.mockClear();
        expect(oldJob.stop).toHaveBeenCalledTimes(1);

        cronSchedule.mockImplementationOnce(() => {
            throw new Error("cron schedule boom on re-enable");
        });
        expect(() => scheduler.update(added.id, { enabled: true })).toThrow("cron schedule boom on re-enable");
        expect(scheduler.list()[0]?.enabled).toBe(false);
        expect(((scheduler as unknown as { cronJobs: Map<string, unknown> }).cronJobs).has(added.id)).toBe(false);
        expect(((scheduler as unknown as { dirtyShards: Map<string, number> }).dirtyShards).size).toBe(0);
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(commitSpy).not.toHaveBeenCalled();
    });
});
