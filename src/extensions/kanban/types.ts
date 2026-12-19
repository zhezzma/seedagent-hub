/**
 * 看板扩展核心类型定义（服务端存储、HTTP API 与 Agent 工具共享）。
 */

export const KANBAN_EXTENSION_ID = "kanban";

export const KANBAN_PRIORITIES = ["low", "medium", "high", "urgent"] as const;
export type KanbanPriority = (typeof KANBAN_PRIORITIES)[number];

export const KANBAN_COLUMN_COLORS = [
    "neutral",
    "info",
    "primary",
    "warning",
    "success",
    "error",
] as const;
export type KanbanColumnColor = (typeof KANBAN_COLUMN_COLORS)[number];

export interface KanbanChecklistItem {
    id: string;
    text: string;
    done: boolean;
}

export interface KanbanCard {
    id: string;
    columnId: string;
    title: string;
    description: string;
    priority: KanbanPriority;
    tags: string[];
    assignee?: string;
    dueDate?: string;
    checklist: KanbanChecklistItem[];
    order: number;
    createdAt: string;
    updatedAt: string;
}

export interface KanbanColumn {
    id: string;
    title: string;
    color: KanbanColumnColor;
    wipLimit?: number;
    order: number;
}

export interface KanbanBoard {
    id: string;
    name: string;
    description: string;
    columns: KanbanColumn[];
    cards: KanbanCard[];
    createdAt: string;
    updatedAt: string;
}

export interface KanbanBoardSummary {
    id: string;
    name: string;
    description: string;
    columnCount: number;
    cardCount: number;
    createdAt: string;
    updatedAt: string;
}

export interface KanbanStoreFile {
    version: 1;
    /** 仓库代际标识：首次初始化或损坏恢复重建时重新生成，用于客户端识别 rev 归零 */
    epoch: string;
    rev: number;
    boards: KanbanBoard[];
}

export interface CreateColumnInput {
    title: string;
    color?: KanbanColumnColor;
    wipLimit?: number | null;
}

export interface UpdateColumnInput {
    title?: string;
    color?: KanbanColumnColor;
    wipLimit?: number | null;
}

export interface CreateBoardInput {
    name: string;
    description?: string;
    columns?: CreateColumnInput[];
}

export interface UpdateBoardInput {
    name?: string;
    description?: string;
}

export interface ChecklistItemInput {
    id?: string;
    text: string;
    done?: boolean;
}

export interface CreateCardInput {
    columnId: string;
    title: string;
    description?: string;
    priority?: KanbanPriority;
    tags?: string[];
    assignee?: string | null;
    dueDate?: string | null;
    checklist?: ChecklistItemInput[];
    /** 插入位置：默认追加到列尾，传 0 插入到列首 */
    position?: number;
}

export interface UpdateCardInput {
    columnId?: string;
    title?: string;
    description?: string;
    priority?: KanbanPriority;
    tags?: string[];
    assignee?: string | null;
    dueDate?: string | null;
    checklist?: ChecklistItemInput[];
}

export interface MoveCardInput {
    targetColumnId: string;
    targetIndex?: number;
}
