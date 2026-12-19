import { Hono } from "hono";
import { fail, reply } from "@seedagent/sdk";
import {
    listAuthorizedModelGroups,
    parseJsonBody,
    validateModelSelection,
    type ModelGroupOption,
} from "../../shared/model-selection.js";
import { getWechatContext } from "./ctx.js";

/**
 * channel-wechat 扩展设置路由：allowAgents 勾选列表 + 新建 agent 默认模型。
 * - allowAgents：允许接管微信会话的智能体 ID 列表。
 * - defaultModel（"provider/model"，落盘拆分存储为 defaultProvider / defaultModel）：
 *   登录时自动创建微信专属 agent 使用的默认模型（必填且成对设置）。
 * 注：allowPeers（入站 peer 白名单）不走本接口，保存时通过 spread 原样保留。
 */

export interface ChannelWechatSettingsPayload {
    allowAgents: string[];
    availableAgents: string[];
    defaultModel: string;
    modelGroups: ModelGroupOption[];
}

function readChannelWechatConfig(): { allowAgents: string[]; defaultModel?: string; defaultProvider?: string } {
    const raw = getWechatContext().config.get<{
        allowAgents?: unknown;
        defaultModel?: unknown;
        defaultProvider?: unknown;
    }>();
    const allowAgents = Array.isArray(raw?.allowAgents)
        ? raw.allowAgents.filter((id): id is string => typeof id === "string" && id.length > 0)
        : [];
    const defaultModel = typeof raw?.defaultModel === "string" && raw.defaultModel.trim() ? raw.defaultModel.trim() : undefined;
    const defaultProvider = typeof raw?.defaultProvider === "string" && raw.defaultProvider.trim() ? raw.defaultProvider.trim() : undefined;
    return { allowAgents, defaultModel, defaultProvider };
}

export function createChannelWechatSettingsRoutes(): Hono {
    const app = new Hono();

    app.get("/settings", async (c) => {
        const ctx = getWechatContext();
        const config = readChannelWechatConfig();
        const availableAgents = ctx.agents.list();
        const availableSet = new Set(availableAgents);
        const allowAgents = config.allowAgents.filter((id) => availableSet.has(id));
        const modelGroups = await listAuthorizedModelGroups(ctx.models, { type: "chat" });
        const defaultModel = config.defaultProvider && config.defaultModel
            ? `${config.defaultProvider}/${config.defaultModel}`
            : "";

        const payload: ChannelWechatSettingsPayload = {
            allowAgents,
            availableAgents,
            defaultModel,
            modelGroups,
        };
        return reply(c, payload);
    });

    app.put("/settings", async (c) => {
        const parsed = await parseJsonBody(c);
        if (!parsed.ok) return parsed.response;

        const rawAgents = parsed.body.allowAgents;
        if (
            !Array.isArray(rawAgents)
            || rawAgents.some((id) => typeof id !== "string" || id.trim().length === 0)
        ) {
            return fail(c, "allowAgents 必须是字符串数组", 400);
        }
        const allowAgents = Array.from(new Set(rawAgents.map((id) => id.trim())));

        const ctx = getWechatContext();
        const availableAgents = ctx.agents.list();
        const availableSet = new Set(availableAgents);
        const unknownAgents = allowAgents.filter((id) => !availableSet.has(id));
        if (unknownAgents.length > 0) {
            return fail(c, `未知智能体：${unknownAgents.join(", ")}`, 400);
        }

        const previous = readChannelWechatConfig();
        const selection = await validateModelSelection(
            parsed.body.defaultModel as string,
            {
                provider: previous.defaultProvider,
                model: previous.defaultModel,
            },
            ctx.models,
            { type: "chat" },
        );
        if (!selection.ok) {
            return fail(c, selection.message, 400);
        }

        ctx.config.update((current) => ({
            ...current,
            allowAgents,
            defaultModel: selection.model,
            defaultProvider: selection.provider,
        }));

        const payload: ChannelWechatSettingsPayload = {
            allowAgents,
            availableAgents,
            defaultModel: `${selection.provider}/${selection.model}`,
            modelGroups: await listAuthorizedModelGroups(ctx.models, { type: "chat" }),
        };
        return reply(c, payload);
    });

    return app;
}
