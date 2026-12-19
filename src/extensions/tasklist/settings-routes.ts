import { Hono, type Context } from "hono";
import {
    fail,
    reply,
    type ExtensionContext,
} from "@seedagent/sdk";
import {
    listAuthorizedModelGroups,
    parseJsonBody,
    validateModelSelection,
} from "../../shared/model-selection.js";
import {
    readCompactModelConfig,
    readOnlineCompactConfig,
    updateOnlineCompactConfig,
} from "./compact/config.js";

/**
 * tasklist 扩展设置 REST 路由（GET / PUT /settings）。
 */
export function createTasklistSettingsRoutes(
    ctx: Pick<ExtensionContext, "config" | "models">,
): Hono {
    const app = new Hono();

    app.get("/settings", async (c: Context) => {
        const online = readOnlineCompactConfig(ctx.config);
        const model = readCompactModelConfig(ctx.config);
        const modelGroups = await listAuthorizedModelGroups(ctx.models, { type: "chat" });

        return reply(c, {
            onlineCompactEnabled: online.enabled,
            cacheWriteReadRatio: online.cacheWriteReadRatio,
            useSessionModel: !model,
            compactModel: model ? `${model.provider}/${model.model}` : "",
            modelGroups,
        });
    });

    app.put("/settings", async (c: Context) => {
        const parsedBody = await parseJsonBody(c);
        if (!parsedBody.ok) return parsedBody.response;
        const body = parsedBody.body;

        const currentOnline = readOnlineCompactConfig(ctx.config);
        const currentModel = readCompactModelConfig(ctx.config);

        const enabledRaw = body.onlineCompactEnabled;
        if (enabledRaw !== undefined && typeof enabledRaw !== "boolean") {
            return fail(c, "onlineCompactEnabled 必须是布尔值", 400);
        }
        const nextEnabled = enabledRaw === undefined ? currentOnline.enabled : enabledRaw;

        const ratioRaw = body.cacheWriteReadRatio;
        let nextRatio: number;
        if (ratioRaw === undefined) {
            nextRatio = currentOnline.cacheWriteReadRatio;
        } else if (
            ratioRaw === null
            || (typeof ratioRaw === "string" && ratioRaw.trim() === "")
        ) {
            nextRatio = 12.5;
        } else if (typeof ratioRaw === "boolean") {
            return fail(c, "cacheWriteReadRatio 必须是大于 1 的数字", 400);
        } else {
            const parsed = typeof ratioRaw === "number" ? ratioRaw : Number(String(ratioRaw).trim());
            if (!Number.isFinite(parsed) || parsed <= 1) {
                return fail(c, "cacheWriteReadRatio 必须是大于 1 的数字", 400);
            }
            nextRatio = parsed;
        }

        if (body.compactModel !== undefined && body.compactModel !== null && typeof body.compactModel !== "string") {
            return fail(c, "compactModel 必须是字符串", 400);
        }
        const useSessionModelRaw = body.useSessionModel;
        let compactModel: { provider: string; model: string } | null | undefined;
        if (useSessionModelRaw === false) {
            const selection = await validateModelSelection(
                body.compactModel as string,
                currentModel,
                ctx.models,
                { type: "chat" },
            );
            if (!selection.ok) return fail(c, selection.message, 400);
            compactModel = { provider: selection.provider, model: selection.model };
        } else if (useSessionModelRaw === true) {
            compactModel = null;
        } else if (useSessionModelRaw === undefined) {
            if (typeof body.compactModel === "string") {
                if (body.compactModel.trim() !== "") {
                    const selection = await validateModelSelection(
                        body.compactModel,
                        currentModel,
                        ctx.models,
                        { type: "chat" },
                    );
                    if (!selection.ok) return fail(c, selection.message, 400);
                    compactModel = { provider: selection.provider, model: selection.model };
                } else {
                    compactModel = null;
                }
            } else {
                compactModel = undefined;
            }
        } else if (useSessionModelRaw === null) {
            if (typeof body.compactModel === "string" && body.compactModel.trim() !== "") {
                const selection = await validateModelSelection(
                    body.compactModel,
                    currentModel,
                    ctx.models,
                    { type: "chat" },
                );
                if (!selection.ok) return fail(c, selection.message, 400);
                compactModel = { provider: selection.provider, model: selection.model };
            } else {
                compactModel = null;
            }
        } else {
            return fail(c, "使用当前 session 模型必须是布尔值", 400);
        }

        updateOnlineCompactConfig(ctx.config, {
            enabled: nextEnabled,
            cacheWriteReadRatio: nextRatio,
            compactModel,
        });
        const savedModel = readCompactModelConfig(ctx.config);

        return reply(c, {
            onlineCompactEnabled: nextEnabled,
            cacheWriteReadRatio: nextRatio,
            useSessionModel: !savedModel,
            compactModel: savedModel ? `${savedModel.provider}/${savedModel.model}` : "",
        });
    });

    return app;
}
