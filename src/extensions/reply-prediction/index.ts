import { defineExtension } from "@earendil-works/pi-durable";
import type {
    ExtensionActivation,
    ExtensionCommandDeclaration,
    ExtensionContext,
} from "@seedagent/sdk";
import { parseBooleanLike } from "../../shared/boolean-like.js";
import { createReplyPredictionConfig } from "./config.js";
import {
    clearSuggestion,
    predictOnRunEnd,
    REPLY_SUGGESTION_EVENT,
    snapshotSuggestion,
    type SessionModelRef,
} from "./predictor.js";
import { createReplyPredictionSettingsRoutes } from "./settings-routes.js";

async function emitCommandMessage(ctx: ExtensionContext, sessionId: string, content: string): Promise<void> {
    const session = (await ctx.sessions.ensure(sessionId)) as {
        postCustomMessage(kind: string, data: unknown): Promise<void>;
    };
    await session.postCustomMessage("predict-command", content);
}

export function activate(ctx: ExtensionContext): ExtensionActivation {
    const cfg = createReplyPredictionConfig({ config: ctx.config, log: ctx.log });

    const commands: ExtensionCommandDeclaration[] = [
        {
            name: "predict",
            description: "开启或关闭当前 session 的回复预测",
            handler: async (sessionId, args) => {
                const normalized = Array.isArray(args) ? args.join(" ").trim() : String(args ?? "").trim();
                const enabled = parseBooleanLike(normalized);
                if (enabled === undefined) {
                    await emitCommandMessage(ctx, sessionId, "用法：/predict true|false|on|off|1|0").catch((error) =>
                        ctx.log.warn(`[reply-prediction] command receipt failed: ${error}`),
                    );
                    return { handled: true };
                }

                const session = await ctx.sessions.info(sessionId);
                if (!session) {
                    await emitCommandMessage(ctx, sessionId, "当前无活动 session，无法设置回复预测。").catch((error) =>
                        ctx.log.warn(`[reply-prediction] command receipt failed: ${error}`),
                    );
                    return { handled: true };
                }

                if (enabled) {
                    const result = cfg.enableSessionPrediction(sessionId);
                    await emitCommandMessage(
                        ctx,
                        sessionId,
                        result === "invalid_config"
                            ? "reply-prediction 配置非法，无法为当前 session 设置回复预测。"
                            : "当前 session 回复预测已开启。",
                    ).catch((error) => ctx.log.warn(`[reply-prediction] command receipt failed: ${error}`));
                    return { handled: true };
                }

                const result = cfg.disableSessionPrediction(sessionId);
                await emitCommandMessage(
                    ctx,
                    sessionId,
                    result === "invalid_config"
                        ? "reply-prediction 配置非法，无法为当前 session 设置回复预测。"
                        : "当前 session 回复预测已关闭。",
                ).catch((error) => ctx.log.warn(`[reply-prediction] command receipt failed: ${error}`));
                return { handled: true };
            },
        },
    ];

    const clearSessionCache = ({ sessionId }: { sessionId: string }) => {
        clearSuggestion(sessionId);
        cfg.removeSessionFromPrediction(sessionId);
    };

    return {
        extension: defineExtension({ name: "reply-prediction" }),
        commands,
        hooks: {
            "session.purge": clearSessionCache,
            "session.delete": clearSessionCache,
        },
        contributions: {
            displayableKinds: ["predict-command"],
            eventSources: [
                {
                    ownerExtensionId: "reply-prediction",
                    events: [REPLY_SUGGESTION_EVENT],
                    snapshot: (_agentId, sessionId) => {
                        if (!cfg.shouldPredictForTarget(sessionId)) return undefined;
                        const cached = snapshotSuggestion(sessionId);
                        if (!cached) return undefined;
                        return [{ event: REPLY_SUGGESTION_EVENT, data: { text: cached.text } }];
                    },
                },
            ],
            eventNames: [REPLY_SUGGESTION_EVENT],
        },
        sessionObserver: (agentId, active) =>
            active.observe((event) => {
                if (event.type !== "run_end") return;
                const sessionId = active.id;
                const aborted = active.abortPending;
                const snap = active.snapshot() as { config?: { provider?: string; modelId?: string } };
                const provider = snap.config?.provider;
                const modelId = snap.config?.modelId;
                const sessionModel: SessionModelRef | undefined = provider && modelId
                    ? { provider, modelId }
                    : undefined;
                void active
                    .getBranchEntries()
                    .then((entries) => predictOnRunEnd(ctx, cfg, sessionId, agentId, entries, aborted, sessionModel));
            }),
        server: {
            mountRoutes: (app, basePath) => {
                app.route(basePath, createReplyPredictionSettingsRoutes(ctx, cfg));
            },
        },
    };
}
