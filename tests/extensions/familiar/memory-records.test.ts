import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { encodeSessionId, type ExtensionContext } from "@seedagent/sdk";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { buildFamiliarMemoryTool } from "@/extensions/familiar/tools.js";
import { setFamiliarContext } from "@/extensions/familiar/ctx.js";
import { applyCreateActivity, mutateActivitiesState } from "@/extensions/familiar/activity-store.js";
import { readFamiliarConfig,writeFamiliarConfig } from "@/extensions/familiar/config.js";
import { readFamiliarDocument,writeFamiliarDocument } from "@/extensions/familiar/document-store.js";
import {
    buildFamiliarCuratedPromptBlock, buildFamiliarMemoryPromptBlock, deleteFamiliarMemoryRecord, familiarMemoryRecordsPath,
    getSceneDiagnostics, listFamiliarMemoryRecords, readMemoryOverview, recordFamiliarEpisode,
    searchFamiliarMemory, upsertFamiliarMemoryRecord, extractLatestFamiliarEpisode, familiarEpisodesPath, readEpisodesSync, resolveSafeScenePath, stopFamiliarMemoryStorage,
} from "@/extensions/familiar/memory-store.js";
import * as sceneStore from "@/extensions/familiar/scene-store.js";
import { createManualScene } from "@/extensions/familiar/scene-store.js";

