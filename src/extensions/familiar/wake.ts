import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { JsonValue } from "@earendil-works/chord/json";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { defineTask, type Cursor, type TaskRecord } from "@earendil-works/pi-durable";
import { decodeSessionId, type ExtensionContext, type ScheduledInputIdentity } from "@seedagent/sdk";
import { writeFileAtomicSync } from "../../shared/atomic-write.js";
import { readFamiliarConfig } from "./config.js";
import { isEventWakeAuthorized, readAuthorizedFamiliarEvent } from "./event-inbox.js";
import { getFamiliarContext, isDedicatedFamiliarBinding } from "./ctx.js";
import { hasFamiliarOrigin } from "./types.js";

const MIN_INTERVAL_MS = 5 * 60_000;
const BUSY_RETRY_MS = 60_000;
const WAKE_TASK_KIND = "seed.familiar.wake";
const MAX_PLANS = 100;
export const FAMILIAR_WAKE_PREFIX = "[familiar:scheduled-wake]";

export interface FamiliarWakePlan {
    id: string;
    title: string;
    prompt: string;
    agentId: string;
    nextRunAt: number;
    everyMinutes?: number;
    activityId?: string;
    status: "active" | "paused" | "completed" | "cancelled";
    lastRun?: { at: number; status: "running" | "triggered" | "failed"; message?: string };
    createdAt: number;
    /** Exact admission identity persisted before any wake can reach the model. */
    claim?: { sessionId: string; scheduleId: string; originalRunAt: number; identity: ScheduledInputIdentity };
    /** Internal durable scheduling token. Rotated when explicitly resumed. */
    scheduleId?: string;
    eventSourceId?: string;
    eventAuthorizationId?: string;
    /** Exact external event that authorized this occurrence. */
    eventId?: string;
}

export interface FamiliarWakeInput {
    action: "list" | "create" | "pause" | "resume" | "cancel";
    id?: string;
    title?: string;
    prompt?: string;
    runAt?: string;
    everyMinutes?: number;
    activityId?: string;
}

function path(ctx: ExtensionContext): string {
    return join(ctx.paths.dataDir, "wake-plans.json");
}

export function readFamiliarWakePlans(ctx: ExtensionContext = getFamiliarContext()): FamiliarWakePlan[] {
    const file = path(ctx);
    if (!existsSync(file)) return [];
    // Never replace malformed persistent plans with an empty list.
    const plans: unknown = JSON.parse(readFileSync(file, "utf8"));
    if (!Array.isArray(plans) || plans.some((p) => !p || typeof p.id !== "string" ||
        typeof p.agentId !== "string" || typeof p.title !== "string" || typeof p.prompt !== "string" ||
        !Number.isFinite(p.nextRunAt) || !["active", "paused", "completed", "cancelled"].includes(p.status) ||
        (p.everyMinutes !== undefined && (!Number.isInteger(p.everyMinutes) || p.everyMinutes < 5 || p.everyMinutes > 525600)))) {
        throw new Error("Invalid familiar wake plan storage");
    }
    return plans as FamiliarWakePlan[];
}

function save(plans: FamiliarWakePlan[], ctx: ExtensionContext): void {
    writeFileAtomicSync(path(ctx), JSON.stringify(plans, null, 2) + "\n", { windowsRetry: {} });
}

function requiredText(value: unknown, field: string, max: number): string {
    if (typeof value !== "string" || !value.trim() || value.length > max) throw new Error(`Invalid ${field} (1-${max} characters)`);
    return value.trim();
}

