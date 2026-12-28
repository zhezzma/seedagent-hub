import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { ExtensionContext } from "@seedagent/sdk";
import { applyCreateActivity, applyAppendStep, mutateActivitiesState, readActivitiesStateSync } from "@/extensions/familiar/activity-store.js";
import { applyUpsertActivityTask, applyDeleteActivityTask, applyObserveActivityTask, readActivityTaskHostState } from "@/extensions/familiar/activity-tasks.js";
import type { FamiliarActivitiesState } from "@/extensions/familiar/types.js";

function initial() {
    return applyCreateActivity({ activities: [], nextSeq: 1, rev: 0 }, {
        title: "Design room", files: ["demo/index.html"], initialStepTitle: "Plan",
    }, 1);
}
const session = { kind: "session", id: "Agent-4", agentId: "Agent" } as const;
const agent = { kind: "subagent", id: "5", agentId: "Agent", parentSessionId: "Agent-4" } as const;
const schedule = { kind: "schedule", id: "schedule-1" } as const;

describe("familiar activity tasks", () => {
    it("keeps independent work state, source references, and existing progress", () => {
        const { nextState, activity } = initial();
        const activityId = activity.id;
        const first = applyUpsertActivityTask(nextState, { activityId, taskId: "main", title: "Map", source: session, status: "in_progress", checkpoint: "First room" }, 2);
        const second = applyUpsertActivityTask(first.nextState, { activityId, taskId: "art", title: "Draw", source: agent, status: "needs_attention", nextStep: "Choose palette" }, 3);
        const third = applyUpsertActivityTask(second.nextState, { activityId, taskId: "check", title: "Check tomorrow", source: schedule, status: "queued" }, 4);
        const appended = applyAppendStep(third.nextState, { id: activityId, stepTitle: "New note" }, 5);
        const saved = appended.nextState.activities[0]!;
        expect(saved.files).toEqual(activity.files);
        expect(saved.steps).toHaveLength(2);
        expect(saved.tasks?.map(t => t.status)).toEqual(["in_progress", "needs_attention", "queued"]);
        expect(saved.tasks?.map(t => t.source)).toEqual([session, agent, schedule]);
        expect(saved.tasks?.[0]?.checkpoint).toBe("First room");
        expect(saved.tasks?.[1]?.nextStep).toBe("Choose palette");
    });

    it("idempotently updates stable task IDs and rejects invalid status without mutating state", () => {
        const { nextState, activity } = initial();
        const input = { activityId: activity.id, taskId: "main", title: "Map", source: session };
        const first = applyUpsertActivityTask(nextState, input, 2);
        const duplicate = applyUpsertActivityTask(first.nextState, input, 3);
        expect(duplicate.changed).toBe(false);
        expect(duplicate.nextState).toBe(first.nextState);
        expect(() => applyUpsertActivityTask(first.nextState, { ...input, status: "invented" as never }, 4)).toThrow();
        const update = applyUpsertActivityTask(first.nextState, { activityId: activity.id, taskId: input.taskId, status: "completed", nextStep: "Review" }, 5);
        expect(update.task).toMatchObject({ id: input.taskId, title: "Map", status: "completed", source: session, createdAt: 2, updatedAt: 5 });
        expect(update.nextState.activities[0]!.tasks).toHaveLength(1);
        const removed = applyDeleteActivityTask(update.nextState, activity.id, "main", 6);
        expect(removed.nextState.activities[0]!.tasks).toEqual([]);
        expect(applyDeleteActivityTask(removed.nextState, activity.id, "main").changed).toBe(false);
    });

    it("keeps source observations separate from logical task completion and rejects stale observations", () => {
        const { nextState, activity } = initial();
        const input = { activityId: activity.id, taskId: "main" };
        const first = applyUpsertActivityTask(nextState, { ...input, title: "Map", status: "in_progress", source: session }, 2);
        const observed = applyObserveActivityTask(first.nextState, { ...input, source: session, state: "run_ended", observedAt: 10 }, 11);
        expect(observed.task).toMatchObject({ status: "in_progress", hostObserved: { state: "run_ended", observedAt: 10 } });
        expect(applyObserveActivityTask(observed.nextState, { ...input, source: session, state: "running", observedAt: 9 }).changed).toBe(false);
        expect(applyObserveActivityTask(observed.nextState, { ...input, source: session, state: "run_ended", observedAt: 10 }).changed).toBe(false);
        const rebound = applyUpsertActivityTask(observed.nextState, { ...input, source: agent }, 12);
        expect(rebound.task?.hostObserved).toBeUndefined();
        expect(applyObserveActivityTask(rebound.nextState, { ...input, source: session, state: "run_ended", observedAt: 13 }).changed).toBe(false);
    });

    it("serializes concurrent changes to real activities.json and preserves historical fields", async () => {
        const dir = mkdtempSync(join(tmpdir(), "familiar-tasks-"));
        const ctx = { paths: { dataDir: dir } } as ExtensionContext;
        try {
            const { nextState, activity } = initial();
            await mutateActivitiesState(() => ({ nextState, result: undefined }), ctx);
            await Promise.all(Array.from({ length: 10 }, (_, i) => mutateActivitiesState((s: FamiliarActivitiesState) => {
                const m = applyUpsertActivityTask(s, { activityId: activity.id, taskId: "t" + i, title: "Work" + i });
                return { ...m, result: m.task };
            }, ctx)));
            const saved = readActivitiesStateSync(ctx);
            expect(saved.activities[0]!.tasks).toHaveLength(10);
            expect(saved.activities[0]!.steps).toEqual(activity.steps);
            expect(saved.activities[0]!.files).toEqual(activity.files);
            expect(saved.rev).toBe(nextState.rev + 10);
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });
});

it("reads only verifiable session and background agent states through host SDK", async () => {
    const ctx = {
        sessions: {
            info: async (id: string) => id === "Agent-4" ? { id, agentId: "Agent" } : undefined,
            get: (id: string) => id === "Agent-4" ? { isBusy: true } : undefined,
        },
        events: {
            collect: async (agentId: string, parentSessionId: string) => agentId === "Agent" && parentSessionId === "Agent-4"
                ? [
                    { event: "ext.old_status", data: { agents: [{ conversationId: "5", status: "error" }] } },
                    { event: "message_update", data: { backgroundWork: [{ conversationId: "5", status: "error" }] } },
                    { event: "ext.another_provider", data: { backgroundWork: [{ conversationId: "5", status: "completed" }] } },
                ]
                : [],
        },
    } as unknown as ExtensionContext;
    expect(await readActivityTaskHostState(ctx, session)).toBe("working");
    expect(await readActivityTaskHostState(ctx, { ...session, id: "Agent-99" })).toBeUndefined();
    expect(await readActivityTaskHostState(ctx, { ...session, agentId: "Other" })).toBeUndefined();
    expect(await readActivityTaskHostState(ctx, agent)).toBe("completed");
    expect(await readActivityTaskHostState(ctx, { ...agent, parentSessionId: "Agent-9" })).toBeUndefined();
    expect(await readActivityTaskHostState(ctx, { ...agent, id: "99" })).toBeUndefined();
    expect(await readActivityTaskHostState(ctx, schedule)).toBeUndefined();
});