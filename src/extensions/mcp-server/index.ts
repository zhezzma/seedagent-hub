import { defineExtension, type Extension } from "@earendil-works/pi-durable";
import { definePlugin, type ExtensionActivation, type ExtensionContext } from "@seedagent/sdk";

import { setMcpServerContext } from "./ctx.js";
import {
    SHUTDOWN_DRAIN_WAIT_MS,
    createMcpServerAdminRoutes,
    mountMcpPublicRoutes,
} from "./http-routes.js";

export { createMcpServerAdminRoutes, mountMcpPublicRoutes };

export const extension: Extension = defineExtension({
    name: "mcp-server",
});

export const activate = definePlugin((ctx: ExtensionContext): ExtensionActivation => {
    setMcpServerContext(ctx);
    let lifecycleAbortController = new AbortController();
    const inFlightRequests = new Set<Promise<unknown>>();
    const trackInFlight = <T>(promise: Promise<T>): Promise<T> => {
        inFlightRequests.add(promise);
        void promise.finally(() => {
            inFlightRequests.delete(promise);
        });
        return promise;
    };

    const stopInFlight = async (): Promise<void> => {
        lifecycleAbortController.abort(new Error("MCP server stopped"));
        if (inFlightRequests.size > 0) {
            let timer: ReturnType<typeof setTimeout> | undefined;
            await Promise.race([
                Promise.allSettled(Array.from(inFlightRequests)),
                new Promise<void>((resolveWait) => {
                    timer = setTimeout(resolveWait, SHUTDOWN_DRAIN_WAIT_MS);
                    timer.unref?.();
                }),
            ]);
            if (timer) clearTimeout(timer);
        }
    };

    ctx.onDispose(() => {
        lifecycleAbortController.abort(new Error("MCP server disposed"));
    });

    return {
        extension,
        server: {
            mountPublicRoutes: (app) => {
                mountMcpPublicRoutes(app, {
                    shutdownSignal: () => lifecycleAbortController.signal,
                    trackInFlight,
                });
            },
            mountRoutes: (app, basePath) => {
                app.route(basePath, createMcpServerAdminRoutes());
            },
            onStart: async () => {
                if (lifecycleAbortController.signal.aborted) {
                    lifecycleAbortController = new AbortController();
                }
            },
            onStop: stopInFlight,
        },
    };
});
