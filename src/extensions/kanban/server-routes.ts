/**
 * 看板扩展 HTTP API（挂载在 /api/extensions/kanban）。
 */
import { Hono, type Context } from "hono";
import { fail, reply, type ExtensionLogger } from "@seedagent/sdk";
import { broadcastKanbanChanged } from "./events.js";
import {
    getDefaultKanbanStore,
    KanbanNotFoundError,
    KanbanValidationError,
    type KanbanStore,
} from "./store.js";

async function parseJsonObject(c: Context): Promise<Record<string, unknown> | null> {
    try {
        const body = await c.req.json();
        if (!body || typeof body !== "object" || Array.isArray(body)) {
            return null;
        }
        return body as Record<string, unknown>;
    } catch {
        return null;
    }
}

function isValidationError(err: unknown): err is Error {
    return (
        err instanceof KanbanValidationError ||
        (err instanceof Error && err.name === "KanbanValidationError")
    );
}

function isNotFoundError(err: unknown): err is Error {
    return (
        err instanceof KanbanNotFoundError ||
        (err instanceof Error && err.name === "KanbanNotFoundError")
    );
}

function handleError(c: Context, err: unknown, log?: Pick<ExtensionLogger, "error">) {
    if (isValidationError(err)) {
        return fail(c, err.message, 400);
    }
    if (isNotFoundError(err)) {
        return fail(c, err.message, 404);
    }
    (log?.error ?? console.error)(
        `Kanban route error: ${err instanceof Error ? err.message : String(err)}`,
        "kanban",
    );
    return fail(c, "内部错误", 500);
}

