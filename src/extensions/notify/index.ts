/**
 * index.ts — notify 扩展入口（pi-durable + Extension Hub v16 activate 形态）。
 */
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { defineExtension, section, type EntryRecord, type Extension } from "@earendil-works/pi-durable";
import {
    definePlugin,
    type ExtensionActivation,
    type ExtensionCommandDeclaration,
    type ExtensionContext,
    type SessionObserverHandle,
} from "@seedagent/sdk";
import { parseBooleanLike } from "../../shared/boolean-like.js";
import {
    configureNotifyConfig,
    disableSessionAutoNotify,
    enableSessionAutoNotify,
    removeSessionFromAutoNotify,
    shouldAutoNotifyForTarget,
} from "./config.js";
import {
    buildAutoNotifyPayload,
    buildPendingInteractionPayload,
    configureNotifyDelivery,
    sendAutoNotify,
} from "./delivery.js";
import { createNotifyBroadcastRoutes, createNotifySettingsRoutes } from "./server-routes.js";
import { createNotifyGlobalSettingsRoutes } from "./settings-routes.js";
import {
    configureNotifyStateEvents,
    emitNotifyStateEvent,
    notifyStateEventSource,
} from "./state-event.js";

type NotifyEntry = EntryRecord;

const extensionDir = path.dirname(fileURLToPath(import.meta.url));
const NOTIFY_SCRIPT_PATH = path.join(extensionDir, "notify.sh");

let configuredCtx: ExtensionContext | undefined;

interface NotifyMessageBlock {
    type: string;
    text?: string;
}

interface NotifyMessage {
    role: string;
    content?: NotifyMessageBlock[];
    stopReason?: string;
}

function resolveNotifyApiUrl(): string {
    const port = configuredCtx?.config.host().serverPort ?? 3000;
    return `http://127.0.0.1:${port}/api/extensions/notify`;
}

function buildNotifyRuntimeContext(): string {
    return [
        "## Notify Runtime Context",
        `- notify api: ${resolveNotifyApiUrl()}`,
        `- notify script: ${NOTIFY_SCRIPT_PATH}`,
        "- notify auth: Bearer token required — notify.sh 自动继承 BEARER_TOKEN 或 SEEDAGENT_NOTIFY_TOKEN 环境变量，也可用 --token 显式传入",
    ].join("\n");
}

function getLastAssistantText(messages: NotifyMessage[] | undefined): string | undefined {
    if (!Array.isArray(messages) || messages.length === 0) {
        return undefined;
    }

    const message = messages.at(-1);
    if (message?.role !== "assistant" || !Array.isArray(message.content)) {
        return undefined;
    }

    const text = message.content
        .filter((block) => block?.type === "text" && typeof block.text === "string")
        .map((block) => block.text?.trim() ?? "")
        .filter(Boolean)
        .join("\n")
        .trim();

    return text || undefined;
}

function messagesOfEntries(entries: NotifyEntry[]): NotifyMessage[] {
    return entries
        .map((entry) => entry.model?.[0] as NotifyMessage | undefined)
        .filter((message): message is NotifyMessage => message !== undefined);
}

async function emitCommandMessage(sessionId: string, content: string): Promise<void> {
    if (!configuredCtx) return;
    await configuredCtx.sessions.postCustomMessage(sessionId, "notify-command", content);
}

async function notifyOnRunEnd(
    ctx: ExtensionContext,
    sessionId: string,
    agentId: string,
    entries: NotifyEntry[],
    aborted: boolean,
): Promise<void> {
    if (!shouldAutoNotifyForTarget(sessionId, agentId)) return;
    if (aborted) return;

    const interactiveTools = await ctx.host.contracts.getInteractiveTools(agentId);
    if (ctx.sessions.isInteractiveHang(entries, new Set(Object.keys(interactiveTools)))) {
        const toolName = lastInteractiveToolName(entries);
        const promptText = lastInteractivePromptText(entries);
        const agentName = ctx.agents.getDisplayName(agentId);
        try {
            const payload = await buildPendingInteractionPayload(agentName, toolName, promptText, sessionId, agentId);
            await sendAutoNotify(payload);
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            ctx.log.warn(`[notify] pending interaction notify failed: ${message}`);
        }
        return;
    }

    const messages = messagesOfEntries(entries);
    const lastMessage = messages.at(-1);
    if (lastMessage?.role === "assistant" && lastMessage.stopReason === "aborted") return;
    const reply = getLastAssistantText(messages);
    if (!reply) return;

    try {
        const session = await ctx.sessions.getSessionDetail(sessionId);
        const label = typeof session?.name === "string" ? session.name.trim() : undefined;
        const sessionLabel = label ? (label.length > 12 ? `${label.slice(0, 12)}…` : label) : undefined;
        const sessionIdentity = session?.identitySource === "session" && label;
        const chars = sessionIdentity ? Array.from(reply) : [];
        const payload = sessionIdentity
            ? { title: `${label} 回复完成`, message: chars.length > 80 ? chars.slice(0, 80).join("") + "…" : reply, sessionId, type: "info" as const }
            : buildAutoNotifyPayload(ctx.agents.getDisplayName(agentId), sessionLabel, sessionId);
        await sendAutoNotify(payload);
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        ctx.log.warn(`[notify] auto notify failed: ${message}`);
    }
}

