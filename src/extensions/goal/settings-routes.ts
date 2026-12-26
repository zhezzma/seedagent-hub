import { Hono, type Context } from "hono";
import {
    fail,
    reply,
    type ExtensionConfigDomain,
    type ExtensionModelsDomain,
} from "@seedagent/sdk";
import {
    listAuthorizedModelGroups,
    parseJsonBody,
    validateModelSelection,
} from "../../shared/model-selection.js";
import { parseModelRef } from "../../shared/model-ref.js";

/**
 * goal 扩展设置 REST 路由（GET / PUT /settings）。
 * 挂载于 /api/extensions/goal/settings（必须在 /:sessionId/* 之前挂载）。
 */
export function createGoalSettingsRoutes(deps?: {
    config?: Pick<ExtensionConfigDomain, "get" | "update">;
    models?: Pick<ExtensionModelsDomain, "listAuthorizedCatalog" | "listCatalog">;
}): Hono {
    const app = new Hono();

    app.get("/settings", async (c: Context) => {
        const raw = deps?.config?.get<Record<string, unknown>>() ?? {};
        // 预填同样过正整数过滤：手改配置的非法值不在表单中原样回显
        const turns =
            typeof raw.turns === "number" && Number.isInteger(raw.turns) && raw.turns > 0
                ? raw.turns
                : null;
        const turnPrompt = typeof raw.turnPrompt === "string" ? raw.turnPrompt : "";
        const prevRef = parseModelRef(raw.judgeModel);
        const useSessionModel = !prevRef;
        const judgeModel = prevRef ? `${prevRef.provider}/${prevRef.model}` : "";
        const modelGroups = await listAuthorizedModelGroups(deps?.models);

        return reply(c, {
            turns,
            turnPrompt,
            useSessionModel,
            judgeModel,
            modelGroups,
        });
    });

    app.put("/settings", async (c: Context) => {
        const parsedBody = await parseJsonBody(c);
        if (!parsedBody.ok) return parsedBody.response;
        const body = parsedBody.body;

        // turns：空 = 清除默认；非空必须是正整数（显式拒绝 boolean，防 Number(true) === 1）
        const turnsRaw = body.turns;
        let turns: number | null;
        if (turnsRaw === "" || turnsRaw === undefined || turnsRaw === null) {
            turns = null;
        } else if (typeof turnsRaw === "boolean") {
            return fail(c, "默认轮数必须是大于 0 的整数", 400);
        } else {
            const parsed = typeof turnsRaw === "number" ? turnsRaw : Number(String(turnsRaw).trim());
            if (typeof turnsRaw === "string" && turnsRaw.trim() === "") {
                turns = null;
            } else if (!Number.isInteger(parsed) || parsed <= 0) {
                return fail(c, "默认轮数必须是大于 0 的整数", 400);
            } else {
                turns = parsed;
            }
        }

        // judgeModel：useSessionModel=true/空 → 清除默认；useSessionModel=false 或显式非空 judgeModel → 校验存在性
        if (body.judgeModel !== undefined && body.judgeModel !== null && typeof body.judgeModel !== "string") {
            return fail(c, "judgeModel 必须是字符串", 400);
        }
        const useSessionModelRaw = body.useSessionModel;
        let judgeModel: string | null;
        if (useSessionModelRaw === false) {
            const raw = deps?.config?.get<Record<string, unknown>>() ?? {};
            const selection = await validateModelSelection(
                body.judgeModel as string,
                parseModelRef(raw.judgeModel),
                deps?.models,
            );
            if (!selection.ok) return fail(c, selection.message, 400);
            judgeModel = `${selection.provider}/${selection.model}`;
        } else if (useSessionModelRaw === true) {
            judgeModel = null;
        } else if (useSessionModelRaw === undefined || useSessionModelRaw === null) {
            if (typeof body.judgeModel === "string" && body.judgeModel.trim() !== "") {
                const raw = deps?.config?.get<Record<string, unknown>>() ?? {};
                const selection = await validateModelSelection(
                    body.judgeModel,
                    parseModelRef(raw.judgeModel),
                    deps?.models,
                );
                if (!selection.ok) return fail(c, selection.message, 400);
                judgeModel = `${selection.provider}/${selection.model}`;
            } else {
                judgeModel = null;
            }
        } else {
            return fail(c, "使用当前 session 模型必须是布尔值", 400);
        }

        // turnPrompt：任意文本；空 = 清除默认
        const turnPromptRaw = body.turnPrompt;
        let turnPrompt: string | null;
        if (turnPromptRaw === undefined || turnPromptRaw === null) {
            turnPrompt = null;
        } else if (typeof turnPromptRaw !== "string") {
            return fail(c, "默认续跑消息必须是字符串", 400);
        } else {
            turnPrompt = turnPromptRaw.trim() || null;
        }

        if (!deps?.config) {
            return fail(c, "goal 配置域未初始化", 500);
        }

        deps.config.update((current) => {
            const next: Record<string, unknown> = { ...current };
            if (turns === null) delete next.turns;
            else next.turns = turns;
            if (judgeModel === null) delete next.judgeModel;
            else next.judgeModel = judgeModel;
            if (turnPrompt === null) delete next.turnPrompt;
            else next.turnPrompt = turnPrompt;
            return next;
        });

        return reply(c, {
            turns,
            turnPrompt: turnPrompt ?? "",
            useSessionModel: judgeModel === null,
            judgeModel: judgeModel ?? "",
        });
    });

    return app;
}
