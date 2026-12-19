/**
 * 看板文件持久化仓库：
 * - 默认存储于 <DATA_DIR>/extension-data/kanban/boards.json（原子写盘：同目录唯一临时文件 + rename，含 Windows 句柄重试）
 * - 每次写操作基于深拷贝 draft 执行并先落盘再切换内存缓存，保证校验失败或 I/O 失败零脏写
 * - 内存缓存跟踪磁盘 stat 指纹（mtimeMs/size/ino），外部直接编辑或替换文件时自动重新加载
 * - 仅在 JSON 语法损坏或核心 Schema 破坏时备份 .corrupt.<ts>.<rand> 并重建；备份失败 fail-closed 拒覆写；系统级读取 I/O 异常原样抛出
 */
import { randomUUID } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionLogger } from "@seedagent/sdk";
import { renameWithWindowsRetry, writeFileAtomicSync } from "../../shared/atomic-write.js";
import {
    KANBAN_COLUMN_COLORS,
    KANBAN_EXTENSION_ID,
    KANBAN_PRIORITIES,
    type CreateBoardInput,
    type CreateCardInput,
    type CreateColumnInput,
    type KanbanBoard,
    type KanbanBoardSummary,
    type KanbanCard,
    type KanbanColumn,
    type KanbanColumnColor,
    type KanbanPriority,
    type KanbanStoreFile,
    type MoveCardInput,
    type UpdateBoardInput,
    type UpdateCardInput,
    type UpdateColumnInput,
} from "./types.js";
import {
    KanbanNotFoundError,
    KanbanValidationError,
    LIMITS,
    normalizeChecklist,
    normalizeColumnColor,
    normalizeDueDate,
    normalizeOptionalNullableText,
    normalizeOptionalText,
    normalizePriority,
    normalizeRequiredText,
    normalizeTags,
    normalizeWipLimit,
} from "./validation.js";

export { KanbanNotFoundError, KanbanValidationError };

const DEFAULT_COLUMNS: ReadonlyArray<{ title: string; color: KanbanColumnColor }> = [
    { title: "待办", color: "neutral" },
    { title: "进行中", color: "info" },
    { title: "待审核", color: "warning" },
    { title: "已完成", color: "success" },
];

const PRIORITY_SET = new Set<string>(KANBAN_PRIORITIES);
const COLOR_SET = new Set<string>(KANBAN_COLUMN_COLORS);
const SAFE_CHECKLIST_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const KANBAN_WIN_RETRY = { maxAttempts: 4, baseDelayMs: 15 } as const;

interface FileFingerprint {
    mtimeMs: number;
    size: number;
    ino: number;
}

function nowIso(): string {
    return new Date().toISOString();
}

function makeId(prefix: string): string {
    return `${prefix}_${randomUUID().replace(/-/g, "").slice(0, 10)}`;
}

