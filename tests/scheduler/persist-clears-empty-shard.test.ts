import { afterEach, describe, expect, it, vi } from "vitest";
import type { ExtensionContext } from "@seedagent/sdk";
import { setSchedulerContext } from "@/extensions/scheduler/ctx.js";
import { TaskScheduler } from "@/extensions/scheduler/scheduler.js";
import { readAllTasks, writeAgentTasks } from "@/extensions/scheduler/tasks-doc.js";
import type { ScheduledTask } from "@/extensions/scheduler/types.js";

// writeAgentTasks / readAllTasks 走 sessionOps + sqlite，单测环境 mock 掉；
// 断言面 = 落到哪些 agent 分片、带什么任务列表。
vi.mock("@/extensions/scheduler/tasks-doc.js", async (importOriginal) => {
    const actual = await importOriginal<typeof import("@/extensions/scheduler/tasks-doc.js")>();
    return {
        ...actual,
        writeAgentTasks: vi.fn().mockResolvedValue(undefined),
        readAllTasks: vi.fn().mockResolvedValue([]),
    };
});

/**
 * 分片残留复活 bug（2026-11-04）：
 * persistNow 只重写「仍有任务」的 agent 分片。删掉某 agent 最后一个任务后，
 * 原 agent 库的 scheduler.tasks doc 不会被清空，重启 loadFromDocs 又把它加载回来。
 * 这里钉死：remove 后必须显式回写原分片空表；搬家 update 必须清旧分片；
 * 脏标记消费有世代守卫（M1 竞态）与失败重试语义。
 */
