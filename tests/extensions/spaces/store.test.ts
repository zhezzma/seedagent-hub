import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { writeFileAtomicSync } from "@/shared/atomic-write.js";
import {
    createSpacesStore,
    SpaceConflictError,
    SpaceNotFoundError,
    SpaceValidationError,
    type SpacesStore,
} from "@/extensions/spaces/store.js";

describe("SpacesStore 核心存储、patch 与数据引擎", () => {
    let dir: string;
    let store: SpacesStore;

    beforeEach(() => {
        dir = mkdtempSync(join(tmpdir(), "spaces-store-test-"));
        store = createSpacesStore({ dataDir: dir });
    });

    afterEach(() => {
        rmSync(dir, { recursive: true, force: true });
    });

    it("分页和字段投影只返回列表元信息，保留原始记录", () => {
        store.createApp({ id: "notes", name: "Notes", html: "<p>notes</p>" });
        for (let i = 0; i < 5; i++) store.createRecord("notes", "notes", { title: "note " + i, order: i, content: "long body" });
        const page = store.queryRecords("notes", "notes", { sort: "-order", offset: 1, limit: 2, fields: ["title"] });
        expect(page.map(row => row.title)).toEqual(["note 3", "note 2"]);
        expect(page.every(row => !!row.id && !!row.createdAt && !!row.updatedAt && !("content" in row))).toBe(true);
        expect(store.getRecord("notes", "notes", page[0].id).content).toBe("long body");
        const updated = store.updateRecord("notes", "notes", page[0].id, { title: "revised" }, page[0].updatedAt);
        expect(updated.updatedAt).not.toBe(page[0].updatedAt);
        expect(() => store.updateRecord("notes", "notes", page[0].id, { title: "stale" }, page[0].updatedAt)).toThrow(SpaceConflictError);
        expect(store.queryRecords("notes", "notes", { q: "long body", fields: [] })).toHaveLength(5);
        expect(store.queryRecords("notes", "notes", { offset: 5 })).toEqual([]);
        for (const offset of [-1, 1.5, Number.MAX_VALUE]) expect(() => store.queryRecords("notes", "notes", { offset })).toThrow(SpaceValidationError);
        expect(() => store.queryRecords("notes", "notes", { fields: ["__proto__"] })).toThrow(SpaceValidationError);
    });

    it("千篇笔记只返回一页元信息，正文仍按需读取", () => {
        store.createApp({ id: "large-notes", name: "Notes", html: "<p>notes</p>" });
        const content = "# Note\n" + "text ".repeat(800);
        store.batchData("large-notes", Array.from({ length: 1000 }, (_, index) => ({
            op: "create" as const, collection: "notes", id: "note-" + index,
            data: { order: index, title: "Note " + index, content },
        })));
        const page = store.queryRecords("large-notes", "notes", { sort: "order", offset: 500, limit: 50, fields: ["title"] });
        expect(page).toHaveLength(50);
        expect(page[0].id).toBe("note-500");
        expect(JSON.stringify(page).length).toBeLessThan(10000);
        expect(store.getRecord("large-notes", "notes", page[0].id).content).toBe(content);
    });

    it("创建重复 ID 抛出冲突错误，非法参数 fail-fast 抛校验错误", () => {
        const detail = store.createApp({
            id: "notes",
            name: "随手记",
            icon: "📝",
            html: "<!DOCTYPE html><html><body><h1>Notes</h1></body></html>",
            collections: { items: { description: "笔记项" } },
        });
        expect(detail.manifest.id).toBe("notes");
        expect(detail.manifest.name).toBe("随手记");
        expect(detail.collectionCounts).toEqual({ items: 0 });

        expect(() =>
            store.createApp({
                id: "notes",
                name: "重复",
                html: "<p>dup</p>",
            }),
        ).toThrow(SpaceConflictError);

        expect(() =>
            store.createApp({ id: "../escape", name: "bad", html: "<p>x</p>" }),
        ).toThrow(SpaceValidationError);

        expect(() =>
            store.createApp({ id: "empty-html", name: "空", html: "   " }),
        ).toThrow(SpaceValidationError);

        expect(() => store.getApp("missing")).toThrow(SpaceNotFoundError);
    });

    it("支持 update 元信息/html 与 edits 局部精确 patch", () => {
        store.createApp({
            id: "counter",
            name: "计数器",
            html: "<!DOCTYPE html><html><body><h1>Count: 0</h1><button id='inc'>+1</button></body></html>",
        });

        const patched = store.updateApp("counter", {
            pinned: true,
            edits: [
                { oldText: "<h1>Count: 0</h1>", newText: "<h1>Total: 0</h1>" },
                { oldText: ">+1<", newText: ">增加<" },
            ],
        });
        expect(patched.uiUpdated).toBe(true);
        expect(patched.metaUpdated).toBe(true);
        expect(patched.detail.manifest.pinned).toBe(true);
        expect(patched.detail.html).toContain("<h1>Total: 0</h1>");
        expect(patched.detail.html).toContain(">增加<");

        expect(() =>
            store.updateApp("counter", { edits: [{ oldText: "NOT_FOUND", newText: "X" }] }),
        ).toThrow(SpaceValidationError);

        expect(() =>
            store.updateApp("counter", {
                html: "<p>full</p>",
                edits: [{ oldText: "Total", newText: "Sum" }],
            }),
        ).toThrow(SpaceValidationError);

        store.updateApp("counter", { collections: { items: { description: "项" } } });
        expect(store.getApp("counter").manifest.collections).toEqual({ items: { description: "项" } });
        store.updateApp("counter", { collections: null });
        expect(store.getApp("counter").manifest.collections).toBeUndefined();

        // 乐观锁：expectedRevision 不匹配时拒绝覆盖并抛 409 冲突
        const latestRevision = store.getApp("counter").manifest.revision;
        expect(() =>
            store.updateApp("counter", {
                expectedRevision: latestRevision - 1,
                html: "<p>stale overwrite</p>",
            }),
        ).toThrow(SpaceConflictError);
        expect(store.getApp("counter").html).not.toContain("stale overwrite");

        const okRes = store.updateApp("counter", {
            expectedRevision: latestRevision,
            html: "<p>fresh update</p>",
        });
        expect(okRes.detail.html).toBe("<p>fresh update</p>");
    });

    it("不接受缺失 revision 的 manifest", () => {
        store.createApp({ id: "invalid-manifest", name: "Invalid", html: "<p>valid</p>" });
        const file = join(dir, "invalid-manifest", "manifest.json");
        const manifest = JSON.parse(readFileSync(file, "utf8"));
        delete manifest.revision;
        writeFileSync(file, JSON.stringify(manifest));
        expect(() => store.getApp("invalid-manifest")).toThrow(SpaceValidationError);
    });

    it("同一毫秒内源码版本与更新时间单调推进；业务数据不影响源码 revision", () => {
        vi.useFakeTimers();
        vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
        try {
            const initial = store.createApp({ id: "revision-test", name: "Revision", html: "<p>v1</p>" }).manifest;
            store.createRecord("revision-test", "items", { value: 1 });
            const afterData = store.getApp("revision-test").manifest;
            expect(afterData.revision).toBe(initial.revision);
            expect(afterData.updatedAt > initial.updatedAt).toBe(true);
            const edited = store.updateApp("revision-test", { expectedRevision: initial.revision, html: "<p>v2</p>" }).detail.manifest;
            expect(edited.revision).toBe(initial.revision + 1);
            expect(edited.updatedAt > afterData.updatedAt).toBe(true);
            expect(() => store.updateApp("revision-test", { expectedRevision: initial.revision, html: "<p>stale</p>" })).toThrow(SpaceConflictError);
            expect(store.getApp("revision-test").html).toBe("<p>v2</p>");
            expect(() => store.setKv("revision-test", ".", 1)).toThrow(SpaceValidationError);
            expect(() => store.setKv("revision-test", "..", 1)).toThrow(SpaceValidationError);
        } finally {
            vi.useRealTimers();
        }
    });

    it("listApps 按置顶优先、updatedAt 倒序排列", () => {
        store.createApp({ id: "a", name: "A", html: "<p>a</p>" });
        store.createApp({ id: "b", name: "B", html: "<p>b</p>", pinned: true });
        store.createApp({ id: "c", name: "C", html: "<p>c</p>" });

        const list = store.listApps();
        expect(list[0].id).toBe("b");
        expect(list[0].pinned).toBe(true);
        expect(list.map((x) => x.id).sort()).toEqual(["a", "b", "c"]);
    });

    it("集合 CRUD、查询过滤/排序/limit 与严格 limit 校验", () => {
        store.createApp({
            id: "ledger",
            name: "记账本",
            html: "<p>ledger</p>",
            collections: { entries: { description: "账目" } },
        });

        const r1 = store.createRecord("ledger", "entries", { title: "午餐", amount: 35, tag: "food" }, "e1");
        expect(r1.id).toBe("e1");
        store.createRecord("ledger", "entries", { title: "地铁", amount: 6, tag: "transit" }, "e2");
        store.createRecord("ledger", "entries", { title: "晚餐", amount: 68, tag: "food" }, "e3");

        const foodSorted = store.queryRecords("ledger", "entries", {
            where: { tag: "food" },
            sort: "-amount",
        });
        expect(foodSorted.map((r) => r.id)).toEqual(["e3", "e1"]);

        const searched = store.queryRecords("ledger", "entries", { q: "地铁", limit: 1 });
        expect(searched.map((r) => r.id)).toEqual(["e2"]);

        for (const badLimit of [0, -2, 1.5, Number.NaN]) {
            expect(() => store.queryRecords("ledger", "entries", { limit: badLimit })).toThrow(SpaceValidationError);
        }

        const updated = store.updateRecord("ledger", "entries", "e1", { amount: 40 });
        expect(updated.amount).toBe(40);
        expect(store.getRecord("ledger", "entries", "e1").amount).toBe(40);

        expect(() =>
            store.batchData("ledger", [
                { op: "create", collection: "entries", id: "e4", data: { title: "咖啡", amount: 25 } },
                { op: "remove", collection: "entries", id: "non-existent" },
            ]),
        ).toThrow(SpaceNotFoundError);
        expect(store.queryRecords("ledger", "entries").some((r) => r.id === "e4")).toBe(false);

        const batchRes = store.batchData("ledger", [
            { op: "create", collection: "entries", id: "e4", data: { title: "咖啡", amount: 25 } },
            { op: "update", collection: "entries", id: "e2", data: { amount: 8 } },
            { op: "remove", collection: "entries", id: "e3" },
        ]);
        expect(batchRes.applied).toBe(3);
        expect(batchRes.createdIds).toEqual(["e4"]);
        expect(store.queryRecords("ledger", "entries").map((r) => r.id).sort()).toEqual(["e1", "e2", "e4"]);

        expect(() => store.createRecord("ledger", "_kv", { a: 1 })).toThrow(SpaceValidationError);

        // delete_where 单条原子条件级联删除（不受记录数量上限限制）
        for (let i = 0; i < 250; i++) {
            store.createRecord("ledger", "entries", { title: `item-${i}`, colId: "col_target" }, `bulk_${i}`);
        }
        const cascadeRes = store.batchData("ledger", [
            { op: "delete_where", collection: "entries", where: { colId: "col_target" } },
        ]);
        expect(cascadeRes.applied).toBe(1);
        expect(store.queryRecords("ledger", "entries", { where: { colId: "col_target" } })).toEqual([]);
        expect(store.queryRecords("ledger", "entries").map((r) => r.id).sort()).toEqual(["e1", "e2", "e4"]);
    });

    it("跨集合 batch 第二集合写盘失败时回滚第一集合（含已存在与新建文件），杜绝部分提交", () => {
        let failTarget = "";
        const faultStore = createSpacesStore({
            dataDir: dir,
            writeFile: (filePath, content) => {
                if (failTarget && filePath.endsWith(failTarget)) {
                    throw new Error(`simulated disk failure on ${failTarget}`);
                }
                writeFileAtomicSync(filePath, content);
            },
        });

        faultStore.createApp({ id: "txapp", name: "事务测试", html: "<p>tx</p>" });

        failTarget = "second.json";
        expect(() =>
            faultStore.batchData("txapp", [
                { op: "create", collection: "first", id: "f1", data: { v: 1 } },
                { op: "create", collection: "second", id: "s1", data: { v: 2 } },
            ]),
        ).toThrow(/simulated disk failure/);
        expect(faultStore.queryRecords("txapp", "first")).toEqual([]);
        expect(faultStore.queryRecords("txapp", "second")).toEqual([]);
        expect(existsSync(join(dir, "txapp", "data", "first.json"))).toBe(false);

        failTarget = "";
        faultStore.createRecord("txapp", "first", { v: 10 }, "f0");
        failTarget = "second.json";
        expect(() =>
            faultStore.batchData("txapp", [
                { op: "create", collection: "first", id: "f2", data: { v: 20 } },
                { op: "create", collection: "second", id: "s2", data: { v: 30 } },
            ]),
        ).toThrow(/simulated disk failure/);
        expect(faultStore.queryRecords("txapp", "first").map((r) => r.id)).toEqual(["f0"]);
        expect(faultStore.queryRecords("txapp", "second")).toEqual([]);
    });

    it("createApp 与 updateApp 写盘中途失败时回滚不留半残状态", () => {
        let failTarget = "";
        const faultStore = createSpacesStore({
            dataDir: dir,
            writeFile: (filePath, content) => {
                if (failTarget && filePath.endsWith(failTarget)) {
                    throw new Error(`simulated disk failure on ${failTarget}`);
                }
                writeFileAtomicSync(filePath, content);
            },
        });

        failTarget = "index.html";
        expect(() =>
            faultStore.createApp({ id: "clean-create", name: "测试", html: "<p>v1</p>" }),
        ).toThrow(/simulated disk failure/);
        expect(existsSync(join(dir, "clean-create"))).toBe(false);

        failTarget = "";
        faultStore.createApp({ id: "clean-create", name: "测试", html: "<p>v1</p>" });

        failTarget = "manifest.json";
        expect(() =>
            faultStore.updateApp("clean-create", { name: "改名", html: "<p>v2</p>" }),
        ).toThrow(/simulated disk failure/);
        failTarget = "";
        expect(faultStore.getApp("clean-create").html).toBe("<p>v1</p>");
        expect(faultStore.getApp("clean-create").manifest.name).toBe("测试");
    });

    it("单记录 createRecord/updateRecord/deleteRecord 在 manifest 写盘失败时回滚集合文件，重试不产生重复记录", () => {
        let failManifest = false;
        const faultStore = createSpacesStore({
            dataDir: dir,
            writeFile: (filePath, content) => {
                if (failManifest && filePath.endsWith("manifest.json")) {
                    throw new Error("simulated manifest write failure");
                }
                writeFileAtomicSync(filePath, content);
            },
        });

        faultStore.createApp({ id: "rec-tx", name: "记录事务", html: "<p>rec</p>" });

        failManifest = true;
        expect(() => faultStore.createRecord("rec-tx", "items", { title: "A" })).toThrow(/simulated manifest write failure/);
        expect(faultStore.queryRecords("rec-tx", "items")).toEqual([]);
        expect(existsSync(join(dir, "rec-tx", "data", "items.json"))).toBe(false);

        failManifest = false;
        const created = faultStore.createRecord("rec-tx", "items", { title: "A" });
        expect(faultStore.queryRecords("rec-tx", "items")).toHaveLength(1);

        failManifest = true;
        expect(() => faultStore.createRecord("rec-tx", "items", { title: "B" })).toThrow(/simulated manifest write failure/);
        expect(faultStore.queryRecords("rec-tx", "items").map((r) => r.title)).toEqual(["A"]);

        expect(() => faultStore.updateRecord("rec-tx", "items", created.id, { title: "A-new" })).toThrow(/simulated manifest write failure/);
        expect(faultStore.getRecord("rec-tx", "items", created.id).title).toBe("A");

        expect(() => faultStore.deleteRecord("rec-tx", "items", created.id)).toThrow(/simulated manifest write failure/);
        expect(faultStore.getRecord("rec-tx", "items", created.id).title).toBe("A");
    });

    it("KV 读写删与 deleteApp 物理清理", () => {
        store.createApp({ id: "kvapp", name: "KV", html: "<p>kv</p>" });
        expect(store.getKv("kvapp", "tab")).toBeNull();
        store.setKv("kvapp", "tab", "summary");
        store.setKv("kvapp", "filters", { done: false });
        expect(store.getKv("kvapp", "tab")).toBe("summary");
        expect(store.getAllKv("kvapp")).toEqual({ tab: "summary", filters: { done: false } });

        store.deleteKv("kvapp", "tab");
        expect(store.getKv("kvapp", "tab")).toBeNull();

        store.deleteApp("kvapp");
        expect(store.listApps()).toEqual([]);
        expect(() => store.getApp("kvapp")).toThrow(SpaceNotFoundError);
    });
});