/** Used by the UI and the familiar tool. No external session/agent target can be supplied. */
export function applyFamiliarWakeAction(input: FamiliarWakeInput, ctx: ExtensionContext = getFamiliarContext(), now = Date.now(), eventSourceId?: string, eventAuthorizationId?: string, eventId?: string): FamiliarWakePlan[] {
    const plans = readFamiliarWakePlans(ctx);
    if (input.action === "list") return plans;
    const cfg = readFamiliarConfig(ctx);
    if (input.action === "create") {
        if (!isDedicatedFamiliarBinding(cfg,ctx)) throw new Error("Familiar dedicated Agent is not ready");
        if (plans.filter(p => p.status === "active" || p.status === "paused").length >= MAX_PLANS) throw new Error("Too many active wake plans");
        const interval = input.everyMinutes;
        if (eventSourceId && (interval !== undefined || eventWakeProblem({ eventSourceId, eventAuthorizationId, eventId }, ctx))) throw new Error("Event wake is not authorized or event is unavailable");
        if (interval !== undefined && (!Number.isInteger(interval) || interval < MIN_INTERVAL_MS / 60_000 || interval > 525600)) {
            throw new Error("Repeat interval must be 5-525600 full minutes");
        }
        if (input.runAt !== undefined && (typeof input.runAt !== "string" || !/(?:Z|[+-]\d{2}:\d{2})$/i.test(input.runAt))) throw new Error("runAt must be ISO 8601 with a timezone");
        const nextRunAt = input.runAt !== undefined ? Date.parse(input.runAt) : interval === undefined ? NaN : now + interval * 60_000;
        if (!Number.isFinite(nextRunAt) || nextRunAt <= now) throw new Error("Choose a future wake time");
        const plan: FamiliarWakePlan = {
            id: randomUUID(), title: requiredText(input.title, "title", 200),
            prompt: requiredText(input.prompt, "prompt", 8000),
            agentId: cfg.boundAgentId,
            nextRunAt, everyMinutes: interval,
            ...(input.activityId ? { activityId: requiredText(input.activityId, "activityId", 200) } : {}),
            status: "active", createdAt: now, scheduleId: randomUUID(),
            ...(eventSourceId ? { eventSourceId, eventAuthorizationId, eventId } : {}),
        };
        // Keep at most 100 inactive records, without evicting pending plans.
        const inactive = plans.filter(p => p.status === "cancelled" || p.status === "completed").slice(-MAX_PLANS);
        const retained = plans.filter(p => p.status === "active" || p.status === "paused" || inactive.includes(p));
        save([...retained, plan], ctx);
        return [plan];
    }
    const plan = plans.find(p => p.id === input.id);
    if (!plan) throw new Error("Wake plan not found");
    if (input.action === "cancel") plan.status = "cancelled";
    else if (input.action === "pause" && plan.status === "active") plan.status = "paused";
    else if (input.action === "resume" && plan.status === "paused") {
        if (!isDedicatedFamiliarBinding(cfg,ctx)) throw new Error("Familiar dedicated Agent is not ready");
        if (eventWakeProblem(plan, ctx)) throw new Error("Event source or reference is no longer authorized");
        plan.agentId = cfg.boundAgentId;
        if (plan.nextRunAt <= now || input.runAt !== undefined) {
            if (input.runAt !== undefined && (typeof input.runAt !== "string" || !/(?:Z|[+-]\d{2}:\d{2})$/i.test(input.runAt))) throw new Error("runAt must be ISO 8601 with a timezone");
            const when = input.runAt !== undefined ? Date.parse(input.runAt) : plan.everyMinutes !== undefined ? now + plan.everyMinutes * 60_000 : NaN;
            if (!Number.isFinite(when) || when <= now) throw new Error("An expired one-time wake requires a new future runAt");
            plan.nextRunAt = when;
        }
        plan.status = "active";
        plan.scheduleId = randomUUID();
        delete plan.claim;
        if (plan.lastRun?.status === "running") {
            plan.lastRun.status = "failed";
            plan.lastRun.message = "Previous occurrence was superseded; not replayed.";
        }
    } else throw new Error("Invalid wake plan action or status");
    save(plans, ctx);
    return [plan];
}

// Also call before a rebind/agent removal so even a quick rebind away and back cannot reactivate stale work.
export function pauseFamiliarWakesForAgent(agentId: string, ctx: ExtensionContext): void {
    const plans = readFamiliarWakePlans(ctx);
    const active = plans.filter(p => p.agentId === agentId && p.status === "active");
    if (active.length) {
        for (const p of active) p.status = "paused";
        save(plans, ctx);
    }
}