const roots: string[] = [];
function context(): ExtensionContext {
    const root = mkdtempSync(join(tmpdir(), "familiar-records-test-"));
    roots.push(root);
    return { paths: { dataDir: join(root, "extension-data", "familiar") }, config: { get: () => ({}) }, sessions: { readAgentId: () => "main", resolveSessionScopeId: () => 1, readMeta: () => ({ origin: { familiar: { mode: "companion", agentId: "main" } } }) }, log: { warn: vi.fn() } } as unknown as ExtensionContext;
}
afterEach(() => {
    setFamiliarContext(undefined);
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("familiar structured memory", () => {
    it("overwrites the same semantic key, retains provenance, and survives rebind", async () => {
        const ctx = context();
        writeFamiliarConfig({ sessionId: "a", boundAgentId: "first" }, ctx);
        const input = { kind: "decision" as const, topic: "SeedCode", key: "Theme", content: "深色主题采用浅灰背景", sessionId: "a" };
        const old = await upsertFamiliarMemoryRecord(input, ctx);
        writeFamiliarConfig({ sessionId: "b", boundAgentId: "second" }, ctx);
        const updated = await upsertFamiliarMemoryRecord({ ...input, topic: " seedcode ", key: "theme", content: "深色主题保持原版", sessionId: "b" }, ctx);
        expect(updated.id).toBe(old.id);
        expect(updated.createdAt).toBe(old.createdAt);
        expect(updated.updatedAt).toBeGreaterThan(old.updatedAt);
        expect(updated.source).toMatchObject({ kind: "session", sessionId: "b", agentId: "second" });
        expect(listFamiliarMemoryRecords(ctx)).toEqual([updated]);
        expect(readMemoryOverview(ctx).recordCount).toBe(1);
        expect(existsSync(familiarMemoryRecordsPath(ctx))).toBe(true);
        expect(listFamiliarMemoryRecords(context())).toEqual([]);
        await expect(upsertFamiliarMemoryRecord(input, ctx)).rejects.toThrow("session");
        expect(await deleteFamiliarMemoryRecord(updated.id, ctx)).toBe(true);
        expect(listFamiliarMemoryRecords(ctx)).toEqual([]);
    });

    it("retrieves relevant Chinese and Latin records, never injects raw episodes", async () => {
        const ctx = context();
        await Promise.all([
            upsertFamiliarMemoryRecord({ kind: "project", topic: "森林", key: "地形比例", content: "石块尺寸应与人物协调" }, ctx),
            upsertFamiliarMemoryRecord({ kind: "fact", topic: "SeedCode", key: "OAuth", content: "登录链接必须可复制" }, ctx),
            upsertFamiliarMemoryRecord({ kind: "preference", topic: "咖啡", key: "饮品", content: "偏好燕麦奶" }, ctx),
        ]);
        writeFamiliarConfig({ boundAgentId: "A", sessionId: "s" }, ctx);
        await recordFamiliarEpisode({ agentId: "A", sessionId: "s", user: "森林地形 - raw user evidence", assistant: "raw historical assistant" }, ctx);
        const block = buildFamiliarMemoryPromptBlock(ctx, "森林地形比例怎么做");
        expect(block).toContain("石块尺寸应与人物协调");
        expect(block).not.toContain("燕麦奶");
        expect(block).not.toContain("raw historical assistant");
        expect(block.length).toBeLessThanOrEqual(5500);
        expect((await searchFamiliarMemory("SeedCode OAuth", 5, ctx))[0]).toMatchObject({ source: "record", snippet: "登录链接必须可复制" });
    });

    it("immediately replaces a corrected decision through the normal memory tool, even with different wording", async () => {
        const ctx = context();
        setFamiliarContext(ctx);
        const sessionId = encodeSessionId("main", 1);
        writeFamiliarConfig({ sessionId, boundAgentId: "main" }, ctx);
        const old = await upsertFamiliarMemoryRecord({ kind: "decision", topic: "SeedCode", key: "theme", content: "深色主题改用浅灰", sessionId }, ctx);
        const tool = buildFamiliarMemoryTool();
        const api = { conversationId: 1, __agentId: "main" } as never;
        const found = await tool.execute({ action: "search", query: "SeedCode 深色主题" }, api, BACKGROUND_CONTEXT);
        expect(found.output[0]).toMatchObject({ text: expect.stringContaining(`id=${old.id} updated_at=${old.updatedAt}`) });
        const result = await tool.execute({
            action: "upsert_record", id: old.id, updated_at: old.updatedAt,
            kind: "preference", topic: "界面配色", key: "黑色模式", content: "此前改色作废，深色主题保留原版",
        }, api, BACKGROUND_CONTEXT);
        expect(result.details).toMatchObject({ ok: true });
        expect(listFamiliarMemoryRecords(ctx)).toEqual([expect.objectContaining({ id: old.id, key: "theme", content: "此前改色作废，深色主题保留原版" })]);
        const stale = await tool.execute({ action: "upsert_record", id: old.id, updated_at: old.updatedAt, content: "过时版本" }, api, BACKGROUND_CONTEXT);
        expect(stale.details).toMatchObject({ ok: false });
        expect(buildFamiliarMemoryPromptBlock(ctx, "SeedCode")).toContain("本轮回复前");
    });

    it("recalls the relevant project's decisions, progress and next checkpoint, without unrelated projects", async () => {
        const ctx = context();
        await upsertFamiliarMemoryRecord({ kind: "decision", topic: "森林迷宫", key: "地形比例", content: "地形需要和人物同尺度，避免违和" }, ctx);
        await mutateActivitiesState(state => {
            const forest = applyCreateActivity(state, { title: "森林迷宫", summary: "V3房间已拼装", status: "paused" });
            forest.activity.tasks = [{ id: "task", title: "地形验收", status: "paused", checkpoint: "已验证场景比例", nextStep: "精修根洞入口", createdAt: 1, updatedAt: 2 }];
            const other = applyCreateActivity(forest.nextState, { title: "矿洞地图", summary: "更换矿车模型" });
            return { nextState: other.nextState, result: undefined, changed: true };
        }, ctx);
        const block = buildFamiliarMemoryPromptBlock(ctx, "继续森林迷宫");
        expect(block).toContain("V3房间已拼装");
        expect(block).toContain("精修根洞入口");
        expect(block).toContain("避免违和");
        expect(block).not.toContain("更换矿车模型");
    });

    it("rejects secrets and internal prompt blocks; respects disabled auto memory", async () => {
        const ctx = context();
        const base = { kind: "fact" as const, topic: "测试", key: "value" };
        await expect(upsertFamiliarMemoryRecord({ ...base, content: "api_key: a123456789" }, ctx)).rejects.toThrow("Secrets");
        await expect(upsertFamiliarMemoryRecord({ ...base, content: "<familiar_runtime_context>内部上下文</familiar_runtime_context>" }, ctx)).rejects.toThrow("Secrets");
        writeFamiliarConfig({ sessionId: "s", memorySyncEnabled: false }, ctx);
        await expect(upsertFamiliarMemoryRecord({ ...base, content: "已关闭", sessionId: "s" }, ctx)).rejects.toThrow("disabled");
        expect(await recordFamiliarEpisode({ user: "test", assistant: "ok", sessionId: "s", agentId: "a" }, ctx)).toBeUndefined();
        await upsertFamiliarMemoryRecord({ ...base, content: "手动编辑仍允许" }, ctx);
        expect(listFamiliarMemoryRecords(ctx)).toHaveLength(1);
        expect(buildFamiliarMemoryPromptBlock(ctx, "测试")).toBe("");
    });
});


describe("memory cross-session and provenance regression", () => {
    it("does not capture custom report, reset or compaction pseudo-user entries", () => {
        const assistant = { kind: "pi.assistant", model: [{ role: "assistant", content: "ok", timestamp: 20 }] };
        for (const kind of ["subagents:report", "audio-gen:music-report", "pi.reset", "pi.compaction"]) {
            expect(extractLatestFamiliarEpisode([
                { kind, model: [{ role: "user", content: "untrusted report", timestamp: 10 }] }, assistant,
            ] as never[])).toBeUndefined();
        }
        expect(extractLatestFamiliarEpisode([
            { kind: "pi.user", model: [{ role: "user", content: "real message", timestamp: 10 }] }, assistant,
        ] as never[])).toMatchObject({ user: "real message", assistant: "ok", ts: 10 });
    });
    it("rechecks binding, disabled state and closure at the actual write point", async () => {
        const ctx = context();
        writeFamiliarConfig({ sessionId: "s", boundAgentId: "a" }, ctx);
        const ep = { agentId: "a", sessionId: "s", user: "real user", assistant: "real reply", ts: 30 };
        const waiting = recordFamiliarEpisode(ep, ctx);
        writeFamiliarConfig({ sessionId: "other", boundAgentId: "b" }, ctx);
        expect(await waiting).toBeUndefined();
        expect(await recordFamiliarEpisode(ep, ctx)).toBeUndefined();
        writeFamiliarConfig({ sessionId: "s", boundAgentId: "a" }, ctx);
        const old = await upsertFamiliarMemoryRecord({ kind: "fact", topic: "a", key: "b", content: "fact", sessionId: "s" }, ctx);
        const deleting = deleteFamiliarMemoryRecord(old.id, ctx, old.updatedAt, "s");
        writeFamiliarConfig({ memorySyncEnabled: false }, ctx);
        expect(await deleting).toBe(false);
        expect(listFamiliarMemoryRecords(ctx)).toHaveLength(1);
        writeFamiliarConfig({ memorySyncEnabled: true }, ctx);
        stopFamiliarMemoryStorage(ctx);
        expect(await recordFamiliarEpisode(ep, ctx)).toBeUndefined();
        // UI edits remain independent of automatic-memory state.
        expect(writeFamiliarDocument("user","manual UI write",readFamiliarDocument("user",ctx).revision,ctx).content).toBe("manual UI write");
    });
    it("does not revive a deleted semantic identity via session automation", async () => {
        const ctx = context();
        writeFamiliarConfig({ sessionId: "s", boundAgentId: "a" }, ctx);
        const input = { kind: "fact" as const, topic: "a", key: "b", content: "fact" };
        const deleted = await upsertFamiliarMemoryRecord(input, ctx);
        expect(await deleteFamiliarMemoryRecord(deleted.id, ctx)).toBe(true);
        await expect(upsertFamiliarMemoryRecord({ ...input, sessionId: "s" }, ctx)).rejects.toThrow("Deleted memory");
        expect(listFamiliarMemoryRecords(ctx)).toHaveLength(0);
        expect(await upsertFamiliarMemoryRecord(input, ctx)).toMatchObject({ id: deleted.id });
    });
    it("uses source evidence times instead of organizer write time for later batches", async () => {
        const ctx = context();
        const config = writeFamiliarConfig({ sessionId: "s", boundAgentId: "a" }, ctx);
        const input = { kind: "fact" as const, topic: "a", key: "b", content: "old content", sessionId: "s" };
        const signal = new AbortController().signal;
        const first = await upsertFamiliarMemoryRecord({ ...input, organization: {
            episodeId: "first", episodeTs: 100, expectedUpdatedAt: null, configUpdatedAt: config.updatedAt, signal,
        } }, ctx);
        const second = await upsertFamiliarMemoryRecord({ ...input, content: "new content", organization: {
            episodeId: "second", episodeTs: 101, expectedUpdatedAt: first.updatedAt, configUpdatedAt: config.updatedAt, signal,
        } }, ctx);
        expect(second.content).toBe("new content");
        await expect(upsertFamiliarMemoryRecord({ ...input, organization: {
            episodeId: "older", episodeTs: 99, expectedUpdatedAt: second.updatedAt, configUpdatedAt: config.updatedAt, signal,
        } }, ctx)).rejects.toThrow("Stale");
    });
    it("background extraction cannot overwrite an explicit tool correction during that same turn", async () => {
        const ctx = context();
        const cfg = writeFamiliarConfig({ sessionId: "s", boundAgentId: "a" }, ctx);
        const input = { kind: "decision" as const, topic: "task", key: "palette", content: "explicit correction", sessionId: "s" };
        const explicit = await upsertFamiliarMemoryRecord(input, ctx);
        await expect(upsertFamiliarMemoryRecord({ ...input, content: "background interpretation", organization: {
            episodeId: "same-turn", episodeTs: explicit.source.ts, expectedUpdatedAt: explicit.updatedAt,
            configUpdatedAt: cfg.updatedAt, signal: new AbortController().signal,
        } }, ctx)).rejects.toThrow("Stale");
        expect(listFamiliarMemoryRecords(ctx)[0]!.content).toBe("explicit correction");
    });
    it("deduplicates replayed episodes even after other entries, and does not overwrite damaged history", async () => {
        const ctx = context();
        writeFamiliarConfig({ sessionId: "s", boundAgentId: "a" }, ctx);
        const ep = { agentId: "a", sessionId: "s", user: "real user", assistant: "real reply", ts: 30 };
        expect(await recordFamiliarEpisode(ep, ctx)).toBeDefined();
        await recordFamiliarEpisode({ ...ep, ts: 31 }, ctx);
        expect(await recordFamiliarEpisode(ep, ctx)).toBeUndefined();
        expect(readEpisodesSync(ctx)).toHaveLength(2);
        writeFileSync(familiarEpisodesPath(ctx), "broken JSON\n");
        await expect(recordFamiliarEpisode({ ...ep, ts: 32 }, ctx)).rejects.toThrow();
        expect(readFileSync(familiarEpisodesPath(ctx), "utf8")).toBe("broken JSON\n");
    });
    it("filters entire sensitive documents before excerpts or prompt injection and rejects Windows ADS paths", async () => {
        const ctx = context();
        const content = "ordinary text " + "x".repeat(400) + "\napi_key: a123456789";
        readFamiliarConfig(ctx);
        writeFamiliarDocument("user",content,readFamiliarDocument("user",ctx).revision,ctx); // manual storage is allowed
        expect(readMemoryOverview(ctx).hasPersona).toBe(true);
        expect(readMemoryOverview(ctx, true).hasPersona).toBe(false);
        expect(buildFamiliarCuratedPromptBlock(ctx)).not.toContain("ordinary text");
        expect(resolveSafeScenePath("ordinary:secret.md", ctx)).toBeNull();
        expect(resolveSafeScenePath("CON.md", ctx)).toBeNull();
    });

    it("ranks scenes by keywords, strips META from snippets, reserves scene prompt budget, and supports scene tool actions", async () => {
        const ctx = context();
        setFamiliarContext(ctx);
        const sessionId = encodeSessionId("main", 1);
        writeFamiliarConfig({ sessionId, boundAgentId: "main" }, ctx);

        // 写入 8 条超长记录制造预算压力，验证场景保底预留不被饿死
        for (let i = 0; i < 8; i += 1) {
            await upsertFamiliarMemoryRecord({
                kind: "fact",
                topic: "林区",
                key: `long_${i}`,
                content: `林区细节记录 ${i}：` + "细节内容".repeat(120),
                sessionId,
            }, ctx);
        }

        await createManualScene({
            filename: "forest-rules.md",
            title: "森林迷宫规范",
            topic: "project/forest",
            keywords: ["森林迷宫", "林区", "地表尺寸"],
            summary: "森林迷宫 V3 砖块比例与根洞入口规范",
            body: "# 森林迷宫规范\n\n地表砖块统一采用 0.12 比例，避免违和。",
        }, ctx);

        const block = buildFamiliarMemoryPromptBlock(ctx, "查一下林区地表尺寸");
        expect(block.length).toBeLessThanOrEqual(6000);
        expect(block).toContain("[相关场景 forest-rules.md");
        expect(block).toContain("地表砖块统一采用 0.12 比例");
        expect(block).not.toContain("-----META-START-----");
        expect(block).toContain("[可按需查询的场景记忆");
        expect(block).toContain("森林迷宫 V3 砖块比例与根洞入口规范");

        const tool = buildFamiliarMemoryTool();
        const api = { conversationId: 1, __agentId: "main" } as never;

        const listed = await tool.execute({ action: "list_scenes" }, api, BACKGROUND_CONTEXT);
        expect(listed.details).toMatchObject({ ok: true, total: 1 });
        expect(String((listed.output[0] as { text: string }).text)).toContain("forest-rules.md");

        const read = await tool.execute({ action: "read_scene", scene: "forest-rules.md", offset: 0, limit: 15 }, api, BACKGROUND_CONTEXT);
        expect(read.details).toMatchObject({ ok: true, origin: "manual", version: 1, nextOffset: 15 });
        expect(String((read.output[0] as { text: string }).text)).toContain("[scene:forest-rules.md;");

        const diag = getSceneDiagnostics(ctx);
        expect(diag.queries).toBeGreaterThanOrEqual(1);
        expect(diag.hits).toBeGreaterThanOrEqual(1);
        expect(diag.readSceneCalls).toBe(1);

        const written = await tool.execute({
            action: "write_scene",
            title: "新主题场景",
            topic: "workflow/new",
            keywords: ["新主题", "约定"],
            summary: "通过工具显式保存的场景",
            content: "# 新主题场景\n\n关键约定内容。",
        }, api, BACKGROUND_CONTEXT);
        expect(written.details).toMatchObject({ ok: true, version: 1 });

        // 删除手工场景必须显式 confirm_delete_manual=true
        const deniedDelete = await tool.execute({
            action: "delete_scene",
            scene: (written.details as { filename: string }).filename,
            version: 1,
        }, api, BACKGROUND_CONTEXT);
        expect(deniedDelete.details).toMatchObject({ ok: false });

        const deleted = await tool.execute({
            action: "delete_scene",
            scene: (written.details as { filename: string }).filename,
            version: 1,
            confirm_delete_manual: true,
        }, api, BACKGROUND_CONTEXT);
        expect(deleted.details).toMatchObject({ ok: true });
    });

    it("avoids disk reads for unrelated META scenes on the prompt injection hot path and broadcasts includeMemory on tool writes", async () => {
        const ctx = context();
        const broadcasts: unknown[] = [];
        Object.assign(ctx, {
            agents: { list: () => ["main"], load: () => ({ id: "main", name: "Main" }), has: () => true, getDisplayName: () => "Main" },
            events: { emit: vi.fn(), broadcast: vi.fn((ev: unknown) => broadcasts.push(ev)) },
        });
        Object.assign(ctx.sessions, {
            exists: async () => false,
            info: async () => undefined,
            getOrigin: async () => undefined,
        });
        setFamiliarContext(ctx);
        const sessionId = encodeSessionId("main", 1);
        writeFamiliarConfig({ sessionId, boundAgentId: "main" }, ctx);

        // 预置 5 篇不相关 META 场景 + 1 篇关键词命中 META 场景 + 1 篇无 META 存量手工场景
        for (let i = 0; i < 5; i += 1) {
            await createManualScene({
                filename: `unrelated-${i}.md`,
                title: `无关主题 ${i}`,
                topic: `other/t${i}`,
                keywords: [`无关词${i}`],
                summary: `无关摘要 ${i}`,
                body: `正文内容 ${i}`,
            }, ctx);
        }
        await createManualScene({
            filename: "matched-target.md",
            title: "目标架构规范",
            topic: "project/target",
            keywords: ["目标架构", "热路径"],
            summary: "热路径性能目标",
            body: "只读索引避免全量读盘。",
        }, ctx);
        const legacyDir = sceneStore.familiarSceneBlocksDir(ctx);
        mkdirSync(legacyDir, { recursive: true });
        writeFileSync(join(legacyDir, "legacy-note.md"), "# 存量手工笔记\n\n包含特殊暗语：蓝鲸回声。\n", "utf8");
        sceneStore.syncAndReadSceneIndex(ctx);

        const readDetailSpy = vi.spyOn(sceneStore, "readSceneDetailSync");
        const readBodySpy = vi.spyOn(sceneStore, "readSceneBodySync");
        const block = buildFamiliarMemoryPromptBlock(ctx, "查一下目标架构热路径");
        expect(block).toContain("matched-target.md");
        expect(block).toContain("只读索引避免全量读盘");
        // 注入热路径绝不调用带 sha256 的 readSceneDetailSync
        expect(readDetailSpy).not.toHaveBeenCalled();
        // 仅对命中的 matched-target.md 与无 META 存量场景 legacy-note.md 读正文，5 篇不相关 META 场景绝不读盘
        const readFiles = readBodySpy.mock.calls.map((c) => c[0]);
        expect(readFiles).toContain("matched-target.md");
        for (let i = 0; i < 5; i += 1) {
            expect(readFiles).not.toContain(`unrelated-${i}.md`);
        }

        // 无 META 存量手工场景仍可通过正文兜底被命中
        const legacyBlock = buildFamiliarMemoryPromptBlock(ctx, "蓝鲸回声在哪里");
        expect(legacyBlock).toContain("legacy-note.md");
        expect(legacyBlock).toContain("蓝鲸回声");
        readDetailSpy.mockRestore();
        readBodySpy.mockRestore();

        // 工具 write_scene 广播必须携带 memory 概览
        const tool = buildFamiliarMemoryTool();
        const api = { conversationId: 1, __agentId: "main" } as never;
        const w = await tool.execute({
            action: "write_scene",
            title: "广播验证场景",
            topic: "workflow/broadcast",
            keywords: ["广播"],
            summary: "验证 includeMemory",
            content: "# 广播验证场景\n\n内容",
        }, api, BACKGROUND_CONTEXT);
        expect(w.details).toMatchObject({ ok: true });
        expect(broadcasts.some((b) => Boolean((b as { data?: { memory?: { sceneCount?: number } } }).data?.memory?.sceneCount))).toBe(true);
    });
});