export function createKanbanRoutes(
    store: KanbanStore = getDefaultKanbanStore(),
    log?: Pick<ExtensionLogger, "error">,
): Hono {
    const app = new Hono();

    // ─── 看板 ───────────────────────────────────────────────────────────────

    app.get("/boards", (c) => {
        try {
            return reply(c, store.listBoards());
        } catch (err) {
            return handleError(c, err, log);
        }
    });

    app.post("/boards", async (c) => {
        const body = await parseJsonObject(c);
        if (!body) return fail(c, "请求体必须是 JSON 对象", 400);
        try {
            const res = store.createBoard(body as any);
            broadcastKanbanChanged({
                boardId: res.board.id,
                rev: res.rev,
                epoch: res.epoch,
                action: "board_created",
            });
            return reply(c, res, 201);
        } catch (err) {
            return handleError(c, err, log);
        }
    });

    app.get("/boards/:boardId", (c) => {
        try {
            return reply(c, store.getBoard(c.req.param("boardId")));
        } catch (err) {
            return handleError(c, err, log);
        }
    });

    app.patch("/boards/:boardId", async (c) => {
        const body = await parseJsonObject(c);
        if (!body) return fail(c, "请求体必须是 JSON 对象", 400);
        try {
            const boardId = c.req.param("boardId");
            const res = store.updateBoard(boardId, body as any);
            if (res.changed) {
                broadcastKanbanChanged({
                    boardId,
                    rev: res.rev,
                    epoch: res.epoch,
                    action: "board_updated",
                });
            }
            return reply(c, { epoch: res.epoch, rev: res.rev, board: res.board });
        } catch (err) {
            return handleError(c, err, log);
        }
    });

    app.delete("/boards/:boardId", (c) => {
        try {
            const boardId = c.req.param("boardId");
            const res = store.deleteBoard(boardId);
            broadcastKanbanChanged({
                boardId,
                rev: res.rev,
                epoch: res.epoch,
                action: "board_deleted",
            });
            return reply(c, res);
        } catch (err) {
            return handleError(c, err, log);
        }
    });

    // ─── 列 ────────────────────────────────────────────────────────────────

    app.post("/boards/:boardId/columns", async (c) => {
        const body = await parseJsonObject(c);
        if (!body) return fail(c, "请求体必须是 JSON 对象", 400);
        try {
            const boardId = c.req.param("boardId");
            const res = store.createColumn(boardId, body as any);
            broadcastKanbanChanged({
                boardId,
                rev: res.rev,
                epoch: res.epoch,
                action: "column_created",
            });
            return reply(c, res, 201);
        } catch (err) {
            return handleError(c, err, log);
        }
    });

    app.post("/boards/:boardId/columns/reorder", async (c) => {
        const body = await parseJsonObject(c);
        if (!body) return fail(c, "请求体必须是 JSON 对象", 400);
        try {
            const boardId = c.req.param("boardId");
            const res = store.reorderColumns(boardId, body.columnIds as string[]);
            broadcastKanbanChanged({
                boardId,
                rev: res.rev,
                epoch: res.epoch,
                action: "columns_reordered",
            });
            return reply(c, res);
        } catch (err) {
            return handleError(c, err, log);
        }
    });

    app.patch("/boards/:boardId/columns/:columnId", async (c) => {
        const body = await parseJsonObject(c);
        if (!body) return fail(c, "请求体必须是 JSON 对象", 400);
        try {
            const boardId = c.req.param("boardId");
            const columnId = c.req.param("columnId");
            const res = store.updateColumn(boardId, columnId, body as any);
            if (res.changed) {
                broadcastKanbanChanged({
                    boardId,
                    rev: res.rev,
                    epoch: res.epoch,
                    action: "column_updated",
                });
            }
            return reply(c, { epoch: res.epoch, rev: res.rev, column: res.column, board: res.board });
        } catch (err) {
            return handleError(c, err, log);
        }
    });

    app.delete("/boards/:boardId/columns/:columnId", (c) => {
        try {
            const boardId = c.req.param("boardId");
            const columnId = c.req.param("columnId");
            const moveCardsTo = c.req.query("moveCardsTo");
            const res = store.deleteColumn(boardId, columnId, { moveCardsTo });
            broadcastKanbanChanged({
                boardId,
                rev: res.rev,
                epoch: res.epoch,
                action: "column_deleted",
            });
            return reply(c, res);
        } catch (err) {
            return handleError(c, err, log);
        }
    });

    // ─── 卡片 ───────────────────────────────────────────────────────────────

    app.post("/boards/:boardId/cards", async (c) => {
        const body = await parseJsonObject(c);
        if (!body) return fail(c, "请求体必须是 JSON 对象", 400);
        try {
            const boardId = c.req.param("boardId");
            const res = store.createCard(boardId, body as any);
            broadcastKanbanChanged({
                boardId,
                rev: res.rev,
                epoch: res.epoch,
                action: "card_created",
            });
            return reply(c, res, 201);
        } catch (err) {
            return handleError(c, err, log);
        }
    });

    app.patch("/boards/:boardId/cards/:cardId", async (c) => {
        const body = await parseJsonObject(c);
        if (!body) return fail(c, "请求体必须是 JSON 对象", 400);
        try {
            const boardId = c.req.param("boardId");
            const cardId = c.req.param("cardId");
            const res = store.updateCard(boardId, cardId, body as any);
            if (res.changed) {
                broadcastKanbanChanged({
                    boardId,
                    rev: res.rev,
                    epoch: res.epoch,
                    action: "card_updated",
                });
            }
            return reply(c, { epoch: res.epoch, rev: res.rev, card: res.card, board: res.board });
        } catch (err) {
            return handleError(c, err, log);
        }
    });

    app.post("/boards/:boardId/cards/:cardId/move", async (c) => {
        const body = await parseJsonObject(c);
        if (!body) return fail(c, "请求体必须是 JSON 对象", 400);
        try {
            const boardId = c.req.param("boardId");
            const cardId = c.req.param("cardId");
            const res = store.moveCard(boardId, cardId, body as any);
            broadcastKanbanChanged({
                boardId,
                rev: res.rev,
                epoch: res.epoch,
                action: "card_moved",
            });
            return reply(c, res);
        } catch (err) {
            return handleError(c, err, log);
        }
    });

    app.post("/boards/:boardId/cards/:cardId/checklist/:itemId/toggle", (c) => {
        try {
            const boardId = c.req.param("boardId");
            const cardId = c.req.param("cardId");
            const itemId = c.req.param("itemId");
            const res = store.toggleChecklistItem(boardId, cardId, itemId);
            broadcastKanbanChanged({
                boardId,
                rev: res.rev,
                epoch: res.epoch,
                action: "card_checklist_toggled",
            });
            return reply(c, res);
        } catch (err) {
            return handleError(c, err, log);
        }
    });

    app.delete("/boards/:boardId/cards/:cardId", (c) => {
        try {
            const boardId = c.req.param("boardId");
            const cardId = c.req.param("cardId");
            const res = store.deleteCard(boardId, cardId);
            broadcastKanbanChanged({
                boardId,
                rev: res.rev,
                epoch: res.epoch,
                action: "card_deleted",
            });
            return reply(c, res);
        } catch (err) {
            return handleError(c, err, log);
        }
    });

    return app;
}