describe("TaskScheduler persist clears emptied shards", () => {
    afterEach(() => {
        vi.restoreAllMocks();
        vi.mocked(writeAgentTasks).mockClear();
        vi.mocked(writeAgentTasks).mockResolvedValue(undefined);
        vi.mocked(readAllTasks).mockClear();
        vi.mocked(readAllTasks).mockResolvedValue([]);
    });

    function makeTask(id: string, executionTarget: ScheduledTask["executionTarget"]): ScheduledTask {
        return {
            id,
            name: id,
            description: "",
            enabled: true,
            scheduleKind: "cron",
            scheduleAt: "",
            everyAmount: "5",
            everyUnit: "minutes",
            cron: "* * * * *",
            cronExpr: "",
            cronTz: "",
            payloadText: "test",
            deliveryTargets: [{ type: "none" }],
            executionTarget,
            createdAt: "2026-01-01 00:00:00",
        } as ScheduledTask;
    }

    function newSchedulerWithAgents(agents: string[], loadedOnce = true) {
        setSchedulerContext({
            id: "scheduler",
        host: { runMaintenanceWork: async (job: () => unknown) => job() },
            log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), task: vi.fn() },
            paths: { logsDir: "/tmp/sched-logs" },
            config: { get: () => ({}), update: vi.fn() },
            agents: { list: () => agents, has: () => true, load: (id: string) => ({ id, name: id }), getDisplayName: (id: string) => id, isExtensionDisabled: () => false },
            sessions: { list: async () => [], info: async () => undefined, withSessionDocs: async () => undefined, withAgentDocs: async () => undefined },
            events: { broadcast: vi.fn() },
        } as unknown as ExtensionContext);
        const scheduler = new TaskScheduler();
        (scheduler as any).loadedOnce = loadedOnce;
        vi.spyOn(scheduler as any, "stopCronJob").mockImplementation(() => undefined);
        vi.spyOn(scheduler as any, "startCronJob").mockImplementation(() => undefined);
        return scheduler;
    }

    async function settlePersist(scheduler: TaskScheduler) {
        await (scheduler as any).persistChain;
    }

    it("remove 最后一个任务后仅回写原 agent 空分片（不惊动其他 agent）", async () => {
        const scheduler = newSchedulerWithAgents(["coder", "gamer"]);
        const tasks = (scheduler as any).tasks as Map<string, ScheduledTask>;
        tasks.set("ghost", makeTask("ghost", { type: "existingSession", sessionId: "gamer-101980" }));
        tasks.set("keep", makeTask("keep", { type: "existingSession", sessionId: "coder-25427" }));

        expect(scheduler.remove("ghost")).toBe(true);
        await settlePersist(scheduler);

        // 仅 gamer 脏分片被显式清空——不触发 coder 全量写放大
        expect(writeAgentTasks).toHaveBeenCalledWith("gamer", []);
        expect(writeAgentTasks).not.toHaveBeenCalledWith("coder", expect.anything());
        expect(writeAgentTasks).toHaveBeenCalledTimes(1);
        // 脏标记消费干净
        expect((scheduler as any).dirtyShards.size).toBe(0);
    });

    it("update 搬家后旧 agent 分片被清空", async () => {
        const scheduler = newSchedulerWithAgents(["coder", "gamer"]);
        const tasks = (scheduler as any).tasks as Map<string, ScheduledTask>;
        tasks.set("move", makeTask("move", { type: "existingSession", sessionId: "gamer-101980" }));

        scheduler.update("move", {
            executionTarget: { type: "existingSession", sessionId: "coder-25427" },
        });
        await settlePersist(scheduler);

        expect(writeAgentTasks).toHaveBeenCalledWith("gamer", []);
        expect(writeAgentTasks).toHaveBeenCalledWith(
            "coder",
            expect.arrayContaining([expect.objectContaining({ id: "move" })]),
        );
    });

    it("loadFromDocs 同 id 多分片时首见副本胜出，仅记错误跳过重复项而不反向修改其他分片", async () => {
        const first = makeTask("dup", { type: "existingSession", sessionId: "coder-25427" });
        const stale = makeTask("dup", { type: "existingSession", sessionId: "gamer-101980" });
        vi.mocked(readAllTasks).mockResolvedValue([first, stale]);

        const scheduler = newSchedulerWithAgents(["coder", "gamer"], false);
        await (scheduler as any).loadFromDocs();
        await settlePersist(scheduler);

        const tasks = (scheduler as any).tasks as Map<string, ScheduledTask>;
        expect(tasks.size).toBe(1);
        expect(tasks.get("dup")!.executionTarget.sessionId).toBe("coder-25427");
        expect(writeAgentTasks).not.toHaveBeenCalled();
    });

    it("M1 竞态：await 写入窗口内的二次删除不被上一轮消费，脏标记留给下一轮", async () => {
        const scheduler = newSchedulerWithAgents(["coder", "gamer"]);
        const tasks = (scheduler as any).tasks as Map<string, ScheduledTask>;
        tasks.set("ghost1", makeTask("ghost1", { type: "existingSession", sessionId: "gamer-101980" }));
        tasks.set("ghost2", makeTask("ghost2", { type: "existingSession", sessionId: "gamer-101980" }));
        tasks.set("keep", makeTask("keep", { type: "existingSession", sessionId: "coder-25427" }));

        // 门闩：挂起 N1 对 gamer 分片的写入，窗口期间注入第二次删除
        let releaseN1GamerWrite!: () => void;
        const gate = new Promise<void>(resolve => { releaseN1GamerWrite = resolve; });
        let firstGamerWrite = true;
        vi.mocked(writeAgentTasks).mockImplementation(async (agentId: string) => {
            if (agentId === "gamer" && firstGamerWrite) {
                firstGamerWrite = false;
                await gate;
            }
            return undefined;
        });

        scheduler.remove("ghost1"); // N1 入链：快照 gamer=[ghost2], coder=[keep]
        // 让 N1 真正启动并卡在 gamer 写入的门闩上（世代已捕获，await 窗口开启）
        await new Promise(resolve => setImmediate(resolve));
        scheduler.remove("ghost2"); // 窗口内：标脏 gamer（世代 +1）并链上 N2
        releaseN1GamerWrite();
        await settlePersist(scheduler); // 此刻读链已含 N2

        // N1 写入了窗口前的陈旧快照（M1 场景本体）……
        const gamerWrites = vi.mocked(writeAgentTasks).mock.calls.filter(([a]) => a === "gamer");
        expect(gamerWrites[0]).toEqual(["gamer", [tasksHasGhost2Snap()]]);
        // ……但世代守卫不消费窗口内新标脏 → N2 必须补写 gamer 空表。
        // 旧实现（无条件消费）会漏掉这次 ("gamer", [])，复活 bug 概率性复发。
        expect(gamerWrites.at(-1)).toEqual(["gamer", []]);
        expect((scheduler as any).dirtyShards.size).toBe(0);
        expect(tasks.has("ghost1")).toBe(false);
        expect(tasks.has("ghost2")).toBe(false);

        function tasksHasGhost2Snap(): ScheduledTask {
            // N1 快照里的 ghost2 副本（已从内存删除，重建同形引用供断言）
            return makeTask("ghost2", { type: "existingSession", sessionId: "gamer-101980" });
        }
    });

    it("写失败保留脏标记，下一次 persist 重试清空", async () => {
        const scheduler = newSchedulerWithAgents(["coder", "gamer"]);
        const tasks = (scheduler as any).tasks as Map<string, ScheduledTask>;
        tasks.set("ghost", makeTask("ghost", { type: "existingSession", sessionId: "gamer-101980" }));

        let failFirst = true;
        vi.mocked(writeAgentTasks).mockImplementation(async (agentId: string) => {
            if (agentId === "gamer" && failFirst) {
                failFirst = false;
                throw new Error("db locked");
            }
            return undefined;
        });

        scheduler.remove("ghost");
        await settlePersist(scheduler);
        // 失败：脏标记保留
        expect((scheduler as any).dirtyShards.has("gamer")).toBe(true);

        (scheduler as any).persist();
        await settlePersist(scheduler);
        // 重试成功：gamer 补写空表，脏标记消费
        expect(writeAgentTasks).toHaveBeenCalledWith("gamer", []);
        expect((scheduler as any).dirtyShards.size).toBe(0);
    });

    it("loadedOnce 为 false 时 persistNow 拒绝落盘（避免未加载前覆写持久分片）", async () => {
        const scheduler = newSchedulerWithAgents(["coder", "gamer"], false);
        scheduler.add({
            name: "early-task",
            scheduleKind: "cron",
            cronExpr: "0 9 * * *",
            payloadText: "hi",
            enabled: true,
            executionTarget: { type: "newSession", agentId: "coder" },
            deliveryTargets: [{ type: "none" }],
        });
        await settlePersist(scheduler);

        expect(writeAgentTasks).not.toHaveBeenCalled();
        // 脏标记保留，等 loadFromDocs 完成后自动落盘
        expect((scheduler as any).dirtyShards.has("coder")).toBe(true);
    });

    it("add / enable / disable / executeTask 仅标脏并写入对应分片，不触发全量分片写放大", async () => {
        const scheduler = newSchedulerWithAgents(["coder", "gamer"]);
        const tasks = (scheduler as any).tasks as Map<string, ScheduledTask>;
        tasks.set("gamer-1", makeTask("gamer-1", { type: "newSession", agentId: "gamer" }));

        const created = scheduler.add({
            name: "coder-task",
            scheduleKind: "cron",
            cronExpr: "0 9 * * *",
            payloadText: "ping",
            enabled: true,
            executionTarget: { type: "newSession", agentId: "coder" },
            deliveryTargets: [{ type: "none" }],
        });
        await settlePersist(scheduler);
        expect(writeAgentTasks).toHaveBeenCalledTimes(1);
        expect(writeAgentTasks).toHaveBeenCalledWith("coder", [expect.objectContaining({ id: created.id })]);

        vi.mocked(writeAgentTasks).mockClear();
        scheduler.disable(created.id);
        await settlePersist(scheduler);
        expect(writeAgentTasks).toHaveBeenCalledTimes(1);
        expect(writeAgentTasks).toHaveBeenCalledWith("coder", [expect.objectContaining({ id: created.id, enabled: false })]);

        vi.mocked(writeAgentTasks).mockClear();
        scheduler.enable(created.id);
        await settlePersist(scheduler);
        expect(writeAgentTasks).toHaveBeenCalledTimes(1);
        expect(writeAgentTasks).toHaveBeenCalledWith("coder", [expect.objectContaining({ id: created.id, enabled: true })]);

        vi.mocked(writeAgentTasks).mockClear();
        vi.spyOn(scheduler as any, "runJob").mockResolvedValue({});
        await scheduler.executeTask(created.id);
        await settlePersist(scheduler);
        expect(writeAgentTasks).toHaveBeenCalledTimes(1);
        expect(writeAgentTasks).toHaveBeenCalledWith("coder", [expect.objectContaining({ id: created.id, lastRun: expect.any(String) })]);
    });
});
