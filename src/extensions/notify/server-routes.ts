import { Hono, type Context } from "hono";
import { fail, reply, type NotificationPayload } from "@seedagent/sdk";
import {
    disableSessionAutoNotify,
    enableSessionAutoNotify,
    shouldAutoNotifyForTarget,
} from "./config.js";
import { broadcastNotifyPayload } from "./delivery.js";
import { buildNotifyStatePayload, emitNotifyStateEvent } from "./state-event.js";

/** 通知广播端点：POST /api/extensions/notify。 */
interface NotifyRequestBody {
    message?: string;
    title?: string;
    type?: NotificationPayload["type"];
    sessionId?: string;
}

const NOTIFY_TYPES = new Set<NotificationPayload["type"]>(["info", "warning", "error"]);

export function createNotifyBroadcastRoutes(): Hono {
    const app = new Hono();

    app.post("/", async (c: Context) => {
        let body: NotifyRequestBody;
        try {
            body = await c.req.json<NotifyRequestBody>();
        } catch {
            return fail(c, "Invalid JSON body", 400);
        }

        const message = typeof body.message === "string" ? body.message.trim() : "";
        const title = typeof body.title === "string" && body.title.trim() ? body.title.trim() : undefined;
        const type = body.type ?? "info";
        const sessionId = typeof body.sessionId === "string" && body.sessionId.trim() ? body.sessionId.trim() : undefined;

        if (!message) {
            return fail(c, "message is required", 400);
        }

        if (!NOTIFY_TYPES.has(type)) {
            return fail(c, `Invalid notification type: ${type}`, 400);
        }

        broadcastNotifyPayload({ message, title: title ?? "", type, sessionId });
        return reply(c, { delivered: true });
    });

    return app;
}

export function createNotifySettingsRoutes(): Hono {
    const app = new Hono();

    // 开关单个 session 的通知
    app.get("/settings/sessions/:sessionId", (c: Context) =>
        reply(c, buildNotifyStatePayload(c.req.param("sessionId") ?? "", c.req.query("agentId"))),
    );
    app.post("/settings/sessions/:sessionId", async (c: Context) => {
        const sessionId = c.req.param("sessionId") ?? "";
        const agentId = c.req.query("agentId") ?? null;
        let body: { enabled?: unknown } = {};
        try {
            body = await c.req.json<{ enabled?: unknown }>();
        } catch {
            // 允许空 body：会在下面校验 enabled 时报 400
        }

        const rawEnabled = body.enabled;
        if (typeof rawEnabled !== "boolean") {
            return fail(c, "enabled is required (true/false)", 400);
        }
        const enabled = rawEnabled;

        const result = enabled
            ? enableSessionAutoNotify(sessionId)
            : disableSessionAutoNotify(sessionId);

        if (result === "invalid_config") {
            return fail(c, "notify config is invalid", 409);
        }

        emitNotifyStateEvent(sessionId, agentId);

        return reply(c, {
            sessionId,
            enabled: shouldAutoNotifyForTarget(sessionId, agentId),
            result,
        });
    });

    return app;
}
