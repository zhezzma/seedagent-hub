/**
 * index.ts — familiar（陪伴精灵）扩展入口（SeedAgent Extension Hub v16 `@seedagent/sdk` 契约）。
 *
 * 架构要点：
 * - 挂靠在用户选定的宿主 Agent 下，作为一条 `hiddenFromListings: true` 的原生隐藏会话，
 *   原生复用该 Agent 的模型、工具、工作区、后台子代理、定时任务、图片附件与语音通话；
 * - 陪伴精灵的全部自持资产（独立长期记忆、活动进度时间线、文件账本）均落盘在扩展专属目录
 *   `<DATA_DIR>/extension-data/familiar/`，完全脱离会话库与 Agent 生命周期；
 * - GenerationTask.beforeRequest 仅对陪伴精灵隐藏会话生效，按轮无污染注入人设、活跃活动与独立记忆；
 * - GenerationTask.onRunEnd 按已答复轮次的 durable 边界自动沉淀独立对话流水（episodes.jsonl）；
 * - 换绑宿主 Agent 时中止并清空旧隐藏聊天会话，保留独立记忆、活动进度与形象设定。
 */
import type { Context } from "@earendil-works/chord/context";
import type { Message } from "@earendil-works/pi-ai";
import {
    defineExtension,
    GenerationTask,
    ToolTask,
    hook,
    type Extension,
    type HookApi,
    type RunEnd,
    type RunEndApi,
    type EntryRecord,
    UserEntry,
} from "@earendil-works/pi-durable";
import {
    decodeSessionId,
    definePlugin,
    type ExtensionActivation,
    type ExtensionContext,
    type ExtensionEventSource,
    type SessionObserverHandle,
} from "@seedagent/sdk";
import { migrateLegacyFamiliarConfigIfNeeded, readFamiliarConfig, writeFamiliarConfig } from "./config.js";
import { peekFamiliarContext, setFamiliarContext } from "./ctx.js";
import { extractLatestFamiliarEpisode, recordFamiliarEpisode, stopFamiliarMemoryStorage } from "./memory-store.js";
import { scheduleFamiliarMemoryOrganization, stopFamiliarMemoryOrganization } from "./memory-organizer.js";
import { enqueueSceneFromEpisode, stopFamiliarSceneOrganization } from "./scene-organizer.js";
import { createFamiliarRoutes } from "./server-routes.js";
import {
    broadcastFamiliarState,
    buildFamiliarRuntimeInstruction,
    buildFamiliarStatePayload,
    injectFamiliarContextIntoMessages,
    resolveCurrentSessionId,
    recoverFamiliarRetirement,
    refreshFamiliarIdentity,
} from "./session-manager.js";
import { buildFamiliarWakeTool } from "./wake-tool.js";
import { FamiliarWakeTask, pauseFamiliarWakesForAgent, readFamiliarWakePlans, startFamiliarWakes, stopFamiliarWakes } from "./wake.js";
import { refreshActivityTaskObservations } from "./activity-integration.js";
import { FAMILIAR_EVENT_INBOX_CHANGED, pauseEventSourcesForAgent, recordFamiliarHostEvent } from "./event-inbox.js";
import { readActivitiesStateSync } from "./activity-store.js";
import { buildFamiliarActivityTool, buildFamiliarMemoryTool } from "./tools.js";
import { FAMILIAR_EXTENSION_ID, FAMILIAR_ORIGIN_KEY, FAMILIAR_STATE_EVENT, hasFamiliarOrigin } from "./types.js";

