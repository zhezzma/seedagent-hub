import { Hono, type Context } from "hono";
import { defineExtension, type Extension } from "@earendil-works/pi-durable";
import { definePlugin, fail, reply, type ExtensionActivation, type ExtensionContext } from "@seedagent/sdk";

import { setWechatContext } from "./ctx.js";
import {
    getChannelWechatRuntime,
    peekChannelWechatRuntime,
    type ChannelWechatRuntime,
} from "./runtime.js";
import { createChannelWechatSettingsRoutes } from "./settings-routes.js";
import { ChannelWechatError } from "./types.js";

function mapRouteError(c: Context, error: unknown) {
    if (error instanceof ChannelWechatError) {
        return fail(c, error.message, error.status);
    }
    return fail(c, error instanceof Error ? error.message : String(error), 500);
}

export function createChannelWechatRoutes(runtime: ChannelWechatRuntime): Hono {
    const app = new Hono();

    app.get("/status", async (c) => {
        try {
            return reply(c, await runtime.getStatus());
        } catch (error) {
            return mapRouteError(c, error);
        }
    });

    app.post("/login/start", async (c) => {
        try {
            return reply(c, await runtime.startLogin());
        } catch (error) {
            return mapRouteError(c, error);
        }
    });

    app.post("/login/wait", async (c) => {
        try {
            const { sessionKey, timeoutMs } = await c.req.json<{ sessionKey?: string; timeoutMs?: number }>();
            return reply(c, await runtime.waitLogin(sessionKey ?? "", timeoutMs));
        } catch (error) {
            return mapRouteError(c, error);
        }
    });

    return app;
}

export const extension: Extension = defineExtension({
    name: "channel-wechat",
});

export const activate = definePlugin((ctx: ExtensionContext): ExtensionActivation => {
    setWechatContext(ctx);
    ctx.onDispose(() => {
        const existing = peekChannelWechatRuntime();
        if (!existing) return;
        return existing
            .then(async (rt) => {
                try {
                    await rt.stopMonitor();
                } finally {
                    rt.close();
                }
            })
            .catch(() => undefined);
    });

    return {
        extension,
        server: {
            mountRoutes: async (app, basePath) => {
                app.route(basePath, createChannelWechatSettingsRoutes());
                const runtime = await getChannelWechatRuntime();
                app.route(basePath, createChannelWechatRoutes(runtime));
            },
            onStart: async () => {
                const runtime = await getChannelWechatRuntime();
                await runtime.restoreMonitorFromPersistedLogin();
            },
            onStop: async () => {
                const existing = peekChannelWechatRuntime();
                if (!existing) return;
                const runtime = await existing;
                try {
                    await runtime.stopMonitor();
                } finally {
                    runtime.close();
                }
            },
        },
    };
});