type WakeTaskInput = { planId: string; scheduleId: string; sessionId: string };
type WakeTaskState = { phase: "wait" };
type WakeTaskResult = { disposition: "finished" };

interface Runner {
    stopped: boolean;
    wakingSessionId?: string;
    delivery?: Promise<void>;
    /** A session being torn down must not admit fresh wakes before binding changes. */
    retiringSessionId?: string;
    onChanged?: () => void | Promise<void>;
}
const runners = new WeakMap<ExtensionContext, Runner>();

function runner(ctx: ExtensionContext): Runner {
    let existing = runners.get(ctx);
    if (!existing) {
        existing = { stopped: false };
        runners.set(ctx, existing);
    }
    return existing;
}
function notifyChanged(ctx: ExtensionContext): void {
    const callback = runners.get(ctx)?.onChanged;
    if (!callback) return;
    void Promise.resolve().then(callback).catch(err => ctx.log.warn(`[familiar] wake state notification: ${String(err)}`));
}
export function isFamiliarWakeRunning(sessionId: string, ctx: ExtensionContext = getFamiliarContext()): boolean {
    return runners.get(ctx)?.wakingSessionId === sessionId;
}

/** Restore exact native admission state without treating unknown as absent. */
export function recoverFamiliarWakes(ctx: ExtensionContext): Promise<void> | undefined {
    const state = runner(ctx);
    if (state.delivery) return state.delivery;
    const cfg = readFamiliarConfig(ctx);
    if (state.wakingSessionId || state.stopped || ctx.host.isShuttingDown() || !isDedicatedFamiliarBinding(cfg,ctx)) return;
    const plans = readFamiliarWakePlans(ctx);
    const pending = plans.find(p => p.agentId === cfg.boundAgentId && p.lastRun?.status === "running" && (!p.claim || p.claim.sessionId === cfg.sessionId));
    if (!pending) return;
    if (!pending.claim) {
        // A pre-upgrade claim has no exact branch/receipt identity and cannot be replayed.
        pending.lastRun!.status = "failed";
        pending.lastRun!.message = "Service restarted during wake; admission unknown, not replayed.";
        save(plans, ctx);
        notifyChanged(ctx);
        return;
    }
    return deliverClaim(pending, ctx);
}

function eventWakeProblem(plan: Pick<FamiliarWakePlan, "eventSourceId" | "eventAuthorizationId" | "eventId">, ctx: ExtensionContext): string | undefined {
    if (!plan.eventSourceId) return undefined;
    if (!plan.eventAuthorizationId || !isEventWakeAuthorized(ctx, plan.eventSourceId, plan.eventAuthorizationId)) return "Event source authorization revoked.";
    const event = plan.eventId && readAuthorizedFamiliarEvent(ctx, plan.eventId);
    if (!event || event.source.id !== plan.eventSourceId) return "Authorized event reference is no longer available; wake was not executed.";
    return undefined;
}

function cancelUnavailableEvent(plan: FamiliarWakePlan, reason: string): void {
    plan.status = "cancelled";
    plan.lastRun = { at: Date.now(), status: "failed", message: reason };
}

function currentPlan(input: WakeTaskInput, ctx: ExtensionContext): FamiliarWakePlan | undefined {
    const cfg = readFamiliarConfig(ctx);
    if (runner(ctx).retiringSessionId === input.sessionId || cfg.sessionId !== input.sessionId || !isDedicatedFamiliarBinding(cfg,ctx) ||
        decodeSessionId(input.sessionId)?.agentId !== cfg.boundAgentId) return undefined;
    const plans = readFamiliarWakePlans(ctx);
    const plan = plans.find(p =>
        p.id === input.planId && p.scheduleId === input.scheduleId && p.status === "active" && p.agentId === cfg.boundAgentId);
    if (!plan) return undefined;
    const problem = eventWakeProblem(plan, ctx);
    if (problem) {
        cancelUnavailableEvent(plan, problem);
        save(plans, ctx);
        notifyChanged(ctx);
        return undefined;
    }
    return plan;
}

