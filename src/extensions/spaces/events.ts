/**
 * 空间扩展实时事件广播：
 * - 事件名 ext.spaces_changed 由 activate(ctx) 的 contributions.eventNames 声明
 * - 经 ExtensionContext.events.broadcast 派发，不直连服务端传输层
 */
import type { ExtensionEventsDomain } from "@seedagent/sdk";

export const SPACES_CHANGED_EVENT = "ext.spaces_changed";

export type SpacesChangeKind =
    | "app_created"
    | "app_updated"
    | "ui_updated"
    | "app_deleted"
    | "data_changed";

export interface SpacesChangedPayload {
    appId: string;
    kind: SpacesChangeKind;
    collection?: string;
    ts: number;
}

let configuredEvents: Pick<ExtensionEventsDomain, "broadcast"> | undefined;

export function configureSpacesEvents(events: Pick<ExtensionEventsDomain, "broadcast">): void {
    configuredEvents = events;
}

export function broadcastSpacesChanged(payload: Omit<SpacesChangedPayload, "ts">): void {
    try {
        configuredEvents?.broadcast({
            sessionId: "*",
            event: SPACES_CHANGED_EVENT,
            data: {
                ...payload,
                ts: Date.now(),
            },
        });
    } catch {
        // 无 WS 宿主或关闭阶段忽略
    }
}