/** Read only the answered run's committed interval, never the mutable active branch tail. */
export async function captureFamiliarRunEnd(end: RunEnd, api: RunEndApi, context: Context): Promise<void> {
    const ctx = peekFamiliarContext();
    if (!ctx || end.kind !== "answered" || end.cut || end.reason !== "answer") return;
    try {
        const cfg = readFamiliarConfig(ctx);
        if (!cfg.memorySyncEnabled || !cfg.sessionId || !cfg.boundAgentId) return;
        const sessionId = await resolveCurrentSessionId(api, context, ctx);
        if (sessionId !== cfg.sessionId || peekFamiliarContext() !== ctx) return;
        const agentId = cfg.boundAgentId;
        const work = (async () => {
            if (!hasFamiliarOrigin(await ctx.sessions.getOrigin(sessionId), agentId)) return;
            const entries: EntryRecord[] = [];
            // `answer` excludes both late after-run bookkeeping and a queued successor committed with the end.
            let cursor: Parameters<RunEndApi["entries"]>[2];
            do {
                const page = await api.entries({ minEntryId: end.first, maxEntryId: end.answer, order: "ascending" }, 128, cursor, context);
                entries.push(...page.items);
                cursor = page.next;
            } while (cursor);
            const first = entries[0];
            const answer = entries[entries.length - 1];
            if (first?.id !== end.first || answer?.id !== end.answer || !UserEntry.is(first)) return;
            const message = answer.model?.[0];
            if (message?.role !== "assistant" || message.stopReason === "aborted" || message.stopReason === "error") return;
            // Exclude the entire run if it includes a synthetic user or a scheduled wake, even if a human steered it later.
            for (const entry of entries) {
                for (const user of entry.model ?? []) {
                    if (user.role !== "user") continue;
                    if (!UserEntry.is(entry)) return;
                }
            }
            const current = readFamiliarConfig(ctx);
            if (peekFamiliarContext() !== ctx || !current.memorySyncEnabled || current.sessionId !== sessionId || current.boundAgentId !== agentId) return;
            const ep = extractLatestFamiliarEpisode(entries);
            if (!ep) return;
            const stored = await recordFamiliarEpisode({ agentId, sessionId, ...ep }, ctx);
            if (stored) {
                const model = message.provider && message.model ? { provider: message.provider, modelId: message.model } : undefined;
                scheduleFamiliarMemoryOrganization(ctx, stored, model);
                enqueueSceneFromEpisode(ctx, stored, model);
            }
        })();
        ctx.sessions.trackRunEndWork?.(sessionId, work);
        await work;
    } catch (err) {
        ctx.log.warn(`[familiar] run_end capture failed: ${err instanceof Error ? err.message : String(err)}`);
    }
}
const familiarPromptHook = hook(GenerationTask, {
    onRunEnd: captureFamiliarRunEnd,
    beforeRequest(request: { messages: readonly Message[] }, api: HookApi, context: Context) {
        const ctx = peekFamiliarContext();
        if (!ctx) return undefined;
        // Broken Familiar assets must not block ordinary conversations.
        let cfg: ReturnType<typeof readFamiliarConfig>;
        try { cfg = readFamiliarConfig(ctx); } catch { return undefined; }
        if (!cfg.sessionId || !cfg.boundAgentId) return undefined;

        return (async () => {
            try {
                const sessionId = await resolveCurrentSessionId(api, context, ctx);
                if (!sessionId || sessionId !== cfg.sessionId) return undefined;
                const latest = [...request.messages].reverse().find(m => m.role === "user");
                const query = latest && latest.role === "user"
                    ? typeof latest.content === "string" ? latest.content : latest.content.filter(c => c.type === "text").map(c => c.text).join("\n")
                    : "";
                const instruction = await buildFamiliarRuntimeInstruction(sessionId, ctx, query);
                if (!instruction || peekFamiliarContext() !== ctx) return undefined;
                const current = readFamiliarConfig(ctx);
                if (current.sessionId !== sessionId || current.boundAgentId !== cfg.boundAgentId || current.updatedAt !== cfg.updatedAt) return undefined;
                const nextMessages = injectFamiliarContextIntoMessages(request.messages, instruction);
                return nextMessages ? { messages: nextMessages } : undefined;
            } catch (err) {
                ctx.log.warn(
                    `[familiar] beforeRequest prompt injection failed: ${err instanceof Error ? err.message : String(err)}`,
                );
                return undefined;
            }
        })();
    },
});

