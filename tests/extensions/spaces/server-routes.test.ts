import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { configureSpacesEvents, SPACES_CHANGED_EVENT } from "@/extensions/spaces/events.js";
import { createSpacesRoutes } from "@/extensions/spaces/server-routes.js";
import { createSpacesStore } from "@/extensions/spaces/store.js";

describe("spaces HTTP API 路由与实时事件广播", () => {
    let dir: string;
    let app: Hono;
    let events: Array<{ event: string; data: any }>;

    beforeEach(() => {
        dir = mkdtempSync(join(tmpdir(), "spaces-routes-test-"));
        events = [];
        configureSpacesEvents({
            broadcast: (input) => {
                events.push({ event: input.event, data: input.data });
            },
        });
        const store = createSpacesStore({ dataDir: dir });
        app = new Hono();
        app.route("/api/extensions/spaces", createSpacesRoutes(store));
    });

    afterEach(() => {
        rmSync(dir, { recursive: true, force: true });
    });

    it("覆盖应用全生命周期、数据 CRUD/batch、KV 与正确状态码", async () => {
        const createRes = await app.request("/api/extensions/spaces/apps", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
                id: "my-board",
                name: "任务看板",
                html: "<!DOCTYPE html><html><head><title>任务看板</title></head><body></body></html>",
            }),
        });
        expect(createRes.status).toBe(201);
        const created = ((await createRes.json()) as any).payload;
        expect(created.manifest.id).toBe("my-board");
        expect(events.at(-1)?.event).toBe(SPACES_CHANGED_EVENT);
        expect(events.at(-1)?.data).toMatchObject({ appId: "my-board", kind: "app_created" });

        const dupRes = await app.request("/api/extensions/spaces/apps", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ id: "my-board", name: "重复", html: "<p>dup</p>" }),
        });
        expect(dupRes.status).toBe(409);

        const patchRes = await app.request("/api/extensions/spaces/apps/my-board", {
            method: "PATCH",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
                name: "迭代看板",
                edits: [{ oldText: "<title>任务看板</title>", newText: "<title>迭代看板</title>" }],
            }),
        });
        expect(patchRes.status).toBe(200);
        expect(events.at(-1)?.data).toMatchObject({ appId: "my-board", kind: "ui_updated" });

        const stalePatchRes = await app.request("/api/extensions/spaces/apps/my-board", {
            method: "PATCH",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
                expectedRevision: created.manifest.revision,
                html: "<p>stale</p>",
            }),
        });
        expect(stalePatchRes.status).toBe(409);

        const addCardRes = await app.request("/api/extensions/spaces/apps/my-board/db/cards", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ boardId: "board_default", columnId: "col_todo", title: "测试卡片", order: 1 }),
        });
        expect(addCardRes.status).toBe(201);
        const cardId = ((await addCardRes.json()) as any).payload.record.id;
        expect(events.at(-1)?.data).toMatchObject({
            appId: "my-board",
            kind: "data_changed",
            collection: "cards",
        });

        const where = encodeURIComponent(JSON.stringify({ columnId: "col_todo" }));
        const queryRes = await app.request(`/api/extensions/spaces/apps/my-board/db/cards?where=${where}&q=测试&limit=5`);
        expect(queryRes.status).toBe(200);
        const records = ((await queryRes.json()) as any).payload.records;
        expect(records).toHaveLength(1);
        expect(records[0].id).toBe(cardId);

        const projection = await app.request("/api/extensions/spaces/apps/my-board/db/cards?offset=0&limit=1&fields=%5B%22title%22%5D");
        expect(projection.status).toBe(200);
        const projected = ((await projection.json()) as any).payload.records[0];
        expect(projected).toMatchObject({ id: cardId, title: "测试卡片" });
        expect(projected).not.toHaveProperty("columnId");
        expect((await app.request("/api/extensions/spaces/apps/my-board/db/cards?offset=1")).status).toBe(200);
        for (const suffix of ["offset=-1", "offset=1.5", "fields=no", "fields=%5B1%5D", "fields=%5B%22__proto__%22%5D"]) {
            expect((await app.request("/api/extensions/spaces/apps/my-board/db/cards?" + suffix)).status).toBe(400);
        }

        const badWhere = await app.request("/api/extensions/spaces/apps/my-board/db/cards?where=not-json");
        expect(badWhere.status).toBe(400);

        for (const badLimit of ["abc", "0", "-1", "1.5"]) {
            const badLimitRes = await app.request(
                `/api/extensions/spaces/apps/my-board/db/cards?limit=${encodeURIComponent(badLimit)}`,
            );
            expect(badLimitRes.status, badLimit).toBe(400);
        }

        const batchRes = await app.request("/api/extensions/spaces/apps/my-board/db/batch", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
                ops: [{ op: "update", collection: "cards", id: cardId, data: { columnId: "col_done" } }],
            }),
        });
        expect(batchRes.status).toBe(200);

        const kvPut = await app.request("/api/extensions/spaces/apps/my-board/kv/activeBoardId", {
            method: "PUT",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ value: "board_default" }),
        });
        expect(kvPut.status).toBe(200);
        expect(events.at(-1)?.data).toMatchObject({
            appId: "my-board",
            kind: "data_changed",
            collection: "_kv",
        });

        const kvGet = await app.request("/api/extensions/spaces/apps/my-board/kv/activeBoardId");
        expect(((await kvGet.json()) as any).payload.value).toBe("board_default");

        const kvDel = await app.request("/api/extensions/spaces/apps/my-board/kv/activeBoardId", {
            method: "DELETE",
        });
        expect(kvDel.status).toBe(200);
        expect(events.at(-1)?.data).toMatchObject({
            appId: "my-board",
            kind: "data_changed",
            collection: "_kv",
        });

        const delRes = await app.request("/api/extensions/spaces/apps/my-board", { method: "DELETE" });
        expect(delRes.status).toBe(200);
        expect(events.at(-1)?.data).toMatchObject({ appId: "my-board", kind: "app_deleted" });

        const missingRes = await app.request("/api/extensions/spaces/apps/my-board");
        expect(missingRes.status).toBe(404);
    });
});
