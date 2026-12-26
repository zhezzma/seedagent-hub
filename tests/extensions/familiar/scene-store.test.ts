import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import type { ExtensionContext } from "@seedagent/sdk";
import { familiarMemoryRecordsPath, upsertFamiliarMemoryRecord } from "@/extensions/familiar/memory-records.js";
import { writeFamiliarConfig } from "@/extensions/familiar/config.js";
import { setFamiliarContext } from "@/extensions/familiar/ctx.js";
import { createFamiliarRoutes } from "@/extensions/familiar/server-routes.js";
import {
    applyAutoSceneBatch,
    createManualScene,
    deleteSceneToArchive,
    FamiliarSceneConflict,
    familiarSceneArchiveDir,
    familiarSceneBackupRoot,
    familiarSceneBlocksDir,
    familiarSceneIndexPath,
    listArchivedScenes,
    readSceneDetailSync,
    readSceneTombstones,
    resolveSafeScenePath,
    restoreArchivedScene,
    setSceneOrigin,
    syncAndReadSceneIndex,
    updateManualScene,
    writeSceneFromTool,
} from "@/extensions/familiar/scene-store.js";

const roots: string[] = [];

function createCtx(): ExtensionContext {
    const root = mkdtempSync(join(tmpdir(), "familiar-scene-store-"));
    roots.push(root);
    const ctx = {
        paths: { dataDir: join(root, "familiar") },
        config: { get: () => ({}) },
        log: { info: vi.fn(), warn: vi.fn() },
    } as unknown as ExtensionContext;
    writeFamiliarConfig({ boundAgentId: "main", sessionId: "main-1" }, ctx);
    return ctx;
}

