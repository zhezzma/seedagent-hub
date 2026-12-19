import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
    collectBoardTags,
    filterCards,
    getChecklistProgress,
    getDueStatus,
    getSortedColumnCards,
    MAX_CHECKLIST_ITEMS,
    type KanbanCardView,
} from "@/extensions/kanban/ui-src/kanban-types.js";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");

function makeCard(overrides: Partial<KanbanCardView> = {}): KanbanCardView {
    return {
        id: "crd_1",
        columnId: "col_1",
        title: "默认卡片",
        description: "",
        priority: "medium",
        tags: [],
        checklist: [],
        order: 0,
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
        ...overrides,
    };
}

describe("kanban UI 纯逻辑与宿主契约", () => {
    it("按搜索词、优先级和标签精准筛选卡片", () => {
        const cards = [
            makeCard({ id: "1", title: "修复暗色模式边框", priority: "high", tags: ["UI", "dark"], assignee: "coder" }),
            makeCard({ id: "2", title: "补充单元测试", priority: "low", tags: ["test"], description: "vitest 覆盖" }),
            makeCard({ id: "3", title: "移动端抽屉适配", priority: "urgent", tags: ["UI", "mobile"] }),
        ];

        expect(filterCards(cards, { query: "暗色", priority: "all", tag: "" }).map((c) => c.id)).toEqual(["1"]);
        expect(filterCards(cards, { query: "vitest", priority: "all", tag: "" }).map((c) => c.id)).toEqual(["2"]);
        expect(filterCards(cards, { query: "coder", priority: "all", tag: "" }).map((c) => c.id)).toEqual(["1"]);
        expect(filterCards(cards, { query: "", priority: "urgent", tag: "" }).map((c) => c.id)).toEqual(["3"]);
        expect(filterCards(cards, { query: "", priority: "all", tag: "UI" }).map((c) => c.id)).toEqual(["1", "3"]);
        expect(filterCards(cards, { query: "", priority: "high", tag: "UI" }).map((c) => c.id)).toEqual(["1"]);
    });

    it("正确聚合去重标签并按字母排序", () => {
        const cards = [
            makeCard({ tags: ["beta", "alpha"] }),
            makeCard({ tags: ["alpha", "gamma"] }),
        ];
        expect(collectBoardTags(cards)).toEqual(["alpha", "beta", "gamma"]);
    });

    it("准确计算截止日期状态（overdue / today / upcoming / none）", () => {
        const today = "2026-06-15";
        expect(getDueStatus(undefined, today)).toBe("none");
        expect(getDueStatus("2026-06-14", today)).toBe("overdue");
        expect(getDueStatus("2026-06-15", today)).toBe("today");
        expect(getDueStatus("2026-06-16", today)).toBe("upcoming");
    });

    it("准确计算子清单进度并按 order 排序列内卡片", () => {
        expect(MAX_CHECKLIST_ITEMS).toBe(50);
        expect(getChecklistProgress([])).toEqual({ done: 0, total: 0, percent: 0 });
        expect(
            getChecklistProgress([
                { id: "1", text: "a", done: true },
                { id: "2", text: "b", done: false },
                { id: "3", text: "c", done: true },
                { id: "4", text: "d", done: false },
            ]),
        ).toEqual({ done: 2, total: 4, percent: 50 });

        const cards = [
            makeCard({ id: "b", columnId: "col_1", order: 2 }),
            makeCard({ id: "other", columnId: "col_2", order: 0 }),
            makeCard({ id: "a", columnId: "col_1", order: 0 }),
            makeCard({ id: "c", columnId: "col_1", order: 1 }),
        ];
        expect(getSortedColumnCards(cards, "col_1").map((c) => c.id)).toEqual(["a", "c", "b"]);
    });

    it("KanbanPage.vue 与三个弹窗严格遵循 @seedagent/sdk/ui、IME 防护、响应式定位与原生 dialog 契约", () => {
        const uiDir = resolve(REPO_ROOT, "src/extensions/kanban/ui-src");
        const pageSrc = readFileSync(resolve(uiDir, "KanbanPage.vue"), "utf-8");

        expect(pageSrc).toContain("useHostContext");
        expect(pageSrc).toContain("pickLocaleText(locale.value, { zh, en })");
        expect(pageSrc).toContain("ctx.ui.hasHeaderSlot()");
        expect(pageSrc).toContain("ctx.ui.toast.success");
        expect(pageSrc).toContain("ctx.ui.toast.error");
        expect(pageSrc).toContain("ctx.ui.confirm(");
        expect(pageSrc).toContain('data-seed-ext-scope="kanban"');
        expect(pageSrc).toContain("(hover: hover) and (pointer: fine)");
        expect(pageSrc).toContain("e.isComposing");

        // 禁止旧 SDK 误用与宿主未生成的 tree-shaken DaisyUI 响应式修饰类
        expect(pageSrc).not.toContain("ExtensionViewContext");
        expect(pageSrc).not.toContain("ctx.host.");
        expect(pageSrc).not.toContain("ctx.toast.");
        expect(pageSrc).not.toContain("scrollbar-hidden");
        expect(pageSrc).not.toMatch(/(?:sm|md|lg|xl):btn-/);

        // 三个弹窗须用原生 showModal() + @close 同步 + @supports dvh 滚动 + 纯 Tailwind 吸底定位
        for (const modalFile of ["CardEditorModal.vue", "ColumnEditorModal.vue", "BoardManagerModal.vue"]) {
            const modalSrc = readFileSync(resolve(uiDir, modalFile), "utf-8");
            expect(modalSrc).toContain("dialogRef.value.showModal()");
            expect(modalSrc).toContain('@close="onNativeClose"');
            expect(modalSrc).toContain("if (props.saving) return;");
            expect(modalSrc).toContain("[@supports(height:90dvh)]:max-h-[90dvh]");
            expect(modalSrc).toContain("rounded-2xl");
            expect(modalSrc).toContain("overflow-y-auto");
            expect(modalSrc).toContain("safe-area-inset-bottom");
            expect(modalSrc).not.toContain("modal-bottom");
            expect(modalSrc).not.toContain("sm:modal-middle");
        }
    });

    it("子清单勾选走原子 toggle 接口，且 KanbanCardItem 已清理死 prop columns 与死 emit move-card", () => {
        const uiDir = resolve(REPO_ROOT, "src/extensions/kanban/ui-src");
        const pageSrc = readFileSync(resolve(uiDir, "KanbanPage.vue"), "utf-8");
        const cardSrc = readFileSync(resolve(uiDir, "KanbanCardItem.vue"), "utf-8");

        expect(pageSrc).toContain('/checklist/${encodeURIComponent(payload.itemId)}/toggle');
        expect(pageSrc).not.toContain("body: { checklist }");
        expect(pageSrc).not.toContain("@move-card=");
        expect(cardSrc).not.toContain("columns: KanbanColumnView[]");
        expect(cardSrc).not.toContain('"move-card"');
    });
});
