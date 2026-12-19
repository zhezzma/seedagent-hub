/**
 * status 扩展（原 usage 扩展更名）：会话状态实时推送（ext.status_state，两仓契约——
 * 事件名与 seedcode useChatState 订阅面同值，改名须两仓同步）。
 */
import { AgentDoc, defineExtension, GenerationTask, hook, UsageDoc, type HookApi, type UsageState } from "@earendil-works/pi-durable";
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import type { Usage } from "@earendil-works/pi-ai";
import {
    decodeSessionId,
    encodeSessionId,
    type ExtensionActivation,
    type ExtensionContext,
    type ExtensionEventSource,
    type SessionObserverHandle,
} from "@seedagent/sdk";
import { buildStatusPayload, pickContextTokens } from "./status-payload.js";
import { DEFAULT_STATUS_DISPLAY, readStatusDisplayConfig } from "./config.js";
import { readSystemMetrics, type SystemMetrics } from "./metrics.js";
import { createStatusSettingsRoutes } from "./settings-routes.js";

/** 状态事件名（ext. 前缀 = 两仓扩展事件契约；载荷 = status-payload 冻结形状）。 */
const STATUS_STATE_EVENT = "ext.status_state";

/** AgentDoc 会话级镜像槽的模型身份 + 思考档位形状（同 image-gen hookSessionModel 的防御性读取）。 */
interface AgentModelRef {
    model?: { provider: string; modelId: string };
    thinkingLevel?: string;
}

/** 消息 usage → 上下文占用（input+output+cacheRead，provider 报账口径）。 */
function contextTokensOf(usage: Usage | undefined): number | null {
    if (!usage) return null;
    return (usage.input ?? 0) + (usage.output ?? 0) + (usage.cacheRead ?? 0);
}

/** 系统指标即时采样（三路共用；失败段缺席不阻断推送）。 */
async function sampleMetrics(ctx: ExtensionContext): Promise<SystemMetrics> {
    const display = readStatusDisplayConfig(ctx.config, ctx.log) ?? DEFAULT_STATUS_DISPLAY;
    return readSystemMetrics(ctx.paths.rootDir, { includeDisk: display.disk, log: ctx.log });
}

/**
 * 推送线处理器（导出直测）：afterResponse 的 message 即刚终态的 assistant 消息。
 */
export async function emitStatusFromHook(
    ctx: ExtensionContext,
    api: HookApi,
    context: Context,
    usage: Usage,
): Promise<void> {
    try {
        const agentId = await ctx.sessions.readAgentId(api, context);
        if (!agentId) return;
        const scopeId = await ctx.sessions.resolveSessionScopeId(api, api.conversationId, context);
        const sessionId = encodeSessionId(agentId, scopeId);
        if (!sessionId) return;

        // 官方总账（UsageDoc 直读）+ 模型身份/思考档位（AgentDoc 配置，与会话配置同源）
        const usageState = await api.snapshot(UsageDoc, api.conversationId, context);
        const agent = (await api.snapshot(AgentDoc, api.conversationId, context)) as AgentModelRef | undefined;

        const payload = await buildStatusPayload(ctx, {
            usageState,
            contextTokens: contextTokensOf(usage),
            provider: agent?.model?.provider,
            modelId: agent?.model?.modelId,
            thinkingLevel: agent?.thinkingLevel,
            metrics: await sampleMetrics(ctx),
            agentId: decodeSessionId(sessionId)?.agentId,
        });
        ctx.events.emit(sessionId, STATUS_STATE_EVENT, payload);
    } catch (error) {
        ctx.log.warn(`[status] afterResponse 推送失败: ${error instanceof Error ? error.message : String(error)}`);
    }
}

/**
 * 观察者线扇出（导出直测）：SessionObserverHandle 权威面采集。
 */
export async function emitStatusFromSession(
    ctx: ExtensionContext,
    agentId: string,
    active: SessionObserverHandle,
): Promise<void> {
    const snap = active.snapshot() as {
        config?: { provider?: string; modelId?: string; thinkingLevel?: string };
    };
    const payload = await buildStatusPayload(ctx, {
        usageState: (await active.snapshotUsage()) as unknown as UsageState,
        contextTokens: pickContextTokens(await active.getBranchEntries()),
        provider: snap.config?.provider || undefined,
        modelId: snap.config?.modelId || undefined,
        thinkingLevel: snap.config?.thinkingLevel,
        metrics: await sampleMetrics(ctx),
        agentId,
    });
    ctx.events.emit(active.id, STATUS_STATE_EVENT, payload);
}

function createStatusEventSource(ctx: ExtensionContext): ExtensionEventSource {
    return {
        ownerExtensionId: "status",
        events: [STATUS_STATE_EVENT],
        snapshot: async (_agentId, sessionId) => {
            if (!sessionId) return undefined;
            try {
                const ref = decodeSessionId(sessionId);
                if (!ref) return undefined;

                const gathered = await ctx.sessions.withDockedBranchDocs(sessionId, async (harness, branchId) => {
                    const usageState = await harness.snapshot(UsageDoc, branchId, BACKGROUND_CONTEXT);
                    const branchConversation = await harness.conversation(branchId, BACKGROUND_CONTEXT);
                    const entries = branchConversation
                        ? (await branchConversation.context(BACKGROUND_CONTEXT)).entries
                        : undefined;
                    return { usageState, entries };
                });
                if (!gathered) return undefined;

                const info = (await ctx.sessions.info(sessionId)) as {
                    provider?: string;
                    model?: string;
                    thinkingLevel?: string;
                } | undefined;
                const payload = await buildStatusPayload(ctx, {
                    usageState: gathered.usageState,
                    contextTokens: pickContextTokens(gathered.entries),
                    provider: info?.provider,
                    modelId: info?.model,
                    thinkingLevel: info?.thinkingLevel,
                    metrics: await sampleMetrics(ctx),
                    agentId: ref.agentId,
                });
                return [{ event: STATUS_STATE_EVENT, data: payload }];
            } catch (error) {
                ctx.log.warn(`[status] snapshot 失败: ${error instanceof Error ? error.message : String(error)}`);
                return undefined;
            }
        },
    };
}

export function activate(ctx: ExtensionContext): ExtensionActivation {
    const extension = defineExtension({
        name: "status",
        hooks: [
            hook(GenerationTask, {
                afterResponse: async (message, api, context) => {
                    await emitStatusFromHook(ctx, api, context, message.usage);
                },
            }),
        ],
    });

    return {
        extension,
        contributions: {
            eventSources: [createStatusEventSource(ctx)],
            eventNames: [STATUS_STATE_EVENT],
        },
        sessionObserver: (agentId, active) =>
            active.observe((event) => {
                if (event.type !== "run_end" && event.type !== "compaction_end") return;
                void emitStatusFromSession(ctx, agentId, active).catch((error) => {
                    ctx.log.warn(`[status] observer 推送失败: ${error instanceof Error ? error.message : String(error)}`);
                });
            }),
        server: {
            mountRoutes: (app, basePath) => {
                app.route(basePath, createStatusSettingsRoutes(ctx));
            },
        },
    };
}