function lastInteractiveToolName(entries: NotifyEntry[]): string {
    for (let index = entries.length - 1; index >= 0; index -= 1) {
        const message = entries[index]!.model?.[0] as { role?: string; toolName?: unknown } | undefined;
        if (message?.role === "toolResult" && typeof message.toolName === "string") return message.toolName;
    }
    return "";
}

function lastInteractivePromptText(entries: NotifyEntry[]): string | undefined {
    for (let index = entries.length - 1; index >= 0; index -= 1) {
        const message = entries[index]!.model?.[0] as { role?: string; content?: unknown } | undefined;
        if (message?.role !== "assistant" || !Array.isArray(message.content)) continue;
        for (let blockIndex = message.content.length - 1; blockIndex >= 0; blockIndex -= 1) {
            const block = message.content[blockIndex] as { type?: string; arguments?: Record<string, unknown> };
            if (block?.type !== "toolCall" || !block.arguments) continue;
            const candidate = block.arguments.question ?? block.arguments.title;
            if (typeof candidate === "string" && candidate.trim()) return candidate;
        }
    }
    return undefined;
}

export const commands: ExtensionCommandDeclaration[] = [
    {
        name: "notify",
        description: "开启或关闭当前 session 的自动通知",
        handler: async (sessionId, args) => {
            const warn = (msg: string) => (configuredCtx?.log.warn ?? console.warn)(msg);
            const normalized = Array.isArray(args) ? args.join(" ").trim() : String(args ?? "").trim();
            const enabled = parseBooleanLike(normalized);
            if (enabled === undefined) {
                await emitCommandMessage(sessionId, "用法：/notify true|false|on|off|1|0").catch((error) =>
                    warn(`[notify] command receipt failed: ${error}`),
                );
                return { handled: true };
            }

            const session = (await configuredCtx?.sessions.info(sessionId)) as { agentId: string } | undefined;
            if (!session) {
                await emitCommandMessage(sessionId, "当前无活动 session，无法设置通知。").catch((error) =>
                    warn(`[notify] command receipt failed: ${error}`),
                );
                return { handled: true };
            }

            if (enabled) {
                const result = enableSessionAutoNotify(sessionId);
                if (result !== "invalid_config") {
                    emitNotifyStateEvent(sessionId, session.agentId);
                }
                await emitCommandMessage(
                    sessionId,
                    result === "invalid_config"
                        ? "notify 配置非法，无法为当前 session 设置通知。"
                        : "当前 session 通知已开启。",
                ).catch((error) => warn(`[notify] command receipt failed: ${error}`));
                return { handled: true };
            }

            const result = disableSessionAutoNotify(sessionId);
            if (result !== "invalid_config") {
                emitNotifyStateEvent(sessionId, session.agentId);
            }
            await emitCommandMessage(
                sessionId,
                result === "invalid_config"
                    ? "notify 配置非法，无法为当前 session 设置通知。"
                    : "当前 session 通知已关闭。",
            ).catch((error) => warn(`[notify] command receipt failed: ${error}`));
            return { handled: true };
        },
    },
];

export const extension: Extension = defineExtension({
    name: "notify",
    sections: [
        section("notify-runtime", () => buildNotifyRuntimeContext(), { tag: false }),
    ],
});

export const activate = definePlugin((ctx: ExtensionContext): ExtensionActivation => {
    configuredCtx = ctx;
    configureNotifyConfig({ config: ctx.config, log: ctx.log });
    configureNotifyDelivery({ events: ctx.events, contracts: ctx.host.contracts });
    configureNotifyStateEvents(ctx.events);

    return {
        extension,
        commands,
        hooks: {
            "session.purge": ({ sessionId }) => {
                const result = removeSessionFromAutoNotify(sessionId);
                if (result === "invalid_config") {
                    ctx.log.warn(
                        `[notify] purged session cleanup skipped due to invalid auto-notify config: ${sessionId}`,
                    );
                }
            },
        },
        contributions: {
            displayableKinds: ["notify-command"],
            eventSources: [notifyStateEventSource],
            notificationSink: {
                shouldAutoNotify: (sessionId, agentId) => shouldAutoNotifyForTarget(sessionId, agentId),
                send: async (payload) => {
                    await sendAutoNotify({
                        title: payload.title,
                        message: payload.message,
                        type: payload.type,
                        ...(payload.sessionId ? { sessionId: payload.sessionId } : {}),
                    });
                },
            },
        },
        sessionObserver: (agentId: string, active: SessionObserverHandle): (() => void) => {
            return active.observe((event) => {
                if (event.type !== "run_end") return;
                const aborted = active.abortPending;
                void active.getBranchEntries()
                    .then((entries) => notifyOnRunEnd(ctx, active.id, agentId, entries, aborted))
                    .catch((error) => {
                        ctx.log.warn(`[notify] run_end notify failed: ${error}`);
                    });
            });
        },
        server: {
            mountRoutes: (app, basePath) => {
                app.route(basePath, createNotifyGlobalSettingsRoutes(ctx.agents));
                app.route(basePath, createNotifyBroadcastRoutes());
                app.route(basePath, createNotifySettingsRoutes());
            },
        },
    };
});

export { buildNotifyRuntimeContext, getLastAssistantText, resolveNotifyApiUrl, NOTIFY_SCRIPT_PATH };
