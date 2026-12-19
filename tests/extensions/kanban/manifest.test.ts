import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { Hono } from "hono";
import { activate, extension } from "@/extensions/kanban/index.js";
import { createKanbanStore } from "@/extensions/kanban/store.js";
import { createKanbanRoutes } from "@/extensions/kanban/server-routes.js";
import { createMockExtensionContext } from "../../helpers/mock-ctx.js";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const EXT_DIR = resolve(REPO_ROOT, "src/extensions/kanban");

describe("kanban 扩展清单、图标与路由挂载契约", () => {
    let tempRoot: string;

    beforeEach(() => {
        tempRoot = mkdtempSync(join(tmpdir(), "kanban-manifest-test-"));
    });

    afterEach(() => {
        rmSync(tempRoot, { recursive: true, force: true });
    });

    it("package.json 正确声明 type: module 与 sidebar-page 导航视图", () => {
        const pkgPath = resolve(EXT_DIR, "package.json");
        expect(existsSync(pkgPath)).toBe(true);
        const pkg = JSON.parse(readFileSync(pkgPath, "utf-8"));

        expect(pkg.name).toBe("kanban");
        expect(pkg.type).toBe("module");
        expect(pkg.pi?.extensions).toContain("./index.ts");

        const views = pkg.pi?.views ?? [];
        expect(views).toHaveLength(1);
        const boardView = views[0];
        expect(boardView.id).toBe("board");
        expect(boardView.slot).toBe("sidebar-page");
        expect(boardView.mode).toBe("bundle");
        expect(boardView.src).toBe("./ui-src/kanban-page.ts");
        expect(boardView.entry).toBe("./ui/kanban-page.mjs");
        expect(boardView.icon).toBe("./ui/kanban-icon.svg");
        expect(boardView.order).toBe(35);
        expect(boardView.label).toEqual({ "zh-CN": "看板", "en-US": "Kanban" });
    });

    it("自定义侧边栏 SVG 图标存在且包含三个看板列矩形", () => {
        const svgPath = resolve(EXT_DIR, "ui/kanban-icon.svg");
        expect(existsSync(svgPath)).toBe(true);
        const raw = readFileSync(svgPath, "utf-8");

        expect(raw).toContain("<svg");
        expect(raw).toContain('viewBox="0 0 24 24"');
        const rectMatches = raw.match(/<rect\b/g) ?? [];
        expect(rectMatches).toHaveLength(3);
    });

    it("activate 正确导出 extension 与 server.mountRoutes 并可响应 /boards 请求", async () => {
        expect(extension.name).toBe("kanban");
        const activation = activate(createMockExtensionContext({
            id: "kanban",
            dataRoot: tempRoot,
            overrides: {
                paths: { dataDir: join(tempRoot, "data", "kanban") },
            },
        }));
        expect(activation.extension.name).toBe("kanban");
        expect(typeof activation.server?.mountRoutes).toBe("function");
        expect(activation.contributions?.eventNames).toContain("ext.kanban_changed");

        const app = new Hono();
        activation.server!.mountRoutes!(app, "/api/extensions/kanban");
        const okRes = await app.request("/api/extensions/kanban/boards");
        expect(okRes.status).toBe(200);

        const tempStore = createKanbanStore(join(tempRoot, "boards-direct.json"));
        const directApp = new Hono();
        directApp.route("/api/extensions/kanban", createKanbanRoutes(tempStore));
        const directOk = await directApp.request("/api/extensions/kanban/boards");
        expect(directOk.status).toBe(200);
    });
});
