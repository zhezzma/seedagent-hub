/**
 * external-links 路由注册入口测试：activate(ctx) 挂载 GET /links 与 /settings 路由。
 */
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import type { ExtensionContext } from "@seedagent/sdk";
import { activate } from "@/extensions/external-links/index.js";

describe("external-links routes registration", () => {
    it("activate(ctx) 返回 server 并打通 GET /links 与 GET /settings", async () => {
        const activation = activate({
            paths: { dataDir: join("/tmp/external-links-routes-test", "extension-data", "external-links") },
            log: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() },
        } as unknown as ExtensionContext);

        expect(activation.server?.mountRoutes).toBeDefined();

        const app = new Hono();
        await activation.server!.mountRoutes!(app, "/api/extensions/external-links");

        const linksRes = await app.request("/api/extensions/external-links/links");
        expect(linksRes.status).toBe(200);

        const settingsRes = await app.request("/api/extensions/external-links/settings");
        expect(settingsRes.status).toBe(200);
    });
});