async function dispatchOccurrence(input: WakeTaskInput, ctx: ExtensionContext, now: number, signal: AbortSignal): Promise<void> {
    const state = runner(ctx);
    if (state.stopped || state.wakingSessionId || signal.aborted || ctx.host.isShuttingDown()) return;
    const due = currentPlan(input, ctx);
    if (!due || due.nextRunAt > now) return;
    const info = await ctx.sessions.info(input.sessionId) as { deleted?: boolean; busy?: boolean; isStreaming?: boolean } | undefined;
    if (!info || info.deleted || info.busy || info.isStreaming) return;
    if (!hasFamiliarOrigin(await ctx.sessions.getOrigin(input.sessionId), due.agentId)) return;
    const session = await ctx.sessions.ensure(input.sessionId);
    const snapshot = typeof session.snapshot === "function" ? session.snapshot() as { busy?: boolean } : undefined;
    if (snapshot?.busy) return;
    const interactive = await ctx.host.contracts.getInteractiveTools(due.agentId);
    if (state.stopped || state.wakingSessionId || signal.aborted || ctx.host.isShuttingDown() || !currentPlan(input, ctx)) return;
    const plans = readFamiliarWakePlans(ctx);
    const plan = plans.find(p => p.id === input.planId && p.scheduleId === input.scheduleId && p.status === "active" && p.nextRunAt === due.nextRunAt);
    if (!plan) return;

    const originalRunAt = plan.nextRunAt;
    const requestId = `familiar:${plan.id}:${input.scheduleId}:${originalRunAt}`;
    // Capture exact branch/head/tail before inspecting its interactive state. Host admission
    // compares this same tail atomically, so a later human run cannot be interrupted by a stale check.
    const identity = await ctx.sessions.getScheduledInputIdentity(input.sessionId, requestId);
    if (!identity || state.stopped || state.wakingSessionId ||
        signal.aborted || ctx.host.isShuttingDown() || !currentPlan(input, ctx)) return;
    const entries = await ctx.sessions.branchEntries(due.agentId, identity.expectedBranchId);
    // A pending decision on another activity must not starve a scheduled wake.
    if (!entries || ctx.sessions.isInteractiveHang(entries, new Set(Object.keys(interactive)), { blockingOnly: true, branchId: identity.expectedBranchId })) return;
    if (state.stopped || state.wakingSessionId || signal.aborted || ctx.host.isShuttingDown() || !currentPlan(input, ctx)) return;
    // Re-read after asynchronous identity capture, then claim and persist synchronously.
    const latestPlans = readFamiliarWakePlans(ctx);
    const latest = latestPlans.find(p => p.id === plan.id && p.scheduleId === input.scheduleId &&
        p.status === "active" && p.nextRunAt === originalRunAt);
    if (!latest) return;
    latest.lastRun = { at: now, status: "running" };
    latest.claim = { sessionId: input.sessionId, scheduleId: input.scheduleId, originalRunAt, identity };
    if (latest.everyMinutes === undefined) latest.status = "completed";
    else latest.nextRunAt += (Math.floor((now - latest.nextRunAt) / (latest.everyMinutes * 60_000)) + 1) * latest.everyMinutes * 60_000;
    save(latestPlans, ctx);
    notifyChanged(ctx);
    await waitForDelivery(deliverClaim(latest, ctx, signal), signal);
}

async function waitForDelivery(delivery: Promise<void> | undefined, signal: AbortSignal): Promise<void> {
    if (!delivery || signal.aborted) return;
    let abortWait!: () => void;
    try {
        await Promise.race([delivery, new Promise<void>(resolve => {
            abortWait = resolve;
            signal.addEventListener("abort", abortWait, { once: true });
            if (signal.aborted) resolve();
        })]);
    } finally {
        signal.removeEventListener("abort", abortWait);
    }
}

