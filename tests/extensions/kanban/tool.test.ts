import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { validateToolArguments } from "@earendil-works/pi-ai/utils/validation";
import { createKanbanStore, type KanbanStore } from "@/extensions/kanban/store.js";

import { configureKanbanEvents } from "@/extensions/kanban/events.js";
import { createKanbanTool } from "@/extensions/kanban/tool.js";

const broadcastSpy = vi.fn();

function textOf(res: unknown): string {
    const out = (res as { output?: Array<{ type: string; text?: string }> })?.output ?? [];
    return out.map((b) => b.text ?? "").join("\n");
}

describe("kanban Agent 工具", () => {
    let dir: string;
    let store: KanbanStore;
    let tool: ReturnType<typeof createKanbanTool>;

    beforeEach(() => {
        broadcastSpy.mockReset();
        configureKanbanEvents({ broadcast: broadcastSpy });
        dir = mkdtempSync(join(tmpdir(), "kanban-tool-test-"));
        store = createKanbanStore(join(dir, "boards.json"));
        tool = createKanbanTool(() => store);
    });

    afterEach(() => {
        rmSync(dir, { recursive: true, force: true });
    });

    it("支持看板/列/卡片全套操作（含 get_card、get_board 过滤与轻量 details、pi-schema 传 null 清空字段）", async () => {
        const listRes = await tool.execute({ action: "list_boards" }, {} as any, {} as any);
        expect(listRes.isError).toBe(false);
        expect(textOf(listRes)).toContain("默认看板");

        const createBoardRes = await tool.execute(
            { action: "create_board", name: "测试迭代", description: "Sprint 1" },
            {} as any,
            {} as any,
        );
        expect(createBoardRes.isError).toBe(false);
        const boardId = (createBoardRes.details as any).boardId as string;

        const createColRes = await tool.execute(
            { action: "create_column", boardId, columnTitle: "已验证", color: "success", wipLimit: 6 },
            {} as any,
            {} as any,
        );
        expect(createColRes.isError).toBe(false);

        const createCardRes = await tool.execute(
            {
                action: "create_card",
                boardId,
                columnTitle: "待办",
                title: "编写看板扩展文档",
                description: "包含架构图与接口说明",
                priority: "high",
                tags: ["docs"],
                assignee: "coder",
                dueDate: "2026-12-20",
                checklist: ["补充 API 说明", "补充移动端说明"],
            },
            {} as any,
            {} as any,
        );
        expect(createCardRes.isError).toBe(false);
        const cardId = (createCardRes.details as any).card.id as string;

        await vi.waitFor(() => {
            expect(broadcastSpy).toHaveBeenCalled();
        });

        // get_card 返回完整描述与子清单明细（含 itemId）
        const getCardRes = await tool.execute(
            { action: "get_card", boardId, cardId },
            {} as any,
            {} as any,
        );
        expect(getCardRes.isError).toBe(false);
        const cardText = textOf(getCardRes);
        expect(cardText).toContain("包含架构图与接口说明");
        expect(cardText).toContain("补充 API 说明");
        expect(cardText).toContain("itemId:");

        // 真实经过 pi-schema validateToolArguments 验证传 null 清空 assignee 与 dueDate 不被剥离
        const validatedClearArgs = validateToolArguments(
            { name: tool.name, description: tool.description, parameters: tool.parameters as any },
            {
                type: "toolCall",
                id: "call_clear",
                name: tool.name,
                arguments: {
                    action: "update_card",
                    boardId,
                    cardId,
                    columnTitle: "进行中",
                    assignee: null,
                    dueDate: null,
                },
            },
        );
        const clearRes = await tool.execute(validatedClearArgs, {} as any, {} as any);
        expect(clearRes.isError).toBe(false);
        const clearedCard = (clearRes.details as any).card;
        expect(clearedCard.assignee).toBeUndefined();
        expect(clearedCard.dueDate).toBeUndefined();

        // get_board 按列与关键词过滤，且 details 不含巨型整板对象
        const getBoardRes = await tool.execute(
            { action: "get_board", boardId, columnTitle: "进行中", query: "看板", limit: 10 },
            {} as any,
            {} as any,
        );
        expect(getBoardRes.isError).toBe(false);
        expect(textOf(getBoardRes)).toContain("编写看板扩展文档");
        expect((getBoardRes.details as any).board).toBeUndefined();
        expect((getBoardRes.details as any).cardCount).toBe(1);

        // 按下标与 itemId 切换子清单
        const toggleByIdx = await tool.execute(
            { action: "toggle_checklist_item", boardId, cardId, checklistIndex: 0 },
            {} as any,
            {} as any,
        );
        expect(toggleByIdx.isError).toBe(false);
        expect((toggleByIdx.details as any).card.checklist[0].done).toBe(true);

        const secondItemId = (toggleByIdx.details as any).card.checklist[1].id as string;
        const toggleById = await tool.execute(
            { action: "toggle_checklist_item", boardId, cardId, itemId: secondItemId },
            {} as any,
            {} as any,
        );
        expect(toggleById.isError).toBe(false);
        expect((toggleById.details as any).card.checklist[1].done).toBe(true);

        const delRes = await tool.execute(
            { action: "delete_card", boardId, cardId },
            {} as any,
            {} as any,
        );
        expect(delRes.isError).toBe(false);
    });

    it("非法参数类型、非数组 checklist、目标不存在或无看板时返回 isError: true", async () => {
        const res = await tool.execute(
            { action: "create_card", columnTitle: "不存在的列", title: "测试" },
            {} as any,
            {} as any,
        );
        expect(res.isError).toBe(true);
        expect(textOf(res)).toContain("未找到列");

        const badChecklist = await tool.execute(
            { action: "create_card", columnTitle: "待办", title: "测试", checklist: "not-array" },
            {} as any,
            {} as any,
        );
        expect(badChecklist.isError).toBe(true);
        expect(textOf(badChecklist)).toContain("checklist");

        const badBoardId = await tool.execute(
            { action: "get_board", boardId: 12345 },
            {} as any,
            {} as any,
        );
        expect(badBoardId.isError).toBe(true);

        for (const b of store.listBoards().boards) {
            store.deleteBoard(b.id);
        }
        const emptyRes = await tool.execute({ action: "get_board" }, {} as any, {} as any);
        expect(emptyRes.isError).toBe(true);
        expect(textOf(emptyRes)).toContain("没有任何看板");
    });
});
