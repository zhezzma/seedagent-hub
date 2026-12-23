import { decodeSessionId, type ExtensionContext } from "@seedagent/sdk";
import type {
    ActivityTaskSource,
    ActivityTaskStatus,
    FamiliarActivitiesState,
    FamiliarActivityTask,
} from "./types.js";

const STATUSES = new Set<ActivityTaskStatus>(["queued", "in_progress", "needs_attention", "completed", "failed", "paused"]);
const SOURCE_KINDS = new Set<ActivityTaskSource["kind"]>(["session", "subagent", "schedule"]);

export interface UpsertActivityTaskInput {
    activityId: string;
    /** A stable, caller-selected ID makes retries idempotent. */
    taskId: string;
    title?: string;
    status?: ActivityTaskStatus;
    checkpoint?: string | null;
    nextStep?: string | null;
    /** null explicitly removes the association. Omission preserves it. */
    source?: ActivityTaskSource | null;
}

export interface ActivityTaskMutation {
    nextState: FamiliarActivitiesState;
    task?: FamiliarActivityTask;
    changed: boolean;
}

function requiredText(value: unknown, label: string, max: number): string {
    if (typeof value !== "string" || !value.trim() || value.trim().length > max) {
        throw new Error(`Invalid ${label}`);
    }
    return value.trim();
}

function optionalText(value: unknown, label: string, max: number): string | undefined {
    if (value === null || value === undefined || value === "") return undefined;
    return requiredText(value, label, max);
}

function normalizeSource(source: ActivityTaskSource): ActivityTaskSource {
    if (!source || !SOURCE_KINDS.has(source.kind)) throw new Error("Invalid task source kind");
    const id = requiredText(source.id, "task source ID", 256);
    const agentId = optionalText(source.agentId, "agent ID", 256);
    const parentSessionId = optionalText(source.parentSessionId, "parent session ID", 256);
    return { kind: source.kind, id, ...(agentId ? { agentId } : {}), ...(parentSessionId ? { parentSessionId } : {}) };
}

function sameSource(a?: ActivityTaskSource, b?: ActivityTaskSource): boolean {
    return a?.kind === b?.kind && a?.id === b?.id && a?.agentId === b?.agentId &&
        a?.parentSessionId === b?.parentSessionId;
}

function updateTasks(
    state: FamiliarActivitiesState,
    activityIndex: number,
    tasks: FamiliarActivityTask[],
    now: number,
    task?: FamiliarActivityTask,
): ActivityTaskMutation {
    const activities = state.activities.slice();
    activities[activityIndex] = { ...activities[activityIndex]!, tasks, updatedAt: now };
    return { nextState: { ...state, activities, rev: state.rev + 1 }, changed: true, task };
}

/** Creates or patches a task without replacing an activity's files, steps, or other tasks. */
export function applyUpsertActivityTask(
    state: FamiliarActivitiesState,
    input: UpsertActivityTaskInput,
    now = Date.now(),
): ActivityTaskMutation {
    const activityIndex = state.activities.findIndex(a => a.id === input.activityId);
    if (activityIndex < 0) return { nextState: state, changed: false };
    const id = requiredText(input.taskId, "task ID", 128);
    const tasks = state.activities[activityIndex]!.tasks ?? [];
    const index = tasks.findIndex(t => t.id === id);
    const prev = tasks[index];
    const title = input.title !== undefined ? requiredText(input.title, "task title", 120) : prev?.title;
    if (!title) throw new Error("Task title required");
    const status = input.status ?? prev?.status ?? "queued";
    if (!STATUSES.has(status)) throw new Error("Invalid task status");
    const checkpoint = input.checkpoint === undefined ? prev?.checkpoint : optionalText(input.checkpoint, "checkpoint", 1000);
    const nextStep = input.nextStep === undefined ? prev?.nextStep : optionalText(input.nextStep, "next step", 1000);
    const source = input.source === undefined ? prev?.source : input.source === null ? undefined : normalizeSource(input.source);
    const sourceUnchanged = sameSource(prev?.source, source);
    if (prev && prev.title === title && prev.status === status && prev.checkpoint === checkpoint &&
        prev.nextStep === nextStep && sourceUnchanged) {
        return { nextState: state, task: prev, changed: false };
    }
    const task: FamiliarActivityTask = {
        id, title, status,
        ...(checkpoint ? { checkpoint } : {}),
        ...(nextStep ? { nextStep } : {}),
        ...(source ? { source } : {}),
        ...(sourceUnchanged && prev?.hostObserved ? { hostObserved: prev.hostObserved } : {}),
        createdAt: prev?.createdAt ?? now,
        updatedAt: now,
    };
    const next = tasks.slice();
    if (index < 0) next.push(task);
    else next[index] = task;
    return updateTasks(state, activityIndex, next, now, task);
}

