import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import cron from "node-cron";

import { resolveCronTimezone } from "@/extensions/scheduler/config.js";

// ── TaskScheduler 本体测试的模块级 mock（同 routes.test.ts 的 mock 集，必须在 import 被测模块之前）──

const listAgents = vi.fn(() => ["agent-1"]);
vi.mock("@/config/agent-config-loader.js", () => ({
    agentConfigLoader: {
        list: (...args: unknown[]) => listAgents(...(args as [])),
        has: () => true,
        load: (id: string) => ({ id, name: id }),
    },
    agentDisplayName: (id: string) => id,
}));

vi.mock("@/agent/session/session-ops.js", () => ({
    sessionOps: {
        withAgentDocs: vi.fn(),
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

vi.mock("@/utils/logger.js", () => ({
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), task: vi.fn() },
}));

// mock node-cron：保留真实 validate（cron 表达式合法性仍走真实现），只把 schedule
// 换成 spy 捕获 timezone 选项——不真靠时间推进（同任务指令）。
const cronSchedule = vi.fn(() => ({ stop: vi.fn(), destroy: vi.fn() }));
vi.mock("node-cron", async (importOriginal) => {
    const actual = await importOriginal<typeof import("node-cron")>();
    return {
        ...actual,
        default: {
            ...actual.default,
            schedule: (...args: unknown[]) => cronSchedule(...(args as Parameters<typeof cron.schedule>)),
        },
    };
});

const readAllTasks = vi.fn();
const writeAgentTasks = vi.fn(async () => {});
vi.mock("@/extensions/scheduler/tasks-doc.js", async (importOriginal) => {
    const actual = await importOriginal<typeof import("@/extensions/scheduler/tasks-doc.js")>();
    return {
        ...actual,
        readAllTasks: (...args: unknown[]) => readAllTasks(...(args as [])),
        writeAgentTasks: (...args: unknown[]) => writeAgentTasks(...(args as [])),
    };
});

import type { ExtensionContext } from "@seedagent/sdk";
import { setSchedulerContext } from "@/extensions/scheduler/ctx.js";
import { TaskScheduler } from "@/extensions/scheduler/scheduler.js";
import type { CreateCronJobRequest, ScheduledTask } from "@/extensions/scheduler/types.js";

const mockWarn = vi.fn();
const mockError = vi.fn();
function installCtx() {
    setSchedulerContext({
        id: "scheduler",
        log: { info: vi.fn(), warn: mockWarn, error: mockError, debug: vi.fn(), task: vi.fn() },
        config: { get: () => ({}), update: vi.fn() },
        agents: {
            list: (...args: unknown[]) => listAgents(...(args as [])),
            has: () => true,
            load: (id: string) => ({ id, name: id }),
            getDisplayName: (id: string) => id,
            isExtensionDisabled: () => false,
        },
        sessions: {
            withAgentDocs: vi.fn(),
            info: vi.fn(async () => undefined),
            list: vi.fn(async () => []),
            withSessionDocs: vi.fn(async () => undefined),
        },
        events: { broadcast: vi.fn() },
        paths: { logsDir: "/tmp/sched-logs" },
    } as unknown as ExtensionContext);
}

describe("scheduler cronTz 解析", () => {
    it("\"local\"/缺省/空串 = 服务器本地时区（不传 node-cron timezone）", () => {
        expect(resolveCronTimezone("local")).toBeUndefined();
        expect(resolveCronTimezone("")).toBeUndefined();
        expect(resolveCronTimezone(undefined)).toBeUndefined();
        expect(resolveCronTimezone("  local  ")).toBeUndefined();
    });

    it("IANA 时区名原样返回", () => {
        expect(resolveCronTimezone("Asia/Shanghai")).toBe("Asia/Shanghai");
        expect(resolveCronTimezone("America/New_York")).toBe("America/New_York");
    });

    it("无效时区名直接拒绝（不静默回退 local）", () => {
        expect(() => resolveCronTimezone("Mars/Olympus")).toThrow(/无效的 cronTz 时区名/);
        expect(() => resolveCronTimezone("Not/AZone")).toThrow(/无效的 cronTz 时区名/);
        expect(() => resolveCronTimezone("12345")).toThrow(/无效的 cronTz 时区名/);
    });
});

describe("scheduler cronTz：TaskScheduler 本体", () => {
    /** 合法任务输入基线（executionTarget 指向已注册 agent-1）。 */
    function taskInput(over: Partial<CreateCronJobRequest> = {}): Partial<CreateCronJobRequest> & { enabled: boolean } {
        return {
            name: "任务",
            description: "",
            enabled: true,
            scheduleKind: "cron",
            scheduleAt: "",
            everyAmount: "",
            everyUnit: "minutes",
            cronExpr: "30 8 * * *",
            cron: "30 8 * * *",
            cronTz: "local",
            payloadText: "hi",
            deliveryTargets: [{ type: "none" }],
            executionTarget: { type: "newSession", agentId: "agent-1" },
            createdAt: "2026-01-01T00:00:00+08:00",
            ...over,
        };
    }

    beforeEach(() => {
        cronSchedule.mockClear();
        readAllTasks.mockReset();
        writeAgentTasks.mockClear();
        mockWarn.mockClear();
        mockError.mockClear();
        installCtx();
    });

    afterEach(() => {
        vi.clearAllMocks();
    });

    it("add/update 传非法 cronTz 被拒：报错、不落盘、不排程", () => {
        const scheduler = new TaskScheduler();

        expect(() => scheduler.add(taskInput({ cronTz: "Mars/Olympus" }) as unknown as CreateCronJobRequest)).toThrow(/无效的 cronTz 时区名/);
        expect(scheduler.list()).toHaveLength(0);
        expect(cronSchedule).not.toHaveBeenCalled();
        expect(writeAgentTasks).not.toHaveBeenCalled();

        // update：合法任务入库后，非法 cronTz 的更新被拒且内存状态不变
        scheduler.add(taskInput() as unknown as CreateCronJobRequest);
        const stored = scheduler.list()[0]!;
        cronSchedule.mockClear();
        expect(() => scheduler.update(stored.id, { cronTz: "Not/AZone" })).toThrow(/无效的 cronTz 时区名/);
        expect(scheduler.list()[0]!.cronTz).toBe("local");
        // 校验前置：失败不重排
        expect(cronSchedule).not.toHaveBeenCalled();
    });

    it("合法 IANA 时区写入后 startCronJob 用该时区排程；at 任务不传 timezone（防双重偏移）", () => {
        const scheduler = new TaskScheduler();

        scheduler.add(taskInput({ cronTz: "Asia/Shanghai" }) as unknown as CreateCronJobRequest);
        expect(cronSchedule).toHaveBeenCalledTimes(1);
        expect(cronSchedule).toHaveBeenCalledWith("30 8 * * *", expect.any(Function), { timezone: "Asia/Shanghai" });

        // at 任务：deriveCron 用本地时间字段生成 cron，排程不再传 cronTz（否则双重偏移）
        cronSchedule.mockClear();
        scheduler.add(taskInput({
            scheduleKind: "at",
            scheduleAt: "2030-06-15T08:30:00+08:00",
            cronTz: "Asia/Shanghai",
        }) as unknown as CreateCronJobRequest);
        expect(cronSchedule).toHaveBeenCalledTimes(1);
        const [expr, fn, opts] = cronSchedule.mock.calls[0]!;
        expect(typeof expr).toBe("string");
        expect(fn).toBeTypeOf("function");
        expect(opts).toBeUndefined();
    });

    it("init/loadFromDocs 遇单坏 cronTz 任务 warn 跳过，后续任务正常排程", async () => {
        const badTask = taskInput({ id: "bad-tz", cronTz: "Not/AZone" }) as ScheduledTask;
        const goodTask = taskInput({ id: "good-tz", cronTz: "Asia/Shanghai" }) as ScheduledTask;
        readAllTasks.mockResolvedValue([badTask, goodTask]);

        const scheduler = new TaskScheduler();
        await scheduler.ready();

        // 坏任务不排程（warn 记录），同分片后续任务照常排程且用其时区
        expect(cronSchedule).toHaveBeenCalledTimes(1);
        expect(cronSchedule).toHaveBeenCalledWith("30 8 * * *", expect.any(Function), { timezone: "Asia/Shanghai" });
        expect(mockWarn).toHaveBeenCalledWith(expect.stringContaining("加载任务排程失败"));
        expect(mockWarn).toHaveBeenCalledWith(expect.stringContaining("bad-tz"));
        // 坏任务仍加载进任务表（加载与排程分离），后续排程不被中断
        expect(scheduler.list().map((t) => t.id)).toEqual(["bad-tz", "good-tz"]);
    });

    it("every 调度严格校验正整数、单位与合法范围（minutes:1..59 / hours:1..23 / days:1..31）", () => {
        const scheduler = new TaskScheduler();

        // 合法边界值通过
        const tMin = scheduler.add(taskInput({ scheduleKind: "every", everyAmount: "59", everyUnit: "minutes" }) as unknown as CreateCronJobRequest);
        expect(tMin.cron).toBe("*/59 * * * *");
        const tHour = scheduler.add(taskInput({ scheduleKind: "every", everyAmount: "23", everyUnit: "hours" }) as unknown as CreateCronJobRequest);
        expect(tHour.cron).toBe("0 */23 * * *");
        const tDay = scheduler.add(taskInput({ scheduleKind: "every", everyAmount: "31", everyUnit: "days" }) as unknown as CreateCronJobRequest);
        expect(tDay.cron).toBe("0 0 */31 * *");

        // 非正整数、越界与未知单位一律拒绝
        for (const bad of [
            { everyAmount: "0", everyUnit: "minutes" },
            { everyAmount: "-5", everyUnit: "minutes" },
            { everyAmount: "1.5", everyUnit: "minutes" },
            { everyAmount: "5abc", everyUnit: "minutes" },
            { everyAmount: "60", everyUnit: "minutes" },
            { everyAmount: "24", everyUnit: "hours" },
            { everyAmount: "32", everyUnit: "days" },
            { everyAmount: "2", everyUnit: "weeks" as unknown as "days" },
        ]) {
            expect(() =>
                scheduler.add(taskInput({ scheduleKind: "every", ...bad }) as unknown as CreateCronJobRequest),
            ).toThrow();
        }
    });
});
