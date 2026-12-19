import { Hono, type Context } from "hono";
import { fail, reply, type ExtensionAgentsDomain } from "@seedagent/sdk";
import { parseJsonBody } from "../../shared/model-selection.js";
import {
    readAutoNotifyConfigState,
    writeAutoNotifyConfig,
    type AutoNotifyOnAssistantEndConfig,
} from "./config.js";
import { buildNotifyStatePayload, emitNotifyStateEvent } from "./state-event.js";

const EMPTY_CONFIG: AutoNotifyOnAssistantEndConfig = { default: false, agents: {}, sessions: {} };

type AgentOverrideChoice = "default" | "enable" | "disable";

function buildSettingsPayload(
    state: ReturnType<typeof readAutoNotifyConfigState>,
    agentIds: string[],
) {
    const config = state.status === "valid" ? state.config : EMPTY_CONFIG;
    const agents: Record<string, AgentOverrideChoice> = Object.fromEntries(
        agentIds.map((id) => [
            id,
            Object.hasOwn(config.agents, id)
                ? (config.agents[id] ? "enable" : "disable")
                : "default",
        ]),
    );
    return {
        corrupt: state.status === "invalid",
        default: config.default,
        agentIds,
        agents,
    };
}

/**
 * notify 扩展全局设置路由：GET /settings、PUT /settings。
 * session 级开关仍保留在 server-routes.ts 的 POST /settings/sessions/:sessionId；
 * 保存时原样保留现有 sessions，配置损坏时拒绝覆盖（409）。
 */
export function createNotifyGlobalSettingsRoutes(
    agents?: Pick<ExtensionAgentsDomain, "list">,
): Hono {
    const app = new Hono();

    app.get("/settings", (c: Context) => {
        const state = readAutoNotifyConfigState();
        const agentIds = agents?.list() ?? [];
        return reply(c, buildSettingsPayload(state, agentIds));
    });

    app.put("/settings", async (c: Context) => {
        const state = readAutoNotifyConfigState();
        if (state.status === "invalid") {
            return fail(
                c,
                "当前 notify 配置已损坏，已拒绝覆盖保存以避免丢失会话通知设置，请先修复配置文件。",
                409,
            );
        }

        const parsed = await parseJsonBody(c);
        if (!parsed.ok) return parsed.response;
        const body = parsed.body;

        if (typeof body.default !== "boolean") {
            return fail(c, "default 必须是布尔值", 400);
        }
        const agentsRaw = body.agents;
        if (typeof agentsRaw !== "object" || agentsRaw === null || Array.isArray(agentsRaw)) {
            return fail(c, "agents 必须是对象字典", 400);
        }

        const nextAgents: Record<string, boolean> = {};
        for (const [id, raw] of Object.entries(agentsRaw as Record<string, unknown>)) {
            if (raw === "default") continue;
            if (raw === "enable") {
                nextAgents[id] = true;
                continue;
            }
            if (raw === "disable") {
                nextAgents[id] = false;
                continue;
            }
            return fail(c, `agent "${id}" 的覆盖值无效，必须是 default / enable / disable`, 400);
        }

        const current = state.status === "valid" ? state.config : EMPTY_CONFIG;
        writeAutoNotifyConfig({
            default: body.default,
            agents: nextAgents,
            sessions: current.sessions,
        });

        const sessionId = c.req.query("sessionId")?.trim() || "";
        const agentId = c.req.query("agentId")?.trim() || null;
        let activeSession: { sessionId: string; enabled: boolean } | undefined;
        if (sessionId) {
            emitNotifyStateEvent(sessionId, agentId);
            activeSession = buildNotifyStatePayload(sessionId, agentId);
        }

        const agentIds = agents?.list() ?? [];
        return reply(c, {
            ...buildSettingsPayload(readAutoNotifyConfigState(), agentIds),
            ...(activeSession ? { activeSession } : {}),
        });
    });

    return app;
}
