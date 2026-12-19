// HUB_AGENT_ID 单一事实源：服务端（group-space / auto-decider）与 ui-src 共用
// group-constants.ts 导出，禁止各处重复定义字面量（改名须一处改、全链生效）。
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const extRoot = path.resolve(import.meta.dirname, "../../..");
const ext = (p: string) => readFileSync(path.join(extRoot, "src/extensions/team-chat", p), "utf8");

const stripComments = (src: string) =>
    src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/[^\n]*/g, "$1");

describe("team-chat HUB_AGENT_ID 单一事实源", () => {
    it("group-constants.ts 导出 HUB_AGENT_ID 且零依赖（ui-src 浏览器 bundle 可安全引用）", async () => {
        const src = ext("group-constants.ts");
        const code = stripComments(src);
        expect(code).not.toMatch(/^\s*import\s/m);
        const mod = await import(pathToFileURL(path.join(extRoot, "src/extensions/team-chat/group-constants.ts")).href);
        expect(mod.HUB_AGENT_ID).toBe("team-chat-hub");
    });

    it("服务端 group-space / auto-decider 从 group-constants 引入，无本地定义", () => {
        for (const file of ["group-space.ts", "auto-decider.ts"]) {
            const code = stripComments(ext(file));
            expect(code, file).toMatch(/from\s+"\.[\/]group-constants(\.js)?"/);
            expect(code, file).not.toMatch(/=\s*"team-chat-hub"/);
        }
    });

    it.each([
        "ui-src/GroupCreatePage.vue",
        "ui-src/GroupHubPage.vue",
        "ui-src/GroupManageDrawer.vue",
    ])("%s 从 group-constants 引入，无本地字面量", (file) => {
        const code = stripComments(ext(file));
        expect(code, file).toMatch(/group-constants/);
        expect(code, file).not.toContain('"team-chat-hub"');
    });
});