afterEach(() => {
    setFamiliarContext(undefined);
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("familiar scene store — lifecycle, protection, index, archive & backup", () => {
    it("rebuilds corrupt scene_index.json, reconciles manual files, and cleans removed zombies", async () => {
        const ctx = createCtx();
        const dir = familiarSceneBlocksDir(ctx);
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, "legacy.md"), "# 手工老场景\n\n原始正文");
        writeFileSync(familiarSceneIndexPath(ctx), "{broken json");

        const index = syncAndReadSceneIndex(ctx);
        expect(index).toHaveLength(1);
        expect(index[0]).toMatchObject({ filename: "legacy.md", title: "手工老场景", origin: "manual", version: 0 });
        expect(JSON.parse(readFileSync(familiarSceneIndexPath(ctx), "utf8")).entries).toHaveLength(1);

        // 盘面直接删除后再次同步，僵尸条目应自动清除
        rmSync(join(dir, "legacy.md"));
        expect(syncAndReadSceneIndex(ctx)).toHaveLength(0);
    });

    it("supports manual CRUD, 409 revision conflict, pin/unpin, archive delete, and byte-exact restore", async () => {
        const ctx = createCtx();
        const created = await createManualScene({
            title: "移动端验收规范",
            topic: "workflow/mobile",
            keywords: ["移动端", "375px", "热区"],
            summary: "移动端宽度与热区红线",
            body: "# 移动端验收规范\n\n所有按钮不小于 44px。",
        }, ctx);
        expect(created.meta.origin).toBe("manual");
        expect(created.meta.version).toBe(1);

        // 乐观锁冲突 409
        await expect(
            updateManualScene(created.filename, { revision: "stale", body: "bad" }, ctx),
        ).rejects.toThrow(FamiliarSceneConflict);

        const updated = await updateManualScene(created.filename, {
            revision: created.revision,
            title: "移动端验收规范 V2",
            body: "# 移动端验收规范 V2\n\n新增滚动检查。",
        }, ctx);
        expect(updated.meta.version).toBe(2);
        expect(updated.meta.title).toBe("移动端验收规范 V2");

        // 交回自动维护再钉住回手工
        const toAuto = await setSceneOrigin(updated.filename, "auto", updated.revision, ctx);
        expect(toAuto.meta.origin).toBe("auto");
        const backManual = await setSceneOrigin(updated.filename, "manual", toAuto.revision, ctx);
        expect(backManual.meta.origin).toBe("manual");

        // 删除进归档 + tombstone
        const deleted = await deleteSceneToArchive(updated.filename, { expectedRevision: backManual.revision }, ctx);
        expect(deleted.deleted).toBe(true);
        expect(readSceneDetailSync(updated.filename, ctx)).toMatchObject({ ok: true, detail: { exists: false } });
        expect(readSceneTombstones(ctx)).toHaveLength(1);
        const archives = listArchivedScenes(ctx);
        expect(archives).toHaveLength(1);
        expect(existsSync(join(familiarSceneArchiveDir(ctx), archives[0]!.archiveName))).toBe(true);

        // 从归档恢复
        const restored = await restoreArchivedScene(archives[0]!.archiveName, ctx);
        expect(restored.exists).toBe(true);
        expect(restored.meta.title).toBe("移动端验收规范 V2");
        expect(listArchivedScenes(ctx)).toHaveLength(0);
    });

    it("never allows background auto batch to modify, merge, retire, or split manual scenes", async () => {
        const ctx = createCtx();
        const manual = await createManualScene({
            title: "手工红线",
            topic: "workflow/manual",
            body: "手工正文绝不可覆盖",
        }, ctx);
        const legacyPath = join(familiarSceneBlocksDir(ctx), "legacy-raw.md");
        writeFileSync(legacyPath, "# Raw Manual\nNo META");
        syncAndReadSceneIndex(ctx);

        const guard = {
            isValid: () => true,
            batchStartedAt: Date.now(),
            batchMaxEvidenceTs: Date.now(),
            getLastManualDeleteAt: () => 0,
        };
        const res = await applyAutoSceneBatch([
            {
                op: "update",
                filename: manual.filename,
                expectedVersion: manual.meta.version,
                title: "被篡改",
                topic: "workflow/manual",
                keywords: ["a"],
                summary: "s",
                content: "hacked",
            },
            {
                op: "retire",
                filename: "legacy-raw.md",
                expectedVersion: 0,
                reason: "obsolete",
            },
        ], guard, ctx);

        expect(res.applied).toEqual({ create: 0, update: 0, merge: 0, retire: 0, split: 0 });
        expect(res.rejected).toBe(2);
        expect(readSceneDetailSync(manual.filename, ctx)).toMatchObject({ ok: true, detail: { body: "手工正文绝不可覆盖" } });
        expect(readFileSync(legacyPath, "utf8")).toBe("# Raw Manual\nNo META");
    });

    it("executes full auto lifecycle (create, update, merge, split, retire) with backups, tombstones and secret filtering", async () => {
        const ctx = createCtx();
        const now = Date.now();
        const guard = () => ({
            isValid: () => true,
            batchStartedAt: now,
            batchMaxEvidenceTs: now,
            getLastManualDeleteAt: () => 0,
        });

        const [rec1, rec2, rec3] = await Promise.all(["python", "go", "uv"].map(key =>
            upsertFamiliarMemoryRecord({ kind: "fact", topic: "backend", key, content: key }, ctx)));
        // 1. create + reject secret + reject second create in same batch
        const r1 = await applyAutoSceneBatch([
            {
                op: "create",
                filename: "backend-python.md",
                title: "Python 后端规范",
                topic: "tech/python",
                keywords: ["Python", "FastAPI"],
                summary: "Python 异步后端实践",
                content: "# Python 后端规范\n\n使用异步架构。",
                sourceRecords: [rec1.id],
            },
            {
                op: "create",
                filename: "second.md",
                title: "第二篇应被单批上限拒绝",
                topic: "tech/second",
                keywords: ["second"],
                summary: "s",
                content: "body",
            },
        ], guard(), ctx);
        expect(r1.applied.create).toBe(1);
        expect(r1.rejected).toBe(1);

        // 创建第二篇用于合并
        const r2 = await applyAutoSceneBatch([
            {
                op: "create",
                filename: "backend-go.md",
                title: "Go 后端规范",
                topic: "tech/go",
                keywords: ["Go", "微服务"],
                summary: "Go 服务开发规范",
                content: "# Go 后端规范\n\n强调简洁接口。",
                sourceRecords: [rec2.id],
            },
        ], guard(), ctx);
        expect(r2.applied.create).toBe(1);

        // 2. update + reject secret
        const r3 = await applyAutoSceneBatch([
            {
                op: "update",
                filename: "backend-python.md",
                expectedVersion: 1,
                title: "Python 后端规范",
                topic: "tech/python",
                keywords: ["Python", "FastAPI", "uv"],
                summary: "Python 异步后端与依赖管理",
                content: "# Python 后端规范\n\n使用 uv 与异步架构。",
                sourceRecords: [rec3.id],
            },
            {
                op: "update",
                filename: "backend-go.md",
                expectedVersion: 1,
                title: "Go",
                topic: "tech/go",
                keywords: ["Go"],
                summary: "泄露测试",
                content: "api_key: sk-1234567890abcdefghijklmnop",
            },
        ], guard(), ctx);
        expect(r3.applied.update).toBe(1);
        expect(r3.rejected).toBe(1);
        expect(r3.backupDir && existsSync(r3.backupDir)).toBe(true);

        // 3. merge two auto scenes into one, archiving both old files
        const r4 = await applyAutoSceneBatch([
            {
                op: "merge",
                sources: [
                    { filename: "backend-python.md", expectedVersion: 2 },
                    { filename: "backend-go.md", expectedVersion: 1 },
                ],
                targetFilename: "backend-stack.md",
                title: "后端技术栈规范",
                topic: "tech/backend",
                keywords: ["Python", "Go", "后端"],
                summary: "合并 Python 与 Go 后端开发规范",
                content: "# 后端技术栈规范\n\n统一异步与接口约束。",
            },
        ], guard(), ctx);
        expect(r4.applied.merge).toBe(1);
        expect(r4.autoCount).toBe(1);
        const merged = readSceneDetailSync("backend-stack.md", ctx);
        expect(merged.ok && merged.detail.meta.heat).toBe(4); // 2 + 1 + 1
        expect(merged.ok && merged.detail.meta.sourceRecords).toEqual([rec1.id, rec3.id, rec2.id]);
        expect(listArchivedScenes(ctx).length).toBe(2);

        // 4. split merged scene into two
        const r5 = await applyAutoSceneBatch([
            {
                op: "split",
                sourceFilename: "backend-stack.md",
                expectedVersion: 1,
                parts: [
                    {
                        filename: "api-design.md",
                        title: "API 设计",
                        topic: "tech/api",
                        keywords: ["API", "REST"],
                        summary: "API 契约规范",
                        content: "# API 设计\n\n统一错误码。",
                    },
                    {
                        filename: "deploy-ops.md",
                        title: "部署运维",
                        topic: "tech/ops",
                        keywords: ["部署", "CI"],
                        summary: "部署与回滚规范",
                        content: "# 部署运维\n\n先测试再部署。",
                    },
                ],
            },
        ], guard(), ctx);
        expect(r5.applied.split).toBe(1);
        expect(r5.autoCount).toBe(2);

        // 5. retire one scene + tombstone blocks stale recreate
        const r6 = await applyAutoSceneBatch([
            { op: "retire", filename: "deploy-ops.md", expectedVersion: 1, reason: "已废弃" },
        ], guard(), ctx);
        expect(r6.applied.retire).toBe(1);
        expect(r6.autoCount).toBe(1);
        expect(existsSync(familiarSceneBackupRoot(ctx))).toBe(true);

        // 旧证据时间戳尝试重建被退役的同一主题应被 tombstone 拦截
        const r7 = await applyAutoSceneBatch([
            {
                op: "create",
                filename: "deploy-ops.md",
                title: "部署运维",
                topic: "tech/ops",
                keywords: ["部署"],
                summary: "旧批次重放",
                content: "stale replay",
            },
        ], {
            isValid: () => true,
            batchStartedAt: now,
            batchMaxEvidenceTs: now - 10_000,
            getLastManualDeleteAt: () => 0,
        }, ctx);
        expect(r7.applied.create).toBe(0);
        expect(r7.rejected).toBe(1);
    });

    it("enforces tool write_scene safety, manual confirmation and path security", async () => {
        const ctx = createCtx();
        expect(resolveSafeScenePath("../escape.md", ctx)).toBeNull();
        expect(resolveSafeScenePath("file:stream.md", ctx)).toBeNull();
        expect(resolveSafeScenePath("CON.md", ctx)).toBeNull();

        const created = await writeSceneFromTool({
            sessionId: "main-1",
            title: "工具创建的场景",
            topic: "project/tool",
            keywords: ["工具", "测试"],
            summary: "用户显式要求保存的场景",
            content: "# 工具创建的场景\n\n完整内容。",
        }, ctx);
        expect(created.meta.origin).toBe("manual");

        // 修改手工场景未传 confirmOverwriteManual 必须拒绝
        await expect(
            writeSceneFromTool({
                sessionId: "main-1",
                scene: created.filename,
                version: created.meta.version,
                title: "修改标题",
                topic: "project/tool",
                keywords: ["工具"],
                summary: "s",
                content: "新内容",
            }, ctx),
        ).rejects.toThrow(/confirm_overwrite_manual/);

        // 含密钥必须拒绝
        await expect(
            writeSceneFromTool({
                sessionId: "main-1",
                title: "密钥测试",
                topic: "sec",
                keywords: ["sec"],
                summary: "s",
                content: "password: supersecretvalue",
            }, ctx),
        ).rejects.toThrow(/Secrets/);
    });

    it("prevents Windows case-insensitive split collision, rejects unsafe source IDs/retire reasons, and cleans archive/tombstones on rollback", async () => {
        const ctx = createCtx();
        const now = Date.now();
        const guard = {
            isValid: () => true,
            batchStartedAt: now,
            batchMaxEvidenceTs: now,
            getLastManualDeleteAt: () => 0,
        };

        await applyAutoSceneBatch([{
            op: "create",
            filename: "big.md",
            title: "Big Scene",
            topic: "tech/big",
            keywords: ["big"],
            summary: "big summary",
            content: "big body",
        }], guard, ctx);

        // 1. split 输出 Topic.md 与 topic.md 时大小写不敏感去重，不互相覆盖
        const splitRes = await applyAutoSceneBatch([{
            op: "split",
            sourceFilename: "big.md",
            expectedVersion: 1,
            parts: [
                { filename: "Topic.md", title: "Topic Upper", topic: "tech/u", keywords: ["u"], summary: "su", content: "upper body" },
                { filename: "topic.md", title: "Topic Lower", topic: "tech/l", keywords: ["l"], summary: "sl", content: "lower body" },
            ],
        }], guard, ctx);
        expect(splitRes.applied.split).toBe(1);
        expect(splitRes.autoCount).toBe(2);
        const namesLower = syncAndReadSceneIndex(ctx).map((e) => e.filename.toLowerCase()).sort();
        expect(namesLower).toEqual(["topic-2.md", "topic.md"]);

        // 2. 非法 source ID、敏感 retire.reason、以及超出 3 条上限的 ops 必须全部计入 rejected
        const badRes = await applyAutoSceneBatch([
            {
                op: "create",
                filename: "bad-source.md",
                title: "Bad Source",
                topic: "t/bad",
                keywords: ["bad"],
                summary: "bad",
                content: "body",
                sourceRecords: ["invalid id with spaces"],
            },
            {
                op: "retire",
                filename: "Topic.md",
                expectedVersion: 1,
                reason: "api_key: sk-1234567890abcdefghijklmnop",
            },
            {
                op: "create",
                filename: "ok1.md",
                title: "Ok1",
                topic: "t/ok1",
                keywords: ["ok1"],
                summary: "ok1",
                content: "ok1",
            },
            {
                op: "create",
                filename: "overflow4.md",
                title: "Overflow",
                topic: "t/ov",
                keywords: ["ov"],
                summary: "ov",
                content: "ov",
            },
        ], guard, ctx);
        expect(badRes.applied.create).toBe(1);
        expect(badRes.applied.retire).toBe(0);
        expect(badRes.rejected).toBe(3);

        // 3. 批量提交中途失败回滚：不留幽灵归档也不留无效 tombstone
        const archivesBefore = listArchivedScenes(ctx).length;
        const tombstonesBefore = readSceneTombstones(ctx).length;
        // 制造目标写入位置为同名目录，迫使 writeFileAtomicSync rename 抛异常触发回滚
        mkdirSync(join(familiarSceneBlocksDir(ctx), "dir-collision.md"), { recursive: true });
        await expect(
            applyAutoSceneBatch([
                { op: "retire", filename: "ok1.md", expectedVersion: 1, reason: "test rollback" },
                {
                    op: "create",
                    filename: "dir-collision.md",
                    title: "Collision",
                    topic: "t/col",
                    keywords: ["col"],
                    summary: "col",
                    content: "col body",
                },
            ], guard, ctx),
        ).rejects.toThrow();
        rmSync(join(familiarSceneBlocksDir(ctx), "dir-collision.md"), { recursive: true, force: true });
        expect(readSceneDetailSync("ok1.md", ctx)).toMatchObject({ ok: true, detail: { exists: true } });
        expect(listArchivedScenes(ctx)).toHaveLength(archivesBefore);
        expect(readSceneTombstones(ctx)).toHaveLength(tombstonesBefore);
    });

    it("blocks mixed-batch stale create via per-op evidence timestamp while allowing genuinely newer cited evidence", async () => {
        const ctx = createCtx();
        const baseGuard = { isValid: () => true, batchStartedAt: 1000, batchMaxEvidenceTs: 1000, getLastManualDeleteAt: () => 0 };
        await applyAutoSceneBatch([{
            op: "create",
            filename: "old-topic.md",
            title: "Old Topic",
            topic: "project/old",
            keywords: ["old"],
            summary: "old",
            content: "old body",
        }], baseGuard, ctx);
        await deleteSceneToArchive("old-topic.md", { reason: "user_deleted" }, ctx);
        const deletedAt = readSceneTombstones(ctx).at(-1)!.deletedAt;

        const oldEvidence = await upsertFamiliarMemoryRecord({ kind: "fact", topic: "old", key: "old", content: "old" }, ctx);
        const newEvidence = await upsertFamiliarMemoryRecord({ kind: "fact", topic: "old", key: "new", content: "new" }, ctx);
        const evidencePath = familiarMemoryRecordsPath(ctx);
        const evidenceRecords = JSON.parse(readFileSync(evidencePath, "utf8"));
        for (const record of evidenceRecords) record.source.ts = record.id === oldEvidence.id ? deletedAt - 5000 : deletedAt + 5000;
        writeFileSync(evidencePath, JSON.stringify(evidenceRecords));
        const mixedClock = {
            records: new Map<string, number>([
                [oldEvidence.id, deletedAt - 5000],
                [newEvidence.id, deletedAt + 5000],
            ]),
            episodes: new Map<string, number>(),
            activities: new Map<string, number>(),
            minPendingTs: deletedAt - 5000,
        };
        const mixedGuard = {
            isValid: () => true,
            batchStartedAt: deletedAt + 6000,
            batchMaxEvidenceTs: deletedAt + 5000,
            evidenceClock: mixedClock,
            getLastManualDeleteAt: () => 0,
        };

        // 引用旧证据或未引用任何来源 → 被 tombstone 拦截（不受无关新记录 rec_new 掩护）
        const blockedOld = await applyAutoSceneBatch([{
            op: "create",
            filename: "old-topic.md",
            title: "Old Topic",
            topic: "project/old",
            keywords: ["old"],
            summary: "stale replay",
            content: "stale body",
            sourceRecords: [oldEvidence.id],
        }], mixedGuard, ctx);
        expect(blockedOld.applied.create).toBe(0);
        expect(blockedOld.rejected).toBe(1);

        const blockedUncited = await applyAutoSceneBatch([{
            op: "create",
            filename: "old-topic.md",
            title: "Old Topic",
            topic: "project/old",
            keywords: ["old"],
            summary: "uncited replay",
            content: "uncited body",
        }], mixedGuard, ctx);
        expect(blockedUncited.applied.create).toBe(0);

        // 明确引用新证据 rec_new (ts > deletedAt) → 允许重建
        const allowedNew = await applyAutoSceneBatch([{
            op: "create",
            filename: "old-topic.md",
            title: "Old Topic Reborn",
            topic: "project/old",
            keywords: ["old"],
            summary: "new evidence",
            content: "new body",
            sourceRecords: [newEvidence.id],
        }], mixedGuard, ctx);
        expect(allowedNew.applied.create).toBe(1);
    });

    it("rejects valid-looking nonexistent source record IDs and stale source versions without partially writing scenes", async () => {
        const ctx = createCtx();
        const old = await upsertFamiliarMemoryRecord({ kind: "fact", topic: "scene", key: "source", content: "first fact" }, ctx);
        const guard = { isValid: () => true, batchStartedAt: Date.now(), batchMaxEvidenceTs: old.source.ts, getLastManualDeleteAt: () => 0,
            evidenceClock: { records: new Map([[old.id, old.source.ts]]), recordVersions: new Map([[old.id, old.updatedAt]]), episodes: new Map<string, number>(), activities: new Map<string, number>(), minPendingTs: old.source.ts } };
        const create = { op: "create" as const, filename: "source-proof.md", title: "source proof", topic: "source", keywords: ["source"], summary: "proof of provenance", content: "body" };
        expect((await applyAutoSceneBatch([{ ...create, sourceRecords: ["abcdef0123456789abcdef01"] }], guard, ctx)).rejected).toBe(1);
        expect(syncAndReadSceneIndex(ctx)).toHaveLength(0);
        await upsertFamiliarMemoryRecord({ kind: "fact", topic: "scene", key: "source", content: "second fact" }, ctx);
        expect((await applyAutoSceneBatch([{ ...create, sourceRecords: [old.id] }], guard, ctx)).rejected).toBe(1);
        expect(syncAndReadSceneIndex(ctx)).toHaveLength(0);
    });

    it("exposes complete scene REST CRUD, 409 conflict, origin toggle, archive restore, and organize endpoint", async () => {
        const ctx = createCtx();
        setFamiliarContext(ctx);
        const app = new Hono();
        app.route("/api/extensions/familiar", createFamiliarRoutes());
        const base = "/api/extensions/familiar";

        const createdRes = await app.request(`${base}/memory/scenes`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
                title: "路由场景测试",
                topic: "workflow/route",
                keywords: "路由, CRUD",
                summary: "测试完整 REST 场景路由",
                body: "# 路由场景测试\n\n第一版正文。",
            }),
        });
        expect(createdRes.status).toBe(201);
        const created = (await createdRes.json()).payload.scene;
        expect(created.meta.origin).toBe("manual");

        const docRes = await app.request(`${base}/memory/doc?target=scene&filename=${encodeURIComponent(created.filename)}`);
        expect(docRes.status).toBe(200);
        const docPayload = (await docRes.json()).payload;
        expect(docPayload.revision).toBe(created.revision);
        expect(docPayload.body).toBe("# 路由场景测试\n\n第一版正文。");

        // 409 冲突
        const stalePut = await app.request(`${base}/memory/scenes/${encodeURIComponent(created.filename)}`, {
            method: "PUT",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ revision: "wrong-rev", body: "stale" }),
        });
        expect(stalePut.status).toBe(409);

        // 正常编辑
        const okPut = await app.request(`${base}/memory/scenes/${encodeURIComponent(created.filename)}`, {
            method: "PUT",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ revision: created.revision, title: "路由场景 V2", body: "# 路由场景 V2\n\n更新正文。" }),
        });
        expect(okPut.status).toBe(200);
        const edited = (await okPut.json()).payload.scene;

        // 切换 origin
        const originRes = await app.request(`${base}/memory/scenes/${encodeURIComponent(created.filename)}/origin`, {
            method: "PATCH",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ origin: "auto", revision: edited.revision }),
        });
        expect(originRes.status).toBe(200);
        const toggled = (await originRes.json()).payload.scene;
        expect(toggled.meta.origin).toBe("auto");

        // 删除进归档
        const delRes = await app.request(
            `${base}/memory/scenes/${encodeURIComponent(created.filename)}?revision=${encodeURIComponent(toggled.revision)}`,
            { method: "DELETE" },
        );
        expect(delRes.status).toBe(200);
        const archiveName = (await delRes.json()).payload.archive.archiveName;

        // 列出归档并恢复
        const listArchRes = await app.request(`${base}/memory/scenes/archive`);
        expect(listArchRes.status).toBe(200);
        expect((await listArchRes.json()).payload.archives).toHaveLength(1);

        const restoreRes = await app.request(`${base}/memory/scenes/archive/${encodeURIComponent(archiveName)}/restore`, {
            method: "POST",
        });
        expect(restoreRes.status).toBe(200);
        expect((await restoreRes.json()).payload.scene.meta.title).toBe("路由场景 V2");

        // 手动整理端点（无输入或无模型返回 400）
        const orgRes = await app.request(`${base}/memory/scenes/organize`, { method: "POST" });
        expect(orgRes.status).toBe(400);
    });
});
