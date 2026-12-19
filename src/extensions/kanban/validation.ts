/**
 * 看板扩展输入校验与归一化（HTTP 路由与 Agent 工具共用）。
 */
import { randomUUID } from "node:crypto";
import {
    KANBAN_COLUMN_COLORS,
    KANBAN_PRIORITIES,
    type ChecklistItemInput,
    type KanbanChecklistItem,
    type KanbanColumnColor,
    type KanbanPriority,
} from "./types.js";

export class KanbanValidationError extends Error {
    constructor(message: string) {
        super(message);
        this.name = "KanbanValidationError";
    }
}

export class KanbanNotFoundError extends Error {
    constructor(message: string) {
        super(message);
        this.name = "KanbanNotFoundError";
    }
}

export const LIMITS = {
    maxBoards: 50,
    maxColumnsPerBoard: 20,
    maxCardsPerBoard: 1000,
    maxBoardNameLen: 80,
    maxBoardDescLen: 500,
    maxColumnTitleLen: 60,
    maxWipLimit: 999,
    maxCardTitleLen: 160,
    maxCardDescLen: 10_000,
    maxTagsPerCard: 20,
    maxTagLen: 32,
    maxAssigneeLen: 80,
    maxChecklistItems: 50,
    maxChecklistTextLen: 200,
} as const;

const PRIORITY_SET = new Set<string>(KANBAN_PRIORITIES);
const COLOR_SET = new Set<string>(KANBAN_COLUMN_COLORS);
const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const SAFE_CHECKLIST_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

export function normalizeRequiredText(value: unknown, fieldLabel: string, maxLen: number): string {
    if (typeof value !== "string") {
        throw new KanbanValidationError(`${fieldLabel}必须是字符串`);
    }
    const trimmed = value.trim();
    if (!trimmed) {
        throw new KanbanValidationError(`${fieldLabel}不能为空`);
    }
    if (trimmed.length > maxLen) {
        throw new KanbanValidationError(`${fieldLabel}不能超过 ${maxLen} 个字符`);
    }
    return trimmed;
}

export function normalizeOptionalText(value: unknown, fieldLabel: string, maxLen: number): string {
    if (value === undefined || value === null) return "";
    if (typeof value !== "string") {
        throw new KanbanValidationError(`${fieldLabel}必须是字符串`);
    }
    const trimmed = value.trim();
    if (trimmed.length > maxLen) {
        throw new KanbanValidationError(`${fieldLabel}不能超过 ${maxLen} 个字符`);
    }
    return trimmed;
}

export function normalizeOptionalNullableText(
    value: unknown,
    fieldLabel: string,
    maxLen: number,
): string | undefined {
    if (value === undefined || value === null) return undefined;
    if (typeof value !== "string") {
        throw new KanbanValidationError(`${fieldLabel}必须是字符串`);
    }
    const trimmed = value.trim();
    if (!trimmed) return undefined;
    if (trimmed.length > maxLen) {
        throw new KanbanValidationError(`${fieldLabel}不能超过 ${maxLen} 个字符`);
    }
    return trimmed;
}

export function normalizePriority(value: unknown, fallback: KanbanPriority = "medium"): KanbanPriority {
    if (value === undefined || value === null || value === "") return fallback;
    if (typeof value !== "string" || !PRIORITY_SET.has(value)) {
        throw new KanbanValidationError(`无效优先级，可选值：${KANBAN_PRIORITIES.join(", ")}`);
    }
    return value as KanbanPriority;
}

export function normalizeColumnColor(
    value: unknown,
    fallback: KanbanColumnColor = "neutral",
): KanbanColumnColor {
    if (value === undefined || value === null || value === "") return fallback;
    if (typeof value !== "string" || !COLOR_SET.has(value)) {
        throw new KanbanValidationError(`无效列颜色，可选值：${KANBAN_COLUMN_COLORS.join(", ")}`);
    }
    return value as KanbanColumnColor;
}

