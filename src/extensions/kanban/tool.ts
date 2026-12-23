/**
 * kanban Agent 工具：让 Agent 可直接读取与操作用户的持久化可视化看板
 * （区分于会话内步骤追踪工具 tasklist：kanban 对应侧边栏可视化看板）。
 */
import { Type } from "typebox";
import type { ToolRegistration } from "@earendil-works/pi-durable";
import { broadcastKanbanChanged } from "./events.js";
import { getDefaultKanbanStore, type KanbanStore } from "./store.js";
import {
    KANBAN_COLUMN_COLORS,
    KANBAN_PRIORITIES,
    type KanbanBoard,
    type KanbanCard,
    type KanbanColumn,
} from "./types.js";

const DEFAULT_SNAPSHOT_CARD_LIMIT = 100;

const KanbanToolParams = Type.Object({
    action: Type.String({
        enum: [
            "list_boards",
            "get_board",
            "get_card",
            "create_board",
            "create_column",
            "create_card",
            "update_card",
            "move_card",
            "toggle_checklist_item",
            "delete_card",
        ],
        description: "操作类型。",
    }),
    boardId: Type.Optional(Type.String({ description: "目标看板 ID；省略时默认使用第一个看板。" })),
    name: Type.Optional(Type.String({ description: "create_board 必填：看板名称。" })),
    description: Type.Optional(Type.String({ description: "看板或卡片描述。" })),
    columnId: Type.Optional(Type.String({ description: "目标列 ID（可用于 get_board 过滤、create_card 或 update_card 移列）。" })),
    columnTitle: Type.Optional(Type.String({ description: "目标列标题（如“待办”“进行中”），用于 create_column、get_board 过滤或按标题匹配列。" })),
    color: Type.Optional(
        Type.String({
            enum: [...KANBAN_COLUMN_COLORS],
            description: "create_column 可选：列语义色。",
        }),
    ),
    wipLimit: Type.Optional(Type.Number({ description: "create_column 可选：列 WIP 上限（正整数）。" })),
    cardId: Type.Optional(Type.String({ description: "get_card / update_card / move_card / toggle_checklist_item / delete_card 必填：卡片 ID。" })),
    title: Type.Optional(Type.String({ description: "卡片标题（create_card 必填）。" })),
    priority: Type.Optional(
        Type.String({
            enum: [...KANBAN_PRIORITIES],
            description: "卡片优先级：low / medium / high / urgent。",
        }),
    ),
    tags: Type.Optional(Type.Array(Type.String(), { description: "卡片标签数组。" })),
    assignee: Type.Optional(
        Type.Union([Type.String(), Type.Null()], {
            description: "负责人或代理标识；传空字符串 \"\" 或 null 可清空。",
        }),
    ),
    dueDate: Type.Optional(
        Type.Union([Type.String(), Type.Null()], {
            description: "截止日期（YYYY-MM-DD）；传空字符串 \"\" 或 null 可清空。",
        }),
    ),
    checklist: Type.Optional(
        Type.Array(Type.String(), {
            description: "子清单文本列表（create_card / update_card 时按未完成项写入）。",
        }),
    ),
    query: Type.Optional(Type.String({ description: "get_board 可选：按标题/描述/标签/负责人过滤卡片的关键词。" })),
    limit: Type.Optional(Type.Number({ description: "get_board 可选：最多展示卡片数，默认 100。" })),
    targetColumnId: Type.Optional(Type.String({ description: "move_card 目标列 ID。" })),
    targetColumnTitle: Type.Optional(Type.String({ description: "move_card 目标列标题（如“已完成”）。" })),
    targetIndex: Type.Optional(Type.Number({ description: "move_card 在目标列中的插入索引（0 开头）。" })),
    itemId: Type.Optional(Type.String({ description: "toggle_checklist_item 子清单项 ID（可通过 get_card 查看）。" })),
    checklistIndex: Type.Optional(Type.Number({ description: "toggle_checklist_item 按 0 基下标指定子清单项。" })),
});

