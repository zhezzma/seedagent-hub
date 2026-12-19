import { Hono } from "hono";
import { fail, reply, type ExtensionContext } from "@seedagent/sdk";
import { parseJsonBody } from "../../shared/model-selection.js";
import {
    DEFAULT_STATUS_DISPLAY,
    readStatusDisplayConfig,
    writeStatusDisplayConfig,
    type StatusDisplayConfig,
} from "./config.js";

/**
 * status 扩展设置路由：五段显示开关（tokens / model / cpu / memory / disk）。
 * 控制服务端拼接 ext.status_state 展示行时包含哪些数据段，改动在下次推送生效。
 */
export function createStatusSettingsRoutes(
    ctx: Pick<ExtensionContext, "config" | "log">,
): Hono {
    const app = new Hono();

    app.get("/settings", (c) => {
        const config = readStatusDisplayConfig(ctx.config, ctx.log) ?? DEFAULT_STATUS_DISPLAY;
        return reply(c, {
            tokens: config.tokens,
            model: config.model,
            cpu: config.cpu,
            memory: config.memory,
            disk: config.disk,
        });
    });

    app.put("/settings", async (c) => {
        const parsed = await parseJsonBody(c);
        if (!parsed.ok) return parsed.response;

        const keys = Object.keys(DEFAULT_STATUS_DISPLAY) as (keyof StatusDisplayConfig)[];
        const next = {} as StatusDisplayConfig;
        for (const key of keys) {
            const value = parsed.body[key];
            if (typeof value !== "boolean") {
                return fail(c, `${key} 必须是布尔值`, 400);
            }
            next[key] = value;
        }
        writeStatusDisplayConfig(ctx.config, next);
        return reply(c, next);
    });

    return app;
}
