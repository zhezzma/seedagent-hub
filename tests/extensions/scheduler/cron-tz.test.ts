import { scheduledInputFixture } from "../../scheduler/scheduled-input-fixture.js";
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
const writeAgentTasks = vi.fn(async (_agentId: string, _tasks: ScheduledTask[]) => {});
vi.mock("@/extensions/scheduler/tasks-doc.js", async (importOriginal) => {
    const actual = await importOriginal<typeof import("@/extensions/scheduler/tasks-doc.js")>();
    return {
        ...actual,
        readAllTasks: (...args: unknown[]) => readAllTasks(...(args as [])),
        writeAgentTasks: (...args: unknown[]) => writeAgentTasks(...(args as [string, ScheduledTask[]])),
    };
});

import type { EntryRecord } from "@earendil-works/pi-durable";
import type { ExtensionContext } from "@seedagent/sdk";
import { getSchedulerContext, setSchedulerContext } from "@/extensions/scheduler/ctx.js";
import { taskLogger } from "@/extensions/scheduler/task-logger.js";
import { TaskScheduler } from "@/extensions/scheduler/scheduler.js";
import type { CreateCronJobRequest, ScheduledTask } from "@/extensions/scheduler/types.js";

const mockWarn = vi.fn();
const mockError = vi.fn();
function installCtx() {
    setSchedulerContext({
        id: "scheduler",
        host: { isShuttingDown: () => false, runMaintenanceWork: async (job: () => unknown) => job() },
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

    it("defers an overdue one-shot across maintenance and consumes it once after restart", async () => {
        vi.useFakeTimers();
        let maintenance = true;
        const ctx = getSchedulerContext();
        ctx.host.isShuttingDown = () => maintenance;
        ctx.host.runMaintenanceWork = async job => { if (maintenance) throw Object.assign(Error("maintenance"),{code:"credential_maintenance"}); return job(); };
        const prompt = vi.fn(async () => ({sessionId:"agent-1-1",submission:{status:"done"},answerText:"synthetic"}));
        Object.assign(ctx.sessions,{new:vi.fn(async()=>"agent-1-1"),updateMeta:vi.fn(async()=>{}),setOrigin:vi.fn(async()=>{}),...scheduledInputFixture(prompt as any)});
        const log = vi.spyOn(taskLogger,"log").mockImplementation(()=>{});
        const dueMinute = Math.floor(Date.now()/60_000)*60_000;
        const due = {...taskInput({scheduleKind:"at",scheduleAt:new Date(dueMinute+59_000).toISOString()}),id:"due",cron:"0 0 1 1 *",lastRun:new Date(dueMinute-120_000).toISOString()} as ScheduledTask;
        const alreadyRan = {...due,id:"already-ran",lastRun:new Date(dueMinute+1).toISOString()};
        const repeating = {...taskInput(),id:"repeat",cron:"0 9 * * *"} as ScheduledTask;
        const scheduler = new TaskScheduler();
        try {
            readAllTasks.mockResolvedValue([due,alreadyRan,repeating]);
            await scheduler.ready();
            await vi.advanceTimersByTimeAsync(0);
            expect(prompt).not.toHaveBeenCalled();
            expect(scheduler.list().find(t=>t.id==="due")).toMatchObject({enabled:true});
            expect(scheduler.list().find(t=>t.id==="due")?.lastRun).toBe(due.lastRun);
            expect(writeAgentTasks).not.toHaveBeenCalled();
            maintenance = false;
            await vi.advanceTimersByTimeAsync(60_000);
            expect(prompt).toHaveBeenCalledTimes(1);
            expect(scheduler.list().find(t=>t.id==="due")).toMatchObject({enabled:false,lastRun:expect.any(String)});
            expect(scheduler.list().find(t=>t.id==="repeat")?.lastRun).toBeUndefined();
            expect(scheduler.list().find(t=>t.id==="already-ran")?.lastRun).toBe(alreadyRan.lastRun);
            await vi.advanceTimersByTimeAsync(60_000);
            expect(prompt).toHaveBeenCalledTimes(1);
        } finally { await scheduler.flushAndDispose(); log.mockRestore(); vi.useRealTimers(); }
    });

    it("never admits a one-shot until its consumed claim is durable and restores a failed claim for a later restart", async () => {
        vi.useFakeTimers();
        const context = getSchedulerContext();
        const due = {...taskInput({scheduleKind:"at",scheduleAt:new Date(Date.now()-120_000).toISOString()}),id:"claim-due",cron:"0 0 1 1 *"} as ScheduledTask;
        let persisted = [structuredClone(due)];
        let rejectFirst = true;
        writeAgentTasks.mockImplementation(async (_agentId,tasks) => {
            if (rejectFirst) { rejectFirst=false; throw Error("simulated shard write failure"); }
            persisted=structuredClone(tasks);
        });
        const prompt = vi.fn(async () => {
            expect(persisted[0]?.enabled).toBe(false);
            expect(persisted[0]?.lastRun).toBeDefined();
            return {sessionId:"agent-1-1",submission:{status:"done"},answerText:"fixture"};
        });
        Object.assign(context.sessions,{new:vi.fn(async()=>"agent-1-1"),updateMeta:vi.fn(async()=>{}),setOrigin:vi.fn(async()=>{}),...scheduledInputFixture(prompt as any)});
        const log=vi.spyOn(taskLogger,"log").mockImplementation(()=>{});
        const schedulers:TaskScheduler[]=[];
        const restart=async()=>{
            readAllTasks.mockResolvedValue(structuredClone(persisted));
            const scheduler=new TaskScheduler();schedulers.push(scheduler);
            await scheduler.ready();await vi.advanceTimersByTimeAsync(0);return scheduler;
        };
        try {
            const first=await restart();
            expect(prompt).not.toHaveBeenCalled();
            expect(first.list().find(t=>t.id===due.id)).toMatchObject({enabled:true});
            expect(first.list().find(t=>t.id===due.id)?.lastRun).toBeUndefined();
            expect(persisted[0]?.enabled).toBe(true);
            await first.flushAndDispose();
            const second=await restart();
            expect(prompt).toHaveBeenCalledTimes(1);
            await second.flushAndDispose();
            await restart();
            expect(prompt).toHaveBeenCalledTimes(1);
        } finally {
            for(const scheduler of schedulers)await scheduler.flushAndDispose();
            writeAgentTasks.mockImplementation(async()=>{});
            log.mockRestore();vi.useRealTimers();
        }
    });

    it("holds a host work lease across existing-session reset and eventual prompt", async () => {
        let active = 0;
        const ctx = getSchedulerContext();
        ctx.host.runMaintenanceWork = async job => { active++; try { return await job(); } finally { active--; } };
        let release!: () => void;
        const prompt = vi.fn(async () => ({sessionId:"agent-1-1",submission:{status:"done"},answerText:"synthetic"}));
        const reset = vi.fn(() => new Promise<void>(resolve=>{release=resolve;}));
        Object.assign(ctx.host,{contracts:{getInteractiveTools:async()=>({})}});
        Object.assign(ctx.sessions,{info:vi.fn(async()=>({id:"agent-1-1",agentId:"agent-1"})),ensure:vi.fn(async()=>({snapshot:()=>({busy:false})})),withDockedBranchDocs:async(_id:string,cb:Function)=>cb({},1),branchEntries:async()=>[],branchDisplayEntries:async()=>[],isInteractiveHang:()=>false,reset:vi.fn(async()=>{throw Error("Unsafe reset");}),
            resetScheduledInput:async(_sid:string,identity:import("@seedagent/sdk").ScheduledInputIdentity,guard?:()=>boolean)=>{
                if(guard&&!guard())throw Error("Authorization withdrawn");
                await reset();return {...identity,expectedHeadMarkerId:2,expectedTailEntryId:2};
            },...scheduledInputFixture(prompt as any)});
        const log = vi.spyOn(taskLogger,"log").mockImplementation(()=>{});
        const scheduler = new TaskScheduler();
        try {
            readAllTasks.mockResolvedValue([]);
            await scheduler.ready();
            const t = scheduler.add(taskInput({scheduleKind:"at",scheduleAt:new Date(Date.now()-60_000).toISOString(),executionTarget:{type:"existingSession",sessionId:"agent-1-1"}}) as CreateCronJobRequest);
            const run = scheduler.executeTask(t.id);
            await vi.waitFor(()=>expect(reset).toHaveBeenCalledTimes(1));
            expect(active).toBe(1); // maintenance must refuse admission until reset and prompt settle
            expect(prompt).not.toHaveBeenCalled();
            release();
            await run;
            expect(active).toBe(0);
            expect(prompt).toHaveBeenCalledTimes(1);
            expect(t.enabled).toBe(false);
        } finally { await scheduler.flushAndDispose(); log.mockRestore(); }
    });

    it("refuses to reset when the display history has an unanswered card even if the context has none", async () => {
        const ctx = getSchedulerContext();
        const prompt = vi.fn(async () => ({sessionId:"agent-1-1",submission:{status:"done"},answerText:"synthetic"}));
        const reset = vi.fn();
        const card = { id: 1, conversationId: 1, kind: "question:panel" } as unknown as EntryRecord;
        const hasPendingInteraction = vi.fn((branchId: number, entries: readonly EntryRecord[]) => entries.some(entry => entry.conversationId === branchId));
        Object.assign(ctx.host,{contracts:{getInteractiveTools:async()=>({})}});
        Object.assign(ctx.sessions,{info:vi.fn(async()=>({id:"agent-1-1",agentId:"agent-1"})),ensure:vi.fn(async()=>({snapshot:()=>({busy:false})})),withDockedBranchDocs:async(_id:string,cb:Function)=>cb({},1),branchEntries:async()=>[],
            branchDisplayEntries:async()=>[card],
            isInteractiveHang:()=>false,hasPendingInteraction,reset,
            resetScheduledInput:async(_sid:string,identity:import("@seedagent/sdk").ScheduledInputIdentity)=>({...identity,expectedHeadMarkerId:2,expectedTailEntryId:2}),...scheduledInputFixture(prompt as any)});
        const log = vi.spyOn(taskLogger,"log").mockImplementation(()=>{});
        const scheduler = new TaskScheduler();
        try {
            readAllTasks.mockResolvedValue([]);
            await scheduler.ready();
            const t = scheduler.add(taskInput({scheduleKind:"at",scheduleAt:new Date(Date.now()-60_000).toISOString(),executionTarget:{type:"existingSession",sessionId:"agent-1-1"}}) as CreateCronJobRequest);
            await expect(scheduler.executeTask(t.id)).rejects.toThrow("待回答");
            // The card survives: neither the destructive reset nor the scheduled prompt runs.
            expect(reset).not.toHaveBeenCalled();
            expect(prompt).not.toHaveBeenCalled();
            expect(hasPendingInteraction).toHaveBeenCalledWith(1, [card]);
        } finally { await scheduler.flushAndDispose(); log.mockRestore(); }
    });

    it("does not let a card inherited from a fork ancestor block the reset", async () => {
        const ctx = getSchedulerContext();
        const prompt = vi.fn(async () => ({sessionId:"agent-1-1",submission:{status:"done"},answerText:"synthetic"}));
        const reset = vi.fn();
        const inheritedCard = { id: 1, conversationId: 2, kind: "question:panel" } as unknown as EntryRecord;
        const isInteractiveHang = vi.fn((_entries, _tools, options) => options?.branchId !== 1);
        const hasPendingInteraction = vi.fn((branchId: number, entries: readonly EntryRecord[]) => entries.some(entry => entry.conversationId === branchId));
        const resetScheduledInput = vi.fn(async(_sid:string,identity:import("@seedagent/sdk").ScheduledInputIdentity)=>({...identity,expectedHeadMarkerId:2,expectedTailEntryId:2}));
        Object.assign(ctx.host,{contracts:{getInteractiveTools:async()=>({})}});
        Object.assign(ctx.sessions,{info:vi.fn(async()=>({id:"agent-1-1",agentId:"agent-1"})),ensure:vi.fn(async()=>({snapshot:()=>({busy:false})})),withDockedBranchDocs:async(_id:string,cb:Function)=>cb({},1),branchEntries:async()=>[inheritedCard],
            branchDisplayEntries:async()=>[inheritedCard],
            isInteractiveHang,hasPendingInteraction,reset,resetScheduledInput,
            ...scheduledInputFixture(prompt as any)});
        const log = vi.spyOn(taskLogger,"log").mockImplementation(()=>{});
        const scheduler = new TaskScheduler();
        try {
            readAllTasks.mockResolvedValue([]);
            await scheduler.ready();
            const t = scheduler.add(taskInput({scheduleKind:"at",scheduleAt:new Date(Date.now()-60_000).toISOString(),executionTarget:{type:"existingSession",sessionId:"agent-1-1"}}) as CreateCronJobRequest);
            await scheduler.executeTask(t.id);
            // The inherited card is not answerable on this branch: the native reset and prompt proceed.
            expect(isInteractiveHang).toHaveBeenCalledWith([inheritedCard], expect.any(Set), { branchId: 1 });
            expect(hasPendingInteraction).toHaveBeenCalledWith(1, [inheritedCard]);
            expect(reset).not.toHaveBeenCalled();
            expect(resetScheduledInput).toHaveBeenCalledTimes(1);
            expect(prompt).toHaveBeenCalledTimes(1);
        } finally { await scheduler.flushAndDispose(); log.mockRestore(); }
    });

    it("skips the pending-interaction check when newBranchEachRun is false", async () => {
        const ctx = getSchedulerContext();
        const prompt = vi.fn(async () => ({sessionId:"agent-1-1",submission:{status:"done"},answerText:"synthetic"}));
        const resetScheduledInput = vi.fn();
        const branchDisplayEntries = vi.fn(async()=>[{ id: 1, conversationId: 1, kind: "question:panel" } as unknown as EntryRecord]);
        const hasPendingInteraction = vi.fn(()=>true);
        Object.assign(ctx.host,{contracts:{getInteractiveTools:async()=>({})}});
        Object.assign(ctx.sessions,{info:vi.fn(async()=>({id:"agent-1-1",agentId:"agent-1"})),ensure:vi.fn(async()=>({snapshot:()=>({busy:false})})),withDockedBranchDocs:async(_id:string,cb:Function)=>cb({},1),branchEntries:async()=>[],
            branchDisplayEntries,isInteractiveHang:()=>false,hasPendingInteraction,resetScheduledInput,
            ...scheduledInputFixture(prompt as any)});
        const log = vi.spyOn(taskLogger,"log").mockImplementation(()=>{});
        const scheduler = new TaskScheduler();
        try {
            readAllTasks.mockResolvedValue([]);
            await scheduler.ready();
            const t = scheduler.add(taskInput({scheduleKind:"at",scheduleAt:new Date(Date.now()-60_000).toISOString(),executionTarget:{type:"existingSession",sessionId:"agent-1-1"},newBranchEachRun:false}) as CreateCronJobRequest);
            await scheduler.executeTask(t.id);
            expect(branchDisplayEntries).not.toHaveBeenCalled();
            expect(hasPendingInteraction).not.toHaveBeenCalled();
            expect(resetScheduledInput).not.toHaveBeenCalled();
            expect(prompt).toHaveBeenCalledTimes(1);
        } finally { await scheduler.flushAndDispose(); log.mockRestore(); }
    });

    it.each(["before-target", "preparing", "absent", "done", "unknown", "cancelled"] as const)(
        "reconciles persisted occurrence %s across two restarts without replay", async (boundary) => {
            vi.useFakeTimers();
            const ctx = getSchedulerContext();
            const record = { ...taskInput({scheduleKind:"at",scheduleAt:new Date(Date.now()-120_000).toISOString()}),
                id:"crash-due",enabled:false,lastRun:new Date().toISOString(),cron:"0 0 1 1 *",
                occurrence:{id:"due:1",state:"claimed" as const,
                    ...(boundary==="before-target"?{}:boundary==="preparing"?{preparing:true as const}:{sessionId:"agent-1-1",identity:{requestId:"scheduler:crash-due:due:1",expectedBranchId:1,expectedSessionCreatedAt:1,expectedAgentCreatedAt:"fixture",expectedHeadMarkerId:null,expectedTailEntryId:null}})},
            } as ScheduledTask;
            let stored = [structuredClone(record)];
            writeAgentTasks.mockImplementation(async (_agentId,tasks)=>{ stored=structuredClone(tasks); });
            const prompt=vi.fn(async()=>({sessionId:"agent-1-1",submission:{status:"done",conversationId:1},answerText:"synthetic"}));
            const make=vi.fn(async()=>"agent-1-1");
            const fixture=scheduledInputFixture(prompt as any);
            const terminal = {state:"present",receipt:{sessionId:"agent-1-1",conversationId:1,submission:{status:"done"}},answerText:"native answer"} as any;
            if(boundary==="done") {fixture.readScheduledInput=async()=>terminal;fixture.waitScheduledInput=async()=>terminal;}
            if(boundary==="unknown") fixture.readScheduledInput=async()=>({state:"unknown"});
            Object.assign(ctx.sessions,{new:make,updateMeta:vi.fn(async()=>{}),setOrigin:vi.fn(async()=>{}),...fixture});
            const log=vi.spyOn(taskLogger,"log").mockImplementation(()=>{});
            const instances:TaskScheduler[]=[];
            const restart=async()=>{
                readAllTasks.mockResolvedValue(structuredClone(stored));
                const scheduler=new TaskScheduler(); instances.push(scheduler);
                await scheduler.ready();
                if(boundary==="cancelled") scheduler.disable(record.id);
                await vi.advanceTimersByTimeAsync(0);
                await scheduler.flushAndDispose();
            };
            try {
                await restart();
                const expected=boundary==="before-target"||boundary==="absent"?1:0;
                expect(prompt).toHaveBeenCalledTimes(expected);
                expect(make).toHaveBeenCalledTimes(boundary==="before-target"?1:0);
                if(boundary!=="cancelled") expect(stored[0]?.occurrence?.state).toBe("consumed");
                else expect(stored[0]?.occurrence).toBeUndefined();
                await restart();
                expect(prompt).toHaveBeenCalledTimes(expected);
            } finally {
                for(const scheduler of instances)await scheduler.flushAndDispose();
                writeAgentTasks.mockImplementation(async()=>{});
                log.mockRestore();vi.useRealTimers();
            }
        },
    );

    it("rechecks occurrence authorization when a disable wins the native admission lease", async () => {
        const ctx=getSchedulerContext();
        const prompt=vi.fn(async()=>({sessionId:"agent-1-1",submission:{status:"done",conversationId:1},answerText:"fixture"}));
        const fixture=scheduledInputFixture(prompt as any);
        const scheduler=new TaskScheduler();
        const log=vi.spyOn(taskLogger,"log").mockImplementation(()=>{});
        try {
            readAllTasks.mockResolvedValue([]);
            await scheduler.ready();
            const task=scheduler.add(taskInput() as CreateCronJobRequest);
            Object.assign(ctx.sessions,{new:vi.fn(async()=>"agent-1-1"),updateMeta:vi.fn(async()=>{}),setOrigin:vi.fn(async()=>{}),...fixture});
            ctx.sessions.submitScheduledInput=async(sid,input,guard)=>{
                scheduler.disable(task.id);
                return fixture.submitScheduledInput(sid,input,guard);
            };
            await expect(scheduler.executeTask(task.id)).rejects.toThrow("Authorization withdrawn");
            expect(prompt).not.toHaveBeenCalled();
            expect(task.occurrence).toBeUndefined();
        } finally { await scheduler.flushAndDispose();log.mockRestore(); }
    });

    it("does not reset a session when disable wins the asynchronous preflight", async () => {
        const ctx=getSchedulerContext();
        const scheduler=new TaskScheduler();
        const reset=vi.fn(async()=>{});
        const log=vi.spyOn(taskLogger,"log").mockImplementation(()=>{});
        try {
            readAllTasks.mockResolvedValue([]);
            await scheduler.ready();
            const task=scheduler.add(taskInput({executionTarget:{type:"existingSession",sessionId:"agent-1-1"}}) as CreateCronJobRequest);
            Object.assign(ctx.host,{contracts:{getInteractiveTools:async()=>({})}});
            Object.assign(ctx.sessions,{
                info:vi.fn(async()=>({id:"agent-1-1",agentId:"agent-1"})),ensure:vi.fn(async()=>({snapshot:()=>({busy:false})})),
                withDockedBranchDocs:async(_id:string,cb:Function)=>cb({},1),
                getScheduledInputIdentity:scheduledInputFixture(async()=>{throw Error("Unexpected prompt");}).getScheduledInputIdentity,
                branchEntries:async()=>{scheduler.disable(task.id);return [];},branchDisplayEntries:async()=>[],isInteractiveHang:()=>false,reset,resetScheduledInput:reset,
            });
            await scheduler.executeTask(task.id);
            expect(reset).not.toHaveBeenCalled();
            expect(task.occurrence).toBeUndefined();
        } finally { await scheduler.flushAndDispose(); log.mockRestore(); }
    });

    it("recovers a recurring claim after cron restart and fences disposed recovery timers", async () => {
        vi.useFakeTimers();
        const ctx=getSchedulerContext();
        const task={...taskInput(),id:"recurring-recovery",occurrence:{id:"due:1",state:"claimed"}} as ScheduledTask;
        const prompt=vi.fn(async()=>({sessionId:"agent-1-1",submission:{status:"done",conversationId:1},answerText:"fixture"}));
        Object.assign(ctx.sessions,{new:vi.fn(async()=>"agent-1-1"),updateMeta:vi.fn(async()=>{}),setOrigin:vi.fn(async()=>{}),...scheduledInputFixture(prompt as any)});
        const log=vi.spyOn(taskLogger,"log").mockImplementation(()=>{});
        const a=new TaskScheduler(),b=new TaskScheduler();
        try{
            readAllTasks.mockResolvedValue([structuredClone(task)]);
            await a.ready();a.dispose();
            await vi.advanceTimersByTimeAsync(0);
            expect(prompt).not.toHaveBeenCalled();
            readAllTasks.mockResolvedValue([structuredClone(task)]);
            await b.ready();
            b.dispose();b.restartCronJobs();
            await vi.advanceTimersByTimeAsync(0);
            expect(prompt).toHaveBeenCalledTimes(1);
            expect(b.list()[0]?.occurrence?.state).toBe("consumed");
        }finally{await a.flushAndDispose();await b.flushAndDispose();log.mockRestore();vi.useRealTimers();}
    });

    it("never uses ordinary reset when a human wins the exact native reset transaction", async () => {
        const ctx=getSchedulerContext();
        const scheduler=new TaskScheduler();
        const ordinaryReset=vi.fn(async()=>{});
        const prompt=vi.fn(async()=>({sessionId:"agent-1-1",submission:{status:"done",conversationId:1},answerText:"fixture"}));
        const resetScheduledInput=vi.fn(async(_sid:string,identity:import("@seedagent/sdk").ScheduledInputIdentity,guard?:()=>boolean)=>{
            expect(identity.expectedBranchId).toBe(1);
            expect(guard?.()).toBe(true);
            expect(scheduler.list()[0]?.occurrence?.preparing).toBe(true);
            throw Error("Session is currently busy");
        });
        const log=vi.spyOn(taskLogger,"log").mockImplementation(()=>{});
        try{
            readAllTasks.mockResolvedValue([]);
            await scheduler.ready();
            const task=scheduler.add(taskInput({executionTarget:{type:"existingSession",sessionId:"agent-1-1"}}) as CreateCronJobRequest);
            Object.assign(ctx.host,{contracts:{getInteractiveTools:async()=>({})}});
            Object.assign(ctx.sessions,{
                info:vi.fn(async()=>({id:"agent-1-1",agentId:"agent-1"})),ensure:vi.fn(async()=>({snapshot:()=>({busy:false})})),
                withDockedBranchDocs:async(_id:string,cb:Function)=>cb({},1),branchEntries:async()=>[],branchDisplayEntries:async()=>[],isInteractiveHang:()=>false,
                reset:ordinaryReset,resetScheduledInput,...scheduledInputFixture(prompt as any),
            });
            await expect(scheduler.executeTask(task.id)).rejects.toThrow("Session is currently busy");
            expect(resetScheduledInput).toHaveBeenCalledTimes(1);
            expect(ordinaryReset).not.toHaveBeenCalled();
            expect(prompt).not.toHaveBeenCalled();
            expect(task.occurrence?.state).toBe("consumed");
        }finally{await scheduler.flushAndDispose();log.mockRestore();}
    });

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
