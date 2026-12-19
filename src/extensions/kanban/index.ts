/**
 * 看板扩展入口（Agent 工具注册：kanban + HTTP API 路由 + 实时事件广播）。
 */
import { defineExtension, type Extension } from "@earendil-works/pi-durable";
import { definePlugin, type ExtensionActivation, type ExtensionContext } from "@seedagent/sdk";
import { configureKanbanEvents, KANBAN_CHANGED_EVENT } from "./events.js";
import { createKanbanRoutes } from "./server-routes.js";
import { configureKanbanStore, getDefaultKanbanStore } from "./store.js";
import { KANBAN_EXTENSION_ID } from "./types.js";
import { createKanbanTool } from "./tool.js";

export const extension: Extension = defineExtension({
    name: KANBAN_EXTENSION_ID,
    tools: [createKanbanTool()],
});

export const activate = definePlugin((ctx: ExtensionContext): ExtensionActivation => {
    configureKanbanStore({ dataDir: ctx.paths.dataDir, log: ctx.log });
    configureKanbanEvents(ctx.events);

    return {
        extension,
        contributions: {
            eventNames: [KANBAN_CHANGED_EVENT],
        },
        server: {
            mountRoutes: (app, basePath) => {
                app.route(basePath, createKanbanRoutes(getDefaultKanbanStore(), ctx.log));
            },
        },
    };
});
