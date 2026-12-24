/**
 * activity-store.ts — 陪伴精灵独立活动与垂直进度时间线存储。
 *
 * 独立落盘于 <DATA_DIR>/extension-data/familiar/activities.json（原子写 + 串行写链），
 * 完全脱离 pi-durable 会话库与宿主 Agent：换绑 Agent 或清空聊天记录时活动进度不会丢失。
 */
import { existsSync, readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import type { ExtensionContext } from "@seedagent/sdk";
import { writeFileAtomicAsync } from "../../shared/atomic-write.js";
import { getFamiliarContext } from "./ctx.js";
import {
    FAMILIAR_MAX_ACTIVITIES,
    FAMILIAR_MAX_STEPS_PER_ACTIVITY,
    type ActivityFileRef,
    type ActivityStatus,
    type ActivityStep,
    type ActivityStepKind,
    type FamiliarActivitiesState,
    type FamiliarActivity,
} from "./types.js";

const VALID_STATUSES = new Set<ActivityStatus>(["in_progress", "needs_attention", "completed", "paused"]);
const VALID_STEP_KINDS = new Set<ActivityStepKind>(["started", "progress", "blocked", "completed", "note"]);

const writeChains = new Map<string, Promise<unknown>>();

export function activitiesFilePath(ctx: ExtensionContext = getFamiliarContext()): string {
    return join(ctx.paths.dataDir, "activities.json");
}

function withActivitiesLock<T>(filePath: string, fn: () => Promise<T>): Promise<T> {
    const prev = writeChains.get(filePath) ?? Promise.resolve();
    const next = prev.catch(() => undefined).then(fn);
    const tail = next.catch(() => undefined);
    writeChains.set(filePath, tail);
    void tail.finally(() => {
        if (writeChains.get(filePath) === tail) {
            writeChains.delete(filePath);
        }
    });
    return next;
}

export function normalizeStatus(raw: unknown, fallback: ActivityStatus = "in_progress"): ActivityStatus {
    return typeof raw === "string" && VALID_STATUSES.has(raw as ActivityStatus)
        ? (raw as ActivityStatus)
        : fallback;
}

export function normalizeStepKind(raw: unknown, fallback: ActivityStepKind = "progress"): ActivityStepKind {
    return typeof raw === "string" && VALID_STEP_KINDS.has(raw as ActivityStepKind)
        ? (raw as ActivityStepKind)
        : fallback;
}

export function normalizeActivitiesState(raw: Partial<FamiliarActivitiesState> | undefined): FamiliarActivitiesState {
    if (!raw || typeof raw !== "object") {
        return { activities: [], nextSeq: 1, rev: 0 };
    }
    const activities = Array.isArray(raw.activities)
        ? raw.activities.filter((a): a is FamiliarActivity => Boolean(a && typeof a.id === "string" && typeof a.title === "string"))
        : [];
    const nextSeq = typeof raw.nextSeq === "number" && Number.isSafeInteger(raw.nextSeq) && raw.nextSeq >= 1
        ? raw.nextSeq
        : activities.length + 1;
    const rev = typeof raw.rev === "number" && Number.isSafeInteger(raw.rev) && raw.rev >= 0 ? raw.rev : 0;
    return { activities, nextSeq, rev };
}

export function readActivitiesStateSync(ctx: ExtensionContext = getFamiliarContext()): FamiliarActivitiesState {
    const filePath = activitiesFilePath(ctx);
    if (!existsSync(filePath)) {
        return { activities: [], nextSeq: 1, rev: 0 };
    }
    const parsed = JSON.parse(readFileSync(filePath, "utf-8")) as Partial<FamiliarActivitiesState>;
    if (!parsed || !Array.isArray(parsed.activities) || !parsed.activities.every(a =>
        a && typeof a.id === "string" && typeof a.title === "string" && typeof a.summary === "string" &&
        VALID_STATUSES.has(a.status) && Array.isArray(a.steps) && a.steps.every(step => step && typeof step.id === "string" && typeof step.title === "string") &&
        (a.tasks === undefined || (Array.isArray(a.tasks) && a.tasks.every(task => task && typeof task.id === "string" && typeof task.title === "string")))) ||
        !Number.isSafeInteger(parsed.nextSeq) || (parsed.nextSeq ?? 0) < 1 ||
        !Number.isSafeInteger(parsed.rev) || (parsed.rev ?? -1) < 0 ||
        new Set(parsed.activities.map(a => a.id)).size !== parsed.activities.length ||
        parsed.activities.some(a => /^act_\d+$/.test(a.id) && Number(a.id.slice(4)) >= parsed.nextSeq!)) {
        throw new Error("Invalid familiar activities storage; existing data was not overwritten");
    }
    return normalizeActivitiesState(parsed);
}

export async function mutateActivitiesState<T>(
    mutator: (current: FamiliarActivitiesState) => { nextState: FamiliarActivitiesState; result: T; changed?: boolean },
    ctx: ExtensionContext = getFamiliarContext(),
): Promise<{ state: FamiliarActivitiesState; result: T; changed: boolean }> {
    const filePath = activitiesFilePath(ctx);
    return withActivitiesLock(filePath, async () => {
        const current = readActivitiesStateSync(ctx);
        const { nextState, result, changed = true } = mutator(current);
        if (changed) {
            await writeFileAtomicAsync(filePath, JSON.stringify(nextState, null, 2), {
                windowsRetry: {},
            });
        }
        return { state: nextState, result, changed };
    });
}

function mergeFileRefs(existing: ActivityFileRef[] | undefined, incoming: string[] | undefined, now: number): ActivityFileRef[] | undefined {
    if (!incoming || incoming.length === 0) return existing;
    const map = new Map<string, ActivityFileRef>();
    for (const item of existing ?? []) {
        if (item?.path) map.set(item.path, item);
    }
    for (const raw of incoming) {
        const cleaned = typeof raw === "string" ? raw.trim() : "";
        if (!cleaned) continue;
        if (!map.has(cleaned)) {
            const parts = cleaned.replace(/\\/g, "/").split("/");
            map.set(cleaned, {
                path: cleaned,
                label: parts[parts.length - 1] || cleaned,
                addedAt: now,
            });
        }
    }
    return map.size > 0 ? [...map.values()] : undefined;
}

function mergeSubagentIds(existing: string[] | undefined, incoming: string[] | undefined): string[] | undefined {
    if (!incoming || incoming.length === 0) return existing;
    const set = new Set<string>(existing ?? []);
    for (const raw of incoming) {
        const cleaned = typeof raw === "string" ? raw.trim() : "";
        if (cleaned) set.add(cleaned);
    }
    return set.size > 0 ? [...set] : undefined;
}

function pruneActivities(list: FamiliarActivity[]): FamiliarActivity[] {
    if (list.length <= FAMILIAR_MAX_ACTIVITIES) return list;
    const active = list.filter((a) => a.status !== "completed");
    const done = list
        .filter((a) => a.status === "completed")
        .sort((a, b) => b.updatedAt - a.updatedAt);
    const keepDoneCount = Math.max(0, FAMILIAR_MAX_ACTIVITIES - active.length);
    if (active.length > FAMILIAR_MAX_ACTIVITIES) throw new Error("Too many unfinished activities; complete or remove one first");
    return [...active, ...done.slice(0, keepDoneCount)];
}

export function sortActivities(list: readonly FamiliarActivity[]): FamiliarActivity[] {
    const rank = (s: ActivityStatus): number => {
        switch (s) {
            case "needs_attention":
                return 0;
            case "in_progress":
                return 1;
            case "paused":
                return 2;
            case "completed":
                return 3;
        }
    };
    return [...list].sort((a, b) => rank(a.status) - rank(b.status) || b.updatedAt - a.updatedAt);
}

export function countActivities(list: readonly FamiliarActivity[]): {
    inProgress: number;
    needsAttention: number;
    completed: number;
    paused: number;
} {
    let inProgress = 0;
    let needsAttention = 0;
    let completed = 0;
    let paused = 0;
    for (const item of list) {
        if (item.status === "needs_attention") needsAttention += 1;
        else if (item.status === "in_progress") inProgress += 1;
        else if (item.status === "paused") paused += 1;
        else if (item.status === "completed") completed += 1;
    }
    return { inProgress, needsAttention, completed, paused };
}

export interface CreateActivityInput {
    title: string;
    summary?: string;
    status?: ActivityStatus;
    attentionReason?: string;
    files?: string[];
    subagentIds?: string[];
    initialStepTitle?: string;
    initialStepDetail?: string;
}

export function applyCreateActivity(
    state: FamiliarActivitiesState,
    input: CreateActivityInput,
    now = Date.now(),
): { nextState: FamiliarActivitiesState; activity: FamiliarActivity } {
    const base = normalizeActivitiesState(state);
    const title = input.title.trim().slice(0, 120);
    if (!title) throw new Error("Activity title required");
    if (base.activities.filter(a => a.status !== "completed").length >= FAMILIAR_MAX_ACTIVITIES) {
        throw new Error("Too many unfinished activities; complete or remove one first");
    }
    const status = normalizeStatus(input.status, "in_progress");
    const id = `act_${base.nextSeq}`;
    const firstStep: ActivityStep = {
        id: `step_${randomUUID()}`,
        title: (input.initialStepTitle?.trim() || "任务已发起").slice(0, 120),
        ...(input.initialStepDetail?.trim() ? { detail: input.initialStepDetail.trim().slice(0, 1000) } : {}),
        kind: status === "needs_attention" ? "blocked" : status === "completed" ? "completed" : "started",
        ts: now,
    };
    const activity: FamiliarActivity = {
        id,
        title,
        status,
        summary: (input.summary?.trim() || "").slice(0, 500),
        ...(input.attentionReason?.trim() ? { attentionReason: input.attentionReason.trim().slice(0, 300) } : {}),
        ...(input.files?.length ? { files: mergeFileRefs(undefined, input.files, now) } : {}),
        ...(input.subagentIds?.length ? { subagentIds: mergeSubagentIds(undefined, input.subagentIds) } : {}),
        steps: [firstStep],
        createdAt: now,
        updatedAt: now,
        ...(status === "completed" ? { completedAt: now } : {}),
    };
    const nextActivities = pruneActivities([activity, ...base.activities]);
    return {
        nextState: {
            activities: nextActivities,
            nextSeq: base.nextSeq + 1,
            rev: base.rev + 1,
        },
        activity,
    };
}

export interface UpdateActivityInput {
    id: string;
    title?: string;
    status?: ActivityStatus;
    summary?: string;
    attentionReason?: string | null;
    files?: string[];
    subagentIds?: string[];
}

export function applyUpdateActivity(
    state: FamiliarActivitiesState,
    input: UpdateActivityInput,
    now = Date.now(),
): { nextState: FamiliarActivitiesState; activity?: FamiliarActivity } {
    const base = normalizeActivitiesState(state);
    const idx = base.activities.findIndex((a) => a.id === input.id);
    if (idx < 0) return { nextState: base };

    const prev = base.activities[idx]!;
    const nextStatus = input.status !== undefined ? normalizeStatus(input.status, prev.status) : prev.status;
    const nextAttentionReason =
        input.attentionReason === null
            ? undefined
            : typeof input.attentionReason === "string"
                ? (input.attentionReason.trim().slice(0, 300) || undefined)
                : nextStatus !== "needs_attention"
                    ? undefined
                    : prev.attentionReason;

    const updated: FamiliarActivity = {
        ...prev,
        ...(typeof input.title === "string" && input.title.trim() ? { title: input.title.trim().slice(0, 120) } : {}),
        status: nextStatus,
        ...(typeof input.summary === "string" ? { summary: input.summary.trim().slice(0, 500) } : {}),
        attentionReason: nextAttentionReason,
        files: mergeFileRefs(prev.files, input.files, now),
        subagentIds: mergeSubagentIds(prev.subagentIds, input.subagentIds),
        updatedAt: now,
        completedAt: nextStatus === "completed" ? (prev.completedAt ?? now) : undefined,
    };
    if (!updated.attentionReason) delete updated.attentionReason;
    if (!updated.files) delete updated.files;
    if (!updated.subagentIds) delete updated.subagentIds;
    if (!updated.completedAt) delete updated.completedAt;

    const nextActivities = base.activities.slice();
    nextActivities[idx] = updated;
    return {
        nextState: {
            activities: nextActivities,
            nextSeq: base.nextSeq,
            rev: base.rev + 1,
        },
        activity: updated,
    };
}

export interface AppendStepInput {
    id: string;
    stepTitle: string;
    stepDetail?: string;
    stepKind?: ActivityStepKind;
    status?: ActivityStatus;
    summary?: string;
    attentionReason?: string | null;
    files?: string[];
    subagentIds?: string[];
}

export function applyAppendStep(
    state: FamiliarActivitiesState,
    input: AppendStepInput,
    now = Date.now(),
): { nextState: FamiliarActivitiesState; activity?: FamiliarActivity } {
    const base = normalizeActivitiesState(state);
    const idx = base.activities.findIndex((a) => a.id === input.id);
    if (idx < 0) return { nextState: base };

    const prev = base.activities[idx]!;
    const kind = normalizeStepKind(
        input.stepKind,
        input.status === "completed" ? "completed" : input.status === "needs_attention" ? "blocked" : "progress",
    );
    const step: ActivityStep = {
        id: `step_${randomUUID()}`,
        title: input.stepTitle.trim().slice(0, 120),
        ...(input.stepDetail?.trim() ? { detail: input.stepDetail.trim().slice(0, 1000) } : {}),
        kind,
        ts: now,
    };
    const nextSteps = [...prev.steps, step].slice(-FAMILIAR_MAX_STEPS_PER_ACTIVITY);

    const nextStatus = input.status !== undefined ? normalizeStatus(input.status, prev.status) : prev.status;
    const nextAttentionReason =
        input.attentionReason === null
            ? undefined
            : typeof input.attentionReason === "string"
                ? (input.attentionReason.trim().slice(0, 300) || undefined)
                : nextStatus !== "needs_attention"
                    ? undefined
                    : prev.attentionReason;

    const updated: FamiliarActivity = {
        ...prev,
        status: nextStatus,
        summary: typeof input.summary === "string" && input.summary.trim()
            ? input.summary.trim().slice(0, 500)
            : (input.stepDetail?.trim() ? input.stepDetail.trim().slice(0, 500) : prev.summary || step.title),
        attentionReason: nextAttentionReason,
        files: mergeFileRefs(prev.files, input.files, now),
        subagentIds: mergeSubagentIds(prev.subagentIds, input.subagentIds),
        steps: nextSteps,
        updatedAt: now,
        completedAt: nextStatus === "completed" ? (prev.completedAt ?? now) : undefined,
    };
    if (!updated.attentionReason) delete updated.attentionReason;
    if (!updated.files) delete updated.files;
    if (!updated.subagentIds) delete updated.subagentIds;
    if (!updated.completedAt) delete updated.completedAt;

    const nextActivities = base.activities.slice();
    nextActivities[idx] = updated;
    return {
        nextState: {
            activities: nextActivities,
            nextSeq: base.nextSeq,
            rev: base.rev + 1,
        },
        activity: updated,
    };
}

export function applyDeleteActivity(
    state: FamiliarActivitiesState,
    id: string,
): { nextState: FamiliarActivitiesState; deleted: boolean } {
    const base = normalizeActivitiesState(state);
    const nextActivities = base.activities.filter((a) => a.id !== id);
    if (nextActivities.length === base.activities.length) {
        return { nextState: base, deleted: false };
    }
    return {
        nextState: {
            activities: nextActivities,
            nextSeq: base.nextSeq,
            rev: base.rev + 1,
        },
        deleted: true,
    };
}