function nonEmptyString(raw: unknown): string | undefined {
    if (typeof raw !== "string") return undefined;
    const trimmed = raw.trim();
    return trimmed ? trimmed : undefined;
}

function hasProvidedArg(raw: unknown): boolean {
    if (raw === undefined || raw === null) return false;
    if (typeof raw === "string") return raw.trim().length > 0;
    return true;
}

function resolveBoard(store: KanbanStore, boardId?: unknown): { epoch: string; rev: number; board: KanbanBoard } {
    if (boardId !== undefined && boardId !== null && typeof boardId !== "string") {
        throw new Error("boardId 必须是字符串");
    }
    const id = nonEmptyString(boardId);
    if (id) {
        return store.getBoard(id);
    }
    const first = store.getFirstBoard();
    if (!first.board) {
        throw new Error("当前没有任何看板，请先使用 create_board 创建一个看板");
    }
    return { epoch: first.epoch, rev: first.rev, board: first.board };
}

function resolveColumn(board: KanbanBoard, columnId?: unknown, columnTitle?: unknown): KanbanColumn {
    if (columnId !== undefined && columnId !== null && typeof columnId !== "string") {
        throw new Error("columnId 必须是字符串");
    }
    if (columnTitle !== undefined && columnTitle !== null && typeof columnTitle !== "string") {
        throw new Error("columnTitle 必须是字符串");
    }
    const id = nonEmptyString(columnId);
    if (id) {
        const byId = board.columns.find((c) => c.id === id);
        if (!byId) throw new Error(`未找到列 ID：${id}`);
        return byId;
    }
    const title = nonEmptyString(columnTitle);
    if (title) {
        const target = title.toLowerCase();
        const byTitle = board.columns.find((c) => c.title.trim().toLowerCase() === target);
        if (!byTitle) {
            const avail = board.columns.map((c) => `${c.title}(${c.id})`).join("、");
            throw new Error(`未找到列「${title}」，可用列：${avail}`);
        }
        return byTitle;
    }
    throw new Error("请提供 columnId 或 columnTitle");
}

function requireCardId(raw: unknown, action: string): string {
    if (typeof raw !== "string" || !raw.trim()) {
        throw new Error(`${action} 必须提供有效的 cardId`);
    }
    return raw.trim();
}

function parseChecklistArg(raw: unknown): Array<{ text: string; done: boolean }> | undefined {
    if (raw === undefined) return undefined;
    if (!Array.isArray(raw)) {
        throw new Error("checklist 必须是字符串数组");
    }
    return raw.map((item) => {
        if (typeof item !== "string") {
            throw new Error("checklist 的每一项必须是字符串");
        }
        return { text: item, done: false };
    });
}

function formatBoardSnapshot(
    board: KanbanBoard,
    opts: { column?: KanbanColumn; query?: string; limit?: number } = {},
): string {
    const q = opts.query?.trim().toLowerCase() ?? "";
    const limit =
        typeof opts.limit === "number" && Number.isInteger(opts.limit) && opts.limit > 0
            ? opts.limit
            : DEFAULT_SNAPSHOT_CARD_LIMIT;

    const lines: string[] = [
        `看板：${board.name} (ID: ${board.id})`,
        ...(board.description ? [`描述：${board.description}`] : []),
        ...(q ? [`搜索词：${opts.query}`] : []),
        "",
    ];

    const sortedCols = opts.column
        ? [opts.column]
        : [...board.columns].sort((a, b) => a.order - b.order);

    let shown = 0;
    let omitted = 0;

    for (const col of sortedCols) {
        const allCards = board.cards
            .filter((c) => c.columnId === col.id)
            .sort((a, b) => a.order - b.order);
        const cards = q
            ? allCards.filter(
                  (c) =>
                      c.title.toLowerCase().includes(q) ||
                      c.description.toLowerCase().includes(q) ||
                      c.assignee?.toLowerCase().includes(q) ||
                      c.tags.some((t) => t.toLowerCase().includes(q)),
              )
            : allCards;

        const wip = col.wipLimit ? ` / WIP ${col.wipLimit}` : "";
        lines.push(`## ${col.title} (${cards.length}${wip}) [${col.id}]`);
        if (cards.length === 0) {
            lines.push("  (空)");
            continue;
        }
        for (const card of cards) {
            if (shown >= limit) {
                omitted += 1;
                continue;
            }
            shown += 1;
            const tags = card.tags.length > 0 ? ` [${card.tags.join(", ")}]` : "";
            const due = card.dueDate ? ` 截止:${card.dueDate}` : "";
            const assignee = card.assignee ? ` @${card.assignee}` : "";
            const chk =
                card.checklist.length > 0
                    ? ` 清单:${card.checklist.filter((i) => i.done).length}/${card.checklist.length}`
                    : "";
            lines.push(`  - [${card.priority}] ${card.title}${tags}${assignee}${due}${chk} (id: ${card.id})`);
        }
    }

    if (omitted > 0) {
        lines.push("");
        lines.push(`（其余 ${omitted} 张卡片已省略，可传入 columnTitle / query / limit 缩小范围，或使用 get_card 查看单卡详情）`);
    }
    return lines.join("\n");
}

