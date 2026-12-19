import { defineExtension } from "@earendil-works/pi-durable";
import type { ExtensionActivation, ExtensionContext } from "@seedagent/sdk";

import {
    buildTasklistToolRegistration,
    createTasklistEventSource,
    TASKLIST_STATE_EVENT,
    TOOL_NAME,
} from "./tasklist.js";
import { createCompactionHook } from "./compact/summary.js";
import { createCompactToolWrap } from "./compact/wrap.js";
import { createTasklistSettingsRoutes } from "./settings-routes.js";

export function activate(ctx: ExtensionContext): ExtensionActivation {
    return {
        extension: defineExtension({
            name: "tasklist",
            tools: [buildTasklistToolRegistration(ctx)],
            wraps: [createCompactToolWrap(ctx)],
            hooks: [createCompactionHook(ctx)],
        }),
        contributions: {
            toolCapabilities: {
                "task-tracking": [TOOL_NAME],
            },
            eventSources: [createTasklistEventSource(ctx)],
            eventNames: [TASKLIST_STATE_EVENT],
        },
        server: {
            mountRoutes: (app, basePath) => {
                app.route(basePath, createTasklistSettingsRoutes(ctx));
            },
        },
    };
}
