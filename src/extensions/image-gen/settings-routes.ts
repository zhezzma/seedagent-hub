import { Hono } from "hono";
import { fail, reply } from "@seedagent/sdk";
import { compareProviderIds, parseJsonBody, type ModelGroupOption } from "../../shared/model-selection.js";
import { getImageGenContext } from "./ctx.js";
import { getModelEntryId, getModels, getVisionModels, loadConfig } from "./types.js";

/**
 * image-gen 扩展设置路由：默认生图模型 + 默认识图模型。
 * - 默认生图模型（defaultModel）：generate_image 工具调用未显式指定 model 时优先使用。
 * - 默认识图模型（defaultVisionModel）：主模型不支持图片输入时 view_image 的 fallback 优先使用。
 * （上游图片压缩配置已归属 per-agent 的 AgentConfig.imageCompression；
 * imageModels / visionModels 结构化列表仍由 config 管理。）
 */

export type ImageGenDefaultModelStatus = "ok" | "disabled" | "missing";
export type ImageGenDefaultVisionModelStatus = "ok" | "missing";

export interface ImageGenSettingsPayload {
    defaultModel: string;
    defaultVisionModel: string;
    modelGroups: ModelGroupOption[];
    visionModelGroups: ModelGroupOption[];
    defaultModelStatus: ImageGenDefaultModelStatus;
    defaultVisionModelStatus: ImageGenDefaultVisionModelStatus;
}

function toModelGroups(entries: Array<{ provider: string; model: string }>): ModelGroupOption[] {
    const byProvider = new Map<string, Array<{ id: string; name: string }>>();
    for (const entry of entries) {
        const list = byProvider.get(entry.provider) ?? [];
        list.push({ id: entry.model, name: entry.model });
        byProvider.set(entry.provider, list);
    }
    return [...byProvider.entries()]
        .sort(([a], [b]) => compareProviderIds(a, b))
        .map(([provider, models]) => ({ provider, models }));
}

function buildImageGenSettingsPayload(): ImageGenSettingsPayload {
    const config = loadConfig();
    // 仅启用中的模型进常规分组；过滤在调用侧内联（不经 getEnabledModels），
    // 保持 types.js 的 getModels 导入缝稳定供单测部分 mock。
    const allModels = getModels();
    const enabledModels = allModels.filter((m) => m.disabled !== true);
    const visionModels = getVisionModels();

    const defaultModel = typeof config.defaultModel === "string" ? config.defaultModel.trim() : "";
    const defaultVisionModel = typeof config.defaultVisionModel === "string" ? config.defaultVisionModel.trim() : "";

    let defaultModelStatus: ImageGenDefaultModelStatus = "ok";
    if (defaultModel && !enabledModels.some((m) => getModelEntryId(m) === defaultModel)) {
        const isDisabled = allModels.some((m) => getModelEntryId(m) === defaultModel && m.disabled === true);
        defaultModelStatus = isDisabled ? "disabled" : "missing";
    }

    let defaultVisionModelStatus: ImageGenDefaultVisionModelStatus = "ok";
    if (defaultVisionModel && !visionModels.some((m) => getModelEntryId(m) === defaultVisionModel)) {
        defaultVisionModelStatus = "missing";
    }

    return {
        defaultModel,
        defaultVisionModel,
        modelGroups: toModelGroups(enabledModels),
        visionModelGroups: toModelGroups(visionModels),
        defaultModelStatus,
        defaultVisionModelStatus,
    };
}

export function createImageGenSettingsRoutes(): Hono {
    const app = new Hono();

    app.get("/settings", (c) => {
        return reply(c, buildImageGenSettingsPayload());
    });

    app.put("/settings", async (c) => {
        const parsed = await parseJsonBody(c);
        if (!parsed.ok) return parsed.response;

        const rawModel = parsed.body.defaultModel;
        if (typeof rawModel !== "string") {
            return fail(c, "defaultModel 必须是字符串", 400);
        }
        const model = rawModel.trim();
        if (model !== "") {
            // 与 GET 保持一致：存在启用副本时放行；仅存在禁用副本时提示已禁用；查无此模型时提示未知。
            const allModels = getModels();
            if (!allModels.some((m) => getModelEntryId(m) === model && m.disabled !== true)) {
                if (allModels.some((m) => getModelEntryId(m) === model)) {
                    return fail(c, `模型已被禁用：${model}`, 400);
                }
                return fail(c, `未知模型：${model}`, 400);
            }
        }

        const rawVisionModel = parsed.body.defaultVisionModel;
        if (typeof rawVisionModel !== "string") {
            return fail(c, "defaultVisionModel 必须是字符串", 400);
        }
        const visionModel = rawVisionModel.trim();
        if (visionModel !== "" && !getVisionModels().some((m) => getModelEntryId(m) === visionModel)) {
            return fail(c, `未知识图模型：${visionModel}`, 400);
        }

        // 合并写：imageModels/visionModels 等手写配置原样保留；
        // 选择「随机选择」（""）直接写入空串，允许用户修正已禁用/失效的默认值。
        getImageGenContext().config.update((current) => ({
            ...current,
            defaultModel: model,
            defaultVisionModel: visionModel,
        }));
        return reply(c, buildImageGenSettingsPayload());
    });

    return app;
}