/** 陪伴精灵主会话只允许后台子代理，普通会话不受影响。 */
export const familiarBackgroundOnlyHook = hook(ToolTask, {
    async beforeTool(call, api, context) {
        if (call.name !== "subagent" || call.arguments.mode === "background") return undefined;
        const ctx = peekFamiliarContext();
        if (!ctx) return undefined;
        let cfg: ReturnType<typeof readFamiliarConfig>;
        try { cfg = readFamiliarConfig(ctx); } catch { return undefined; }
        if (!cfg.sessionId || !cfg.boundAgentId) return undefined;
        const id = await resolveCurrentSessionId(api, context, ctx);
        if (id !== cfg.sessionId) return undefined;
        return { block: '陪伴精灵只允许后台子代理。请使用 mode="background"；续跑用 action="send"。' };
    },
});

export const extension: Extension = defineExtension({
    name: FAMILIAR_EXTENSION_ID,
    tools: [buildFamiliarActivityTool(), buildFamiliarMemoryTool(), buildFamiliarWakeTool()],
    tasks: [FamiliarWakeTask],
    hooks: [familiarPromptHook, familiarBackgroundOnlyHook],
});

function createFamiliarEventSource(ctx: ExtensionContext): ExtensionEventSource {
    return {
        ownerExtensionId: FAMILIAR_EXTENSION_ID,
        events: [FAMILIAR_STATE_EVENT],
        snapshot: async (_agentId, sessionId) => {
            try {
                const cfg = readFamiliarConfig(ctx);
                if (!sessionId || !cfg.sessionId || cfg.sessionId !== sessionId) return undefined;
                const payload = await buildFamiliarStatePayload({}, ctx);
                return [{ event: FAMILIAR_STATE_EVENT, data: payload }];
            } catch {
                return undefined;
            }
        },
    };
}

/** 会话旁路观察者：只处理与活动关联的会话及后台子代理状态。 */
export function createFamiliarSessionObserver(
    ctx: ExtensionContext,
): (agentId: string, active: SessionObserverHandle) => () => void {
    return (_agentId: string, active: SessionObserverHandle): (() => void) => {
        // Independent assets may be corrupt; never let observer errors break the host event loop.
        function hasLinkedTask(onlySubagents: boolean): boolean {
            try {
                return readActivitiesStateSync(ctx).activities.some(a => a.tasks?.some(t =>
                    t.source?.kind === "subagent" ? t.source.parentSessionId === active.id :
                    !onlySubagents && t.source?.kind === "session" && t.source.id === active.id));
            } catch { return false; }
        }
        // Native ActiveSession.subscribe accepts a non-client option in the host runtime.
        // This preserves session eviction behavior: the observer is not a connected UI.
        const listen = typeof active.subscribe === "function" ? active.subscribe as (onSSE: (event: { event: string; data: unknown }) => void, onWS?: undefined, options?: { client: boolean }) => () => void : undefined;
        const disposeState = listen?.call(active, event => {
            if (event.event !== "ext.subagent_state" || peekFamiliarContext() !== ctx || !event.data) return;
            if (!hasLinkedTask(true)) return;
            // Directly consume the verified SDK session event; only a linked child can change state.
            void refreshActivityTaskObservations(ctx, false, active.id, event.data).catch(err => ctx.log.warn(`[familiar] subagent event failed: ${String(err)}`));
        }, undefined, { client: false });
        const dispose = active.observe((event) => {
            if (event.type !== "run_end") return;
            // No model calls and no host locks held: reconcile only tasks related to this session.
            if (hasLinkedTask(false)) {
                setImmediate(() => { if (peekFamiliarContext() === ctx) void refreshActivityTaskObservations(ctx, false, active.id).catch(err => ctx.log.warn(`[familiar] event observation failed: ${String(err)}`)); });
            }

        });

        return () => {
            dispose();
            disposeState?.();
        };
    };
}

