/**
 * 空间（Spaces）扩展入口：注册 space_app / space_data 工具、挂载 HTTP 路由、声明实时事件。
 */
import { defineExtension, type Extension } from "@earendil-works/pi-durable";
import { definePlugin, type ExtensionActivation, type ExtensionContext } from "@seedagent/sdk";
import { configureSpacesEvents, SPACES_CHANGED_EVENT } from "./events.js";
import { createSpacesRoutes } from "./server-routes.js";
import { configureSpacesStore, getDefaultSpacesStore } from "./store.js";
import { createSpaceAppTool, createSpaceDataTool } from "./tools.js";
import { SPACES_EXTENSION_ID } from "./types.js";

export const extension: Extension = defineExtension({
    name: SPACES_EXTENSION_ID,
    tools: [createSpaceAppTool(), createSpaceDataTool()],
});

export const activate = definePlugin((ctx: ExtensionContext): ExtensionActivation => {
    configureSpacesStore({ dataDir: ctx.paths.dataDir });
    configureSpacesEvents(ctx.events);

    return {
        extension,
        contributions: {
            eventNames: [SPACES_CHANGED_EVENT],
        },
        server: {
            mountRoutes: (app, basePath) => {
                app.route(basePath, createSpacesRoutes(getDefaultSpacesStore(), ctx.log));
            },
        },
    };
});