function formatCardDetail(board: KanbanBoard, card: KanbanCard): string {
    const col = board.columns.find((c) => c.id === card.columnId);
    const lines: string[] = [
        `卡片：${card.title} (ID: ${card.id})`,
        `所属看板：${board.name} (${board.id})`,
        `所属列：${col ? `${col.title} (${col.id})` : card.columnId}`,
        `优先级：${card.priority}`,
        ...(card.tags.length > 0 ? [`标签：${card.tags.join(", ")}`] : []),
        ...(card.assignee ? [`负责人：${card.assignee}`] : []),
        ...(card.dueDate ? [`截止日期：${card.dueDate}`] : []),
        `描述：${card.description || "(无)"}`,
    ];
    if (card.checklist.length === 0) {
        lines.push("子清单：(无)");
    } else {
        const doneCount = card.checklist.filter((i) => i.done).length;
        lines.push(`子清单 (${doneCount}/${card.checklist.length})：`);
        card.checklist.forEach((item, idx) => {
            lines.push(`  [${idx}] [${item.done ? "x" : " "}] ${item.text} (itemId: ${item.id})`);
        });
    }
    return lines.join("\n");
}

function ok(text: string, details?: Record<string, any>) {
    return {
        output: [{ type: "text" as const, text }],
        isError: false,
        details,
    };
}

function failResult(message: string) {
    return {
        output: [{ type: "text" as const, text: `看板操作失败：${message}` }],
        isError: true,
        details: undefined,
    };
}

