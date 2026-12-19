import { dirname } from "node:path";
import { defineExtension, type Extension } from "@earendil-works/pi-durable";
import type { ExtensionActivation, ExtensionContext } from "@seedagent/sdk";
import { configureVendorInstall } from "../../shared/vendor-install.js";
import { createDiagramDesignSettingsRoutes } from "./settings-routes.js";

export const extension: Extension = defineExtension({
    name: "diagram-design",
});

export function activate(ctx: ExtensionContext): ExtensionActivation {
    configureVendorInstall({
        vendorRoot: dirname(ctx.paths.vendorDir()),
        warn: (msg) => ctx.log.warn(msg),
    });
    return {
        extension,
        server: {
            mountRoutes: (app, basePath) => {
                app.route(
                    basePath,
                    createDiagramDesignSettingsRoutes({
                        invalidate: () => ctx.agents.invalidateResources(),
                    }),
                );
            },
        },
    };
}
