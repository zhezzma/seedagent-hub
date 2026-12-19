import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");

describe("KanbanCardItem.vue 全局监听按需绑定（P-21）", () => {
    const cardSrc = readFileSync(
        resolve(REPO_ROOT, "src/extensions/kanban/ui-src/KanbanCardItem.vue"),
        "utf-8",
    ).replace(/\r\n/g, "\n");

    it("不再在组件 onMounted 时无条件绑定 document 捕获监听", () => {
        expect(cardSrc).not.toContain("onMounted");
    });

    it("仅通过 watch(menuOpen, ...) 按需绑定/解绑 pointerdown 与 keydown，并在 onBeforeUnmount 兜底清理", () => {
        expect(cardSrc).toMatch(/watch\(menuOpen,\s*\(open\)\s*=>/);
        expect(cardSrc).toContain('document.addEventListener("pointerdown", onDocPointerDown, true)');
        expect(cardSrc).toContain('document.addEventListener("keydown", onDocKeydown, true)');
        expect(cardSrc).toContain('document.removeEventListener("pointerdown", onDocPointerDown, true)');
        expect(cardSrc).toContain('document.removeEventListener("keydown", onDocKeydown, true)');
        expect(cardSrc).toContain("onBeforeUnmount(() => {\n    unbindDocListeners();\n});");
    });

    it("子清单 checkbox @change 同步回拨 checked 为严格受控态 item.done（防请求失败时 DOM 与数据失步）", () => {
        expect(cardSrc).toContain(
            `@change="($event.target as HTMLInputElement).checked = item.done; $emit('toggle-checklist', { card, itemId: item.id })"`,
        );
    });
});
