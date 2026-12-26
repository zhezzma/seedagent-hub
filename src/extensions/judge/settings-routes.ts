import { Hono } from "hono";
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
    type ModelGroupOption,
} from "../../shared/model-selection.js";
import { parseModelRef } from "../../shared/model-ref.js";
import { loadJudgeDefaultModel } from "./provider.js";

/**
 * judge 扩展设置路由：默认裁判模型（defaultModel，"provider/model" 合串存储）。
 * 数据源限定为注册表的 classifier 面（listAuthorizedCatalog / listCatalog({ type: "classifier" })）。
 */

export interface JudgeSettingsPayload {
    defaultModel: string;
    modelGroups: ModelGroupOption[];
}

export function createJudgeSettingsRoutes(deps?: {
    config?: Pick<ExtensionConfigDomain, "get" | "update">;
    models?: Pick<ExtensionModelsDomain, "listCatalog" | "listAuthorizedCatalog">;
}): Hono {
    const app = new Hono();

    app.get("/settings", async (c) => {
        const modelGroups = await listAuthorizedModelGroups(deps?.models, { type: "classifier" });
        const payload: JudgeSettingsPayload = {
            defaultModel: loadJudgeDefaultModel(deps?.config) ?? "",
            modelGroups,
        };
        return reply(c, payload);
    });

    app.put("/settings", async (c) => {
        const parsed = await parseJsonBody(c);
        if (!parsed.ok) return parsed.response;

        const selection = await validateModelSelection(
            parsed.body.defaultModel as string,
            parseModelRef(loadJudgeDefaultModel(deps?.config)),
            deps?.models,
            { type: "classifier" },
        );
        if (!selection.ok) {
            return fail(c, selection.message, 400);
        }

        if (!deps?.config) {
            return fail(c, "judge 配置域未初始化", 500);
        }
        const nextDefaultModel = `${selection.provider}/${selection.model}`;
        deps.config.update((current) => ({
            ...current,
            defaultModel: nextDefaultModel,
        }));

        const payload: JudgeSettingsPayload = {
            defaultModel: nextDefaultModel,
            modelGroups: await listAuthorizedModelGroups(deps?.models, { type: "classifier" }),
        };
        return reply(c, payload);
    });

    return app;
}