export const activate = definePlugin((ctx: ExtensionContext): ExtensionActivation => {
    setFamiliarContext(ctx);
    try {
        migrateLegacyFamiliarConfigIfNeeded(ctx);
    } catch (err) {
        ctx.log.warn(`[familiar] legacy config migration failed: ${err instanceof Error ? err.message : String(err)}`);
    }
    ctx.onDispose(() => {
        stopFamiliarWakes(ctx);
        stopFamiliarMemoryOrganization(ctx);
        stopFamiliarSceneOrganization(ctx);
        stopFamiliarMemoryStorage(ctx);
        if (peekFamiliarContext() === ctx) {
            setFamiliarContext(undefined);
        }
    });

    return {
        extension,
        sessionObserver: createFamiliarSessionObserver(ctx),
        hooks: {
            "agent.delete": async ({ agentId }) => {
                const cfg = readFamiliarConfig(ctx);
                if (cfg.boundAgentId && cfg.boundAgentId === agentId) {
                    pauseFamiliarWakesForAgent(agentId, ctx);
                    pauseEventSourcesForAgent(ctx, agentId);
                    writeFamiliarConfig({ boundAgentId: "", sessionId: "" }, ctx);
                    await broadcastFamiliarState(ctx, { rebound: true });
                }
            },
            "session.delete": async ({ sessionId }) => {
                const cfg = readFamiliarConfig(ctx);
                if (cfg.sessionId && cfg.sessionId === sessionId) {
                    writeFamiliarConfig({ sessionId: "" }, ctx);
                    await broadcastFamiliarState(ctx);
                }
            },
            "session.purge": async ({ sessionId }) => {
                const cfg = readFamiliarConfig(ctx);
                if (cfg.sessionId && cfg.sessionId === sessionId) {
                    writeFamiliarConfig({ sessionId: "" }, ctx);
                    await broadcastFamiliarState(ctx);
                }
            },
        },
        contributions: {
            scheduledTarget: {
                kind: "bound",
                originKey: FAMILIAR_ORIGIN_KEY,
                isBound(sessionId, marker) {
                    const { sessionId: boundSession, boundAgentId } = readFamiliarConfig(ctx);
                    return boundSession === sessionId && decodeSessionId(sessionId)?.agentId === boundAgentId
                        && marker.agentId === boundAgentId && marker.mode === "companion";
                },
            },
            noSubsession: true,
            eventNames: [FAMILIAR_STATE_EVENT, FAMILIAR_EVENT_INBOX_CHANGED],
            eventSources: [createFamiliarEventSource(ctx)],
        },
        server: {
            onStart: async () => {
                try { await recoverFamiliarRetirement(ctx); }
                catch (err) { ctx.log.warn(`[familiar] retirement recovery failed: ${String(err)}`); }
                try { await refreshFamiliarIdentity(ctx, true); }
                catch (err) { ctx.log.warn(`[familiar] identity projection failed: ${String(err)}`); }
                try {
                    await startFamiliarWakes(ctx, async () => {
                        await refreshActivityTaskObservations(ctx, true);
                        for (const plan of readFamiliarWakePlans(ctx)) {
                            if (plan.activityId || !plan.lastRun) continue;
                            try { recordFamiliarHostEvent(ctx, { sourceId: "schedule:" + plan.id, key: JSON.stringify(plan.lastRun), kind: "wake_state", summary: plan.title + ": " + plan.lastRun.status, observedAt: plan.lastRun.at }); }
                            catch (err) { ctx.log.warn(`[familiar] wake event recording failed: ${String(err)}`); }
                        }
                        await broadcastFamiliarState(ctx);
                    });
                } catch (err) { ctx.log.warn(`[familiar] wake initialization failed: ${String(err)}`); }
            },
            onStop: async () => { stopFamiliarWakes(ctx); },
            maxJsonBytes: 1024 * 1024,
            mountRoutes: (app, basePath) => {
                app.route(basePath, createFamiliarRoutes());
            },
        },
    };
});
