import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExtensionContext } from "@seedagent/sdk";
import { setSchedulerContext } from "@/extensions/scheduler/ctx.js";
import { TaskScheduler } from "@/extensions/scheduler/scheduler.js";
import type { ScheduledTask } from "@/extensions/scheduler/types.js";

describe("TaskScheduler.removeTasksForAgent", () => {
    beforeEach(() => {
        setSchedulerContext({
            id: "scheduler",
            log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), task: vi.fn() },
            paths: { logsDir: "/tmp/sched-logs" },
            config: { get: () => ({}), update: vi.fn() },
            agents: { list: () => [], has: () => true, load: (id: string) => ({ id, name: id }), getDisplayName: (id: string) => id, isExtensionDisabled: () => false },
            sessions: { list: async () => [], info: async () => undefined, withSessionDocs: async () => undefined, withAgentDocs: async () => undefined },
            events: { broadcast: vi.fn() },
        } as unknown as ExtensionContext);
    });

    afterEach(() => {
        vi.restoreAllMocks();
        setSchedulerContext(undefined);
    });

    function makeTask(id: string, executionTarget: ScheduledTask["executionTarget"]): ScheduledTask {
        return {
            id,
            executionTarget,
            cron: "* * * * *",
            enabled: true,
            deliveryTargets: [],
            createdAt: "2026-01-01 00:00:00",
        } as ScheduledTask;
    }

    it("removes newSession tasks bound to the agent and existingSession tasks targeting its sessions", () => {
        const scheduler = new TaskScheduler();
        // 持久化 = 分片 doc 写（persist）；单测环境无 agent，mock 掉防触 enginePool
        const persist = vi.spyOn(scheduler as any, "persist").mockImplementation(() => undefined);
        const stopCronJob = vi.spyOn(scheduler as any, "stopCronJob").mockImplementation(() => undefined);

        const tasks = (scheduler as any).tasks as Map<string, ScheduledTask>;
        tasks.set("t-new-x", makeTask("t-new-x", { type: "newSession", agentId: "agent-x" }));
        tasks.set("t-new-y", makeTask("t-new-y", { type: "newSession", agentId: "agent-y" }));
        tasks.set("t-existing-x", makeTask("t-existing-x", { type: "existingSession", sessionId: "agent-x-1" }));
        tasks.set("t-existing-y", makeTask("t-existing-y", { type: "existingSession", sessionId: "agent-y-1" }));


        const removed = scheduler.removeTasksForAgent("agent-x");

        expect(removed).toBe(2);
        expect([...tasks.keys()].sort()).toEqual(["t-existing-y", "t-new-y"]);
        // 每个被删任务都停掉了 cron job 并持久化
        expect(stopCronJob).toHaveBeenCalledWith("t-new-x");
        expect(stopCronJob).toHaveBeenCalledWith("t-existing-x");
        expect(persist).toHaveBeenCalled();
    });

    it("keeps existingSession tasks whose session id cannot be attributed", () => {
        // 非法编码/无归属的 sessionId 解不出 agent，任务保持不动
        const scheduler = new TaskScheduler();
        vi.spyOn(scheduler as any, "persist").mockImplementation(() => undefined);

        const tasks = (scheduler as any).tasks as Map<string, ScheduledTask>;
        tasks.set("t-orphan", makeTask("t-orphan", { type: "existingSession", sessionId: "s-gone" }));

        

        const removed = scheduler.removeTasksForAgent("agent-x");

        expect(removed).toBe(0);
        expect([...tasks.keys()]).toEqual(["t-orphan"]);
    });

    it("returns 0 when nothing matches", () => {
        const scheduler = new TaskScheduler();
        vi.spyOn(scheduler as any, "persist").mockImplementation(() => undefined);

        const tasks = (scheduler as any).tasks as Map<string, ScheduledTask>;
        tasks.set("t-other", makeTask("t-other", { type: "newSession", agentId: "agent-y" }));

        

        expect(scheduler.removeTasksForAgent("agent-x")).toBe(0);
        expect(tasks.size).toBe(1);
    });

    it("does not abort cleanup loop when a legacy task has an invalid taskId for TaskLogger", () => {
        const scheduler = new TaskScheduler();
        vi.spyOn(scheduler as any, "persist").mockImplementation(() => undefined);
        vi.spyOn(scheduler as any, "stopCronJob").mockImplementation(() => undefined);

        const tasks = (scheduler as any).tasks as Map<string, ScheduledTask>;
        tasks.set("../legacy.bad", makeTask("../legacy.bad", { type: "newSession", agentId: "agent-x" }));
        tasks.set("t-valid-after", makeTask("t-valid-after", { type: "newSession", agentId: "agent-x" }));
        tasks.set("t-other", makeTask("t-other", { type: "newSession", agentId: "agent-y" }));

        expect(() => scheduler.removeTasksForAgent("agent-x")).not.toThrow();
        expect([...tasks.keys()]).toEqual(["t-other"]);
    });
});