/** Deliver or reconcile one independently persisted occurrence; never admit a different branch. */
function deliverClaim(plan: FamiliarWakePlan, ctx: ExtensionContext, signal?: AbortSignal): Promise<void> {
    const state = runner(ctx);
    const claim = plan.claim;
    const at = plan.lastRun?.at;
    const binding = readFamiliarConfig(ctx);
    if (!claim || at === undefined || state.wakingSessionId || state.stopped || !isDedicatedFamiliarBinding(binding,ctx) || plan.agentId !== binding.boundAgentId || claim.sessionId !== binding.sessionId) return Promise.resolve();
    state.wakingSessionId = claim.sessionId;
    const getCurrent = () => readFamiliarWakePlans(ctx).find(p => p.id === plan.id &&
        p.lastRun?.at === at && p.lastRun.status === "running" &&
        p.claim?.identity.requestId === claim.identity.requestId);
    const authorized = () => {
        const latest = getCurrent();
        const cfg = readFamiliarConfig(ctx);
        return Boolean(isDedicatedFamiliarBinding(cfg,ctx) && latest && latest.scheduleId === claim.scheduleId &&
            (latest.status === "active" || latest.status === "completed") &&
            cfg.sessionId === claim.sessionId && cfg.boundAgentId === latest.agentId &&
            !eventWakeProblem(latest, ctx) && state.retiringSessionId !== claim.sessionId &&
            !state.stopped && !signal?.aborted && !ctx.host.isShuttingDown() &&
            !ctx.agents.isExtensionDisabled(ctx.id, latest.agentId));
    };
    const delivery = (async () => {
        let status: "triggered" | "failed" = "triggered";
        let busy = false;
        let message: string | undefined;
        try {
            const prior = await ctx.sessions.readScheduledInput(claim.sessionId, claim.identity);
            if (prior.state === "unknown") throw new Error("Wake admission could not be verified; not replayed.");
            if (prior.state === "absent") {
                if (!authorized()) throw new Error("Wake authorization was withdrawn; not replayed.");
                await ctx.sessions.submitScheduledInput(claim.sessionId, {
                    ...claim.identity,
                    content: `${FAMILIAR_WAKE_PREFIX} ${plan.id}
` +
                        "This is a scheduled wake, not a new human message. Execute only the previously authorized task. " +
                        "Do not create another wake plan or invent further authorization. Report meaningful results in this conversation.\n" +
                        (plan.eventId ? "If the referenced event cannot be read, stop without acting.\n" : "") +
                        `Title: ${plan.title}
${plan.activityId ? `Linked activity: ${plan.activityId}
` : ""}Task: ${plan.prompt}`,
                    source: { kind: plan.eventId ? "event" : "schedule", id: plan.eventId ?? plan.id, title: plan.title },
                }, authorized);
            }
            const settled = await ctx.sessions.waitScheduledInput(claim.sessionId, claim.identity);
            if (settled.state !== "present") throw new Error("Wake settlement could not be verified.");
            const receipt = settled.receipt.submission;
            if (receipt.status !== "done") throw new Error(receipt.status === "unanswered" ? receipt.reason : "Wake not settled.");
        } catch (err) {
            busy = Boolean(ctx.sessions.SessionBusyError && err instanceof ctx.sessions.SessionBusyError);
            status = "failed";
            message = err instanceof Error ? err.message.slice(0, 300) : "Wake failed";
        } finally {
            state.wakingSessionId = undefined;
        }
        if (state.stopped) return;
        const latestPlans = readFamiliarWakePlans(ctx);
        const latest = latestPlans.find(p => p.id === plan.id && p.lastRun?.at === at &&
            p.lastRun.status === "running" && p.claim?.identity.requestId === claim.identity.requestId);
        if (!latest) return;
        if (busy && latest.scheduleId === claim.scheduleId && (latest.status === "active" || latest.status === "completed")) {
            latest.status = "active";
            latest.nextRunAt = claim.originalRunAt;
            delete latest.lastRun;
        } else {
            latest.lastRun = { at, status, ...(message ? { message } : {}) };
        }
        delete latest.claim;
        save(latestPlans, ctx);
        notifyChanged(ctx);
        if (busy && latest.status === "active") {
            void reconcileFamiliarWakes(ctx).catch(err => ctx.log.warn(`[familiar] wake reconciliation: ${String(err)}`));
        }
    })().catch(err => {
        ctx.log.warn(`[familiar] wake delivery bookkeeping: ${String(err)}`);
    }).finally(() => {
        if (state.delivery === delivery) state.delivery = undefined;
    });
    state.delivery = delivery;
    return delivery;
}

