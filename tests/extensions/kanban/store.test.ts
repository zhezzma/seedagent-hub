import { describe, expect, it, beforeEach, afterEach } from "vitest";
import {
    mkdtempSync,
    mkdirSync,
    rmSync,
    writeFileSync,
    existsSync,
    readFileSync,
    readdirSync,
    utimesSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createKanbanStore, KanbanNotFoundError, KanbanValidationError } from "@/extensions/kanban/store.js";

describe("KanbanStore", () => {
    let dir: string;
    let filePath: string;

    beforeEach(() => {
        dir = mkdtempSync(join(tmpdir(), "kanban-store-test-"));
        filePath = join(dir, "boards.json");
    });

    afterEach(() => {
        rmSync(dir, { recursive: true, force: true });
    });

    it("首次初始化时自动创建默认看板与 4 个标准列，带 epoch 并持久化到磁盘", () => {
        const store = createKanbanStore(filePath);
        const { boards, rev, epoch } = store.listBoards();

        expect(rev).toBe(1);
        expect(epoch).toMatch(/^ep_/);
        expect(boards).toHaveLength(1);
        expect(boards[0].name).toBe("默认看板");
        expect(boards[0].columnCount).toBe(4);
        expect(boards[0].cardCount).toBe(0);

        const full = store.getBoard(boards[0].id);
        expect(full.board.columns.map((c) => c.title)).toEqual([
            "待办",
            "进行中",
            "待审核",
            "已完成",
        ]);
        expect(existsSync(filePath)).toBe(true);
    });

    it("当数据文件损坏时备份损坏文件（含随机后缀）、重新生成 epoch 并恢复为默认看板", () => {
        writeFileSync(filePath, "{ invalid json !!!", "utf-8");
        const store = createKanbanStore(filePath);
        const { boards, epoch } = store.listBoards();

        expect(boards).toHaveLength(1);
        expect(epoch).toMatch(/^ep_/);
        const files = readdirSync(dir);
        expect(files.some((f) => /^boards\.json\.corrupt\.\d+\.[0-9a-f-]+$/.test(f))).toBe(true);
        const recovered = JSON.parse(readFileSync(filePath, "utf-8"));
        expect(recovered.version).toBe(1);
        expect(typeof recovered.epoch).toBe("string");
        expect(Array.isArray(recovered.boards)).toBe(true);
    });

    it("系统级读取 I/O 错误直接抛出，绝不覆盖或清空原路径", () => {
        const dirAsFile = join(dir, "locked-as-dir");
        mkdirSync(dirAsFile);
        const store = createKanbanStore(dirAsFile);

        expect(() => store.listBoards()).toThrow();
        const files = readdirSync(dir);
        expect(files.some((f) => f.includes(".corrupt."))).toBe(false);
    });

    it("外部直接编辑磁盘文件后，内存缓存自动感知 stat 变化并重新加载（不覆写外部修改）", () => {
        const store = createKanbanStore(filePath);
        const boardId = store.listBoards().boards[0].id;
        const colId = store.getBoard(boardId).board.columns[0].id;

        // 模拟外部进程直接修改 boards.json，并显式顶高 mtime 避免同 jiffy 碰撞
        const disk = JSON.parse(readFileSync(filePath, "utf-8"));
        disk.rev = 9;
        disk.boards[0].cards.push({
            id: "crd_ext",
            columnId: colId,
            title: "外部写入的卡片",
            description: "",
            priority: "high",
            tags: [],
            checklist: [],
            order: 0,
            createdAt: "2026-01-01T00:00:00.000Z",
            updatedAt: "2026-01-01T00:00:00.000Z",
        });
        writeFileSync(filePath, JSON.stringify(disk, null, 2), "utf-8");
        const future = new Date(Date.now() + 5000);
        utimesSync(filePath, future, future);

        const reloaded = store.getBoard(boardId);
        expect(reloaded.rev).toBe(9);
        expect(reloaded.board.cards.map((c) => c.id)).toEqual(["crd_ext"]);

        // 继续写入新卡片时保留外部写入的卡片
        const afterAdd = store.createCard(boardId, { columnId: colId, title: "新卡片" });
        expect(afterAdd.board.cards.map((c) => c.id)).toContain("crd_ext");
    });

    it("磁盘加载规范化：剔除孤儿卡片、归零连续 order、校验日期与 WIP，并拒绝重复列 ID", () => {
        writeFileSync(
            filePath,
            JSON.stringify({
                version: 1,
                rev: 5,
                boards: [
                    {
                        id: " brd_manual ",
                        name: " 手工看板 ",
                        columns: [
                            { id: " col_b ", title: "列B", order: 10, wipLimit: 9999 },
                            { id: " col_a ", title: "列A", order: -5, wipLimit: 3 },
                        ],
                        cards: [
                            { id: "crd_2", columnId: "col_a", title: "二号", order: 20, dueDate: "2026-02-30", tags: [" a ", "a"] },
                            { id: "crd_1", columnId: "col_a", title: "一号", order: 10, dueDate: "2026-06-01" },
                            { id: "crd_orphan", columnId: "col_missing", title: "孤儿卡片", order: 0 },
                        ],
                    },
                ],
            }),
            "utf-8",
        );

        const store = createKanbanStore(filePath);
        const { rev, board } = store.getBoard("brd_manual");
        expect(rev).toBe(5);
        expect(board.columns.map((c) => [c.id, c.order, c.wipLimit])).toEqual([
            ["col_a", 0, 3],
            ["col_b", 1, undefined],
        ]);
        expect(
            [...board.cards].sort((a, b) => a.order - b.order).map((c) => [c.id, c.order]),
        ).toEqual([
            ["crd_1", 0],
            ["crd_2", 1],
        ]);
        expect(board.cards.find((c) => c.id === "crd_2")?.dueDate).toBeUndefined();
        expect(board.cards.find((c) => c.id === "crd_2")?.tags).toEqual(["a"]);
        expect(board.cards.find((c) => c.id === "crd_1")?.dueDate).toBe("2026-06-01");

        // 重复列 ID 判定文件损坏走恢复流程
        const dupFile = join(dir, "dup.json");
        writeFileSync(
            dupFile,
            JSON.stringify({
                version: 1,
                rev: 3,
                boards: [
                    {
                        id: "brd_dup",
                        name: "重复列",
                        columns: [
                            { id: "col_same", title: "列1" },
                            { id: "col_same", title: "列2" },
                        ],
                        cards: [],
                    },
                ],
            }),
            "utf-8",
        );
        const dupStore = createKanbanStore(dupFile);
        expect(dupStore.listBoards().boards[0].name).toBe("默认看板");
    });

    it("支持看板创建、更新、空更新短路与删除，且 rev 单调递增", () => {
        const store = createKanbanStore(filePath);
        const created = store.createBoard({
            name: "研发迭代",
            description: "Q3 冲刺任务",
            columns: [
                { title: "需求池", color: "neutral" },
                { title: "开发中", color: "info", wipLimit: 3 },
                { title: "已上线", color: "success" },
            ],
        });

        expect(created.board.name).toBe("研发迭代");
        expect(created.rev).toBe(2);

        // 空更新不写盘、不递增 rev
        const noop = store.updateBoard(created.board.id, {});
        expect(noop.changed).toBe(false);
        expect(noop.rev).toBe(2);

        const updated = store.updateBoard(created.board.id, { name: "研发迭代 v2" });
        expect(updated.changed).toBe(true);
        expect(updated.board.name).toBe("研发迭代 v2");
        expect(updated.rev).toBe(3);

        const removed = store.deleteBoard(created.board.id);
        expect(removed.deleted).toBe(created.board.id);
        expect(removed.rev).toBe(4);
        expect(() => store.getBoard(created.board.id)).toThrow(KanbanNotFoundError);
    });

    it("看板名称、列配置元素、子清单 id 与 done 类型非法时抛出 KanbanValidationError", () => {
        const store = createKanbanStore(filePath);
        const board = store.getBoard(store.listBoards().boards[0].id).board;
        const colId = board.columns[0].id;

        expect(() => store.createBoard({ name: "   " })).toThrow(KanbanValidationError);
        expect(() => store.createBoard({ name: "a".repeat(81) })).toThrow(KanbanValidationError);
        expect(() => store.createBoard({ name: "Test", columns: [null as any] })).toThrow(
            KanbanValidationError,
        );
        expect(() =>
            store.createCard(board.id, {
                columnId: colId,
                title: "非法子清单 ID",
                checklist: [{ id: "bad/id", text: "step", done: false }],
            }),
        ).toThrow(KanbanValidationError);
        expect(() =>
            store.createCard(board.id, {
                columnId: colId,
                title: "非法 done 字符串",
                checklist: [{ text: "step", done: "false" as any }],
            }),
        ).toThrow(KanbanValidationError);
        expect(() =>
            store.createCard(board.id, {
                columnId: colId,
                title: "数组子清单项",
                checklist: [[] as any],
            }),
        ).toThrow(KanbanValidationError);
    });

    it("支持列的新增、编辑、重排序、非法重排拒绝与删除（可迁移卡片到目标列）", () => {
        const store = createKanbanStore(filePath);
        const defaultBoardId = store.listBoards().boards[0].id;

        const added = store.createColumn(defaultBoardId, {
            title: "阻塞中",
            color: "error",
            wipLimit: 2,
        });
        expect(added.board.columns).toHaveLength(5);

        const noopCol = store.updateColumn(defaultBoardId, added.column.id, {});
        expect(noopCol.changed).toBe(false);

        const patched = store.updateColumn(defaultBoardId, added.column.id, {
            title: "已挂起",
            wipLimit: null,
        });
        expect(patched.column.title).toBe("已挂起");
        expect(patched.column.wipLimit).toBeUndefined();

        expect(() => store.reorderColumns(defaultBoardId, [added.column.id])).toThrow(
            KanbanValidationError,
        );

        const reorderedIds = [
            added.column.id,
            ...patched.board.columns.filter((c) => c.id !== added.column.id).map((c) => c.id),
        ];
        const reordered = store.reorderColumns(defaultBoardId, reorderedIds);
        expect(reordered.board.columns[0].id).toBe(added.column.id);

        const targetColId = reordered.board.columns[1].id;
        const cardRes = store.createCard(defaultBoardId, {
            columnId: added.column.id,
            title: "需要迁移的任务",
        });
        const afterDel = store.deleteColumn(defaultBoardId, added.column.id, {
            moveCardsTo: targetColId,
        });
        expect(afterDel.board.columns).toHaveLength(4);
        expect(afterDel.board.cards.find((c) => c.id === cardRes.card.id)?.columnId).toBe(targetColId);
    });

    it("updateCard 中途校验失败时原子回滚，且空/非法 columnId 抛出 KanbanValidationError", () => {
        const store = createKanbanStore(filePath);
        const board = store.getBoard(store.listBoards().boards[0].id).board;
        const [colA, colB] = board.columns;

        const created = store.createCard(board.id, {
            columnId: colA.id,
            title: "原子性验证卡片",
        });
        const revBefore = created.rev;

        expect(() =>
            store.updateCard(board.id, created.card.id, {
                columnId: colB.id,
                title: "不应被写入",
                dueDate: "2026-02-30",
            }),
        ).toThrow(KanbanValidationError);

        expect(() =>
            store.updateCard(board.id, created.card.id, { columnId: "" }),
        ).toThrow(KanbanValidationError);

        const noop = store.updateCard(board.id, created.card.id, {});
        expect(noop.changed).toBe(false);
        expect(noop.rev).toBe(revBefore);

        const after = store.getBoard(board.id);
        expect(after.rev).toBe(revBefore);
        const card = after.board.cards.find((c) => c.id === created.card.id)!;
        expect(card.columnId).toBe(colA.id);
        expect(card.title).toBe("原子性验证卡片");
    });

    it("支持卡片 CRUD、标签去重、截止日期校验、清单切换与跨列/同列移动", () => {
        const store = createKanbanStore(filePath);
        const board = store.getBoard(store.listBoards().boards[0].id).board;
        const [colA, colB] = board.columns;

        const c1 = store.createCard(board.id, {
            columnId: colA.id,
            title: "Card 1",
            tags: ["UI", "  dark-mode ", "UI"],
            dueDate: "2026-12-31",
            checklist: [
                { text: "步骤一", done: true },
                { text: "步骤二", done: false },
            ],
        }).card;
        const c2 = store.createCard(board.id, { columnId: colA.id, title: "Card 2", position: 0 }).card;
        const b1 = store.createCard(board.id, { columnId: colB.id, title: "B 1" }).card;

        expect(c1.tags).toEqual(["UI", "dark-mode"]);
        expect(c2.order).toBe(0);

        const toggled = store.toggleChecklistItem(board.id, c1.id, c1.checklist[1].id);
        expect(toggled.card.checklist[1].done).toBe(true);

        const crossCol = store.moveCard(board.id, c1.id, { targetColumnId: colB.id, targetIndex: 0 });
        const nextColB = crossCol.board.cards
            .filter((c) => c.columnId === colB.id)
            .sort((a, b) => a.order - b.order);
        expect(nextColB.map((c) => c.id)).toEqual([c1.id, b1.id]);
        expect(nextColB.map((c) => c.order)).toEqual([0, 1]);

        const deleted = store.deleteCard(board.id, c1.id);
        expect(deleted.deleted).toBe(c1.id);
    });
});
