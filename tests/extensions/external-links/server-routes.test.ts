/**
 * external-links 服务路由测试：GET /links 是侧边栏悬浮菜单的只读数据源。
 * 路由无副作用依赖（只读存储层），真实 tmpdir 走真实文件。
 */
import { mkdtempSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";

const tempRoot = vi.hoisted(() => {
    const fs = require("node:fs");
    const os = require("node:os");
    const path = require("node:path");
    return fs.mkdtempSync(path.join(os.tmpdir(), "external-links-routes-test-"));
});

import { createExternalLinksRoutes } from "@/extensions/external-links/index.js";
import { configureExternalLinks, saveExternalLinks } from "@/extensions/external-links/links.js";

const linksDir = join(tempRoot, "extension-data", "external-links");
const linksFile = join(linksDir, "external-links.json");
configureExternalLinks({ dataDir: linksDir, warn: vi.fn() });

function buildApp(): Hono {
    const app = new Hono();
    app.route("/api/extensions/external-links", createExternalLinksRoutes());
    return app;
}

beforeEach(() => {
    if (existsSync(linksFile)) rmSync(linksFile);
});

afterAll(() => {
    rmSync(tempRoot, { recursive: true, force: true });
});

describe("external-links server routes", () => {
    it("GET /links 空存储返回空列表", async () => {
        const res = await buildApp().request("/api/extensions/external-links/links");
        expect(res.status).toBe(200);
        await expect(res.json()).resolves.toEqual({ ok: true, payload: { links: [] } });
    });

    it("GET /links 返回存量链接（id/name/url 原样透出）", async () => {
        const links = [
            { id: "id-1", name: "A", url: "https://a.com", createdAt: 1 },
            { id: "id-2", name: "", url: "https://b.com", createdAt: 2 },
        ];
        saveExternalLinks(links);

        const res = await buildApp().request("/api/extensions/external-links/links");
        expect(res.status).toBe(200);
        await expect(res.json()).resolves.toEqual({ ok: true, payload: { links } });
    });
});
