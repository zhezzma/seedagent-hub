/**
 * 空间扩展 HTTP API（挂载在 /api/extensions/spaces）。
 */
import { Hono, type Context } from "hono";
import { fail, reply, type ExtensionLogger } from "@seedagent/sdk";
import { broadcastSpacesChanged } from "./events.js";
import {
    getDefaultSpacesStore,
    SpaceConflictError,
    SpaceNotFoundError,
    SpaceValidationError,
    type SpacesStore,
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

function handleError(c: Context, err: unknown, log?: Pick<ExtensionLogger, "error">) {
    if (err instanceof SpaceValidationError) {
        return fail(c, err.message, 400);
    }
    if (err instanceof SpaceNotFoundError) {
        return fail(c, err.message, 404);
    }
    if (err instanceof SpaceConflictError) {
        return fail(c, err.message, 409);
    }
    (log?.error ?? console.error)(
        `Spaces route error: ${err instanceof Error ? err.message : String(err)}`,
        "spaces",
    );
    return fail(c, err instanceof Error ? err.message : "内部错误", 500);
}

export function createSpacesRoutes(
    store: SpacesStore = getDefaultSpacesStore(),
    log?: Pick<ExtensionLogger, "error">,
): Hono {
    const app = new Hono();

    // ─── 应用管理 ────────────────────────────────────────────────────────────

    app.get("/apps", (c) => {
        try {
            return reply(c, { apps: store.listApps() });
        } catch (err) {
            return handleError(c, err, log);
        }
    });

    app.post("/apps", async (c) => {
        const body = await parseJsonObject(c);
        if (!body) return fail(c, "请求体必须是 JSON 对象", 400);
        try {
            const detail = store.createApp(body as any);
            broadcastSpacesChanged({ appId: detail.manifest.id, kind: "app_created" });
            return reply(c, detail, 201);
        } catch (err) {
            return handleError(c, err, log);
        }
    });

    app.get("/apps/:appId", (c) => {
        try {
            return reply(c, store.getApp(c.req.param("appId")));
        } catch (err) {
            return handleError(c, err, log);
        }
    });

    app.patch("/apps/:appId", async (c) => {
        const body = await parseJsonObject(c);
        if (!body) return fail(c, "请求体必须是 JSON 对象", 400);
        try {
            const appId = c.req.param("appId");
            const { detail, uiUpdated, metaUpdated } = store.updateApp(appId, body as any);
            if (uiUpdated) {
                broadcastSpacesChanged({ appId, kind: "ui_updated" });
            } else if (metaUpdated) {
                broadcastSpacesChanged({ appId, kind: "app_updated" });
            }
            return reply(c, detail);
        } catch (err) {
            return handleError(c, err, log);
        }
    });

    app.get("/apps/:appId/history", (c) => {
        try {
            return reply(c, store.listHistory(c.req.param("appId")));
        } catch (err) {
            return handleError(c, err, log);
        }
    });

    app.get("/apps/:appId/history/:revision", (c) => {
        try {
            return reply(c, store.getVersion(c.req.param("appId"), Number(c.req.param("revision"))));
        } catch (err) {
            return handleError(c, err, log);
        }
    });

    app.post("/apps/:appId/history/:revision/restore", async (c) => {
        const body = await parseJsonObject(c);
        if (!body || typeof body.expectedRevision !== "number") return fail(c, "恢复历史版本必须提供 expectedRevision", 400);
        try {
            const appId = c.req.param("appId");
            const detail = store.restoreVersion(appId, Number(c.req.param("revision")), body.expectedRevision);
            broadcastSpacesChanged({ appId, kind: "ui_updated" });
            return reply(c, detail);
        } catch (err) {
            return handleError(c, err, log);
        }
    });

    app.delete("/apps/:appId", (c) => {
        try {
            const appId = c.req.param("appId");
            const res = store.deleteApp(appId);
            broadcastSpacesChanged({ appId, kind: "app_deleted" });
            return reply(c, res);
        } catch (err) {
            return handleError(c, err, log);
        }
    });

    // ─── 集合数据 ────────────────────────────────────────────────────────────

    app.post("/apps/:appId/db/batch", async (c) => {
        const body = await parseJsonObject(c);
        if (!body) return fail(c, "请求体必须是 JSON 对象", 400);
        try {
            const appId = c.req.param("appId");
            const res = store.batchData(appId, body.ops as any);
            broadcastSpacesChanged({
                appId,
                kind: "data_changed",
                ...(res.collections.length === 1 ? { collection: res.collections[0] } : {}),
            });
            return reply(c, res);
        } catch (err) {
            return handleError(c, err, log);
        }
    });

    app.get("/apps/:appId/db/:collection", (c) => {
        try {
            const appId = c.req.param("appId");
            const collection = c.req.param("collection");
            const whereRaw = c.req.query("where");
            let where: Record<string, unknown> | undefined;
            if (whereRaw) {
                try {
                    const parsed = JSON.parse(whereRaw);
                    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
                        return fail(c, "where 参数必须是 JSON 对象", 400);
                    }
                    where = parsed as Record<string, unknown>;
                } catch {
                    return fail(c, "where 参数 JSON 格式无效", 400);
                }
            }
            const limitRaw = c.req.query("limit");
            let limit: number | undefined;
            if (limitRaw !== undefined) {
                if (!/^[1-9]\d*$/.test(limitRaw.trim())) {
                    return fail(c, "limit 必须是正整数", 400);
                }
                limit = Number(limitRaw.trim());
            }
            const records = store.queryRecords(appId, collection, {
                where,
                q: c.req.query("q"),
                sort: c.req.query("sort"),
                limit,
            });
            return reply(c, { records });
        } catch (err) {
            return handleError(c, err, log);
        }
    });

    app.post("/apps/:appId/db/:collection", async (c) => {
        const body = await parseJsonObject(c);
        if (!body) return fail(c, "请求体必须是 JSON 对象", 400);
        try {
            const appId = c.req.param("appId");
            const collection = c.req.param("collection");
            const record = store.createRecord(appId, collection, body);
            broadcastSpacesChanged({ appId, kind: "data_changed", collection });
            return reply(c, { record }, 201);
        } catch (err) {
            return handleError(c, err, log);
        }
    });

    app.get("/apps/:appId/db/:collection/:id", (c) => {
        try {
            const record = store.getRecord(c.req.param("appId"), c.req.param("collection"), c.req.param("id"));
            return reply(c, { record });
        } catch (err) {
            return handleError(c, err, log);
        }
    });

    app.patch("/apps/:appId/db/:collection/:id", async (c) => {
        const body = await parseJsonObject(c);
        if (!body) return fail(c, "请求体必须是 JSON 对象", 400);
        try {
            const appId = c.req.param("appId");
            const collection = c.req.param("collection");
            const record = store.updateRecord(appId, collection, c.req.param("id"), body);
            broadcastSpacesChanged({ appId, kind: "data_changed", collection });
            return reply(c, { record });
        } catch (err) {
            return handleError(c, err, log);
        }
    });

    app.delete("/apps/:appId/db/:collection/:id", (c) => {
        try {
            const appId = c.req.param("appId");
            const collection = c.req.param("collection");
            const res = store.deleteRecord(appId, collection, c.req.param("id"));
            broadcastSpacesChanged({ appId, kind: "data_changed", collection });
            return reply(c, res);
        } catch (err) {
            return handleError(c, err, log);
        }
    });

    // ─── KV 状态 ─────────────────────────────────────────────────────────────

    app.get("/apps/:appId/kv", (c) => {
        try {
            return reply(c, { kv: store.getAllKv(c.req.param("appId")) });
        } catch (err) {
            return handleError(c, err, log);
        }
    });

    app.get("/apps/:appId/kv/:key", (c) => {
        try {
            const value = store.getKv(c.req.param("appId"), c.req.param("key"));
            return reply(c, { key: c.req.param("key"), value });
        } catch (err) {
            return handleError(c, err, log);
        }
    });

    app.put("/apps/:appId/kv/:key", async (c) => {
        const body = await parseJsonObject(c);
        if (!body || !("value" in body)) return fail(c, "请求体必须包含 value 字段", 400);
        try {
            const appId = c.req.param("appId");
            const key = c.req.param("key");
            store.setKv(appId, key, body.value);
            broadcastSpacesChanged({ appId, kind: "data_changed", collection: "_kv" });
            return reply(c, { key, value: body.value });
        } catch (err) {
            return handleError(c, err, log);
        }
    });

    app.delete("/apps/:appId/kv/:key", (c) => {
        try {
            const appId = c.req.param("appId");
            const key = c.req.param("key");
            store.deleteKv(appId, key);
            broadcastSpacesChanged({ appId, kind: "data_changed", collection: "_kv" });
            return reply(c, { deleted: true, key });
        } catch (err) {
            return handleError(c, err, log);
        }
    });

    return app;
}
