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
    TAIL_TURNS_DEFAULT,
    TAIL_TURNS_MAX,
    TAIL_TURNS_MIN,
    type ReplyPredictionConfigStore,
} from "./config.js";

/**
 * reply-prediction 扩展设置 REST 路由（GET / PUT /settings）。
 */
export function createReplyPredictionSettingsRoutes(
    ctx: Pick<ExtensionContext, "config" | "models">,
    cfg: ReplyPredictionConfigStore,
): Hono {
    const app = new Hono();

    app.get("/settings", async (c: Context) => {
        const configured = cfg.readModelConfig();
        const hasExplicit = Boolean(configured.provider && configured.model);
        const modelGroups = await listAuthorizedModelGroups(ctx.models, { type: "chat" });
        const rawTail = ctx.config.get<{ tailTurns?: unknown }>()?.tailTurns;
        const tailTurns =
            typeof rawTail === "number" && Number.isInteger(rawTail) && rawTail > 0
                ? Math.min(TAIL_TURNS_MAX, Math.max(TAIL_TURNS_MIN, rawTail))
                : null;

        return reply(c, {
            useSessionModel: !hasExplicit,
            model: hasExplicit ? `${configured.provider}/${configured.model}` : "",
            injectText: cfg.readInjectText() ?? "",
            tailTurns,
            tailTurnsDefault: TAIL_TURNS_DEFAULT,
            tailTurnsMin: TAIL_TURNS_MIN,
            tailTurnsMax: TAIL_TURNS_MAX,
            modelGroups,
        });
    });

    app.put("/settings", async (c: Context) => {
        const parsedBody = await parseJsonBody(c);
        if (!parsedBody.ok) return parsedBody.response;
        const body = parsedBody.body;

        if (body.model !== undefined && body.model !== null && typeof body.model !== "string") {
            return fail(c, "model 必须是字符串", 400);
        }
        const useSessionModelRaw = body.useSessionModel;
        let provider: string | undefined;
        let model: string | undefined;

        if (useSessionModelRaw === false) {
            const selection = await validateModelSelection(
                body.model as string,
                cfg.readModelConfig(),
                ctx.models,
                { type: "chat" },
            );
            if (!selection.ok) return fail(c, selection.message, 400);
            provider = selection.provider;
            model = selection.model;
        } else if (useSessionModelRaw === true) {
            provider = undefined;
            model = undefined;
        } else if (useSessionModelRaw === undefined || useSessionModelRaw === null) {
            if (typeof body.model === "string" && body.model.trim() !== "") {
                const selection = await validateModelSelection(
                    body.model,
                    cfg.readModelConfig(),
                    ctx.models,
                    { type: "chat" },
                );
                if (!selection.ok) return fail(c, selection.message, 400);
                provider = selection.provider;
                model = selection.model;
            }
        } else {
            return fail(c, "使用当前 session 模型必须是布尔值", 400);
        }

        if (body.injectText !== undefined && body.injectText !== null && typeof body.injectText !== "string") {
            return fail(c, "自我说明必须是字符串", 400);
        }
        const injectText = typeof body.injectText === "string" ? body.injectText.trim() : "";
        if (injectText.length > 500) {
            return fail(c, "自我说明过长（上限 500 字）", 400);
        }

        const tailTurnsRaw = body.tailTurns;
        let tailTurns: number | undefined;
        if (
            tailTurnsRaw === undefined
            || tailTurnsRaw === null
            || (typeof tailTurnsRaw === "string" && tailTurnsRaw.trim() === "")
        ) {
            tailTurns = undefined;
        } else if (typeof tailTurnsRaw === "boolean") {
            return fail(c, `上下文回合数必须是 ${TAIL_TURNS_MIN}~${TAIL_TURNS_MAX} 的整数`, 400);
        } else {
            const parsed = typeof tailTurnsRaw === "number" ? tailTurnsRaw : Number(String(tailTurnsRaw).trim());
            if (!Number.isInteger(parsed) || parsed < TAIL_TURNS_MIN || parsed > TAIL_TURNS_MAX) {
                return fail(c, `上下文回合数必须是 ${TAIL_TURNS_MIN}~${TAIL_TURNS_MAX} 的整数`, 400);
            }
            tailTurns = parsed;
        }

        ctx.config.update((current) => {
            const next: Record<string, unknown> = { ...current };
            if (provider === undefined) {
                delete next.defaultProvider;
                delete next.defaultModel;
            } else {
                next.defaultProvider = provider;
                next.defaultModel = model;
            }
            if (injectText === "") {
                delete next.injectText;
            } else {
                next.injectText = injectText;
            }
            if (tailTurns === undefined) {
                delete next.tailTurns;
            } else {
                next.tailTurns = tailTurns;
            }
            return next;
        });

        return reply(c, {
            useSessionModel: provider === undefined,
            model: provider && model ? `${provider}/${model}` : "",
            injectText,
            tailTurns: tailTurns ?? null,
        });
    });

    return app;
}
