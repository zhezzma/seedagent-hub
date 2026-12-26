import { Hono, type Context } from "hono";
import {
    fail,
    reply,
    type ExtensionModelsDomain,
} from "@seedagent/sdk";
import {
    listAuthorizedModelGroups,
    parseJsonBody,
    validateModelSelection,
} from "../../shared/model-selection.js";
import { parseModelRef } from "../../shared/model-ref.js";
import {
    readConfig,
    updateCompressorConfig,
    type CompressorToolToggles,
} from "./config.js";

const TOOL_GROUP_KEYS: ReadonlyArray<keyof CompressorToolToggles> = [
    "bash",
    "grep",
    "mcp",
    "web",
    "other",
];

/**
 * context-compressor 扩展设置 REST 路由（GET / PUT /settings）。
 */
export function createContextCompressorSettingsRoutes(
    models?: Pick<ExtensionModelsDomain, "listAuthorizedCatalog" | "listCatalog">,
): Hono {
    const app = new Hono();

    app.get("/settings", async (c: Context) => {
        const config = readConfig();
        const ref = parseModelRef(config.reducerModel);
        const modelGroups = await listAuthorizedModelGroups(models, { type: "chat" });

        return reply(c, {
            enabled: config.enabled,
            bash: config.tools.bash,
            grep: config.tools.grep,
            mcp: config.tools.mcp,
            web: config.tools.web,
            other: config.tools.other,
            llmReducer: config.llmReducer,
            graceSends: config.graceSends,
            useSessionModel: !ref,
            reducerModel: ref ? `${ref.provider}/${ref.model}` : "",
            modelGroups,
        });
    });

    app.put("/settings", async (c: Context) => {
        const parsedBody = await parseJsonBody(c);
        if (!parsedBody.ok) return parsedBody.response;
        const body = parsedBody.body;

        const next: {
            enabled?: boolean;
            tools?: Partial<CompressorToolToggles>;
            llmReducer?: boolean;
            reducerModel?: string;
            graceSends?: number;
        } = {};

        const enabled = body.enabled;
        if (enabled !== undefined) {
            if (typeof enabled !== "boolean") return fail(c, "enabled 必须是布尔值", 400);
            next.enabled = enabled;
        }

        const tools: Partial<CompressorToolToggles> = {};
        for (const key of TOOL_GROUP_KEYS) {
            const value = body[key];
            if (value === undefined) continue;
            if (typeof value !== "boolean") return fail(c, `${key} 必须是布尔值`, 400);
            tools[key] = value;
        }
        if (Object.keys(tools).length > 0) next.tools = tools;

        const llmReducer = body.llmReducer;
        if (llmReducer !== undefined) {
            if (typeof llmReducer !== "boolean") return fail(c, "llmReducer 必须是布尔值", 400);
            next.llmReducer = llmReducer;
        }

        // 回执模型：仅 EPR 开启（llmReducer=true）时处理——关闭时保留已配模型，重新开启可复用。
        if (body.reducerModel !== undefined && body.reducerModel !== null && typeof body.reducerModel !== "string") {
            return fail(c, "reducerModel 必须是字符串", 400);
        }
        if (llmReducer === true) {
            const useSessionModelRaw = body.useSessionModel;
            if (useSessionModelRaw === false) {
                const prevRef = parseModelRef(readConfig().reducerModel);
                const selection = await validateModelSelection(
                    body.reducerModel as string,
                    prevRef,
                    models,
                    { type: "chat" },
                );
                if (!selection.ok) return fail(c, selection.message, 400);
                next.reducerModel = `${selection.provider}/${selection.model}`;
            } else if (useSessionModelRaw === true) {
                next.reducerModel = "";
            } else if (useSessionModelRaw === undefined || useSessionModelRaw === null) {
                if (typeof body.reducerModel === "string" && body.reducerModel.trim() !== "") {
                    const prevRef = parseModelRef(readConfig().reducerModel);
                    const selection = await validateModelSelection(
                        body.reducerModel,
                        prevRef,
                        models,
                        { type: "chat" },
                    );
                    if (!selection.ok) return fail(c, selection.message, 400);
                    next.reducerModel = `${selection.provider}/${selection.model}`;
                } else {
                    next.reducerModel = "";
                }
            } else {
                return fail(c, "使用当前 session 模型必须是布尔值", 400);
            }
        }

        const graceSendsRaw = body.graceSends;
        if (graceSendsRaw !== undefined) {
            if (
                graceSendsRaw === null
                || typeof graceSendsRaw === "boolean"
                || (typeof graceSendsRaw === "string" && graceSendsRaw.trim() === "")
            ) {
                return fail(c, "graceSends 必须是 0-8 的整数", 400);
            }
            const value = typeof graceSendsRaw === "number" ? graceSendsRaw : Number(String(graceSendsRaw).trim());
            if (!Number.isFinite(value) || !Number.isInteger(value) || value < 0 || value > 8) {
                return fail(c, "graceSends 必须是 0-8 的整数", 400);
            }
            next.graceSends = value;
        }

        updateCompressorConfig(next);
        const saved = readConfig();
        const savedRef = parseModelRef(saved.reducerModel);

        return reply(c, {
            enabled: saved.enabled,
            bash: saved.tools.bash,
            grep: saved.tools.grep,
            mcp: saved.tools.mcp,
            web: saved.tools.web,
            other: saved.tools.other,
            llmReducer: saved.llmReducer,
            graceSends: saved.graceSends,
            useSessionModel: !savedRef,
            reducerModel: savedRef ? `${savedRef.provider}/${savedRef.model}` : "",
        });
    });

    return app;
}
