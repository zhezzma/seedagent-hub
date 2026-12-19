import { describe, expect, it, vi, beforeEach } from "vitest";

const ready = vi.fn();
const add = vi.fn();
vi.mock("@/extensions/scheduler/scheduler.js", () => ({
    scheduler: {
        ready: (...args: unknown[]) => ready(...args),
        add: (...args: unknown[]) => add(...args),
    },
}));

import { createScheduleTaskTool } from "@/extensions/scheduler/schedule-task-tool.js";

/** 官方 execute(args, api, context) 三参；agentId 经 api.snapshot 身份文档读取。 */
function makeApi(agentId: string) {
    return {
        conversationId: "conv-1",
        callId: "call-1",
        snapshot: async () => ({ agentId }),
    } as never;
}

describe("schedule_task 扩展工具", () => {
    // 用 vi.resetAllMocks 而非 add.mockReset()：vitest 4.1.11 中 mockReset 后设置的
    // 抛错实现即使被生产代码 try/catch 捕获也会被判为用例失败（executor.test.ts 同款约定）
    beforeEach(() => {
        vi.resetAllMocks();
    });

    it("缺省 executionTarget = newSession(身份文档 agentId) 且 add 前必先 await scheduler.ready()", async () => {
        const order: string[] = [];
        ready.mockImplementation(async () => { order.push("ready"); });
        add.mockImplementation(() => {
            order.push("add");
            return { id: "t1", name: "n", cron: "0 9 * * *" };
        });
        const tool = createScheduleTaskTool() as any;
        const result = await tool.execute({ name: "n", scheduleKind: "cron", cronExpr: "0 9 * * *", payloadText: "p" }, makeApi("agent-1"), { abortSignal: new AbortController().signal } as never);
        expect(order).toEqual(["ready", "add"]);
        expect(add).toHaveBeenCalledWith(expect.objectContaining({
            executionTarget: { type: "newSession", agentId: "agent-1" },
            deliveryTargets: [{ type: "notification" }],
        }));
        expect(result.isError).toBe(false);
    });

    it("args.sessionId 非空 → existingSession", async () => {
        add.mockReturnValue({ id: "t2", name: "n", cron: "*/5 * * * *" });
        const tool = createScheduleTaskTool() as any;
        await tool.execute({ name: "n", scheduleKind: "every", everyAmount: 5, everyUnit: "minutes", payloadText: "p", sessionId: "s-9" }, makeApi("agent-1"), { abortSignal: new AbortController().signal } as never);
        expect(add).toHaveBeenCalledWith(expect.objectContaining({
            executionTarget: { type: "existingSession", sessionId: "s-9" },
        }));
    });

    it("身份文档缺失 → agentId 空串兜底（newSession 目标仍可建立）", async () => {
        add.mockReturnValue({ id: "t3", name: "n", cron: "0 9 * * *" });
        const tool = createScheduleTaskTool() as any;
        await tool.execute({ name: "n", scheduleKind: "cron", cronExpr: "0 9 * * *", payloadText: "p" }, { snapshot: async () => undefined } as never, { abortSignal: new AbortController().signal } as never);
        expect(add).toHaveBeenCalledWith(expect.objectContaining({
            executionTarget: { type: "newSession", agentId: "" },
        }));
    });

    it("scheduler.add 抛错 → isError=true 且带消息", async () => {
        add.mockImplementation(() => { throw new Error("bad cron"); });
        const tool = createScheduleTaskTool() as any;
        const result = await tool.execute({ name: "n", scheduleKind: "cron", cronExpr: "x", payloadText: "p" }, makeApi("agent-1"), { abortSignal: new AbortController().signal } as never);
        expect(result.isError).toBe(true);
        expect(result.output[0].text).toContain("bad cron");
    });
});