export function applyDeleteActivityTask(
    state: FamiliarActivitiesState,
    activityId: string,
    taskId: string,
    now = Date.now(),
): ActivityTaskMutation {
    const activityIndex = state.activities.findIndex(a => a.id === activityId);
    if (activityIndex < 0) return { nextState: state, changed: false };
    const tasks = state.activities[activityIndex]!.tasks ?? [];
    const next = tasks.filter(t => t.id !== taskId);
    if (next.length === tasks.length) return { nextState: state, changed: false };
    return updateTasks(state, activityIndex, next, now);
}

export interface ObserveActivityTaskInput {
    activityId: string;
    taskId: string;
    source: ActivityTaskSource;
    state: string;
    observedAt?: number;
}

/**
 * Used only by a trusted host-state reader/observer, never exposed as a user/tool mutation.
 * Duplicate or out-of-order observations do not write or create progress events.
 */
export function applyObserveActivityTask(
    state: FamiliarActivitiesState,
    input: ObserveActivityTaskInput,
    now = Date.now(),
): ActivityTaskMutation {
    const activityIndex = state.activities.findIndex(a => a.id === input.activityId);
    if (activityIndex < 0) return { nextState: state, changed: false };
    const tasks = state.activities[activityIndex]!.tasks ?? [];
    const index = tasks.findIndex(t => t.id === input.taskId);
    const prev = tasks[index];
    if (!prev || !sameSource(prev.source, input.source)) return { nextState: state, changed: false };
    const observedAt = input.observedAt ?? now;
    if (!Number.isFinite(observedAt) || observedAt < 0) throw new Error("Invalid observation time");
    const observedState = requiredText(input.state, "host state", 100);
    if (prev.hostObserved && prev.hostObserved.observedAt >= observedAt) {
        return { nextState: state, task: prev, changed: false };
    }
    const task = { ...prev, hostObserved: { state: observedState, observedAt }, updatedAt: now };
    const next = tasks.slice();
    next[index] = task;
    return updateTasks(state, activityIndex, next, now, task);
}

/**
 * Read actual SDK session/event snapshots, never ask the model to guess.
 * Undefined means this source could not be verified; it is not a failure or
 * completion verdict. Native scheduler plans are handled by the wake store.
 * Only call outside an existing host session/agent lock.
 */
export async function readActivityTaskHostState(
    ctx: ExtensionContext,
    source: ActivityTaskSource,
): Promise<string | undefined> {
    try {
        if (source.kind === "session") {
            const ref = decodeSessionId(source.id);
            if (!ref || (source.agentId && source.agentId !== ref.agentId)) return undefined;
            const info = await ctx.sessions.info(source.id) as { id?: string; agentId?: string; deleted?: boolean } | undefined;
            if (!info || info.id !== source.id || info.agentId !== ref.agentId || info.deleted) return undefined;
            const active = ctx.sessions.get(source.id);
            if (active?.isBusy === true) return "working";
            if (active?.isBusy === false) return "idle";
            return "available";
        }
        if (source.kind === "subagent" && source.parentSessionId) {
            const ref = decodeSessionId(source.parentSessionId);
            if (!ref || (source.agentId && source.agentId !== ref.agentId)) return undefined;
            const events = await ctx.events.collect(ref.agentId, source.parentSessionId);
            const accepted = new Set(["working", "idle", "completed", "error", "aborted"]);
            for (const item of events) {
                if (item.event !== "ext.subagent_state" || !item.data || typeof item.data !== "object") continue;
                const { agents } = item.data as { agents?: unknown[] };
                if (!Array.isArray(agents)) continue;
                for (const agent of agents) {
                    if (!agent || typeof agent !== "object") continue;
                    const data = agent as { conversationId?: string; status?: string };
                    if (data.conversationId === source.id && typeof data.status === "string" && accepted.has(data.status)) {
                        return data.status;
                    }
                }
            }
        }
    } catch {
        // The source may be disabled, deleted or temporarily unavailable.
    }
    return undefined;
}