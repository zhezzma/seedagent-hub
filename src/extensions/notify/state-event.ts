/**
 * notify 会话开关状态事件（ext.notify_state，两仓契约）。
 */
import type { ExtensionEventSource, ExtensionEventsDomain } from "@seedagent/sdk";
import { shouldAutoNotifyForTarget } from "./config.js";

/** 通知开关状态事件名（ext. 前缀 = 两仓扩展事件契约）。 */
export const NOTIFY_STATE_EVENT = "ext.notify_state";

let configuredEvents: Pick<ExtensionEventsDomain, "emit"> | undefined;

export function configureNotifyStateEvents(events: Pick<ExtensionEventsDomain, "emit">): void {
    configuredEvents = events;
}

/** 冻结载荷：与原 GET /settings/sessions/:id 响应同形。 */
export function buildNotifyStatePayload(sessionId: string, agentId?: string | null): { sessionId: string; enabled: boolean } {
    return { sessionId, enabled: shouldAutoNotifyForTarget(sessionId, agentId) };
}

/** 扇出口（server-routes POST toggle 变更后调用）：瞬态多窗口同步。 */
export function emitNotifyStateEvent(sessionId: string, agentId?: string | null): void {
    configuredEvents?.emit(sessionId, NOTIFY_STATE_EVENT, buildNotifyStatePayload(sessionId, agentId));
}

/** 快照线（由 activate(ctx) 的 contributions.eventSources 注册）。 */
export const notifyStateEventSource: ExtensionEventSource = {
    ownerExtensionId: "notify",
    events: [NOTIFY_STATE_EVENT],
    snapshot: async (agentId, sessionId) => {
        if (!sessionId) return undefined;
        return [{ event: NOTIFY_STATE_EVENT, data: buildNotifyStatePayload(sessionId, agentId) }];
    },
};
