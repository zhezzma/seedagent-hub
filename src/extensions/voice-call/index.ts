import { defineExtension, type Extension } from "@earendil-works/pi-durable";
import { definePlugin, type ExtensionActivation, type ExtensionContext } from "@seedagent/sdk";
import { createVoiceCallRoutes } from "./server-routes.js";

export const extension: Extension = defineExtension({ name: "voice-call" });

export const activate = definePlugin((ctx: ExtensionContext): ExtensionActivation => ({
    extension,
    server: {
        mountRoutes: (app, basePath) => {
            app.route(basePath, createVoiceCallRoutes(ctx));
        },
    },
}));