export function normalizeWipLimit(value: unknown): number | undefined {
    if (value === undefined || value === null || value === "") return undefined;
    if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > LIMITS.maxWipLimit) {
        throw new KanbanValidationError(`WIP 上限必须是 1 到 ${LIMITS.maxWipLimit} 之间的整数`);
    }
    return value;
}

export function normalizeDueDate(value: unknown): string | undefined {
    if (value === undefined || value === null || value === "") return undefined;
    if (typeof value !== "string") {
        throw new KanbanValidationError("截止日期格式应为 YYYY-MM-DD");
    }
    const trimmed = value.trim();
    if (!trimmed) return undefined;
    const match = ISO_DATE_RE.exec(trimmed);
    if (!match) {
        throw new KanbanValidationError("截止日期格式应为 YYYY-MM-DD");
    }
    const year = Number(match[1]);
    const month = Number(match[2]);
    const day = Number(match[3]);
    // 校验真实公历日期（防止 2026-02-30 等非法日期被 Date 自动进位）
    const dt = new Date(Date.UTC(year, month - 1, day));
    if (
        dt.getUTCFullYear() !== year ||
        dt.getUTCMonth() !== month - 1 ||
        dt.getUTCDate() !== day
    ) {
        throw new KanbanValidationError(`无效的截止日期：${trimmed}`);
    }
    return trimmed;
}

export function normalizeTags(value: unknown): string[] {
    if (value === undefined || value === null) return [];
    if (!Array.isArray(value)) {
        throw new KanbanValidationError("标签必须是字符串数组");
    }
    const seen = new Set<string>();
    const result: string[] = [];
    for (const raw of value) {
        if (typeof raw !== "string") {
            throw new KanbanValidationError("标签项必须是字符串");
        }
        const tag = raw.trim();
        if (!tag) continue;
        if (tag.length > LIMITS.maxTagLen) {
            throw new KanbanValidationError(`单个标签不能超过 ${LIMITS.maxTagLen} 个字符`);
        }
        if (seen.has(tag)) continue;
        seen.add(tag);
        result.push(tag);
        if (result.length > LIMITS.maxTagsPerCard) {
            throw new KanbanValidationError(`单张卡片最多支持 ${LIMITS.maxTagsPerCard} 个标签`);
        }
    }
    return result;
}

export function normalizeChecklist(value: unknown): KanbanChecklistItem[] {
    if (value === undefined || value === null) return [];
    if (!Array.isArray(value)) {
        throw new KanbanValidationError("子清单必须是数组");
    }
    if (value.length > LIMITS.maxChecklistItems) {
        throw new KanbanValidationError(`单张卡片最多支持 ${LIMITS.maxChecklistItems} 条子清单`);
    }
    const seenIds = new Set<string>();
    const items: KanbanChecklistItem[] = [];
    for (const raw of value as ChecklistItemInput[]) {
        if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
            throw new KanbanValidationError("子清单项格式无效");
        }
        const text = normalizeRequiredText(raw.text, "子清单项内容", LIMITS.maxChecklistTextLen);
        if (raw.done !== undefined && typeof raw.done !== "boolean") {
            throw new KanbanValidationError("子清单项 done 必须是布尔值");
        }
        let id: string;
        if (raw.id !== undefined && raw.id !== null && raw.id !== "") {
            if (typeof raw.id !== "string" || !SAFE_CHECKLIST_ID_RE.test(raw.id.trim())) {
                throw new KanbanValidationError("子清单项 id 仅支持 1~64 位字母、数字、下划线或连字符");
            }
            id = raw.id.trim();
        } else {
            id = `chk_${randomUUID().slice(0, 8)}`;
        }
        while (seenIds.has(id)) {
            id = `chk_${randomUUID().slice(0, 8)}`;
        }
        seenIds.add(id);
        items.push({
            id,
            text,
            done: raw.done ?? false,
        });
    }
    return items;
}