function makeEpoch(): string {
    return `ep_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
}

function clone<T>(value: T): T {
    return structuredClone(value);
}

function getFileFingerprint(filePath: string): FileFingerprint | null {
    try {
        const st = statSync(filePath);
        return { mtimeMs: st.mtimeMs, size: st.size, ino: st.ino };
    } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
            return null;
        }
        throw err;
    }
}

function fingerprintsEqual(a: FileFingerprint | null, b: FileFingerprint | null): boolean {
    if (!a || !b) return false;
    return a.mtimeMs === b.mtimeMs && a.size === b.size && a.ino === b.ino;
}

function summarizeBoard(board: KanbanBoard): KanbanBoardSummary {
    return {
        id: board.id,
        name: board.name,
        description: board.description,
        columnCount: board.columns.length,
        cardCount: board.cards.length,
        createdAt: board.createdAt,
        updatedAt: board.updatedAt,
    };
}

function buildDefaultBoard(): KanbanBoard {
    const ts = nowIso();
    return {
        id: makeId("brd"),
        name: "默认看板",
        description: "管理日常任务、开发计划与协作事项",
        columns: DEFAULT_COLUMNS.map((col, idx) => ({
            id: makeId("col"),
            title: col.title,
            color: col.color,
            order: idx,
        })),
        cards: [],
        createdAt: ts,
        updatedAt: ts,
    };
}

/** 归一化某列内所有卡片的 order 为连续 0..N-1 */
function reindexColumnCards(board: KanbanBoard, columnId: string): void {
    const inCol = board.cards
        .filter((c) => c.columnId === columnId)
        .sort((a, b) => a.order - b.order);
    inCol.forEach((card, idx) => {
        card.order = idx;
    });
}

function reindexColumns(board: KanbanBoard): void {
    board.columns.sort((a, b) => a.order - b.order);
    board.columns.forEach((col, idx) => {
        col.order = idx;
    });
}

function atomicWriteJson(filePath: string, data: KanbanStoreFile): FileFingerprint | null {
    writeFileAtomicSync(filePath, JSON.stringify(data, null, 2), { windowsRetry: KANBAN_WIN_RETRY });
    return getFileFingerprint(filePath);
}

function tryNormalizeDueDate(raw: unknown): string | undefined {
    try {
        return normalizeDueDate(raw);
    } catch {
        return undefined;
    }
}

/**
 * 校验并规范化磁盘读出的存储对象（兼容手工编辑时缺省的可选字段）：
 * - 强制 board/column/card ID 非空（去首尾空白）且唯一；发现重复 ID 判定损坏交由恢复流程
 * - 剔除指向不存在列的孤儿卡片，校验并归一化 wipLimit/dueDate/tags/checklist
 * - 全部列与卡片按 order 归一化为连续 0..N-1，确保加载后满足全部运行时不变量
 */
function parseAndNormalizeStoreFile(raw: unknown): KanbanStoreFile | null {
    if (!raw || typeof raw !== "object") return null;
    const obj = raw as Record<string, unknown>;
    if (obj.version !== 1) return null;
    if (typeof obj.rev !== "number" || !Number.isSafeInteger(obj.rev) || obj.rev < 0) return null;
    if (!Array.isArray(obj.boards)) return null;

    const epoch =
        typeof obj.epoch === "string" && obj.epoch.trim() ? obj.epoch.trim() : makeEpoch();

    const boards: KanbanBoard[] = [];
    const seenBoardIds = new Set<string>();
    const fallbackTs = nowIso();

    for (const rawBoard of obj.boards) {
        if (!rawBoard || typeof rawBoard !== "object") return null;
        const b = rawBoard as Record<string, unknown>;
        if (typeof b.id !== "string" || !b.id.trim()) return null;
        if (typeof b.name !== "string" || !b.name.trim()) return null;
        if (!Array.isArray(b.columns) || !Array.isArray(b.cards)) return null;

        const boardId = b.id.trim();
        if (seenBoardIds.has(boardId)) return null;
        seenBoardIds.add(boardId);

        const columns: KanbanColumn[] = [];
        const seenColIds = new Set<string>();
        for (let i = 0; i < b.columns.length; i++) {
            const rawCol = b.columns[i];
            if (!rawCol || typeof rawCol !== "object") return null;
            const c = rawCol as Record<string, unknown>;
            if (typeof c.id !== "string" || !c.id.trim()) return null;
            if (typeof c.title !== "string" || !c.title.trim()) return null;

            const colId = c.id.trim();
            if (seenColIds.has(colId)) return null;
            seenColIds.add(colId);

            const validWip =
                typeof c.wipLimit === "number" &&
                Number.isInteger(c.wipLimit) &&
                c.wipLimit >= 1 &&
                c.wipLimit <= LIMITS.maxWipLimit
                    ? c.wipLimit
                    : undefined;

            columns.push({
                id: colId,
                title: c.title.trim().slice(0, LIMITS.maxColumnTitleLen),
                color:
                    typeof c.color === "string" && COLOR_SET.has(c.color)
                        ? (c.color as KanbanColumnColor)
                        : "neutral",
                ...(validWip !== undefined ? { wipLimit: validWip } : {}),
                order: typeof c.order === "number" && Number.isFinite(c.order) ? c.order : i,
            });
        }

        const cards: KanbanCard[] = [];
        const seenCardIds = new Set<string>();
        for (let i = 0; i < b.cards.length; i++) {
            const rawCard = b.cards[i];
            if (!rawCard || typeof rawCard !== "object") return null;
            const card = rawCard as Record<string, unknown>;
            if (typeof card.id !== "string" || !card.id.trim()) return null;
            if (typeof card.columnId !== "string" || !card.columnId.trim()) return null;
            if (typeof card.title !== "string" || !card.title.trim()) return null;

            const cardId = card.id.trim();
            if (seenCardIds.has(cardId)) return null;
            seenCardIds.add(cardId);

            const columnId = card.columnId.trim();
            // 剔除引用不存在列的孤儿卡片，防止计数虚高与不可见残留
            if (!seenColIds.has(columnId)) continue;

            const seenTagSet = new Set<string>();
            const tags: string[] = [];
            if (Array.isArray(card.tags)) {
                for (const rawTag of card.tags) {
                    if (typeof rawTag !== "string") continue;
                    const trimmed = rawTag.trim().slice(0, LIMITS.maxTagLen);
                    if (!trimmed || seenTagSet.has(trimmed)) continue;
                    seenTagSet.add(trimmed);
                    tags.push(trimmed);
                    if (tags.length >= LIMITS.maxTagsPerCard) break;
                }
            }

            const seenChkIds = new Set<string>();
            const checklist: KanbanCard["checklist"] = [];
            if (Array.isArray(card.checklist)) {
                for (const item of card.checklist) {
                    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
                    const rec = item as Record<string, unknown>;
                    if (typeof rec.text !== "string" || !rec.text.trim()) continue;
                    let chkId =
                        typeof rec.id === "string" && SAFE_CHECKLIST_ID_RE.test(rec.id.trim())
                            ? rec.id.trim()
                            : `chk_${randomUUID().slice(0, 8)}`;
                    while (seenChkIds.has(chkId)) {
                        chkId = `chk_${randomUUID().slice(0, 8)}`;
                    }
                    seenChkIds.add(chkId);
                    checklist.push({
                        id: chkId,
                        text: rec.text.trim().slice(0, LIMITS.maxChecklistTextLen),
                        done: rec.done === true,
                    });
                    if (checklist.length >= LIMITS.maxChecklistItems) break;
                }
            }

            const dueDate = tryNormalizeDueDate(card.dueDate);
            const assignee =
                typeof card.assignee === "string" && card.assignee.trim()
                    ? card.assignee.trim().slice(0, LIMITS.maxAssigneeLen)
                    : undefined;

            cards.push({
                id: cardId,
                columnId,
                title: card.title.trim().slice(0, LIMITS.maxCardTitleLen),
                description:
                    typeof card.description === "string"
                        ? card.description.slice(0, LIMITS.maxCardDescLen)
                        : "",
                priority:
                    typeof card.priority === "string" && PRIORITY_SET.has(card.priority)
                        ? (card.priority as KanbanPriority)
                        : "medium",
                tags,
                ...(assignee ? { assignee } : {}),
                ...(dueDate ? { dueDate } : {}),
                checklist,
                order: typeof card.order === "number" && Number.isFinite(card.order) ? card.order : i,
                createdAt: typeof card.createdAt === "string" ? card.createdAt : fallbackTs,
                updatedAt: typeof card.updatedAt === "string" ? card.updatedAt : fallbackTs,
            });
        }

        const normalizedBoard: KanbanBoard = {
            id: boardId,
            name: b.name.trim().slice(0, LIMITS.maxBoardNameLen),
            description:
                typeof b.description === "string"
                    ? b.description.slice(0, LIMITS.maxBoardDescLen)
                    : "",
            columns,
            cards,
            createdAt: typeof b.createdAt === "string" ? b.createdAt : fallbackTs,
            updatedAt: typeof b.updatedAt === "string" ? b.updatedAt : fallbackTs,
        };

        // 归一化所有列与每列卡片 order 为连续 0..N-1
        reindexColumns(normalizedBoard);
        for (const col of normalizedBoard.columns) {
            reindexColumnCards(normalizedBoard, col.id);
        }
        boards.push(normalizedBoard);
    }

    return {
        version: 1,
        epoch,
        rev: obj.rev,
        boards,
    };
}

export interface KanbanStore {
    listBoards(): { epoch: string; rev: number; boards: KanbanBoardSummary[] };
    getBoard(boardId: string): { epoch: string; rev: number; board: KanbanBoard };
    getFirstBoard(): { epoch: string; rev: number; board: KanbanBoard | null };
    createBoard(input: CreateBoardInput): { epoch: string; rev: number; board: KanbanBoard };
    updateBoard(
        boardId: string,
        input: UpdateBoardInput,
    ): { epoch: string; rev: number; board: KanbanBoard; changed: boolean };
    deleteBoard(boardId: string): { epoch: string; rev: number; deleted: string };
    createColumn(
        boardId: string,
        input: CreateColumnInput,
    ): { epoch: string; rev: number; column: KanbanColumn; board: KanbanBoard };
    updateColumn(
        boardId: string,
        columnId: string,
        input: UpdateColumnInput,
    ): { epoch: string; rev: number; column: KanbanColumn; board: KanbanBoard; changed: boolean };
    reorderColumns(
        boardId: string,
        columnIds: string[],
    ): { epoch: string; rev: number; board: KanbanBoard };
    deleteColumn(
        boardId: string,
        columnId: string,
        options?: { moveCardsTo?: string },
    ): { epoch: string; rev: number; deleted: string; board: KanbanBoard };
    createCard(
        boardId: string,
        input: CreateCardInput,
    ): { epoch: string; rev: number; card: KanbanCard; board: KanbanBoard };
    updateCard(
        boardId: string,
        cardId: string,
        input: UpdateCardInput,
    ): { epoch: string; rev: number; card: KanbanCard; board: KanbanBoard; changed: boolean };
    moveCard(
        boardId: string,
        cardId: string,
        input: MoveCardInput,
    ): { epoch: string; rev: number; card: KanbanCard; board: KanbanBoard };
    toggleChecklistItem(
        boardId: string,
        cardId: string,
        itemId: string,
    ): { epoch: string; rev: number; card: KanbanCard; board: KanbanBoard };
    deleteCard(
        boardId: string,
        cardId: string,
    ): { epoch: string; rev: number; deleted: string; board: KanbanBoard };
}

export function createKanbanStore(filePath: string): KanbanStore {
    let cache: KanbanStoreFile | null = null;
    let cachedFp: FileFingerprint | null = null;

    function load(): KanbanStoreFile {
        const diskFp = getFileFingerprint(filePath);
        if (cache && diskFp && fingerprintsEqual(cachedFp, diskFp)) {
            return cache;
        }

        if (!diskFp) {
            const initial: KanbanStoreFile = {
                version: 1,
                epoch: makeEpoch(),
                rev: 1,
                boards: [buildDefaultBoard()],
            };
            cachedFp = atomicWriteJson(filePath, initial);
            cache = initial;
            return cache;
        }

        // 读取 I/O 与解析校验分离：权限/文件句柄等暂态 I/O 错误直接向上抛出，绝不覆盖用户数据
        let content: string;
        try {
            content = readFileSync(filePath, "utf-8");
        } catch (err) {
            if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
                const initial: KanbanStoreFile = {
                    version: 1,
                    epoch: makeEpoch(),
                    rev: 1,
                    boards: [buildDefaultBoard()],
                };
                cachedFp = atomicWriteJson(filePath, initial);
                cache = initial;
                return cache;
            }
            throw err;
        }

        let parsed: KanbanStoreFile | null = null;
        let parseErrMsg = "invalid kanban store schema";
        try {
            const raw = JSON.parse(content) as unknown;
            parsed = parseAndNormalizeStoreFile(raw);
        } catch (err) {
            parseErrMsg = err instanceof Error ? err.message : String(err);
        }

        if (parsed) {
            cache = parsed;
            cachedFp = diskFp;
            return cache;
        }

        // fail-closed：备份重命名失败时禁止直接覆写原文件，防止无备份销毁用户数据
        const backupPath = `${filePath}.corrupt.${Date.now()}.${randomUUID().slice(0, 6)}`;
        try {
            renameWithWindowsRetry(filePath, backupPath, KANBAN_WIN_RETRY);
        } catch (backupErr) {
            (configuredLog?.error ?? console.error)(
                `[kanban] Kanban store corrupted and backup rename failed; refusing to overwrite: ${JSON.stringify({
                    filePath,
                    backupPath,
                    parseErr: parseErrMsg,
                    backupErr: backupErr instanceof Error ? backupErr.message : String(backupErr),
                })}`,
                "kanban",
            );
            throw backupErr;
        }

        (configuredLog?.warn ?? console.warn)(
            `[kanban] Kanban store corrupted; backed up and reinitialized: ${JSON.stringify({
                filePath,
                backupPath,
                err: parseErrMsg,
            })}`,
            "kanban",
        );
        const recovered: KanbanStoreFile = {
            version: 1,
            epoch: makeEpoch(),
            rev: 1,
            boards: [buildDefaultBoard()],
        };
        cachedFp = atomicWriteJson(filePath, recovered);
        cache = recovered;
        return cache;
    }

    /**
     * 原子事务写：先在深拷贝 draft 上执行校验与修改，成功落盘后再提交到内存 cache，
     * 确保任意校验失败或写盘失败都不会污染内存状态。
     */
    function mutate<T>(fn: (draft: KanbanStoreFile) => T): { epoch: string; rev: number; result: T } {
        const draft = clone(load());
        const result = fn(draft);
        draft.rev += 1;
        cachedFp = atomicWriteJson(filePath, draft);
        cache = draft;
        return { epoch: draft.epoch, rev: draft.rev, result };
    }

    function findBoardOrThrow(state: KanbanStoreFile, boardId: string): KanbanBoard {
        const board = state.boards.find((b) => b.id === boardId);
        if (!board) {
            throw new KanbanNotFoundError(`看板不存在：${boardId}`);
        }
        return board;
    }

    function findColumnOrThrow(board: KanbanBoard, columnId: string): KanbanColumn {
        const col = board.columns.find((c) => c.id === columnId);
        if (!col) {
            throw new KanbanNotFoundError(`列不存在：${columnId}`);
        }
        return col;
    }

    function findCardOrThrow(board: KanbanBoard, cardId: string): KanbanCard {
        const card = board.cards.find((c) => c.id === cardId);
        if (!card) {
            throw new KanbanNotFoundError(`卡片不存在：${cardId}`);
        }
        return card;
    }

    return {
        listBoards() {
            const state = load();
            return {
                epoch: state.epoch,
                rev: state.rev,
                boards: state.boards.map(summarizeBoard),
            };
        },

        getBoard(boardId: string) {
            const state = load();
            const board = findBoardOrThrow(state, boardId);
            return { epoch: state.epoch, rev: state.rev, board: clone(board) };
        },

        getFirstBoard() {
            const state = load();
            return {
                epoch: state.epoch,
                rev: state.rev,
                board: state.boards[0] ? clone(state.boards[0]) : null,
            };
        },

        createBoard(input: CreateBoardInput) {
            const { epoch, rev, result: board } = mutate((state) => {
                if (state.boards.length >= LIMITS.maxBoards) {
                    throw new KanbanValidationError(`最多支持 ${LIMITS.maxBoards} 个看板`);
                }
                const name = normalizeRequiredText(input.name, "看板名称", LIMITS.maxBoardNameLen);
                const description = normalizeOptionalText(
                    input.description,
                    "看板描述",
                    LIMITS.maxBoardDescLen,
                );

                let columns: KanbanColumn[];
                if (input.columns !== undefined) {
                    if (!Array.isArray(input.columns)) {
                        throw new KanbanValidationError("列配置必须是数组");
                    }
                    if (input.columns.length > LIMITS.maxColumnsPerBoard) {
                        throw new KanbanValidationError(
                            `每个看板最多支持 ${LIMITS.maxColumnsPerBoard} 列`,
                        );
                    }
                    columns = input.columns.map((col, idx) => {
                        if (!col || typeof col !== "object" || Array.isArray(col)) {
                            throw new KanbanValidationError("列配置项必须是对象");
                        }
                        return {
                            id: makeId("col"),
                            title: normalizeRequiredText(
                                col.title,
                                "列标题",
                                LIMITS.maxColumnTitleLen,
                            ),
                            color: normalizeColumnColor(col.color),
                            wipLimit: normalizeWipLimit(col.wipLimit),
                            order: idx,
                        };
                    });
                } else {
                    columns = DEFAULT_COLUMNS.map((col, idx) => ({
                        id: makeId("col"),
                        title: col.title,
                        color: col.color,
                        order: idx,
                    }));
                }

                const ts = nowIso();
                const created: KanbanBoard = {
                    id: makeId("brd"),
                    name,
                    description,
                    columns,
                    cards: [],
                    createdAt: ts,
                    updatedAt: ts,
                };
                state.boards.push(created);
                return clone(created);
            });
            return { epoch, rev, board };
        },

        updateBoard(boardId: string, input: UpdateBoardInput) {
            if (input.name === undefined && input.description === undefined) {
                const state = load();
                const existing = findBoardOrThrow(state, boardId);
                return { epoch: state.epoch, rev: state.rev, board: clone(existing), changed: false };
            }
            const { epoch, rev, result: board } = mutate((state) => {
                const target = findBoardOrThrow(state, boardId);
                if (input.name !== undefined) {
                    target.name = normalizeRequiredText(
                        input.name,
                        "看板名称",
                        LIMITS.maxBoardNameLen,
                    );
                }
                if (input.description !== undefined) {
                    target.description = normalizeOptionalText(
                        input.description,
                        "看板描述",
                        LIMITS.maxBoardDescLen,
                    );
                }
                target.updatedAt = nowIso();
                return clone(target);
            });
            return { epoch, rev, board, changed: true };
        },

        deleteBoard(boardId: string) {
            const { epoch, rev } = mutate((state) => {
                const idx = state.boards.findIndex((b) => b.id === boardId);
                if (idx === -1) {
                    throw new KanbanNotFoundError(`看板不存在：${boardId}`);
                }
                state.boards.splice(idx, 1);
            });
            return { epoch, rev, deleted: boardId };
        },

        createColumn(boardId: string, input: CreateColumnInput) {
            const { epoch, rev, result } = mutate((state) => {
                const board = findBoardOrThrow(state, boardId);
                if (board.columns.length >= LIMITS.maxColumnsPerBoard) {
                    throw new KanbanValidationError(
                        `每个看板最多支持 ${LIMITS.maxColumnsPerBoard} 列`,
                    );
                }
                const column: KanbanColumn = {
                    id: makeId("col"),
                    title: normalizeRequiredText(input.title, "列标题", LIMITS.maxColumnTitleLen),
                    color: normalizeColumnColor(input.color),
                    wipLimit: normalizeWipLimit(input.wipLimit),
                    order: board.columns.length,
                };
                board.columns.push(column);
                board.updatedAt = nowIso();
                return { column: clone(column), board: clone(board) };
            });
            return { epoch, rev, ...result };
        },

        updateColumn(boardId: string, columnId: string, input: UpdateColumnInput) {
            if (
                input.title === undefined &&
                input.color === undefined &&
                input.wipLimit === undefined
            ) {
                const state = load();
                const board = findBoardOrThrow(state, boardId);
                const col = findColumnOrThrow(board, columnId);
                return {
                    epoch: state.epoch,
                    rev: state.rev,
                    column: clone(col),
                    board: clone(board),
                    changed: false,
                };
            }
            const { epoch, rev, result } = mutate((state) => {
                const board = findBoardOrThrow(state, boardId);
                const col = findColumnOrThrow(board, columnId);
                if (input.title !== undefined) {
                    col.title = normalizeRequiredText(
                        input.title,
                        "列标题",
                        LIMITS.maxColumnTitleLen,
                    );
                }
                if (input.color !== undefined) {
                    col.color = normalizeColumnColor(input.color);
                }
                if (input.wipLimit !== undefined) {
                    col.wipLimit = normalizeWipLimit(input.wipLimit);
                }
                board.updatedAt = nowIso();
                return { column: clone(col), board: clone(board) };
            });
            return { epoch, rev, ...result, changed: true };
        },

        reorderColumns(boardId: string, columnIds: string[]) {
            const { epoch, rev, result: board } = mutate((state) => {
                const target = findBoardOrThrow(state, boardId);
                if (!Array.isArray(columnIds) || columnIds.length !== target.columns.length) {
                    throw new KanbanValidationError("columnIds 必须包含当前看板的所有列 ID");
                }
                const colMap = new Map(target.columns.map((c) => [c.id, c]));
                const seen = new Set<string>();
                const reordered: KanbanColumn[] = [];
                for (const id of columnIds) {
                    if (typeof id !== "string" || seen.has(id) || !colMap.has(id)) {
                        throw new KanbanValidationError(`无效或重复的列 ID：${String(id)}`);
                    }
                    seen.add(id);
                    reordered.push(colMap.get(id)!);
                }
                reordered.forEach((col, idx) => {
                    col.order = idx;
                });
                target.columns = reordered;
                target.updatedAt = nowIso();
                return clone(target);
            });
            return { epoch, rev, board };
        },

        deleteColumn(boardId: string, columnId: string, options?: { moveCardsTo?: string }) {
            const { epoch, rev, result: board } = mutate((state) => {
                const target = findBoardOrThrow(state, boardId);
                const colIdx = target.columns.findIndex((c) => c.id === columnId);
                if (colIdx === -1) {
                    throw new KanbanNotFoundError(`列不存在：${columnId}`);
                }

                const moveCardsTo = options?.moveCardsTo?.trim();
                if (moveCardsTo) {
                    if (moveCardsTo === columnId) {
                        throw new KanbanValidationError("迁移目标列不能是正在删除的列");
                    }
                    findColumnOrThrow(target, moveCardsTo);
                    reindexColumnCards(target, moveCardsTo);
                    const existingTargetCount = target.cards.filter(
                        (c) => c.columnId === moveCardsTo,
                    ).length;
                    const toMove = target.cards
                        .filter((c) => c.columnId === columnId)
                        .sort((a, b) => a.order - b.order);
                    const ts = nowIso();
                    toMove.forEach((card, offset) => {
                        card.columnId = moveCardsTo;
                        card.order = existingTargetCount + offset;
                        card.updatedAt = ts;
                    });
                    reindexColumnCards(target, moveCardsTo);
                } else {
                    target.cards = target.cards.filter((c) => c.columnId !== columnId);
                }

                target.columns.splice(colIdx, 1);
                reindexColumns(target);
                target.updatedAt = nowIso();
                return clone(target);
            });
            return { epoch, rev, deleted: columnId, board };
        },

        createCard(boardId: string, input: CreateCardInput) {
            const { epoch, rev, result } = mutate((state) => {
                const board = findBoardOrThrow(state, boardId);
                if (board.cards.length >= LIMITS.maxCardsPerBoard) {
                    throw new KanbanValidationError(
                        `单个看板最多支持 ${LIMITS.maxCardsPerBoard} 张卡片`,
                    );
                }
                if (typeof input.columnId !== "string" || !input.columnId.trim()) {
                    throw new KanbanValidationError("columnId 不能为空");
                }
                const columnId = input.columnId.trim();
                findColumnOrThrow(board, columnId);

                const colCards = board.cards
                    .filter((c) => c.columnId === columnId)
                    .sort((a, b) => a.order - b.order);

                const rawPos = input.position;
                let insertAt = colCards.length;
                if (rawPos !== undefined) {
                    if (typeof rawPos !== "number" || !Number.isInteger(rawPos) || rawPos < 0) {
                        throw new KanbanValidationError("position 必须是非负整数");
                    }
                    insertAt = Math.min(rawPos, colCards.length);
                }

                const ts = nowIso();
                const card: KanbanCard = {
                    id: makeId("crd"),
                    columnId,
                    title: normalizeRequiredText(input.title, "卡片标题", LIMITS.maxCardTitleLen),
                    description: normalizeOptionalText(
                        input.description,
                        "卡片描述",
                        LIMITS.maxCardDescLen,
                    ),
                    priority: normalizePriority(input.priority),
                    tags: normalizeTags(input.tags),
                    assignee: normalizeOptionalNullableText(
                        input.assignee,
                        "负责人",
                        LIMITS.maxAssigneeLen,
                    ),
                    dueDate: normalizeDueDate(input.dueDate),
                    checklist: normalizeChecklist(input.checklist),
                    order: insertAt,
                    createdAt: ts,
                    updatedAt: ts,
                };

                colCards.splice(insertAt, 0, card);
                colCards.forEach((c, idx) => {
                    c.order = idx;
                });
                board.cards.push(card);
                board.updatedAt = ts;
                return { card: clone(card), board: clone(board) };
            });
            return { epoch, rev, ...result };
        },

        updateCard(boardId: string, cardId: string, input: UpdateCardInput) {
            const hasMutableField =
                input.columnId !== undefined ||
                input.title !== undefined ||
                input.description !== undefined ||
                input.priority !== undefined ||
                input.tags !== undefined ||
                input.assignee !== undefined ||
                input.dueDate !== undefined ||
                input.checklist !== undefined;
            if (!hasMutableField) {
                const state = load();
                const board = findBoardOrThrow(state, boardId);
                const card = findCardOrThrow(board, cardId);
                return {
                    epoch: state.epoch,
                    rev: state.rev,
                    card: clone(card),
                    board: clone(board),
                    changed: false,
                };
            }

            const { epoch, rev, result } = mutate((state) => {
                const board = findBoardOrThrow(state, boardId);
                const card = findCardOrThrow(board, cardId);
                const prevColumnId = card.columnId;

                if (input.columnId !== undefined) {
                    if (typeof input.columnId !== "string" || !input.columnId.trim()) {
                        throw new KanbanValidationError("columnId 必须是非空字符串");
                    }
                    const nextColumnId = input.columnId.trim();
                    if (nextColumnId !== prevColumnId) {
                        findColumnOrThrow(board, nextColumnId);
                        reindexColumnCards(board, nextColumnId);
                        const destCount = board.cards.filter(
                            (c) => c.columnId === nextColumnId && c.id !== card.id,
                        ).length;
                        card.columnId = nextColumnId;
                        card.order = destCount;
                        reindexColumnCards(board, prevColumnId);
                        reindexColumnCards(board, nextColumnId);
                    }
                }

                if (input.title !== undefined) {
                    card.title = normalizeRequiredText(
                        input.title,
                        "卡片标题",
                        LIMITS.maxCardTitleLen,
                    );
                }
                if (input.description !== undefined) {
                    card.description = normalizeOptionalText(
                        input.description,
                        "卡片描述",
                        LIMITS.maxCardDescLen,
                    );
                }
                if (input.priority !== undefined) {
                    card.priority = normalizePriority(input.priority);
                }
                if (input.tags !== undefined) {
                    card.tags = normalizeTags(input.tags);
                }
                if (input.assignee !== undefined) {
                    card.assignee = normalizeOptionalNullableText(
                        input.assignee,
                        "负责人",
                        LIMITS.maxAssigneeLen,
                    );
                }
                if (input.dueDate !== undefined) {
                    card.dueDate = normalizeDueDate(input.dueDate);
                }
                if (input.checklist !== undefined) {
                    card.checklist = normalizeChecklist(input.checklist);
                }

                const ts = nowIso();
                card.updatedAt = ts;
                board.updatedAt = ts;
                return { card: clone(card), board: clone(board) };
            });
            return { epoch, rev, ...result, changed: true };
        },

        moveCard(boardId: string, cardId: string, input: MoveCardInput) {
            const { epoch, rev, result } = mutate((state) => {
                const board = findBoardOrThrow(state, boardId);
                const card = findCardOrThrow(board, cardId);

                if (typeof input.targetColumnId !== "string" || !input.targetColumnId.trim()) {
                    throw new KanbanValidationError("targetColumnId 不能为空");
                }
                const targetColumnId = input.targetColumnId.trim();
                findColumnOrThrow(board, targetColumnId);

                const sourceColumnId = card.columnId;

                if (
                    input.targetIndex !== undefined &&
                    (typeof input.targetIndex !== "number" ||
                        !Number.isInteger(input.targetIndex) ||
                        input.targetIndex < 0)
                ) {
                    throw new KanbanValidationError("targetIndex 必须是非负整数");
                }

                if (sourceColumnId === targetColumnId) {
                    const list = board.cards
                        .filter((c) => c.columnId === sourceColumnId && c.id !== card.id)
                        .sort((a, b) => a.order - b.order);
                    const idx =
                        input.targetIndex === undefined
                            ? list.length
                            : Math.min(input.targetIndex, list.length);
                    list.splice(idx, 0, card);
                    list.forEach((c, i) => {
                        c.order = i;
                    });
                } else {
                    const srcList = board.cards
                        .filter((c) => c.columnId === sourceColumnId && c.id !== card.id)
                        .sort((a, b) => a.order - b.order);
                    srcList.forEach((c, i) => {
                        c.order = i;
                    });

                    const dstList = board.cards
                        .filter((c) => c.columnId === targetColumnId)
                        .sort((a, b) => a.order - b.order);
                    const idx =
                        input.targetIndex === undefined
                            ? dstList.length
                            : Math.min(input.targetIndex, dstList.length);
                    card.columnId = targetColumnId;
                    dstList.splice(idx, 0, card);
                    dstList.forEach((c, i) => {
                        c.order = i;
                    });
                }

                const ts = nowIso();
                card.updatedAt = ts;
                board.updatedAt = ts;
                return { card: clone(card), board: clone(board) };
            });
            return { epoch, rev, ...result };
        },

        toggleChecklistItem(boardId: string, cardId: string, itemId: string) {
            const { epoch, rev, result } = mutate((state) => {
                const board = findBoardOrThrow(state, boardId);
                const card = findCardOrThrow(board, cardId);
                const item = card.checklist.find((i) => i.id === itemId);
                if (!item) {
                    throw new KanbanNotFoundError(`子清单项不存在：${itemId}`);
                }
                item.done = !item.done;
                const ts = nowIso();
                card.updatedAt = ts;
                board.updatedAt = ts;
                return { card: clone(card), board: clone(board) };
            });
            return { epoch, rev, ...result };
        },

        deleteCard(boardId: string, cardId: string) {
            const { epoch, rev, result: board } = mutate((state) => {
                const target = findBoardOrThrow(state, boardId);
                const idx = target.cards.findIndex((c) => c.id === cardId);
                if (idx === -1) {
                    throw new KanbanNotFoundError(`卡片不存在：${cardId}`);
                }
                const columnId = target.cards[idx].columnId;
                target.cards.splice(idx, 1);
                reindexColumnCards(target, columnId);
                target.updatedAt = nowIso();
                return clone(target);
            });
            return { epoch, rev, deleted: cardId, board };
        },
    };
}

/** 模块级默认看板仓库（单实例绑定到 <DATA_DIR>/extension-data/kanban/boards.json） */
let configuredDataDir: string | undefined;
let configuredLog: Pick<ExtensionLogger, "warn" | "error"> | undefined;
let defaultStore: KanbanStore | undefined;

export function configureKanbanStore(opts: {
    dataDir: string;
    log?: Pick<ExtensionLogger, "warn" | "error">;
}): void {
    if (configuredDataDir !== opts.dataDir) {
        defaultStore = undefined;
    }
    configuredDataDir = opts.dataDir;
    configuredLog = opts.log;
}

export function getDefaultKanbanStore(): KanbanStore {
    if (!defaultStore) {
        if (!configuredDataDir) {
            throw new Error(`[${KANBAN_EXTENSION_ID}] store dataDir not configured`);
        }
        const filePath = join(configuredDataDir, "boards.json");
        defaultStore = createKanbanStore(filePath);
    }
    return defaultStore;
}
