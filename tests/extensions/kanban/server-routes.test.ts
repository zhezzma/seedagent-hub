import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Hono } from "hono";
import { createKanbanStore } from "@/extensions/kanban/store.js";

import { configureKanbanEvents } from "@/extensions/kanban/events.js";
import { createKanbanRoutes } from "@/extensions/kanban/server-routes.js";

const broadcastSpy = vi.fn();

function jsonReq(body: unknown, method = "POST"): RequestInit {
    return {
        method,
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
    };
}

async function readJson(res: Response): Promise<any> {
    return (await res.json()) as any;
}

describe("Kanban HTTP 路由", () => {
    let dir: string;
    let app: Hono;

    beforeEach(() => {
        broadcastSpy.mockReset();
        configureKanbanEvents({ broadcast: broadcastSpy });
        dir = mkdtempSync(join(tmpdir(), "kanban-routes-test-"));
        const store = createKanbanStore(join(dir, "boards.json"));
        app = new Hono().route("/", createKanbanRoutes(store, { error: vi.fn() }));
    });

    afterEach(() => {
        rmSync(dir, { recursive: true, force: true });
    });

    it("GET /boards 返回默认看板列表与 epoch", async () => {
        const res = await app.request("/boards");
        expect(res.status).toBe(200);
        const body = await readJson(res);
        expect(body.ok).toBe(true);
        expect(typeof body.payload.epoch).toBe("string");
        expect(body.payload.boards).toHaveLength(1);
        expect(body.payload.boards[0].name).toBe("默认看板");
    });

    it("POST / PATCH / 空 PATCH / DELETE /boards 生命周期与 WS 广播携带 epoch", async () => {
        const res = await app.request("/boards", jsonReq({ name: "产品路线图", description: "2026" }));
        expect(res.status).toBe(201);
        const body = await readJson(res);
        const createdId = body.payload.board.id as string;

        await vi.waitFor(() => {
            expect(broadcastSpy).toHaveBeenCalledWith(
                expect.objectContaining({
                    sessionId: "*",
                    event: "ext.kanban_changed",
                    data: expect.objectContaining({
                        boardId: createdId,
                        epoch: body.payload.epoch,
                        action: "board_created",
                    }),
                }),
            );
        });

        // 空 PATCH 不递增 rev 且不广播
        broadcastSpy.mockReset();
        const revBefore = body.payload.rev as number;
        const noopPatch = await app.request(`/boards/${createdId}`, jsonReq({}, "PATCH"));
        expect(noopPatch.status).toBe(200);
        expect((await readJson(noopPatch)).payload.rev).toBe(revBefore);
        expect(broadcastSpy).not.toHaveBeenCalled();

        const patchRes = await app.request(
            `/boards/${createdId}`,
            jsonReq({ name: "产品路线图 v2", description: "更新描述" }, "PATCH"),
        );
        expect(patchRes.status).toBe(200);
        expect((await readJson(patchRes)).payload.board.name).toBe("产品路线图 v2");

        const delRes = await app.request(`/boards/${createdId}`, { method: "DELETE" });
        expect(delRes.status).toBe(200);
        expect((await readJson(delRes)).payload.deleted).toBe(createdId);

        const afterDel = await app.request(`/boards/${createdId}`);
        expect(afterDel.status).toBe(404);
    });

    it("非 JSON/非对象 body、非法字段返回 400；未知资源返回 404；500 错误不泄露宿主机路径", async () => {
        const badJson = await app.request("/boards", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: "{broken",
        });
        expect(badJson.status).toBe(400);

        for (const nonObj of [[], null, "hello"]) {
            const res = await app.request("/boards", jsonReq(nonObj));
            expect(res.status).toBe(400);
        }

        const nullColumn = await app.request("/boards", jsonReq({ name: "BadCols", columns: [null] }));
        expect(nullColumn.status).toBe(400);

        const missing = await app.request("/boards/no-such-board");
        expect(missing.status).toBe(404);

        // 模拟 I/O 500 异常，确保响应体不泄露服务器路径
        const brokenDirPath = join(dir, "secret-host-path-dir");
        mkdirSync(brokenDirPath);
        const brokenApp = new Hono().route("/", createKanbanRoutes(createKanbanStore(brokenDirPath), { error: vi.fn() }));
        const errRes = await brokenApp.request("/boards");
        expect(errRes.status).toBe(500);
        const errBody = await readJson(errRes);
        expect(errBody.ok).toBe(false);
        expect(errBody.error).toBe("内部错误");
        expect(errBody.error).not.toContain("secret-host-path-dir");
    });

    it("支持列 CRUD、列重排序、删列迁移卡片以及卡片全套操作（含非法 columnId 返回 400）", async () => {
        const listRes = await app.request("/boards");
        const boardId = (await readJson(listRes)).payload.boards[0].id as string;

        const boardRes = await app.request(`/boards/${boardId}`);
        const initialBoard = (await readJson(boardRes)).payload.board;
        const [col0, col1] = initialBoard.columns;

        const addColRes = await app.request(
            `/boards/${boardId}/columns`,
            jsonReq({ title: "测试验收", color: "primary", wipLimit: 4 }),
        );
        expect(addColRes.status).toBe(201);
        const newCol = (await readJson(addColRes)).payload.column;

        const editColRes = await app.request(
            `/boards/${boardId}/columns/${newCol.id}`,
            jsonReq({ title: "QA 验收", wipLimit: 5 }, "PATCH"),
        );
        expect(editColRes.status).toBe(200);

        const currentCols = (await readJson(await app.request(`/boards/${boardId}`))).payload.board
            .columns as Array<{ id: string }>;
        const reorderRes = await app.request(
            `/boards/${boardId}/columns/reorder`,
            jsonReq({ columnIds: [...currentCols.map((c) => c.id)].reverse() }),
        );
        expect(reorderRes.status).toBe(200);
        expect((await readJson(reorderRes)).payload.board.columns[0].id).toBe(newCol.id);

        const cardRes = await app.request(
            `/boards/${boardId}/cards`,
            jsonReq({
                columnId: col0.id,
                title: "修复移动端抽屉溢出",
                priority: "urgent",
                tags: ["mobile", "bug"],
                checklist: [{ text: "检查 iOS Safari" }],
            }),
        );
        expect(cardRes.status).toBe(201);
        const card = (await readJson(cardRes)).payload.card;

        // PATCH 卡片传入空 columnId 应返回 400（而非 404）
        const badColPatch = await app.request(
            `/boards/${boardId}/cards/${card.id}`,
            jsonReq({ columnId: "" }, "PATCH"),
        );
        expect(badColPatch.status).toBe(400);

        const patchCardRes = await app.request(
            `/boards/${boardId}/cards/${card.id}`,
            jsonReq({ title: "修复移动端抽屉溢出（已核实）", assignee: "coder" }, "PATCH"),
        );
        expect(patchCardRes.status).toBe(200);

        const chkId = card.checklist[0].id;
        const toggleRes = await app.request(
            `/boards/${boardId}/cards/${card.id}/checklist/${chkId}/toggle`,
            { method: "POST" },
        );
        expect(toggleRes.status).toBe(200);
        expect((await readJson(toggleRes)).payload.card.checklist[0].done).toBe(true);

        const moveRes = await app.request(
            `/boards/${boardId}/cards/${card.id}/move`,
            jsonReq({ targetColumnId: newCol.id, targetIndex: 0 }),
        );
        expect(moveRes.status).toBe(200);

        const delColRes = await app.request(
            `/boards/${boardId}/columns/${newCol.id}?moveCardsTo=${encodeURIComponent(col1.id)}`,
            { method: "DELETE" },
        );
        expect(delColRes.status).toBe(200);
        expect(
            (await readJson(delColRes)).payload.board.cards.find((c: any) => c.id === card.id)?.columnId,
        ).toBe(col1.id);

        const delCardRes = await app.request(`/boards/${boardId}/cards/${card.id}`, { method: "DELETE" });
        expect(delCardRes.status).toBe(200);
    });
});
