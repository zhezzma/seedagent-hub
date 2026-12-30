import { readFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BACKGROUND_CONTEXT as CTX } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxProvider, fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai/providers/faux";
import { defineExtension, createRegistry, Harness, type ConversationId } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { decodeSessionId, encodeSessionId, SessionBusyError, type ExtensionContext } from "@seedagent/sdk";
import { rebuildFamiliarSession } from "@/extensions/familiar/session-manager.js";
import { writeFamiliarConfig } from "@/extensions/familiar/config.js";
import { setFamiliarContext } from "@/extensions/familiar/ctx.js";
import { manageFamiliarWake } from "@/extensions/familiar/activity-integration.js";
import { applyCreateActivity, applyDeleteActivity, mutateActivitiesState } from "@/extensions/familiar/activity-store.js";
import { acceptExternalFamiliarEvent, createFamiliarEventSource, readAuthorizedFamiliarEvent } from "@/extensions/familiar/event-inbox.js";
import {
    FamiliarWakeTask, FAMILIAR_WAKE_PREFIX, applyFamiliarWakeAction, readFamiliarWakePlans,
    reconcileFamiliarWakes, startFamiliarWakes, stopFamiliarWakes, pauseFamiliarWakesForAgent,
    cancelFamiliarSessionWakeTasks, isFamiliarWakeRunning,
} from "@/extensions/familiar/wake.js";