export const FamiliarWakeTask = defineTask<WakeTaskInput, WakeTaskState, WakeTaskResult>({
    name: WAKE_TASK_KIND,
    version: 1,
    initial: () => ({ phase: "wait" }),
    abort: async (_task, runtime, callCtx) => {
        await runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), callCtx);
    },
    phases: {
        wait: async (task, runtime, callCtx) => {
            const ctx = getFamiliarContext();
            const input = task.input;
            const terminate = (aborted = false) => runtime.commit(() => ({
                status: "terminal",
                outcome: aborted ? { status: "aborted" } : { status: "completed", result: { disposition: "finished" } },
            }), callCtx);
            const sleep = (until: number) => runtime.commit(() => ({
                status: "sleeping", until, checkpoint: { phase: "wait" },
            }), callCtx);
            if (task.abortRequested) { await terminate(true); return; }
            // Background wake tasks are valid only on the root session they were reconciled against.
            if (decodeSessionId(input.sessionId)?.conversationId !== runtime.conversationId) { await terminate(); return; }
            const now = runtime.now();
            if (ctx.host.isShuttingDown()) { await sleep(now + BUSY_RETRY_MS); return; }
            await waitForDelivery(recoverFamiliarWakes(ctx), runtime.signal);
            if (runtime.signal.aborted) { await terminate(true); return; }
            const plan = currentPlan(input, ctx);
            if (!plan) { await terminate(); return; }
            if (plan.nextRunAt > now) { await sleep(plan.nextRunAt); return; }
            if (runner(ctx).stopped) { await sleep(now + BUSY_RETRY_MS); return; }
            try {
                await dispatchOccurrence(input, ctx, now, runtime.signal);
            } catch (err) {
                // Persisted running claims remain non-replayable; retry only an unclaimed occurrence.
                recoverFamiliarWakes(ctx);
                ctx.log.warn(`[familiar] wake dispatch: ${String(err)}`);
            }
            const next = currentPlan(input, ctx);
            if (!next) { await terminate(); return; }
            // Exact deadline for normal repeat; a busy/interactive session delays only this due task.
            const after = runtime.now();
            await sleep(next.nextRunAt > after ? next.nextRunAt : after + BUSY_RETRY_MS);
        },
    },
});

const reconcileChains = new WeakMap<ExtensionContext, Promise<void>>();
function serializeReconcile(ctx: ExtensionContext, job: () => Promise<void>): Promise<void> {
    const next = (reconcileChains.get(ctx) ?? Promise.resolve()).catch(() => undefined).then(job);
    reconcileChains.set(ctx, next);
    return next;
}

