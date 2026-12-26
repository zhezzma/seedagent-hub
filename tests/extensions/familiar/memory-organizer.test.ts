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
                { kind: "decision", topic: "森林", key: "砖块", content: "砖块采用0.12比例", episodeId: input.episodes.at(-1).id, evidence: "砖块采用0.12比例", existingId: old.id },
                { kind: "decision", topic: "林区", key: "平台比", content: "旧结果", episodeId: input.episodes[0].id, evidence: "砖块采用0.12比例", existingId: old.id },
            ]) };
        });
        await episodes(ctx, 0, 4);
        await vi.waitFor(() => expect(listFamiliarMemoryRecords(ctx)).toEqual([expect.objectContaining({ id: old.id, key: "砖块", content: "砖块采用0.12比例" })]));
    });

    it("commits two independent facts of the same topic from one batch, while retaining external change guards", async () => {
        const { ctx, directCall } = harness();
        directCall.mockImplementationOnce(async (_resolved, options) => {
            const episode = JSON.parse(String(options.prompt)).episodes.at(-1);
            return { text: JSON.stringify([
                { kind: "fact", topic: "森林", key: "地面比例", content: "砖块采用0.12比例", episodeId: episode.id, evidence: "砖块采用0.12比例" },
                { kind: "fact", topic: "森林", key: "灯光", content: "入口灯使用暖色", episodeId: episode.id, evidence: "砖块采用0.12比例" },
            ]) };
        });
        await episodes(ctx, 0, 4);
        await vi.waitFor(() => expect(listFamiliarMemoryRecords(ctx).map(r => r.key).sort()).toEqual(["地面比例", "灯光"].sort()));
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

    it("uses configured memoryModel when available, falls back to session model with warn when unavailable, and defaults to session model", async () => {
        // 1. 固定模型可用 → directCall 使用固定模型而非会话模型
        const h1 = harness();
        const fixedResolved = { id: "fixed-resolved" };
        const sessionResolved = { id: "session-resolved" };
        h1.resolveModel.mockImplementation(async (req: unknown) => {
            const r = req as { provider?: string; model?: string };
            if (r.provider === "fixed" && r.model === "mem-mini") return fixedResolved;
            if (r.provider === "demo" && r.model === "chosen") return sessionResolved;
            return undefined;
        });
        writeFamiliarConfig({ memoryModel: { provider: "fixed", modelId: "mem-mini" } }, h1.ctx);
        await episodes(h1.ctx, 0, 4);
        await vi.waitFor(() => expect(h1.directCall).toHaveBeenCalledTimes(1));
        expect(h1.resolveModel).toHaveBeenCalledWith({ provider: "fixed", model: "mem-mini" });
        expect(h1.directCall.mock.calls[0]![0]).toBe(fixedResolved);

        // 2. 固定模型解析失败 → 记 warn 日志并回退到会话模型
        const h2 = harness();
        h2.resolveModel.mockImplementation(async (req: unknown) => {
            const r = req as { provider?: string; model?: string };
            if (r.provider === "gone" && r.model === "old-model") return undefined;
            if (r.provider === "demo" && r.model === "chosen") return sessionResolved;
            return undefined;
        });
        writeFamiliarConfig({ memoryModel: { provider: "gone", modelId: "old-model" } }, h2.ctx);
        await episodes(h2.ctx, 0, 4);
        await vi.waitFor(() => expect(h2.directCall).toHaveBeenCalledTimes(1));
        expect(h2.resolveModel).toHaveBeenNthCalledWith(1, { provider: "gone", model: "old-model" });
        expect(h2.resolveModel).toHaveBeenNthCalledWith(2, { provider: "demo", model: "chosen" });
        expect(h2.directCall.mock.calls[0]![0]).toBe(sessionResolved);
        expect(h2.ctx.log.warn).toHaveBeenCalledWith(expect.stringContaining("gone/old-model"));

        // 3. 未配置 memoryModel（默认）→ 直接跟随会话模型
        const h3 = harness();
        h3.resolveModel.mockImplementation(async (req: unknown) => {
            const r = req as { provider?: string; model?: string };
            if (r.provider === "demo" && r.model === "chosen") return sessionResolved;
            return undefined;
        });
        await episodes(h3.ctx, 0, 4);
        await vi.waitFor(() => expect(h3.directCall).toHaveBeenCalledTimes(1));
        expect(h3.resolveModel).toHaveBeenCalledTimes(1);
        expect(h3.resolveModel).toHaveBeenCalledWith({ provider: "demo", model: "chosen" });
        expect(h3.directCall.mock.calls[0]![0]).toBe(sessionResolved);
    });
});