export function createKanbanTool(getStore: () => KanbanStore = getDefaultKanbanStore): ToolRegistration {
    return {
        name: "kanban",
        description:
            "读写用户的持久化可视化任务看板（侧边栏「看板」页面）。适用于管理用户的项目任务、迭代待办、工作流列与卡片（不要与会话内自我步骤追踪工具 tasklist 混淆）。支持列出/查看/新建看板、查看单卡完整描述与子清单（get_card）、添加列，以及创建/编辑/移动/删除卡片和切换子清单。",
        parameters: KanbanToolParams,
        // 1.11.0 subject 声明：codemode 嵌套调用 details.calls 显示作用对象（动作 + 卡片/看板 ID）
        subject: (args: { action: string; cardId?: string; boardId?: string }) => ({
            action: args.action,
            ...(args.cardId !== undefined ? { cardId: args.cardId } : {}),
            ...(args.boardId !== undefined ? { boardId: args.boardId } : {}),
        }),
        async execute(args: any) {
            try {
                const store = getStore();
                const action = String(args?.action ?? "");

                switch (action) {
                    case "list_boards": {
                        const { boards, rev, epoch } = store.listBoards();
                        if (boards.length === 0) {
                            return ok("当前暂无看板。", { epoch, rev, boardCount: 0 });
                        }
                        const text = boards
                            .map(
                                (b) =>
                                    `- ${b.name} (ID: ${b.id})：${b.columnCount} 列，${b.cardCount} 张卡片${b.description ? ` — ${b.description}` : ""}`,
                            )
                            .join("\n");
                        return ok(text, { epoch, rev, boardCount: boards.length });
                    }

                    case "get_board": {
                        const { board, rev, epoch } = resolveBoard(store, args.boardId);
                        const filterCol =
                            hasProvidedArg(args.columnId) || hasProvidedArg(args.columnTitle)
                                ? resolveColumn(board, args.columnId, args.columnTitle)
                                : undefined;
                        const query = nonEmptyString(args.query);
                        const snapshot = formatBoardSnapshot(board, {
                            column: filterCol,
                            query,
                            limit: args.limit,
                        });
                        // details 仅保留轻量摘要，避免巨型整板对象写入会话持久化 transcript
                        return ok(snapshot, {
                            boardId: board.id,
                            epoch,
                            rev,
                            columnCount: board.columns.length,
                            cardCount: board.cards.length,
                        });
                    }

                    case "get_card": {
                        const { board, rev, epoch } = resolveBoard(store, args.boardId);
                        const cardId = requireCardId(args.cardId, "get_card");
                        const card = board.cards.find((c) => c.id === cardId);
                        if (!card) throw new Error(`卡片不存在：${cardId}`);
                        return ok(formatCardDetail(board, card), {
                            boardId: board.id,
                            cardId: card.id,
                            epoch,
                            rev,
                        });
                    }

                    case "create_board": {
                        const res = store.createBoard({
                            name: args.name,
                            description: args.description,
                        });
                        broadcastKanbanChanged({
                            boardId: res.board.id,
                            rev: res.rev,
                            epoch: res.epoch,
                            action: "board_created",
                        });
                        return ok(
                            `已创建看板「${res.board.name}」(ID: ${res.board.id})，包含 ${res.board.columns.length} 列。`,
                            { boardId: res.board.id, epoch: res.epoch, rev: res.rev },
                        );
                    }

                    case "create_column": {
                        const { board } = resolveBoard(store, args.boardId);
                        const title = args.columnTitle ?? args.title;
                        const res = store.createColumn(board.id, {
                            title,
                            color: args.color,
                            wipLimit: args.wipLimit,
                        });
                        broadcastKanbanChanged({
                            boardId: board.id,
                            rev: res.rev,
                            epoch: res.epoch,
                            action: "column_created",
                        });
                        return ok(
                            `已在看板「${board.name}」新增列「${res.column.title}」(ID: ${res.column.id})。`,
                            { boardId: board.id, column: res.column, epoch: res.epoch, rev: res.rev },
                        );
                    }

                    case "create_card": {
                        const { board } = resolveBoard(store, args.boardId);
                        const col = resolveColumn(board, args.columnId, args.columnTitle);
                        const checklist = parseChecklistArg(args.checklist);
                        const res = store.createCard(board.id, {
                            columnId: col.id,
                            title: args.title,
                            description: args.description,
                            priority: args.priority,
                            tags: args.tags,
                            assignee: args.assignee,
                            dueDate: args.dueDate,
                            checklist,
                        });
                        broadcastKanbanChanged({
                            boardId: board.id,
                            rev: res.rev,
                            epoch: res.epoch,
                            action: "card_created",
                        });
                        return ok(
                            `已在「${board.name} / ${col.title}」创建卡片「${res.card.title}」(ID: ${res.card.id})。`,
                            { boardId: board.id, card: res.card, epoch: res.epoch, rev: res.rev },
                        );
                    }

                    case "update_card": {
                        const { board } = resolveBoard(store, args.boardId);
                        const cardId = requireCardId(args.cardId, "update_card");
                        const targetColumnId =
                            hasProvidedArg(args.columnId) || hasProvidedArg(args.columnTitle)
                                ? resolveColumn(board, args.columnId, args.columnTitle).id
                                : undefined;
                        const checklist = parseChecklistArg(args.checklist);
                        const res = store.updateCard(board.id, cardId, {
                            columnId: targetColumnId,
                            title: args.title,
                            description: args.description,
                            priority: args.priority,
                            tags: args.tags,
                            assignee: args.assignee,
                            dueDate: args.dueDate,
                            checklist,
                        });
                        if (res.changed) {
                            broadcastKanbanChanged({
                                boardId: board.id,
                                rev: res.rev,
                                epoch: res.epoch,
                                action: "card_updated",
                            });
                        }
                        return ok(`已更新卡片「${res.card.title}」(ID: ${res.card.id})。`, {
                            boardId: board.id,
                            card: res.card,
                            epoch: res.epoch,
                            rev: res.rev,
                        });
                    }

                    case "move_card": {
                        const { board } = resolveBoard(store, args.boardId);
                        const cardId = requireCardId(args.cardId, "move_card");
                        const targetCol = resolveColumn(
                            board,
                            args.targetColumnId ?? args.columnId,
                            args.targetColumnTitle ?? args.columnTitle,
                        );
                        const res = store.moveCard(board.id, cardId, {
                            targetColumnId: targetCol.id,
                            targetIndex: args.targetIndex,
                        });
                        broadcastKanbanChanged({
                            boardId: board.id,
                            rev: res.rev,
                            epoch: res.epoch,
                            action: "card_moved",
                        });
                        return ok(
                            `已将卡片「${res.card.title}」移动到列「${targetCol.title}」（位置 #${res.card.order + 1}）。`,
                            { boardId: board.id, card: res.card, epoch: res.epoch, rev: res.rev },
                        );
                    }

                    case "toggle_checklist_item": {
                        const { board } = resolveBoard(store, args.boardId);
                        const cardId = requireCardId(args.cardId, "toggle_checklist_item");
                        const card = board.cards.find((c) => c.id === cardId);
                        if (!card) throw new Error(`卡片不存在：${cardId}`);
                        let targetItemId = nonEmptyString(args.itemId) ?? "";
                        if (!targetItemId && typeof args.checklistIndex === "number") {
                            if (!Number.isInteger(args.checklistIndex) || args.checklistIndex < 0) {
                                throw new Error(`子清单下标无效：${args.checklistIndex}`);
                            }
                            const item = card.checklist[args.checklistIndex];
                            if (!item) throw new Error(`子清单下标越界：${args.checklistIndex}`);
                            targetItemId = item.id;
                        }
                        if (!targetItemId) throw new Error("请提供 itemId 或 checklistIndex");
                        const res = store.toggleChecklistItem(board.id, card.id, targetItemId);
                        broadcastKanbanChanged({
                            boardId: board.id,
                            rev: res.rev,
                            epoch: res.epoch,
                            action: "card_checklist_toggled",
                        });
                        const toggled = res.card.checklist.find((i) => i.id === targetItemId);
                        return ok(
                            `已切换子清单项「${toggled?.text ?? targetItemId}」状态为：${toggled?.done ? "已完成" : "未完成"}。`,
                            { boardId: board.id, card: res.card, epoch: res.epoch, rev: res.rev },
                        );
                    }

                    case "delete_card": {
                        const { board } = resolveBoard(store, args.boardId);
                        const cardId = requireCardId(args.cardId, "delete_card");
                        const res = store.deleteCard(board.id, cardId);
                        broadcastKanbanChanged({
                            boardId: board.id,
                            rev: res.rev,
                            epoch: res.epoch,
                            action: "card_deleted",
                        });
                        return ok(`已删除卡片 ${res.deleted}。`, {
                            boardId: board.id,
                            deleted: res.deleted,
                            epoch: res.epoch,
                            rev: res.rev,
                        });
                    }

                    default:
                        return failResult(`未知操作：${action}`);
                }
            } catch (err) {
                return failResult(err instanceof Error ? err.message : String(err));
            }
        },
    };
}
