/**
 * team-chat 扩展入口（SeedAgent Extension Hub v16 `@seedagent/sdk` 契约）。
 */
import { defineExtension, type Extension } from "@earendil-works/pi-durable";
import { definePlugin, type ExtensionActivation, type ExtensionContext } from "@seedagent/sdk";

import { setTeamChatContext } from "./ctx.js";
import { abortAllHubGroupTurns } from "./dispatch.js";
import { handleGroupSessionDelete } from "./group-space.js";
import { createTeamChatRoutes } from "./server-routes.js";
import { teamChatSessionDriver } from "./session-driver.js";
import { GROUP_REPORT_EVENT, GROUP_STATE_EVENT, GroupTurnTask, TeamPersistentAnchor } from "./turn-task.js";

const TEAM_CHAT_BASE_PATH = "/api/extensions/team-chat";

export const extension: Extension = defineExtension({
    name: "team-chat",
    tasks: [GroupTurnTask, TeamPersistentAnchor],
});

export const activate = definePlugin((ctx: ExtensionContext): ExtensionActivation => {
    setTeamChatContext(ctx);
    return {
        extension,
        hooks: {
            "session.delete": async ({ sessionId, agentId }) => {
                await handleGroupSessionDelete(sessionId, agentId);
            },
        },
        contributions: {
            noSubsession: true,
            sessionDriver: teamChatSessionDriver,
            eventNames: [GROUP_STATE_EVENT, GROUP_REPORT_EVENT],
        },
        server: {
            maxJsonBytes: 1024 * 1024,
            mountRoutes: (app, basePath) => {
                app.route(basePath, createTeamChatRoutes());
            },
            resolveScopeTargets: (c) => {
                const subPath = c.req.path.startsWith(TEAM_CHAT_BASE_PATH)
                    ? c.req.path.slice(TEAM_CHAT_BASE_PATH.length)
                    : c.req.path;
                const match = /^\/groups\/([^/]+)/.exec(subPath);
                if (!match?.[1]) return {};
                try {
                    return { sessionIds: [decodeURIComponent(match[1])] };
                } catch {
                    return {};
                }
            },
            onStop: async () => {
                await abortAllHubGroupTurns();
            },
        },
    };
});
