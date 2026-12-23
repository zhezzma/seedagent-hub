import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionContext } from "@seedagent/sdk";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { familiarProfilePath, readFamiliarConfig, sanitizeCustomAvatar, writeFamiliarConfig } from "@/extensions/familiar/config.js";
import { activitiesFilePath, applyAppendStep, applyCreateActivity, mutateActivitiesState } from "@/extensions/familiar/activity-store.js";
import { filesLedgerPath, publishFamiliarFile, readFileLedgerSync } from "@/extensions/familiar/file-store.js";
import { mergeFamiliarState } from "@/extensions/familiar/ui-src/state-merge.js";
import { applyUpsertActivityTask } from "@/extensions/familiar/activity-tasks.js";
import { refreshActivityTaskObservations } from "@/extensions/familiar/activity-integration.js";
import { readActivitiesStateSync } from "@/extensions/familiar/activity-store.js";
import { FAMILIAR_MAX_ACTIVITIES, FAMILIAR_MAX_STEPS_PER_ACTIVITY, type FamiliarStatePayload } from "@/extensions/familiar/types.js";

describe("familiar persistent assets and stale snapshots", () => {
    let dir: string;
    let ctx: ExtensionContext;
    beforeEach(() => {
        dir = mkdtempSync(join(tmpdir(), "familiar-integrity-"));
        ctx = { paths: { dataDir: dir }, config: { get: () => ({}) } } as unknown as ExtensionContext;
        writeFamiliarConfig({ name: "First" }, ctx);
    });
    afterEach(() => { vi.restoreAllMocks(); rmSync(dir, { recursive: true, force: true }); });

    it("never replaces corrupted profile, activity or file data with empty defaults", async () => {
        for (const path of [familiarProfilePath(ctx), activitiesFilePath(ctx), filesLedgerPath(ctx)]) writeFileSync(path, "{broken");
        expect(() => writeFamiliarConfig({ name: "Other" }, ctx)).toThrow();
        await expect(mutateActivitiesState(state => ({ nextState: applyCreateActivity(state, { title: "Create" }).nextState, result: undefined }), ctx)).rejects.toThrow();
        const artifact = join(dir, "artifact.txt");
        writeFileSync(artifact, "deliverable");
        await expect(publishFamiliarFile({ path: artifact, label: "Result", description: "Text" }, ctx)).rejects.toThrow();
        for (const path of [familiarProfilePath(ctx), activitiesFilePath(ctx), filesLedgerPath(ctx)]) expect(readFileSync(path, "utf8")).toBe("{broken");
    });

    it("strictly increases profile version even with frozen or backward time", () => {
        const first = readFamiliarConfig(ctx);
        vi.spyOn(Date, "now").mockReturnValue(first.updatedAt);
        const second = writeFamiliarConfig({ name: "Second" }, ctx);
        const third = writeFamiliarConfig({ name: "Third" }, ctx);
        expect(second.updatedAt).toBe(first.updatedAt + 1);
        expect(third.updatedAt).toBe(second.updatedAt + 1);
    });

    it("does not treat arbitrary bytes or names as user avatar images", () => {
        expect(sanitizeCustomAvatar("data:image/png;base64,YWJj")).toBeUndefined();
        expect(sanitizeCustomAvatar("data:image/html;base64,PGgxPlg8L2gxPg==")).toBeUndefined();
        expect(sanitizeCustomAvatar("data:image/png,not-base64")).toBeUndefined();
        const profile = JSON.parse(readFileSync(familiarProfilePath(ctx), "utf8"));
        writeFileSync(familiarProfilePath(ctx), JSON.stringify({ ...profile, avatarId: "custom", customAvatarFile: "profile.json", customAvatarMime: "image/png" }));
        expect(readFamiliarConfig(ctx).customAvatar).toBeUndefined();
    });

    it("never silently drops newly-created or unfinished activities at the storage limit", () => {
        let state = { activities: [], nextSeq: 1, rev: 0 } as ReturnType<typeof applyCreateActivity>["nextState"];
        for(let i = 0; i < FAMILIAR_MAX_ACTIVITIES; i++) state = applyCreateActivity(state, { title: "Work " + i }, 1).nextState;
        expect(state.activities).toHaveLength(FAMILIAR_MAX_ACTIVITIES);
        expect(() => applyCreateActivity(state, { title: "Overflow" }, 1)).toThrow(/unfinished/);
        expect(state.activities.some(a => a.id === "act_1" && a.title === "Work 0")).toBe(true);
    });

    it("uses unique step IDs even with same millisecond and full timeline", () => {
        const initial = applyCreateActivity({ activities: [], nextSeq: 1, rev: 0 }, { title: "Work" }, 1);
        let state = initial.nextState;
        for(let i = 0; i < FAMILIAR_MAX_STEPS_PER_ACTIVITY + 5; i++) state = applyAppendStep(state, { id: initial.activity.id, stepTitle: "Progress " + i }, 1).nextState;
        const ids = state.activities[0]!.steps.map(s => s.id);
        expect(ids).toHaveLength(FAMILIAR_MAX_STEPS_PER_ACTIVITY);
        expect(new Set(ids).size).toBe(ids.length);
    });

    it("publishes the same Windows file identity once", async () => {
        const artifact = join(dir, "Artifact.txt");
        writeFileSync(artifact, "deliverable");
        await publishFamiliarFile({ path: artifact, label: "Result", description: "Text" }, ctx);
        const alias = process.platform === "win32" ? artifact.toLowerCase() : artifact;
        await publishFamiliarFile({ path: alias, label: "Updated", description: "Text" }, ctx);
        expect(readFileLedgerSync(ctx)).toHaveLength(1);
        expect(readFileLedgerSync(ctx)[0]?.label).toBe("Updated");
    });

    it("merges out-of-order config and activity revisions independently", () => {
        const base = {
            initialized: true, config: { name: "New", boundAgentId: "b", updatedAt: 15, sessionId: "b-2" },
            sessionExists: true, boundAgentMissing: false, agents: [], activities: [{ id: "5" }], counts: {},
            rev: 6, rebound: true,
        } as unknown as FamiliarStatePayload;
        const late = {
            ...base, config: { ...base.config, name: "Old", boundAgentId: "a", updatedAt: 14, sessionId: "a-1" },
            activities: [{ id: "6" }], rev: 7, sessionExists: false,
        } as unknown as FamiliarStatePayload;
        const merged = mergeFamiliarState(base, late);
        expect(merged.config).toBe(base.config);
        expect(merged.activities).toBe(late.activities);
        expect(merged.sessionExists).toBe(true);
        expect(merged.rebound).toBeUndefined();
        const freshConfig = { ...base, config: { ...base.config, name: "Newest", updatedAt: 16 }, rev: 5 };
        const newer = mergeFamiliarState(merged, freshConfig);
        expect(newer.config.name).toBe("Newest");
        expect(newer.activities).toBe(late.activities);
        expect(newer.rev).toBe(7);
    });
    it("accepts genuine ordered host transitions within one millisecond", async () => {
        const { result: activity } = await mutateActivitiesState(state => {
            const created = applyCreateActivity(state, { title: "Host" });
            return { nextState: created.nextState, result: created.activity };
        }, ctx);
        await mutateActivitiesState(state => {
            const task = applyUpsertActivityTask(state, { activityId: activity.id, taskId: "child", title: "Child", source: { kind: "subagent", agentId: "a", parentSessionId: "a-1", id: "2" } });
            return { ...task, result: task.task };
        }, ctx);
        vi.spyOn(Date, "now").mockReturnValue(1000);
        await refreshActivityTaskObservations(ctx, false, "a-1", { agents: [{ conversationId: "2", status: "working" }] });
        await refreshActivityTaskObservations(ctx, false, "a-1", { agents: [{ conversationId: "2", status: "completed" }] });
        expect(readActivitiesStateSync(ctx).activities[0]!.tasks?.[0]?.hostObserved).toMatchObject({ state: "completed", observedAt: 1001 });
    });

    it("an unchanged newer state prevents an older delayed query from reverting it", async () => {
        let release!: (value: { id: string; agentId: string }) => void;
        const delayed = new Promise<{ id: string; agentId: string }>(resolve => { release = resolve; });
        const info = vi.fn()
            .mockResolvedValueOnce({ id: "a-1", agentId: "a" })
            .mockReturnValueOnce(delayed)
            .mockResolvedValueOnce({ id: "a-1", agentId: "a" });
        const get = vi.fn().mockReturnValueOnce({ isBusy: false }).mockReturnValueOnce({ isBusy: false }).mockReturnValueOnce({ isBusy: true });
        Object.defineProperty(ctx, "sessions", { value: { info, get } });
        const { result: activity } = await mutateActivitiesState(state => {
            const created = applyCreateActivity(state, { title: "Host" });
            return { nextState: created.nextState, result: created.activity };
        }, ctx);
        await mutateActivitiesState(state => {
            const task = applyUpsertActivityTask(state, { activityId: activity.id, taskId: "session", title: "Session", source: { kind: "session", agentId: "a", id: "a-1" } });
            return { ...task, result: task.task };
        }, ctx);
        await refreshActivityTaskObservations(ctx);
        const revision = readActivitiesStateSync(ctx).rev;
        const older = refreshActivityTaskObservations(ctx);
        await refreshActivityTaskObservations(ctx);
        release({ id: "a-1", agentId: "a" });
        await older;
        const state = readActivitiesStateSync(ctx);
        expect(state.activities[0]!.tasks?.[0]?.hostObserved?.state).toBe("idle");
        expect(state.rev).toBe(revision);
    });

});
