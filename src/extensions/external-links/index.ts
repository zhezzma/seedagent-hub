import { Hono, type Context } from "hono";
import { defineExtension, type Extension } from "@earendil-works/pi-durable";
import { reply, type ExtensionActivation, type ExtensionContext } from "@seedagent/sdk";
import { configureExternalLinks, loadExternalLinks } from "./links.js";
import { createExternalLinksSettingsRoutes } from "./settings-routes.js";

export const extension: Extension = defineExtension({
    name: "external-links",
});

export function createExternalLinksRoutes(): Hono {
    const app = new Hono();

    app.get("/links", (c: Context) => {
        return reply(c, { links: loadExternalLinks() });
    });

    return app;
}

export function activate(ctx: ExtensionContext): ExtensionActivation {
    configureExternalLinks({
        dataDir: ctx.paths.dataDir,
        warn: (msg) => ctx.log.warn(msg),
    });
    return {
        extension,
        server: {
            mountRoutes: (app, basePath) => {
                app.route(basePath, createExternalLinksSettingsRoutes());
                app.route(basePath, createExternalLinksRoutes());
            },
        },
    };
}
