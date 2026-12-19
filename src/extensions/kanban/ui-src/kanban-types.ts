/**
 * 看板前端视图类型、配色映射与筛选/排序纯函数（纯浏览器安全，零 Node 依赖）。
 */

export type KanbanPriority = "low" | "medium" | "high" | "urgent";
export type KanbanColumnColor = "neutral" | "info" | "primary" | "warning" | "success" | "error";

export interface KanbanChecklistItemView {
    id: string;
    text: string;
    done: boolean;
}

export interface KanbanCardView {
    id: string;
    columnId: string;
    title: string;
    description: string;
    priority: KanbanPriority;
    tags: string[];
    assignee?: string;
    dueDate?: string;
    checklist: KanbanChecklistItemView[];
    order: number;
    createdAt: string;
    updatedAt: string;
}

export interface KanbanColumnView {
    id: string;
    title: string;
    color: KanbanColumnColor;
    wipLimit?: number;
    order: number;
}

export interface KanbanBoardView {
    id: string;
    name: string;
    description: string;
    columns: KanbanColumnView[];
    cards: KanbanCardView[];
    createdAt: string;
    updatedAt: string;
}

export interface KanbanBoardSummaryView {
    id: string;
    name: string;
    description: string;
    columnCount: number;
    cardCount: number;
    createdAt: string;
    updatedAt: string;
}

export interface KanbanFilterState {
    query: string;
    priority: "all" | KanbanPriority;
    tag: string;
}

export type DueStatus = "none" | "overdue" | "today" | "upcoming";

export const MAX_CHECKLIST_ITEMS = 50;

export const PRIORITY_OPTIONS: ReadonlyArray<{
    value: KanbanPriority;
    zh: string;
    en: string;
    badgeClass: string;
    dotClass: string;
}> = [
    {
        value: "low",
        zh: "低",
        en: "Low",
        badgeClass: "bg-base-300/80 text-base-content/75 border-base-300",
        dotClass: "bg-base-content/40",
    },
    {
        value: "medium",
        zh: "中",
        en: "Medium",
        badgeClass: "bg-info/15 text-sky-800 dark:text-info border-info/30",
        dotClass: "bg-info",
    },
    {
        value: "high",
        zh: "高",
        en: "High",
        badgeClass: "bg-warning/20 text-amber-800 dark:text-warning border-warning/40",
        dotClass: "bg-warning",
    },
    {
        value: "urgent",
        zh: "紧急",
        en: "Urgent",
        badgeClass: "bg-error/15 text-rose-700 dark:text-error border-error/30",
        dotClass: "bg-error",
    },
];

export const COLUMN_COLOR_OPTIONS: ReadonlyArray<{
    value: KanbanColumnColor;
    zh: string;
    en: string;
    dotClass: string;
    accentBorderClass: string;
}> = [
    {
        value: "neutral",
        zh: "中性灰",
        en: "Neutral",
        dotClass: "bg-base-content/45",
        accentBorderClass: "border-t-base-content/30",
    },
    {
        value: "info",
        zh: "信息蓝",
        en: "Info",
        dotClass: "bg-info",
        accentBorderClass: "border-t-info",
    },
    {
        value: "primary",
        zh: "强调色",
        en: "Primary",
        dotClass: "bg-primary",
        accentBorderClass: "border-t-primary",
    },
    {
        value: "warning",
        zh: "警示黄",
        en: "Warning",
        dotClass: "bg-warning",
        accentBorderClass: "border-t-warning",
    },
    {
        value: "success",
        zh: "完成绿",
        en: "Success",
        dotClass: "bg-success",
        accentBorderClass: "border-t-success",
    },
    {
        value: "error",
        zh: "阻断红",
        en: "Error",
        dotClass: "bg-error",
        accentBorderClass: "border-t-error",
    },
];

export const BOARD_TEMPLATES: ReadonlyArray<{
    id: string;
    zh: string;
    en: string;
    columns: Array<{ titleZh: string; titleEn: string; color: KanbanColumnColor; wipLimit?: number }>;
}> = [
    {
        id: "standard",
        zh: "标准 4 列",
        en: "Standard (4)",
        columns: [
            { titleZh: "待办", titleEn: "To Do", color: "neutral" },
            { titleZh: "进行中", titleEn: "In Progress", color: "info" },
            { titleZh: "待审核", titleEn: "Review", color: "warning" },
            { titleZh: "已完成", titleEn: "Done", color: "success" },
        ],
    },
    {
        id: "minimal",
        zh: "极简 3 列",
        en: "Minimal (3)",
        columns: [
            { titleZh: "待办", titleEn: "To Do", color: "neutral" },
            { titleZh: "进行中", titleEn: "Doing", color: "info" },
            { titleZh: "已完成", titleEn: "Done", color: "success" },
        ],
    },
    {
        id: "agile",
        zh: "研发迭代 5 列",
        en: "Agile Dev (5)",
        columns: [
            { titleZh: "需求池", titleEn: "Backlog", color: "neutral" },
            { titleZh: "待开发", titleEn: "Ready", color: "primary" },
            { titleZh: "开发中", titleEn: "In Dev", color: "info", wipLimit: 3 },
            { titleZh: "测试验收", titleEn: "QA / Review", color: "warning" },
            { titleZh: "已发布", titleEn: "Shipped", color: "success" },
        ],
    },
];

export function getPriorityMeta(priority: KanbanPriority) {
    return PRIORITY_OPTIONS.find((p) => p.value === priority) ?? PRIORITY_OPTIONS[1];
}

export function getColumnColorMeta(color: KanbanColumnColor) {
    return COLUMN_COLOR_OPTIONS.find((c) => c.value === color) ?? COLUMN_COLOR_OPTIONS[0];
}

export function getLocalTodayIso(): string {
    const d = new Date();
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, "0");
    const day = String(d.getDate()).padStart(2, "0");
    return `${y}-${m}-${day}`;
}

export function getDueStatus(dueDate: string | undefined, todayIso: string = getLocalTodayIso()): DueStatus {
    if (!dueDate) return "none";
    if (dueDate < todayIso) return "overdue";
    if (dueDate === todayIso) return "today";
    return "upcoming";
}

export function getChecklistProgress(checklist: KanbanChecklistItemView[]): {
    done: number;
    total: number;
    percent: number;
} {
    const total = checklist.length;
    if (total === 0) return { done: 0, total: 0, percent: 0 };
    const done = checklist.filter((i) => i.done).length;
    return { done, total, percent: Math.round((done / total) * 100) };
}

export function collectBoardTags(cards: KanbanCardView[]): string[] {
    const set = new Set<string>();
    for (const card of cards) {
        for (const tag of card.tags) {
            if (tag) set.add(tag);
        }
    }
    return [...set].sort((a, b) => a.localeCompare(b));
}

export function filterCards(cards: KanbanCardView[], filter: KanbanFilterState): KanbanCardView[] {
    const q = filter.query.trim().toLowerCase();
    return cards.filter((card) => {
        if (filter.priority !== "all" && card.priority !== filter.priority) return false;
        if (filter.tag && !card.tags.includes(filter.tag)) return false;
        if (!q) return true;
        if (card.title.toLowerCase().includes(q)) return true;
        if (card.description.toLowerCase().includes(q)) return true;
        if (card.assignee?.toLowerCase().includes(q)) return true;
        if (card.tags.some((t) => t.toLowerCase().includes(q))) return true;
        return false;
    });
}

export function getSortedColumnCards(cards: KanbanCardView[], columnId: string): KanbanCardView[] {
    return cards.filter((c) => c.columnId === columnId).sort((a, b) => a.order - b.order);
}