async function syncSessionWakeTasks(sessionId: string, ctx: ExtensionContext, cancelAll = false): Promise<void> {
    if (!sessionId || (!cancelAll && !isDedicatedFamiliarBinding(readFamiliarConfig(ctx),ctx))) return;
    const reconciliation = await ctx.sessions.withSessionDocs(sessionId, async (harness, conversationId) => {
        const conversation = await harness.conversation(conversationId, BACKGROUND_CONTEXT);
        if (!conversation) return;
        const obsolete = await conversation.commit(async tx => {
            const records: TaskRecord<JsonValue, JsonValue, JsonValue>[] = [];
            // Skip potentially large terminal history and page all live states before writing.
            for (const status of ["pending", "running", "sleeping"] as const) {
                let cursor: Cursor | undefined;
                do {
                    const page = await tx.scanTasks({ conversationId, kind: WAKE_TASK_KIND, status }, 200, cursor);
                    records.push(...page.items);
                    cursor = page.next;
                } while (cursor);
            }
            const cfg = readFamiliarConfig(ctx);
            if (!cancelAll && !isDedicatedFamiliarBinding(cfg,ctx)) return [];
            const wanted = cancelAll || runner(ctx).retiringSessionId === sessionId || cfg.sessionId !== sessionId ? [] :
                readFamiliarWakePlans(ctx).filter(p => (p.status === "active" || p.status === "completed" && p.lastRun?.status === "running") && p.agentId === cfg.boundAgentId && p.scheduleId && (!p.eventSourceId || Boolean(p.eventAuthorizationId && isEventWakeAuthorized(ctx, p.eventSourceId, p.eventAuthorizationId))));
            const known = new Set<string>();
            const stale: TaskRecord<JsonValue, JsonValue, JsonValue>[] = [];
            for (const record of records) {
                if (record.state.status === "terminal") continue;
                const input = record.input as WakeTaskInput | null;
                const plan = input && wanted.find(p => p.id === input.planId && p.scheduleId === input.scheduleId && input.sessionId === sessionId);
                if (!plan || record.abortRequested || known.has(plan.id)) stale.push(record);
                else known.add(plan.id);
            }
            for (const plan of wanted) {
                if (known.has(plan.id) || plan.status !== "active") continue;
                await tx.createTask(FamiliarWakeTask, { planId: plan.id, scheduleId: plan.scheduleId!, sessionId }, { ownership: { kind: "conversation" }, background: true });
            }
            return stale.map(record => record.id);
        }, BACKGROUND_CONTEXT);
        harness.resume();
        return { harness, obsolete };
    });
    // abortTask joins the running invocation. Never join under the agent lock:
    // the invocation may be waiting for withDockedBranchDocs or a chat tool using that lock.
    if (reconciliation) {
        for (const id of reconciliation.obsolete) await reconciliation.harness.abortTask(id, BACKGROUND_CONTEXT);
    }
}

/** Only on activation, plan mutations or session replacement, never on a periodic timer. */
export function reconcileFamiliarWakes(ctx: ExtensionContext): Promise<void> {
    return serializeReconcile(ctx, async () => {
        const cfg = readFamiliarConfig(ctx);
        if (!isDedicatedFamiliarBinding(cfg,ctx)) return;
        const plans = readFamiliarWakePlans(ctx);
        let changed = false;
        for (const p of plans) {
            if (p.status !== "active") continue;
            const problem = eventWakeProblem(p, ctx);
            if (problem) { cancelUnavailableEvent(p, problem); changed = true; }
            else if (p.agentId !== cfg.boundAgentId) { p.status = "paused"; changed = true; }
            else if (!p.scheduleId) { p.scheduleId = randomUUID(); changed = true; }
        }
        if (changed) { save(plans, ctx); notifyChanged(ctx); }
        if (cfg.sessionId && plans.length) await syncSessionWakeTasks(cfg.sessionId, ctx);
    });
}
export function cancelFamiliarSessionWakeTasks(sessionId: string, ctx: ExtensionContext): Promise<void> {
    if (!readFamiliarWakePlans(ctx).length) return Promise.resolve();
    return serializeReconcile(ctx, async () => {
        const state = runner(ctx);
        state.retiringSessionId = sessionId;
        try { await syncSessionWakeTasks(sessionId, ctx, true); }
        finally { if (state.retiringSessionId === sessionId) state.retiringSessionId = undefined; }
    });
}

export async function startFamiliarWakes(ctx: ExtensionContext, onChanged?: () => void | Promise<void>): Promise<void> {
    const state = runner(ctx);
    state.onChanged = onChanged;
    state.stopped = false;
    state.retiringSessionId = undefined;
    if (!isDedicatedFamiliarBinding(readFamiliarConfig(ctx),ctx)) return;
    recoverFamiliarWakes(ctx);
    await reconcileFamiliarWakes(ctx);
}
export function stopFamiliarWakes(ctx: ExtensionContext): void {
    const state = runner(ctx);
    state.stopped = true;
    state.onChanged = undefined;
}
