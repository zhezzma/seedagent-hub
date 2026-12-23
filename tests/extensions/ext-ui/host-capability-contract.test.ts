// 契约锁定：扩展禁止自行探测宿主内部 DOM（getElementById/querySelector 属宿主实现细节），
// 必须走 ctx.ui.hasHeaderSlot()/ctx.ui.hasOpenDialog() 正式能力（实现在 seedcode 宿主）。
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";

const sdkRoot = path.resolve(import.meta.dirname, "../../../packages/sdk");
const extRoot = path.resolve(import.meta.dirname, "../../../src/extensions");

const read = (p: string) => readFileSync(path.join(sdkRoot, p), "utf8");
const readExt = (ext: string, p: string) => readFileSync(path.join(extRoot, ext, p), "utf8");

const stripComments = (src: string) =>
    src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/[^\n]*/g, "$1");

describe("ctx.ui 宿主能力契约（禁止扩展探测宿主 DOM）", () => {
    it("SDK ui 类型声明 hasHeaderSlot/hasOpenDialog", () => {
        expect(read("ui/index.ts")).toContain('export * from "./types";');
        const sdk = read("ui/types.ts");
        expect(sdk).toMatch(/hasHeaderSlot\(\): boolean/);
        expect(sdk).toMatch(/hasOpenDialog\(\): boolean/);
    });

    it.each([
        ["hooks", "ui-src/HooksPage.vue"],
        ["scheduler", "ui-src/CronPage.vue"],
        ["team-chat", "ui-src/GroupCreatePage.vue"],
    ])("%s 路由页用 ctx.ui.hasHeaderSlot() 探测顶栏插槽", (ext, file) => {
        const code = stripComments(readExt(ext, file));
        expect(code).toContain("ctx.ui.hasHeaderSlot()");
        expect(code).not.toContain('getElementById("seed-ext-route-actions")');
    });

    it("subagents 使用原生 <dialog>（不探测宿主内部 dialog DOM）", () => {
        const code = stripComments(readExt("subagents", "ui-src/AgentSubagentsTab.vue"));
        expect(code).toContain("<dialog");
        expect(code).not.toContain('querySelector("dialog[open]")');
    });
});
