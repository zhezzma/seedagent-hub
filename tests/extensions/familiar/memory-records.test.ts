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
    searchFamiliarMemory, upsertFamiliarMemoryRecord, extractLatestFamiliarEpisode, familiarEpisodesPath, readEpisodesSync, resolveSafeScenePath, stopFamiliarMemoryStorage, isFamiliarHumanUserEntry,
} from "@/extensions/familiar/memory-store.js";
import * as sceneStore from "@/extensions/familiar/scene-store.js";
import { rankMemoryRecords } from "@/extensions/familiar/memory-records.js";
import { buildFamiliarRuntimeInstruction } from "@/extensions/familiar/session-manager.js";
import { createManualScene } from "@/extensions/familiar/scene-store.js";

const roots: string[] = [];
function context(): ExtensionContext {
    const root = mkdtempSync(join(tmpdir(), "familiar-records-test-"));
    roots.push(root);
    return { paths: { dataDir: join(root, "extension-data", "familiar") }, config: { get: () => ({}) }, sessions: { readAgentId: () => "familiar", resolveSessionScopeId: () => 1, readMeta: () => ({ origin: { "familiar-dedicated": { mode: "companion", agentId: "familiar" } } }) }, log: { warn: vi.fn() } } as unknown as ExtensionContext;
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
        const updated = await upsertFamiliarMemoryRecord({ ...input, topic: " seedcode ", key: "theme", content: "深色主题保持原版", sessionId: "b", target: { id: old.id, updatedAt: old.updatedAt } }, ctx);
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
        const sessionId = encodeSessionId("familiar", 1);
        writeFamiliarConfig({ sessionId, boundAgentId: "familiar" }, ctx);
        const old = await upsertFamiliarMemoryRecord({ kind: "decision", topic: "SeedCode", key: "theme", content: "深色主题改用浅灰", sessionId }, ctx);
        const tool = buildFamiliarMemoryTool();
        const api = { conversationId: 1, __agentId: "familiar" } as never;
        const found = await tool.execute({ action: "search", query: "SeedCode 深色主题" }, api, BACKGROUND_CONTEXT);
        expect(found.output[0]).toMatchObject({ text: expect.stringContaining(`id=${old.id} updated_at=${old.updatedAt}`) });
        const result = await tool.execute({
            action: "upsert_record", id: old.id, updated_at: old.updatedAt,
            kind: "decision", topic: "seedcode", key: "theme", content: "此前改色作废，深色主题保留原版",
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
    it("captures real steering in a mixed wake/report run without treating synthetic messages as human",()=>{
        const synthetic={kind:"seed.message",data:{role:"user",content:"scheduled text",meta:{seedScheduled:{extensionId:"familiar",kind:"schedule"}}},model:[{role:"user",content:"scheduled text",timestamp:1}]};
        const prior={kind:"pi.assistant",model:[{role:"assistant",content:"only the old wake answer",timestamp:2}]};
        const human={kind:"pi.user",model:[{role:"user",content:"real steered input",timestamp:3}]};
        const report={kind:"subagents:report",model:[{role:"user",content:"synthetic report",timestamp:4}]};
        const answer={kind:"pi.assistant",model:[{role:"assistant",content:"final human reply",timestamp:5}]};
        expect(extractLatestFamiliarEpisode([synthetic,prior,report,answer] as never[])).toBeUndefined();
        expect(extractLatestFamiliarEpisode([synthetic,prior,human,report,answer] as never[])).toEqual({user:"real steered input",assistant:"final human reply",ts:3});
        expect(extractLatestFamiliarEpisode([synthetic,{...human,model:[{role:"user",content:"api_key: a123456789",timestamp:3}]},answer] as never[])).toBeUndefined();
        expect(extractLatestFamiliarEpisode([synthetic,human,{...answer,model:[{role:"assistant",content:"api_key: a123456789",timestamp:5}]}] as never[])).toBeUndefined();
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
        const input = { kind: "fact" as const, topic: "a", key: "b", content: "version owner alpha", sessionId: "s" };
        const signal = new AbortController().signal;
        const first = await upsertFamiliarMemoryRecord({ ...input, organization: {
            episodeId: "first", episodeTs: 100, expectedUpdatedAt: null, configUpdatedAt: config.updatedAt, signal,
        } }, ctx);
        const second = await upsertFamiliarMemoryRecord({ ...input, content: "version owner beta", organization: {
            episodeId: "second", episodeTs: 101, expectedUpdatedAt: first.updatedAt, configUpdatedAt: config.updatedAt, signal,
        } }, ctx);
        expect(second.content).toBe("version owner beta");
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
        const sessionId = encodeSessionId("familiar", 1);
        writeFamiliarConfig({ sessionId, boundAgentId: "familiar" }, ctx);

        // 写入 8 条超长记录制造预算压力，验证场景保底预留不被饿死
        for (let i = 0; i < 8; i += 1) {
            await upsertFamiliarMemoryRecord({
                kind: "fact",
                topic: "林区",
                key: `long_${i}`,
                content: `林区细节记录 ${i}：` + "细节内容".repeat(50),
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
        expect(block).not.toContain("[可按需查询的场景记忆");
        expect(block).toContain("森林迷宫 V3 砖块比例与根洞入口规范");

        const tool = buildFamiliarMemoryTool();
        const api = { conversationId: 1, __agentId: "familiar" } as never;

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
            agents: { list: () => ["familiar"], load: () => ({ id: "familiar", name: "Familiar", internal:false, managedBy:"familiar" }), has: () => true, getDisplayName: () => "Familiar" },
            events: { emit: vi.fn(), broadcast: vi.fn((ev: unknown) => broadcasts.push(ev)) },
        });
        Object.assign(ctx.sessions, {
            exists: async () => false,
            info: async () => undefined,
            getOrigin: async () => undefined,
        });
        setFamiliarContext(ctx);
        const sessionId = encodeSessionId("familiar", 1);
        writeFamiliarConfig({ sessionId, boundAgentId: "familiar" }, ctx);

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
        const api = { conversationId: 1, __agentId: "familiar" } as never;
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

describe("bounded and authoritative familiar memory policy", () => {
    it("requires canonical identity and version, rejects cross-subject revisions and project date aliases, preserves historical exact corrections", async () => {
        const ctx = context();
        writeFamiliarConfig({ sessionId: "s", boundAgentId: "a" }, ctx);
        const base = { kind: "project" as const, topic: "Familiar", key: "identity-name-line", content: "姓名解析：旧名字为小宋" };
        const old = await upsertFamiliarMemoryRecord(base, ctx);
        const target = { id: old.id, updatedAt: old.updatedAt };
        await expect(upsertFamiliarMemoryRecord({ ...base, content: "Familiar 自动场景记忆已经上线", sessionId: "s", target }, ctx)).rejects.toThrow("unrelated");
        await expect(upsertFamiliarMemoryRecord({ ...base, key: "scene-memory", content: "自动场景记忆", sessionId: "s", target }, ctx)).rejects.toThrow("identity mismatch");
        await expect(upsertFamiliarMemoryRecord({ ...base, content: "姓名解析：新名字为小赵", sessionId: "s" }, ctx)).rejects.toThrow("updated_at");
        const changed = await upsertFamiliarMemoryRecord({ ...base, content: "姓名解析：新名字为小赵", sessionId: "s", target }, ctx);
        expect(changed.id).toBe(old.id);
        await expect(upsertFamiliarMemoryRecord({ ...base, key: "scene-memory-2026-12-26", sessionId: "s" }, ctx)).rejects.toThrow("date suffix");
        await expect(upsertFamiliarMemoryRecord({ ...base, key: "long", content: "字".repeat(301) }, ctx)).rejects.toThrow("300");
        // Existing historical date keys are not migrated or recreated. They may
        // be corrected using their actual canonical identity and version.
        const stored = JSON.parse(readFileSync(familiarMemoryRecordsPath(ctx), "utf8"));
        stored[0].key = "identity-name-line-2026-12-26";
        writeFileSync(familiarMemoryRecordsPath(ctx), JSON.stringify(stored));
        const historical = await upsertFamiliarMemoryRecord({ ...base, key: stored[0].key, content: "姓名解析：新名字为小钱", sessionId: "s", target: { id: changed.id, updatedAt: changed.updatedAt } }, ctx);
        expect(historical.key).toBe(stored[0].key);
        expect(historical.id).toBe(old.id);
    });
    it("allows direct canonical scalar correction but does not let an old organizer alias undo newer facts", async () => {
        const ctx = context();
        const cfg = writeFamiliarConfig({ sessionId: "s", boundAgentId: "a" }, ctx);
        const base = { kind: "fact" as const, topic: "user", key: "home-city", content: "新加坡" };
        const old = await upsertFamiliarMemoryRecord(base, ctx);
        const changed = await upsertFamiliarMemoryRecord({ ...base, content: "东京", sessionId: "s", target: { id: old.id, updatedAt: old.updatedAt } }, ctx);
        expect(changed.content).toBe("东京");
        const modelRecord = await upsertFamiliarMemoryRecord({ kind: "decision", topic: "Familiar", key: "memory-model", content: "记忆模型使用固定模型" }, ctx);
        const organization = { episodeId: "old", episodeTs: modelRecord.source.ts - 1, expectedUpdatedAt: null, configUpdatedAt: cfg.updatedAt, signal: new AbortController().signal, snapshotVersions: new Map([[modelRecord.id, modelRecord.updatedAt], [changed.id, changed.updatedAt]]) };
        await expect(upsertFamiliarMemoryRecord({ kind: "decision", topic: "Familiar", key: "model-choice", content: "记忆模型跟随默认模型", sessionId: "s", organization }, ctx)).rejects.toThrow("newer");
        const independent = await upsertFamiliarMemoryRecord({ kind: "decision", topic: "Familiar", key: "avatar", content: "头像选蓝色圆形", sessionId: "s", organization }, ctx);
        expect(independent.key).toBe("avatar");
    });
    it("keeps curated docs authoritative and rejects exact duplicates and stale related aliases at commit", async () => {
        const ctx = context();
        const cfg = writeFamiliarConfig({ sessionId: "s", boundAgentId: "a" }, ctx);
        const doc = readFamiliarDocument("user", ctx);
        writeFamiliarDocument("user", "- 用户偏好简洁界面", doc.revision, ctx);
        const original = readFamiliarDocument("user", ctx);
        await expect(upsertFamiliarMemoryRecord({ kind: "preference", topic: "UI", key: "simplicity", content: "用户偏好简洁界面", sessionId: "s" }, ctx)).rejects.toThrow("curated");
        const current = await upsertFamiliarMemoryRecord({ kind: "decision", topic: "Familiar", key: "memory-model", content: "记忆模型使用固定模型" }, ctx);
        await expect(upsertFamiliarMemoryRecord({ kind: "decision", topic: "Familiar", key: "model-choice", content: "记忆模型使用固定模型", sessionId: "s" }, ctx)).rejects.toThrow("another identity");
        await expect(upsertFamiliarMemoryRecord({ kind: "decision", topic: "Familiar", key: "model-choice", content: "记忆模型改用默认模型", sessionId: "s", organization: {
            episodeId: "older", episodeTs: current.source.ts - 1, expectedUpdatedAt: null, configUpdatedAt: cfg.updatedAt, signal: new AbortController().signal, snapshotVersions: new Map(),
        } }, ctx)).rejects.toThrow("Related memory changed");
        expect(readFamiliarDocument("user", ctx)).toEqual(original);
        expect(listFamiliarMemoryRecords(ctx)).toEqual([current]);
    });
    it("does not deduplicate identical bare values across separate subjects or a bare curated line", async () => {
        const ctx = context();
        writeFamiliarConfig({ sessionId: "s", boundAgentId: "a" }, ctx);
        writeFamiliarDocument("memory", "- 东京", readFamiliarDocument("memory", ctx).revision, ctx);
        for (const [topic, key, content] of [
            ["user", "home-city", "东京"], ["colleague", "home-city", "东京"],
            ["user", "work-city", "东京"], ["project-a", "status", "已完成"], ["project-b", "status", "已完成"],
        ]) await upsertFamiliarMemoryRecord({ kind: "fact", topic: topic!, key: key!, content: content!, sessionId: "s" }, ctx);
        expect(listFamiliarMemoryRecords(ctx)).toHaveLength(5);
    });
    it("requires meaningful relevance, preserves exact short and mixed-language matches, and counts complete budget", async () => {
        const ctx = context();
        writeFamiliarConfig({ sessionId: "s", boundAgentId: "a" }, ctx);
        const sample = [
            { topic: "后台翻译", key: "可靠性", content: "任务提示成功后应该确认进程", kind: "fact" as const },
            { topic: "矿洞", key: "入口", content: "矿洞入口采用木梯", kind: "project" as const },
            { topic: "SeedCode", key: "OAuth", content: "登录链接必须可复制", kind: "fact" as const },
        ];
        for (const record of sample) await upsertFamiliarMemoryRecord(record, ctx);
        const records = listFamiliarMemoryRecords(ctx);
        expect(rankMemoryRecords("这个提示成功了吗？", records)).toEqual([]);
        expect(rankMemoryRecords("矿洞", records)[0]?.record.topic).toBe("矿洞");
        expect(rankMemoryRecords("SeedCode OAuth", records)[0]?.record.key).toBe("oauth");
        expect(rankMemoryRecords("SeedCoder", records)).toEqual([]);
        // Populate old long records directly so the prompt budget is tested
        // without bypassing new write validation in production.
        const path = familiarMemoryRecordsPath(ctx);
        const legacy = JSON.parse(readFileSync(path, "utf8"));
        for (let i = 0; i < 16; i++) legacy.push({ ...legacy[0], id: "fixture_" + i, topic: "矿洞", key: "地形条目" + i, content: "矿洞地形规范" + "细节".repeat(500) });
        writeFileSync(path, JSON.stringify(legacy));
        const block = buildFamiliarMemoryPromptBlock(ctx, "矿洞地形");
        const injected = block.split("\n").filter(line => line.startsWith("[相关记忆"));
        const recordsStart = block.indexOf("[相关记忆");
        expect(injected.length).toBeGreaterThan(0);
        expect(block.length).toBeLessThanOrEqual(6000);
        expect(block.slice(recordsStart).length + 1).toBeLessThanOrEqual(1500);
        for (const item of block.slice(recordsStart).split(/(?=\[相关记忆 )/)) expect(item.length).toBeLessThanOrEqual(350);
    });
    it("injects only one open activity projection, ignores completed activities, and retains paused checkpoints", async () => {
        const ctx = context();
        Object.assign(ctx,{agents:{has:()=>true,load:()=>({internal:false,managedBy:"familiar"})}});
        writeFamiliarConfig({ sessionId: "s", boundAgentId: "familiar" }, ctx);
        await mutateActivitiesState(state => {
            const done = applyCreateActivity(state, { title: "矿洞已完成", summary: "COMPLETED_SECRET_FIXTURE", status: "completed" });
            const paused = applyCreateActivity(done.nextState, { title: "矿洞验收", summary: "OPEN_SUMMARY_TOKEN", status: "paused" });
            paused.activity.tasks = [{ id: "work", title: "验收", status: "paused", checkpoint: "OPEN_CHECKPOINT_TOKEN", nextStep: "OPEN_NEXT_TOKEN", createdAt: 1, updatedAt: 2 }];
            return { nextState: paused.nextState, result: undefined, changed: true };
        }, ctx);
        const block = await buildFamiliarRuntimeInstruction("s", ctx, "继续矿洞验收");
        expect(block).toContain("OPEN_CHECKPOINT_TOKEN");
        expect(block).not.toContain("COMPLETED_SECRET_FIXTURE");
        expect(block?.match(/OPEN_SUMMARY_TOKEN/g)).toHaveLength(1);
        expect(block?.match(/OPEN_NEXT_TOKEN/g)).toHaveLength(1);
        writeFamiliarConfig({ memorySyncEnabled: false }, ctx);
        expect(await buildFamiliarRuntimeInstruction("s", ctx, "继续矿洞验收")).toContain("OPEN_CHECKPOINT_TOKEN");
    });
});

describe("familiar run capture: complete real-human batch text", () => {
    const assistant = (text: string, ts: number) => ({ kind: "pi.assistant", model: [{ role: "assistant", content: text, timestamp: ts }] });
    const user = (text: string, ts: number) => ({ kind: "pi.user", model: [{ role: "user", content: text, timestamp: ts }] });
    const media = (body: string, attachments: unknown[], ts: number, images: unknown[] = []) => ({
        kind: "seed.message",
        data: {
            role: "user",
            content: images.length ? [...(body ? [{ type: "text" as const, text: body }] : []), ...images.map((image: { url: string; mimeType: string }) => ({ ...image, type: "image" as const, data: "" }))] : body,
            hostMedia: {
                body,
                images: images.map((image: { url: string; mimeType: string }) => ({ ...image, ownerSessionId: "s" })),
                attachments: attachments.map((file: { url: string; name: string; size: number }) => ({ ...file, ownerSessionId: "s" })),
            },
        },
        model: [{ role: "user", content: images.length ? [...(body ? [{ type: "text" as const, text: body }] : []), ...images.map((image: { url: string; mimeType: string }) => ({ ...image, type: "image" as const, data: "" }))] : body, timestamp: ts }],
    });

    it("joins every human message of a batch instead of only the last user block", () => {
        expect(extractLatestFamiliarEpisode([
            user("第一句", 1), user("第二句", 2), assistant("完整回复", 3),
        ] as never[])).toMatchObject({ user: "第一句\n第二句", assistant: "完整回复", ts: 2 });
    });

    it("keeps human text around tool rounds and steering instead of dropping earlier turns", () => {
        expect(extractLatestFamiliarEpisode([
            user("查一下天气", 1),
            { kind: "pi.assistant", model: [{ role: "assistant", content: [{ type: "text", text: "我来查" }, { type: "toolCall", id: "c1", name: "weather", arguments: {} }], timestamp: 2 }] },
            { kind: "pi.toolResult", model: [{ role: "toolResult", content: "sunny", timestamp: 3 }] },
            assistant("今天晴天", 4),
            user("那明天呢", 5),
            assistant("明天多云", 6),
        ] as never[])).toMatchObject({ user: "查一下天气\n那明天呢", assistant: "我来查\n今天晴天\n明天多云", ts: 5 });
    });

    it("includes attachment names and keeps media-only turns visible", () => {
        expect(extractLatestFamiliarEpisode([
            media("看这份报告", [{ url: "/assets/report.txt", name: "report.txt", size: 12 }], 1),
            assistant("已读", 2),
        ] as never[])).toMatchObject({ user: "看这份报告\nreport.txt" });
        expect(extractLatestFamiliarEpisode([
            media("", [], 3, [{ url: "/assets/pic.png", mimeType: "image/png" }]),
            assistant("收到图片", 4),
        ] as never[])).toMatchObject({ user: "[图片]" });
        expect(extractLatestFamiliarEpisode([
            { kind: "pi.user", model: [{ role: "user", content: [{ type: "image", url: "/assets/pic.png", mimeType: "image/png" }], timestamp: 5 }] },
            assistant("收到图片", 6),
        ] as never[])).toMatchObject({ user: "[图片]" });
    });

    it("excludes synthetic scheduled, subagent, reset and compaction user entries", () => {
        const synthetic = [
            { kind: "seed.message", data: { role: "user", content: "scheduled", meta: { seedScheduled: { extensionId: "familiar" } } }, model: [{ role: "user", content: "scheduled", timestamp: 1 }] },
            { kind: "subagent-result", model: [{ role: "user", content: "report", timestamp: 1 }] },
            { kind: "pi.reset", model: [{ role: "user", content: "handoff", timestamp: 1 }] },
            { kind: "pi.compaction", model: [{ role: "user", content: "summary", timestamp: 1 }] },
        ];
        for (const entry of synthetic) {
            expect(extractLatestFamiliarEpisode([entry, assistant("ok", 2)] as never[])).toBeUndefined();
            expect(isFamiliarHumanUserEntry(entry as never)).toBe(false);
        }
        expect(isFamiliarHumanUserEntry(user("real", 1) as never)).toBe(true);
        expect(isFamiliarHumanUserEntry(media("body", [], 1) as never)).toBe(true);
    });

    it("keeps secret and real command-receipt guards without dropping slash-prefixed ordinary messages", () => {
        expect(extractLatestFamiliarEpisode([
            user("我的密钥 sk-1234567890abcdefghijklmnop", 1), assistant("好的", 2),
        ] as never[])).toBeUndefined();
        expect(extractLatestFamiliarEpisode([
            user("/help", 1), { kind: "command-response", data: "commands" }, user("真实问题", 2), assistant("答案", 3),
        ] as never[])).toMatchObject({ user: "真实问题" });
        expect(extractLatestFamiliarEpisode([
            user("/help", 1), { kind: "command-response", data: "commands" }, assistant("答案", 2),
        ] as never[])).toBeUndefined();
        expect(extractLatestFamiliarEpisode([
            user("", 1), assistant("答案", 2),
        ] as never[])).toBeUndefined();
    });

    it("captures ordinary paths and slash-prefixed media text as real IM inputs", () => {
        expect(extractLatestFamiliarEpisode([
            user("/usr/bin/env", 1),
            media("/reset is text with a picture", [], 2, [{ url: "/assets/pic.png", mimeType: "image/png" }]),
            assistant("ok", 3),
        ] as never[])).toMatchObject({ user: "/usr/bin/env\n/reset is text with a picture" });
    });

    it("stores and retrieves the complete batch text through the normal episode pipeline", async () => {
        const ctx = context();
        writeFamiliarConfig({ sessionId: "s", boundAgentId: "a" }, ctx);
        const ep = extractLatestFamiliarEpisode([
            user("森林迷宫的第一条需求", 1), user("第二条补充", 2), assistant("完整回复", 3),
        ] as never[]);
        expect(ep).toBeDefined();
        expect(await recordFamiliarEpisode({ agentId: "a", sessionId: "s", ...ep! }, ctx)).toBeDefined();
        const hits = await searchFamiliarMemory("第一条需求", 5, ctx);
        expect(hits[0]).toMatchObject({ source: "episode" });
        expect(hits[0]!.snippet).toContain("第二条补充");
    });
});
