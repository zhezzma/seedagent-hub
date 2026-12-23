import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ExtensionContext } from "@seedagent/sdk";
import { writeFamiliarConfig } from "@/extensions/familiar/config.js";
import { deleteFamiliarMemoryRecord, listFamiliarMemoryRecords, recordFamiliarEpisode, upsertFamiliarMemoryRecord } from "@/extensions/familiar/memory-store.js";
import { scheduleFamiliarMemoryOrganization, stopFamiliarMemoryOrganization } from "@/extensions/familiar/memory-organizer.js";

const roots: string[] = [];
const contexts: ExtensionContext[] = [];
const model = { provider: "demo", modelId: "chosen" };
function harness() {
    const root = mkdtempSync(join(tmpdir(), "familiar-organizer-"));
    roots.push(root);
    const directCall = vi.fn(async (_resolved: unknown, options: Record<string, unknown>): Promise<unknown> => {
        const input = JSON.parse(String(options.prompt));
        const episode = input.episodes.at(-1);
        return { text: JSON.stringify([
            { kind: "decision", topic: "森林", key: "地形", content: "砖块采用0.12比例", episodeId: episode.id, evidence: "砖块采用0.12比例" },
            { kind: "fact", topic: "假记录", key: "hallucination", content: "没有证据", episodeId: episode.id, evidence: "虚构用户内容" },
            { kind: "fact", topic: "secret", key: "auth", content: "api_key: a123456789", episodeId: episode.id, evidence: "砖块采用0.12比例" },
        ]) };
    });
    const resolveModel = vi.fn(async (_model: unknown) => ({ demo: true }));
    const ctx = {
        paths: { dataDir: join(root, "familiar") },
        config: { get: () => ({}) },
        log: { warn: vi.fn() },
        models: { directCall, resolveModel },
    } as unknown as ExtensionContext;
    contexts.push(ctx);
    writeFamiliarConfig({ sessionId: "s", boundAgentId: "a" }, ctx);
    return { ctx, directCall, resolveModel };
}
async function episodes(ctx: ExtensionContext, start: number, count: number) {
    for (let n = start; n < start + count; n++) {
        const ep = await recordFamiliarEpisode({ agentId: "a", sessionId: "s", user: `第${n}轮：砖块采用0.12比例`, assistant: "明白。" }, ctx);
        scheduleFamiliarMemoryOrganization(ctx, ep!, model);
    }
}
afterEach(() => {
    for (const ctx of contexts.splice(0)) stopFamiliarMemoryOrganization(ctx);
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
describe("background familiar memory organization", () => {
    it("batches fresh clean episodes, resolves only the chosen model, rejects unsupported evidence and secrets", async () => {
        const { ctx, directCall, resolveModel } = harness();
        await recordFamiliarEpisode({ agentId: "a", sessionId: "s", user: "old unprocessed history", assistant: "old" }, ctx);
        await episodes(ctx, 0, 3);
        expect(directCall).not.toHaveBeenCalled();
        await episodes(ctx, 3, 1);
        await vi.waitFor(() => expect(listFamiliarMemoryRecords(ctx)).toHaveLength(1));
        expect(resolveModel).toHaveBeenCalledWith({ provider: "demo", model: "chosen" });
        expect(directCall).toHaveBeenCalledTimes(1);
        expect(String(directCall.mock.calls[0]![1].prompt)).not.toContain("old unprocessed history");
        expect(listFamiliarMemoryRecords(ctx)[0]).toMatchObject({ content: "砖块采用0.12比例", source: { kind: "session", episodeId: expect.any(String) } });
    });
    it("reuses a related record by ID and keeps only the latest evidence across opposite decisions", async () => {
        const { ctx, directCall } = harness();
        const old = await upsertFamiliarMemoryRecord({ kind: "decision", topic: "森林", key: "砖块", content: "采用旧砖比例" }, ctx);
        directCall.mockImplementationOnce(async (_resolved, options) => {
            const input = JSON.parse(String(options.prompt));
            expect(input.existingRecords[0]).toMatchObject({ id: old.id });
            return { text: JSON.stringify([
                { kind: "decision", topic: "树林", key: "地表大小", content: "砖块采用0.12比例", episodeId: input.episodes.at(-1).id, evidence: "砖块采用0.12比例", existingId: old.id },
                { kind: "decision", topic: "林区", key: "平台比", content: "旧结果", episodeId: input.episodes[0].id, evidence: "砖块采用0.12比例", existingId: old.id },
            ]) };
        });
        await episodes(ctx, 0, 4);
        await vi.waitFor(() => expect(listFamiliarMemoryRecords(ctx)).toEqual([expect.objectContaining({ id: old.id, key: "砖块", content: "砖块采用0.12比例" })]));
    });

    it("does not recreate a memory deleted during pending organization, even under another alias", async () => {
        const { ctx, directCall } = harness();
        const old = await upsertFamiliarMemoryRecord({ kind: "decision", topic: "森林", key: "地形", content: "旧砖块比例" }, ctx);
        let finish!: () => void;
        directCall.mockImplementationOnce(async (_resolved, options) => new Promise(resolve => {
            const ep = JSON.parse(String(options.prompt)).episodes.at(-1);
            finish = () => resolve({ text: JSON.stringify([
                { kind: "decision", topic: "树林", key: "地面尺寸", content: "旧比例", episodeId: ep.id, evidence: "砖块采用0.12比例", existingId: old.id },
                { kind: "decision", topic: "别名", key: "地表尺寸", content: "旧比例", episodeId: ep.id, evidence: "砖块采用0.12比例" },
            ]) });
        }));
        await episodes(ctx, 0, 4);
        await vi.waitFor(() => expect(finish).toBeDefined());
        await deleteFamiliarMemoryRecord(old.id, ctx);
        finish();
        await new Promise(r => setTimeout(r, 30));
        expect(listFamiliarMemoryRecords(ctx)).toHaveLength(0);
    });
    it("cannot overwrite a manual update made while a batch is pending", async () => {
        const { ctx, directCall } = harness();
        let finish!: (value: unknown) => void;
        directCall.mockImplementationOnce(async (_resolved, options) => new Promise(resolve => {
            const ep = JSON.parse(String(options.prompt)).episodes.at(-1);
            finish = () => resolve({ text: JSON.stringify([{ kind: "decision", topic: "森林", key: "地形", content: "旧比例", episodeId: ep.id, evidence: "砖块采用0.12比例" }]) });
        }));
        await episodes(ctx, 0, 4);
        await vi.waitFor(() => expect(finish).toBeDefined());
        await upsertFamiliarMemoryRecord({ kind: "decision", topic: "森林", key: "地形", content: "用户更新为新比例" }, ctx);
        finish(undefined);
        await new Promise(r => setTimeout(r, 30));
        expect(listFamiliarMemoryRecords(ctx)[0]?.content).toBe("用户更新为新比例");
    });
    it.each(["disabled", "rebound", "stopped"] as const)("does not write a late batch after %s", async (mode) => {
        const { ctx, directCall } = harness();
        let finish!: () => void;
        directCall.mockImplementationOnce(async (_resolved, options) => new Promise(resolve => {
            const ep = JSON.parse(String(options.prompt)).episodes.at(-1);
            finish = () => resolve({ text: JSON.stringify([{ kind: "decision", topic: "森林", key: "地形", content: "旧比例", episodeId: ep.id, evidence: "砖块采用0.12比例" }]) });
        }));
        await episodes(ctx, 0, 4);
        await vi.waitFor(() => expect(finish).toBeDefined());
        if (mode === "disabled") writeFamiliarConfig({ memorySyncEnabled: false }, ctx);
        else if (mode === "rebound") writeFamiliarConfig({ sessionId: "new" }, ctx);
        else stopFamiliarMemoryOrganization(ctx);
        finish();
        await new Promise(r => setTimeout(r, 30));
        expect(listFamiliarMemoryRecords(ctx)).toHaveLength(0);
    });
});


describe("organization backlog", () => {
    it("starts a queued full batch as soon as the previous call settles", async () => {
        const { ctx, directCall } = harness();
        let finish!: () => void;
        directCall.mockImplementationOnce(async () => new Promise(resolve => { finish = () => resolve({ text: "[]" }); }));
        await episodes(ctx, 0, 4);
        await vi.waitFor(() => expect(finish).toBeDefined());
        await episodes(ctx, 4, 4);
        expect(directCall).toHaveBeenCalledTimes(1);
        finish();
        await vi.waitFor(() => expect(directCall).toHaveBeenCalledTimes(2));
        await vi.waitFor(() => expect(listFamiliarMemoryRecords(ctx)).toHaveLength(1));
    });
});