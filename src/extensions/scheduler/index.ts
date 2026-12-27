import { defineExtension, type Extension } from "@earendil-works/pi-durable";
import { definePlugin, type ExtensionActivation, type ExtensionContext } from "@seedagent/sdk";

import { setSchedulerContext } from "./ctx.js";
import { normalizePersistedTask } from "./execution-targets.js";
import { createScheduleTaskTool } from "./schedule-task-tool.js";
import { scheduler } from "./scheduler.js";
import { createCronRoutes, createTaskSessionRoutes } from "./server-routes.js";
import { createSchedulerSettingsRoutes } from "./settings-routes.js";

const SCHEDULER_BASE_PATH = "/api/extensions/scheduler";

function safeDecodeParam(value: string): string | null {
    try {
        return decodeURIComponent(value);
    } catch {
        return null;
    }
}

function extractTaskIdFromRoute(method: string, path: string): string | null {
    const subPath = path.startsWith(SCHEDULER_BASE_PATH)
        ? path.slice(SCHEDULER_BASE_PATH.length)
        : path;
    if (method === "GET") {
        const logsMatch = /^\/([^/]+)\/logs$/.exec(subPath);
        return logsMatch?.[1] ? safeDecodeParam(logsMatch[1]) : null;
    }
    if (method === "POST") {
        const actionMatch = /^\/([^/]+)\/(?:run|enable|disable)$/.exec(subPath);
        return actionMatch?.[1] ? safeDecodeParam(actionMatch[1]) : null;
    }
    if (method === "PATCH" || method === "DELETE") {
        const itemMatch = /^\/([^/]+)$/.exec(subPath);
        if (!itemMatch?.[1] || itemMatch[1] === "tasks") return null;
        return safeDecodeParam(itemMatch[1]);
    }
    return null;
}

export const extension: Extension = defineExtension({
    name: "scheduler",
    tools: [createScheduleTaskTool()],
});

export const activate = definePlugin((ctx: ExtensionContext): ExtensionActivation => {
    setSchedulerContext(ctx);
    ctx.onDispose(() => scheduler.flushAndDispose());

    return {
        extension,
        contributions: { scheduledTarget: { kind: "ordinary", originKey: ctx.id } },
        hooks: {
            "agent.delete": ({ agentId }) => {
                scheduler.removeTasksForAgent(agentId);
                scheduler.stopHeartbeat(agentId);
            },
        },
        server: {
            mountRoutes: (app, basePath) => {
                app.route(basePath, createSchedulerSettingsRoutes());
                app.route(basePath, createCronRoutes());
                app.route(basePath, createTaskSessionRoutes());
            },
            resolveScopeTargets: async (c, parsedBody) => {
                const method = c.req.method.toUpperCase();
                const agentIds = new Set<string>();
                const sessionIds = new Set<string>();

                const taskId = extractTaskIdFromRoute(method, c.req.path);
                if (taskId) {
                    await scheduler.ready();
                    const existing = scheduler.list().find((task) => task.id === taskId);
                    if (existing) {
                        try {
                            const normalized = normalizePersistedTask(existing);
                            const target = normalized.executionTarget;
                            if (target.type === "newSession" && target.agentId) {
                                agentIds.add(target.agentId);
                            } else if (target.type === "existingSession" && target.sessionId) {
                                sessionIds.add(target.sessionId);
                            }
                        } catch { /* damaged record handled by route handler */ }
                    }
                }

                const execTarget = parsedBody?.executionTarget;
                if (execTarget && typeof execTarget === "object" && !Array.isArray(execTarget)) {
                    const targetObj = execTarget as Record<string, unknown>;
                    if (typeof targetObj.agentId === "string" && targetObj.agentId.trim()) {
                        agentIds.add(targetObj.agentId.trim());
                    }
                    if (typeof targetObj.sessionId === "string" && targetObj.sessionId.trim()) {
                        sessionIds.add(targetObj.sessionId.trim());
                    }
                }

                return {
                    ...(agentIds.size > 0 ? { agentIds: [...agentIds] } : {}),
                    ...(sessionIds.size > 0 ? { sessionIds: [...sessionIds] } : {}),
                };
            },
            onStart: async () => {
                await scheduler.ready();
                scheduler.startHeartbeats();
                scheduler.restartCronJobs();
            },
            onStop: async () => {
                await scheduler.flushAndDispose();
            },
        },
    };
});
