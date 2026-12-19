/**
 * 看板扩展实时事件广播：
 * - 事件名 ext.kanban_changed 由 activate(ctx) 的 contributions.eventNames 声明
 * - 经 ExtensionContext.events.broadcast 派发，不直连服务端 WS 传输层
 */
import type { ExtensionEventsDomain } from "@seedagent/sdk";

export const KANBAN_CHANGED_EVENT = "ext.kanban_changed";

export type KanbanChangeAction =
    | "board_created"
    | "board_updated"
    | "board_deleted"
    | "column_created"
    | "column_updated"
    | "columns_reordered"
    | "column_deleted"
    | "card_created"
    | "card_updated"
    | "card_moved"
    | "card_checklist_toggled"
    | "card_deleted";

let configuredEvents: Pick<ExtensionEventsDomain, "broadcast"> | undefined;

export function configureKanbanEvents(events: Pick<ExtensionEventsDomain, "broadcast">): void {
    configuredEvents = events;
}

export function broadcastKanbanChanged(payload: {
    boardId: string;
    rev: number;
    epoch: string;
    action: KanbanChangeAction;
}): void {
    try {
        configuredEvents?.broadcast({
            sessionId: "*",
            event: KANBAN_CHANGED_EVENT,
            data: payload,
        });
    } catch {
        // best-effort 通知：无 WS 宿主或关闭阶段静默忽略
    }
}