describe("familiar native durable wake", () => {
    let dir: string;
    let ctx: ExtensionContext;

    let harness: InstanceType<typeof Harness>;
    let rootId: ConversationId;
    let sid: string;
    let now: number;
    let prompt: ReturnType<typeof vi.fn>;
    let info: ReturnType<typeof vi.fn>;
    let origin: ReturnType<typeof vi.fn>;
    let hang: ReturnType<typeof vi.fn>;
    let changed: ReturnType<typeof vi.fn>;
    let harnessClosed: boolean;
    let maintenance: boolean;

    async function open() {
        const models = createModels();
        const faux = fauxProvider();
        models.setProvider(faux.provider);
        faux.setResponses(Array.from({ length: 8 }, () => () => fauxAssistantMessage([fauxText("wake acknowledged")])));
        const registry = createRegistry();
        registry.install(defineExtension({ name: "test-familiar-wake", tasks: [FamiliarWakeTask] }));
        harness = await Harness.open(await openNodeSqliteStorage(join(dir, "session.sqlite")), {
            models, registry, now: () => now,
            // Use the real scheduling mechanism and a controllable clock; clamp only the test timer.
            setTimer: (callback, delay) => {
                const timer = setTimeout(callback, Math.min(20, delay));
                return () => clearTimeout(timer);
            },
        }, CTX);
        harnessClosed = false;
        rootId = (await harness.root(CTX, { agent: { model: { provider: "faux", modelId: "faux-1" } } })).id;
        sid = encodeSessionId("familiar", rootId);
        harness.resume();
    }
    beforeEach(async () => {
        dir = mkdtempSync(join(tmpdir(), "familiar-wake-test-"));
        now = Date.now();
        maintenance = false;

        await open();
        prompt = vi.fn(async (sessionId: string, text: string, opts?: { requestId?: string }) => {
            const conversation = await harness.conversation(decodeSessionId(sessionId)!.conversationId as ConversationId, CTX);
            const submitted = await conversation!.submit({ type: "input", content: text, whenBusy: "reject", requestId: opts?.requestId }, CTX);
            return { sessionId, submission: await submitted.wait(CTX) };
        });
        info = vi.fn(async () => ({ busy: false }));
        origin = vi.fn(async () => ({ "familiar-dedicated": { mode: "companion", agentId: "familiar" } }));
        hang = vi.fn(() => false);
        changed = vi.fn();
        const testReceipts = new Map<string, any>();
        const query = async (sessionId: string, identity: import("@seedagent/sdk").ScheduledInputIdentity) => {
            const submission = testReceipts.get(identity.requestId) ??
                await harness.commit(tx => tx.submissionByRequest(identity.expectedBranchId, identity.requestId), CTX);
            if (submission) return { state: "present", receipt: { sessionId, conversationId: identity.expectedBranchId, submission } };
            const tail = (await harness.commit(tx=>tx.latestEntryId(identity.expectedBranchId),CTX)) ?? null;
            return {state:tail===identity.expectedTailEntryId?"absent":"unknown"};
        };
        ctx = {
            id: "familiar",
            agents: { has:()=>true,load:()=>({internal:false,managedBy:"familiar"}),isExtensionDisabled: () => false },
            paths: { dataDir: dir },
            config: { get: () => ({}), update: () => {} },
            sessions: {
                getScheduledInputIdentity: async (sessionId: string, requestId: string) => {
                    const branch = decodeSessionId(sessionId)!.conversationId;
                    const tail = (await harness.commit(tx => tx.latestEntryId(branch),CTX)) ?? null;
                    return {requestId,expectedBranchId:branch,expectedSessionCreatedAt:1,expectedAgentCreatedAt:"fixture",expectedHeadMarkerId:null,expectedTailEntryId:tail};
                },
                readScheduledInput: query,
                waitScheduledInput: query,
                submitScheduledInput: async (sessionId: string, input: import("@seedagent/sdk").ScheduledInput, stillAuthorized?: () => boolean) => {
                    if (stillAuthorized && !stillAuthorized()) throw Error("Authorization withdrawn");
                    const tail = (await harness.commit(tx => tx.latestEntryId(input.expectedBranchId),CTX)) ?? null;
                    if (tail !== input.expectedTailEntryId) throw Error("Admission identity changed");
                    const result = await prompt(sessionId, input.content, { requestId: input.requestId });
                    testReceipts.set(input.requestId, result.submission);
                    return { sessionId, conversationId: input.expectedBranchId, submission: result.submission };
                },
                info, getOrigin: origin, ensure: async () => ({ snapshot: () => ({ busy: false }) }),
                withSessionDocs: async (sessionId: string, cb: Function) => cb(harness, decodeSessionId(sessionId)!.conversationId),
                withDockedBranchDocs: async (sessionId: string, cb: Function) => cb(harness, decodeSessionId(sessionId)!.conversationId),
                branchEntries: async () => [], isInteractiveHang: hang, SessionBusyError,
            },
            host: { isShuttingDown: () => maintenance, contracts: { getInteractiveTools: async () => ({}) } },
            log: { warn: vi.fn() },
        } as unknown as ExtensionContext;
        setFamiliarContext(ctx);
        writeFamiliarConfig({ boundAgentId: "familiar", sessionId: sid }, ctx);
        await startFamiliarWakes(ctx, changed);
    });
    afterEach(async () => {
        stopFamiliarWakes(ctx);
        if (!harnessClosed) await harness.close(CTX);
        setFamiliarContext(undefined);
        rmSync(dir, { recursive: true, force: true });
    });
    async function tasks() {
        return harness.commit(async tx => (await tx.scanTasks({ kind: "seed.familiar.wake" }, 300)).items, CTX);
    }
    async function waitUntil(check: () => boolean | Promise<boolean>) {
        await vi.waitFor(async () => expect(await check()).toBe(true), { interval: 15, timeout: 3000 });
    }
    async function add(everyMinutes?: number) {
        return (await manageFamiliarWake({ action: "create", title: "Review", prompt: "Review only",
            runAt: new Date(now + 60_000).toISOString(), everyMinutes }, ctx)).at(-1)!;
    }
    it("does not recover, schedule or execute a stored legacy Agent wake before explicit dedicated start",async()=>{
        const legacySid=encodeSessionId("legacy",rootId);
        writeFamiliarConfig({boundAgentId:"legacy",sessionId:legacySid},ctx);
        const plan={id:"legacy-plan",title:"Previous plan",prompt:"Existing instructions",agentId:"legacy",nextRunAt:now-1,status:"active",createdAt:now-1000,scheduleId:"legacy-schedule",lastRun:{at:now-100,status:"running"}};
        const path=join(dir,"wake-plans.json");
        const original=JSON.stringify([plan]);
        writeFileSync(path,original);
        await startFamiliarWakes(ctx,changed);
        await reconcileFamiliarWakes(ctx);
        expect(await tasks()).toHaveLength(0);
        expect(()=>applyFamiliarWakeAction({action:"create",title:"New",prompt:"New",runAt:new Date(now+60000).toISOString()},ctx)).toThrow(/dedicated/);
        const conversation=(await harness.conversation(rootId,CTX))!;
        await conversation.commit(tx=>tx.createTask(FamiliarWakeTask,{planId:plan.id,scheduleId:plan.scheduleId,sessionId:legacySid},{ownership:{kind:"conversation"},background:true}),CTX);
        await waitUntil(async()=> (await tasks()).every(t=>t.state.status==="terminal"));
        expect(prompt).not.toHaveBeenCalled();
        expect(readFileSync(path,"utf8")).toBe(original);
    });

    it("creates durable background sleeping deadline through plan management and wakes real faux conversation once", async () => {
        const plan = await add();
        await waitUntil(async () => (await tasks()).some(t => t.state.status === "sleeping" && t.state.until === plan.nextRunAt));
        const list = await tasks();
        expect(list).toHaveLength(1);
        expect(list[0]!.background).toBe(true);
        expect(prompt).not.toHaveBeenCalled();
        await reconcileFamiliarWakes(ctx);
        expect(await tasks()).toHaveLength(1);
        now = plan.nextRunAt;
        await waitUntil(() => readFamiliarWakePlans(ctx)[0]?.lastRun?.status === "triggered");
        expect(prompt).toHaveBeenCalledTimes(1);
        expect(prompt.mock.calls[0]).toEqual([sid, expect.stringContaining(FAMILIAR_WAKE_PREFIX), expect.objectContaining({ requestId: expect.stringContaining("familiar:") })]);
        expect(changed).toHaveBeenCalled();
        expect(readFamiliarWakePlans(ctx)[0]!.status).toBe("completed");
        await waitUntil(async () => (await tasks()).every(t => t.state.status === "terminal"));
    });
    it("rebuilds the owned root, retires its old durable wake and runs the unchanged plan only on the new root",async()=>{
        const plan=await add();
        await waitUntil(async()=> (await tasks()).some(t=>t.state.status==="sleeping"));
        const oldSid=sid;
        const originalRoot=rootId;
        ctx.agents.load = (()=>({internal:false,managedBy:"familiar",defaultProvider:"faux",defaultModel:"faux-1"})) as typeof ctx.agents.load;
        ctx.sessions.info = async ()=>({origin:{"familiar-dedicated":{mode:"companion",agentId:"familiar"}},busy:false});
        ctx.sessions.new = async ()=>encodeSessionId("familiar",(await harness.createConversation({ownership:{kind:"ownerless"},agent:{model:{provider:"faux",modelId:"faux-1"}}},CTX)).id);
        ctx.sessions.setOrigin = async()=>{};
        ctx.sessions.updateMeta = async()=>undefined;
        ctx.sessions.delete=vi.fn(async()=>true);
        const result=await rebuildFamiliarSession(oldSid,ctx);
        expect(result.previousSessionDeleted).toBe(true);
        expect(result.sessionId).not.toBe(oldSid);
        expect(ctx.sessions.delete).toHaveBeenCalledExactlyOnceWith(oldSid);
        expect(readFamiliarWakePlans(ctx)[0]).toMatchObject({id:plan.id,scheduleId:plan.scheduleId,nextRunAt:plan.nextRunAt,status:"active"});
        const newId=decodeSessionId(result.sessionId)!.conversationId;
        await waitUntil(async()=>{
            const records=await tasks();
            return records.some(t=>t.conversationId===originalRoot&&t.state.status==="terminal")&&records.some(t=>t.conversationId===newId&&t.state.status==="sleeping");
        });
        now=plan.nextRunAt;
        await waitUntil(()=>readFamiliarWakePlans(ctx)[0]?.lastRun?.status==="triggered");
        expect(prompt).toHaveBeenCalledTimes(1);
        expect(prompt.mock.calls[0]?.[0]).toBe(result.sessionId);
    });

    it("keeps a due one-shot wake pending during credential maintenance, then triggers once", async () => {
        const plan = await add();
        await waitUntil(async () => (await tasks()).some(t => t.state.status === "sleeping"));
        maintenance = true;
        now = plan.nextRunAt;
        await waitUntil(async () => (await tasks()).some(t => t.state.status === "sleeping" && (t.state as any).until > now));
        expect(prompt).not.toHaveBeenCalled();
        expect(readFamiliarWakePlans(ctx)[0]).toMatchObject({status:"active",nextRunAt:plan.nextRunAt});
        expect(readFamiliarWakePlans(ctx)[0]!.lastRun).toBeUndefined();
        maintenance = false;
        now += 60_001;
        await waitUntil(() => readFamiliarWakePlans(ctx)[0]?.lastRun?.status === "triggered");
        expect(prompt).toHaveBeenCalledTimes(1);
    });
    it("records an unanswered native input as a failed wake, never as triggered", async () => {
        const plan = await add();
        prompt.mockImplementationOnce(async () => ({ sessionId: sid, submission: {
            type: "input", status: "unanswered", id: 1, conversationId: rootId, reason: "aborted",
        } }));
        await waitUntil(async () => (await tasks()).some(t => t.state.status === "sleeping"));
        now = plan.nextRunAt;
        await waitUntil(() => readFamiliarWakePlans(ctx)[0]?.lastRun?.status === "failed");
        expect(readFamiliarWakePlans(ctx)[0]?.lastRun?.message).toBe("aborted");
        expect(prompt).toHaveBeenCalledTimes(1);
    });
    it("allows a wake turn to cancel its own repeat without joining itself", async () => {
        const plan = await add(10);
        let finished = false;
        prompt.mockImplementationOnce(async () => {
            expect(isFamiliarWakeRunning(sid, ctx)).toBe(true);
            await manageFamiliarWake({ action: "cancel", id: plan.id }, ctx);
            // Cancellation is of future scheduling; the admitted turn keeps its wake permission guard.
            expect(isFamiliarWakeRunning(sid, ctx)).toBe(true);
            finished = true;
            return { sessionId: sid, submission: { type: "input", status: "done", id: 1, conversationId: rootId, entry: 2, answer: 3 } };
        });
        await waitUntil(async () => (await tasks()).some(t => t.state.status === "sleeping"));
        now = plan.nextRunAt;
        await waitUntil(() => finished && readFamiliarWakePlans(ctx)[0]?.lastRun?.status === "triggered");
        expect(readFamiliarWakePlans(ctx)[0]!.status).toBe("cancelled");
        await waitUntil(async () => (await tasks()).every(t => t.state.status === "terminal"));
        expect(isFamiliarWakeRunning(sid, ctx)).toBe(false);
        now += 20 * 60_000;
        expect(prompt).toHaveBeenCalledTimes(1);
    });

    it("cancels a running delivery without awaiting its host reply, including session teardown", async () => {
        const plan = await add(10);
        let deliver!: () => void;
        prompt.mockImplementationOnce(async () => new Promise(resolve => { deliver = () => resolve({
            sessionId: sid, submission: { type: "input", status: "done", id: 1, conversationId: rootId, entry: 2, answer: 3 },
        }); }));
        await waitUntil(async () => (await tasks()).some(t => t.state.status === "sleeping"));
        now = plan.nextRunAt;
        await waitUntil(() => Boolean(deliver));
        await cancelFamiliarSessionWakeTasks(sid, ctx);
        expect(isFamiliarWakeRunning(sid, ctx)).toBe(true);
        await waitUntil(async () => (await tasks()).every(t => t.state.status === "terminal"));
        deliver();
        await waitUntil(() => !isFamiliarWakeRunning(sid, ctx));
        expect(prompt).toHaveBeenCalledTimes(1);
    });
    it("leaves no armed wake when linking an activity races its deletion", async () => {
        const created = await mutateActivitiesState(state => {
            const value = applyCreateActivity(state, { title: "Review" });
            return { nextState: value.nextState, changed: true, result: value.activity };
        }, ctx);
        const deletePending = mutateActivitiesState(state => {
            const value = applyDeleteActivity(state, created.result.id);
            return { nextState: value.nextState, changed: true, result: undefined };
        }, ctx);
        const schedule = manageFamiliarWake({ action: "create", title: "Review", prompt: "Review only",
            activityId: created.result.id, runAt: new Date(now + 60_000).toISOString() }, ctx);
        await deletePending;
        await expect(schedule).rejects.toThrow("关联活动不存在");
        const plan = readFamiliarWakePlans(ctx)[0]!;
        expect(plan.status).toBe("paused");
        await startFamiliarWakes(ctx);
        now = plan.nextRunAt;
        await new Promise(resolve => setTimeout(resolve, 50));
        expect(prompt).not.toHaveBeenCalled();
        expect(await tasks()).toHaveLength(0);
    });
    it("cancels a pending event wake when its referenced event is evicted before execution", async () => {
        const source = createFamiliarEventSource(ctx, { title: "Review", kind: "message", policy: "wake", wakePrompt: "Review only" });
        const event = acceptExternalFamiliarEvent(ctx, { sourceId: source.id, eventId: "e-1", kind: "message", occurredAt: now, summary: "Review request" }, now).event!;
        const plan = (await manageFamiliarWake({
            action: "create", title: "Review", prompt: "Review only", runAt: new Date(now + 60_000).toISOString(),
        }, ctx, source.id, source.authorizationId, event.id)).at(-1)!;
        expect(plan.eventId).toBe(event.id);
        await waitUntil(async () => (await tasks()).some(t => t.state.status === "sleeping"));
        const archive = createFamiliarEventSource(ctx, { title: "Archive", kind: "message", policy: "record" });
        for (let i = 0; i < 300; i++) acceptExternalFamiliarEvent(ctx, {
            sourceId: archive.id, eventId: String(i), kind: "message", summary: "External update",
        }, now);
        expect(readAuthorizedFamiliarEvent(ctx, event.id)).toBeUndefined();
        now = plan.nextRunAt;
        await waitUntil(() => readFamiliarWakePlans(ctx)[0]?.status === "cancelled");
        expect(readFamiliarWakePlans(ctx)[0]!.lastRun).toMatchObject({ status: "failed", message: expect.stringContaining("reference") });
        expect(prompt).not.toHaveBeenCalled();
    }, 15_000);
    it("restores native sleeping task across harness close/open without duplicates", async () => {
        const plan = await add();
        await waitUntil(async () => (await tasks()).some(t => t.state.status === "sleeping"));
        await harness.close(CTX);
        harnessClosed = true;
        await open();
        await startFamiliarWakes(ctx, changed);
        expect(await tasks()).toHaveLength(1);
        now = plan.nextRunAt;
        await waitUntil(() => readFamiliarWakePlans(ctx)[0]?.lastRun?.status === "triggered");
        expect(prompt).toHaveBeenCalledTimes(1);
    });
    it("recreates authorized future plan after host startup-settle terminated its original task", async () => {
        const plan = await add();
        await waitUntil(async () => (await tasks()).some(t => t.state.status === "sleeping"));
        const original = (await tasks())[0]!;
        await harness.abortTask(original.id, CTX);
        await waitUntil(async () => (await tasks()).every(t => t.state.status === "terminal"));
        await harness.close(CTX);
        harnessClosed = true;
        await open();
        await startFamiliarWakes(ctx);
        await waitUntil(async () => (await tasks()).some(t => t.state.status === "sleeping"));
        expect((await tasks()).filter(t => t.state.status !== "terminal")).toHaveLength(1);
        await reconcileFamiliarWakes(ctx);
        expect(await tasks()).toHaveLength(2);
        now = plan.nextRunAt;
        await waitUntil(() => readFamiliarWakePlans(ctx)[0]?.lastRun?.status === "triggered");
        expect(prompt).toHaveBeenCalledTimes(1);
    });
    it("pause cancels native task, resume creates another token, cancel prevents dispatch", async () => {
        const plan = await add();
        await waitUntil(async () => (await tasks()).some(t => t.state.status === "sleeping"));
        await manageFamiliarWake({ action: "pause", id: plan.id }, ctx);
        await waitUntil(async () => (await tasks()).every(t => t.state.status === "terminal"));
        await manageFamiliarWake({ action: "resume", id: plan.id }, ctx);
        expect(readFamiliarWakePlans(ctx)[0]!.scheduleId).not.toBe(plan.scheduleId);
        await waitUntil(async () => (await tasks()).filter(t => t.state.status !== "terminal").length === 1);
        await manageFamiliarWake({ action: "cancel", id: plan.id }, ctx);
        now = plan.nextRunAt + 10;
        await waitUntil(async () => (await tasks()).every(t => t.state.status === "terminal"));
        expect(prompt).not.toHaveBeenCalled();
    });
    it("skips missed repeats and moves root-bound wake when clearing same host chat", async () => {
        const plan = await add(10);
        await cancelFamiliarSessionWakeTasks(sid, ctx);
        const replacement = await harness.createConversation({ ownership: { kind: "ownerless" }, agent: { model: { provider: "faux", modelId: "faux-1" } } }, CTX);
        const nextSid = encodeSessionId("familiar", replacement.id);
        writeFamiliarConfig({ sessionId: nextSid }, ctx);
        await reconcileFamiliarWakes(ctx);
        now = plan.nextRunAt + 30 * 60_000;
        await waitUntil(() => readFamiliarWakePlans(ctx)[0]?.lastRun?.status === "triggered");
        expect(prompt).toHaveBeenCalledTimes(1);
        expect(prompt.mock.calls[0]?.[0]).toBe(nextSid);
        expect(readFamiliarWakePlans(ctx)[0]!.nextRunAt).toBe(plan.nextRunAt + 40 * 60_000);
    });
    it("delays due busy/interactive wake without replay and never prompts normal sessions", async () => {
        const plan = await add();
        info.mockResolvedValue({ busy: true });
        now = plan.nextRunAt;
        await waitUntil(async () => (await tasks()).some(t => t.state.status === "sleeping" && t.state.until > now));
        info.mockResolvedValue({ busy: false });
        origin.mockResolvedValue({ "familiar-dedicated": { mode: "companion", agentId: "wrong-agent" } });
        now += 60_000;
        await waitUntil(async () => (await tasks()).some(t => t.state.status === "sleeping" && t.state.until > now));
        origin.mockResolvedValue({ "familiar-dedicated": { mode: "other", agentId: "familiar" } });
        now += 60_000;
        await waitUntil(async () => (await tasks()).some(t => t.state.status === "sleeping" && t.state.until > now));
        expect(prompt).not.toHaveBeenCalled();
        origin.mockResolvedValue({ "familiar-dedicated": { mode: "companion", agentId: "familiar" } });
        hang.mockReturnValue(true);
        now += 60_000;
        await waitUntil(async () => (await tasks()).some(t => t.state.status === "sleeping" && t.state.until > now));
        expect(hang).toHaveBeenCalledWith(expect.any(Array), expect.any(Set), { blockingOnly: true, branchId: decodeSessionId(sid)!.conversationId });
        expect(prompt).not.toHaveBeenCalled();
        hang.mockReturnValue(false);
        now += 60_000;
        await waitUntil(() => readFamiliarWakePlans(ctx)[0]?.lastRun?.status === "triggered");
        expect(prompt).toHaveBeenCalledTimes(1);
    });
    it("captures exact tail before interactive inspection and never admits after a human run changed it", async () => {
        const plan = await add();
        const order:string[]=[];
        const identity=ctx.sessions.getScheduledInputIdentity;
        ctx.sessions.getScheduledInputIdentity=async (...args)=>{
            order.push("identity");
            return identity(...args);
        };
        ctx.sessions.branchEntries=async ()=>{
            order.push("entries");
            const conversation=(await harness.conversation(rootId,CTX))!;
            const human=await conversation.submit({type:"input",content:"human input after snapshot",whenBusy:"reject"},CTX);
            expect((await human.wait(CTX)).status).toBe("done");
            return [];
        };
        now=plan.nextRunAt;
        await waitUntil(()=>readFamiliarWakePlans(ctx)[0]?.lastRun?.status==="failed");
        expect(order.slice(0,2)).toEqual(["identity","entries"]);
        expect(prompt).not.toHaveBeenCalled();
        expect(readFamiliarWakePlans(ctx)[0]?.claim).toBeUndefined();
    });
    it("does not replay a claimed occurrence and pauses on rebind", async () => {
        const plan = await add(10);
        const plans = readFamiliarWakePlans(ctx);
        plans[0]!.lastRun = { at: now, status: "running" };
        plans[0]!.nextRunAt += 10 * 60_000;
        writeFileSync(join(dir, "wake-plans.json"), JSON.stringify(plans));
        await startFamiliarWakes(ctx);
        expect(readFamiliarWakePlans(ctx)[0]!.lastRun?.status).toBe("failed");
        pauseFamiliarWakesForAgent("familiar", ctx);
        await cancelFamiliarSessionWakeTasks(sid, ctx);
        writeFamiliarConfig({ boundAgentId: "other", sessionId: encodeSessionId("other", rootId) }, ctx);
        now = plan.nextRunAt;
        await reconcileFamiliarWakes(ctx);
        await waitUntil(async () => (await tasks()).every(t => t.state.status === "terminal"));
        expect(prompt).not.toHaveBeenCalled();
        expect(readFamiliarWakePlans(ctx)[0]!.status).toBe("paused");
    });
    it.each(["absent", "done", "unknown", "cancelled"] as const)(
        "reconciles an exact persisted wake claim (%s) and never replays a native receipt", async boundary => {
            const plan = await add();
            await waitUntil(async () => (await tasks()).some(t => t.state.status === "sleeping"));
            await harness.abortTask((await tasks())[0]!.id, CTX);
            const requestId = `familiar:${plan.id}:${plan.scheduleId}:${plan.nextRunAt}`;
            const identity = (await ctx.sessions.getScheduledInputIdentity(sid, requestId))!;
            const claims = readFamiliarWakePlans(ctx);
            Object.assign(claims[0]!, {
                status: boundary === "cancelled" ? "cancelled" : "completed",
                lastRun: { at: now, status: "running" },
                claim: { sessionId: sid, scheduleId: plan.scheduleId!, originalRunAt: plan.nextRunAt, identity },
            });
            writeFileSync(join(dir, "wake-plans.json"), JSON.stringify(claims));
            if (boundary === "done") {
                // Simulate host admission and settlement having committed before the separate
                // wake asset could record completion. Reopen actual SQLite afterwards.
                const conversation = (await harness.conversation(rootId, CTX))!;
                const handle = await conversation.submit({ type: "input", content: "pre-admitted fixture", requestId, whenBusy: "reject" }, CTX);
                expect((await handle.wait(CTX)).status).toBe("done");
            }
            if (boundary === "unknown") ctx.sessions.readScheduledInput = async () => ({ state: "unknown" });
            stopFamiliarWakes(ctx);
            await harness.close(CTX); harnessClosed = true;
            await open();
            await startFamiliarWakes(ctx);
            const expected = boundary === "absent" || boundary === "done" ? "triggered" : "failed";
            await waitUntil(() => readFamiliarWakePlans(ctx)[0]?.lastRun?.status === expected);
            expect(prompt).toHaveBeenCalledTimes(boundary === "absent" ? 1 : 0);
            expect(readFamiliarWakePlans(ctx)[0]!.claim).toBeUndefined();
            await startFamiliarWakes(ctx);
            expect(prompt).toHaveBeenCalledTimes(boundary === "absent" ? 1 : 0);
        },
    );

    it("rechecks exact wake authorization when cancellation wins native dispatch", async () => {
        const plan = await add(10);
        const submit = ctx.sessions.submitScheduledInput;
        ctx.sessions.submitScheduledInput = async (sid,input,guard) => {
            await manageFamiliarWake({ action:"cancel", id:plan.id },ctx);
            return submit(sid,input,guard);
        };
        await waitUntil(async () => (await tasks()).some(t => t.state.status === "sleeping"));
        now = plan.nextRunAt;
        await waitUntil(() => readFamiliarWakePlans(ctx)[0]?.lastRun?.status === "failed");
        expect(readFamiliarWakePlans(ctx)[0]?.status).toBe("cancelled");
        expect(prompt).not.toHaveBeenCalled();
    });

    it("validates future time, timezone and interval", () => {
        expect(() => applyFamiliarWakeAction({ action: "create", title: "x", prompt: "y", everyMinutes: 1 }, ctx)).toThrow();
        expect(() => applyFamiliarWakeAction({ action: "create", title: "x", prompt: "y", runAt: "2029-01-01T08:00:00" }, ctx)).toThrow();
        expect(() => applyFamiliarWakeAction({ action: "create", title: "x", prompt: "y", runAt: new Date(now - 60_000).toISOString() }, ctx)).toThrow();
    });
});
