import type { ExtensionContext } from "@seedagent/sdk";
import { mutateActivitiesState, readActivitiesStateSync } from "./activity-store.js";
import { recordFamiliarHostEvent } from "./event-inbox.js";
import { applyObserveActivityTask, applyUpsertActivityTask, readActivityTaskHostState } from "./activity-tasks.js";
import { applyFamiliarWakeAction, readFamiliarWakePlans, reconcileFamiliarWakes, type FamiliarWakeInput } from "./wake.js";

/** Associate a schedule with the existing activity, without confusing an execution observation with task completion. */
export async function manageFamiliarWake(input: FamiliarWakeInput, ctx: ExtensionContext, eventSourceId?: string, eventAuthorizationId?: string, eventId?: string) {
    if (input.action === "create" && input.activityId && !readActivitiesStateSync(ctx).activities.some(a => a.id === input.activityId)) {
        throw new Error("关联活动不存在");
    }
    const plans = applyFamiliarWakeAction(input, ctx, Date.now(), eventSourceId, eventAuthorizationId, eventId);
    const created = input.action === "create" ? plans[0] : undefined;
    try {
        if (created?.activityId) {
            const linked = await mutateActivitiesState(state => {
                const mutation = applyUpsertActivityTask(state, {
                    activityId: created.activityId!, taskId: `wake:${created.id}`, title: created.title.slice(0, 120),
                    status: "queued", nextStep: "等待计划唤醒",
                    source: { kind: "schedule", id: created.id, agentId: created.agentId },
                });
                return { ...mutation, result: mutation.task };
            }, ctx);
            if (!linked.result) throw new Error("关联活动不存在");
        }
        if (input.action !== "list") await reconcileFamiliarWakes(ctx);
    } catch (err) {
        // Failed linkage or registration must not leave a silently armed plan for the next boot.
        if (input.action === "create" || input.action === "resume") {
            const attempted = plans[0];
            const latest = attempted && readFamiliarWakePlans(ctx).find(plan => plan.id === attempted.id);
            if (latest?.status === "active" && latest.scheduleId === attempted?.scheduleId) {
                applyFamiliarWakeAction({ action: "pause", id: latest.id }, ctx);
            }
        }
        throw err;
    }
    return readFamiliarWakePlans(ctx);
}

const lastObservationTime = new WeakMap<ExtensionContext, number>();
const observationWatermarks = new WeakMap<ExtensionContext, Map<string, number>>();
function observationKey(activityId: string, taskId: string, source: { kind: string; id: string; agentId?: string; parentSessionId?: string }): string {
    return JSON.stringify([activityId, taskId, source.kind, source.id, source.agentId, source.parentSessionId]);
}
/** Only called from unlocked routes, or with local schedules only after durable wake state changes. */
export async function refreshActivityTaskObservations(ctx: ExtensionContext, schedulesOnly = false, sessionId?: string, subagentSnapshot?: unknown): Promise<void> {
    const plans = new Map(readFamiliarWakePlans(ctx).map(plan => [plan.id, plan]));
    const snapshot = readActivitiesStateSync(ctx);
    const linked = snapshot.activities.flatMap(activity => (activity.tasks ?? []).flatMap(task => task.source ? [{ activityId: activity.id, task }] : []));
    // Stamp before any SDK await so stale responses cannot replace a newer observation,
    // including multiple genuine transitions within one millisecond or after a restart.
    const started = linked.reduce((time, { task }) => Math.max(time, (task.hostObserved?.observedAt ?? 0) + 1),
        Math.max(Date.now(), (lastObservationTime.get(ctx) ?? 0) + 1));
    lastObservationTime.set(ctx, started);
    let watermarks = observationWatermarks.get(ctx);
    if (!watermarks) { watermarks = new Map<string, number>(); observationWatermarks.set(ctx, watermarks); }
    const linkedKeys = new Set(linked.map(({ activityId, task }) => observationKey(activityId, task.id, task.source!)));
    for (const key of watermarks.keys()) if (!linkedKeys.has(key)) watermarks.delete(key);
    const changes: Array<{ activityId: string; taskId: string; source: NonNullable<(typeof linked)[number]["task"]["source"]>; state: string; observedAt: number }> = [];
    for (const { activityId, task } of linked) {
        const source = task.source!;
        if (sessionId && (source.kind === "schedule" || (source.kind === "session" ? source.id : source.parentSessionId) !== sessionId)) continue;
        let state: string | undefined;
        if (source.kind === "schedule") {
            const plan = plans.get(source.id);
            if (plan) state = [plan.status, plan.lastRun?.status].filter(Boolean).join(":");
        } else if (subagentSnapshot !== undefined) {
            if (source.kind !== "subagent" || !subagentSnapshot || typeof subagentSnapshot !== "object") continue;
            const agents = (subagentSnapshot as { agents?: unknown[] }).agents;
            if (!Array.isArray(agents)) continue;
            const item = agents.find((a): a is { conversationId: string; status: string } => Boolean(a && typeof a === "object" && (a as { conversationId?: string }).conversationId === source.id && typeof (a as { status?: string }).status === "string"));
            if (item && ["working", "idle", "completed", "error", "aborted"].includes(item.status)) state = item.status;
        } else if (!schedulesOnly) state = await readActivityTaskHostState(ctx, source);
        if (state) {
            const key = observationKey(activityId, task.id, source);
            if ((watermarks.get(key) ?? 0) > started) continue;
            // Even an unchanged verified state rules out in-flight older observations.
            watermarks.set(key, started);
            changes.push({ activityId, taskId: task.id, source, state, observedAt: started });
        }
    }
    if (!changes.length) return;
    const { result: recorded } = await mutateActivitiesState(state => {
        let nextState = state;
        const accepted: typeof changes = [];
        for (const change of changes) {
            if ((watermarks.get(observationKey(change.activityId, change.taskId, change.source)) ?? 0) > change.observedAt) continue;
            const previous = nextState.activities.find(a => a.id === change.activityId)?.tasks?.find(t => t.id === change.taskId);
            if (previous?.hostObserved?.state === change.state) continue;
            const mutation = applyObserveActivityTask(nextState, change);
            nextState = mutation.nextState;
            if (mutation.changed) accepted.push(change);
        }
        return { nextState, changed: nextState !== state, result: accepted };
    }, ctx);
    for (const change of recorded) {
        const source = change.source;
        try {
            recordFamiliarHostEvent(ctx, {
                sourceId: [source.kind, source.agentId, source.parentSessionId, source.id].join(":"),
                key: JSON.stringify([change.activityId, change.taskId, change.state, change.observedAt]),
                kind: source.kind === "schedule" ? "wake_state" : source.kind === "subagent" ? "subagent_state" : "session_state",
                summary: change.taskId + ": " + change.state,
                activityId: change.activityId,
                observedAt: change.observedAt,
            });
        } catch (err) { ctx.log.warn(`[familiar] activity event recording failed: ${String(err)}`); }
    }
}
