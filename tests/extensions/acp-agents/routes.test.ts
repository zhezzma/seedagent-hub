/**
 * acp-agents 入口 activate(ctx) 形状与路由挂载验证。
 */
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { ExtensionContext } from "@seedagent/sdk";
import { activate } from "@/extensions/acp-agents/index.js";

describe("acp-agents activate(ctx) routes", () => {
    it("返回 server.mountRoutes 并挂载到约定 basePath，释放后无泄漏", async () => {
        const disposers: Array<() => void | Promise<void>> = [];
        const activation = await activate({
            config: {
                get: () => ({}),
                update: (fn: (c: Record<string, unknown>) => Record<string, unknown>) => fn({}),
                host: () => ({ serverPort: 3000, disabledExtensions: [] }),
                onChange: () => () => {},
            },
            paths: {
                dataDir: join(tmpdir(), "acp-routes-data"),
                logsDir: join(tmpdir(), "acp-routes-logs"),
                vendorDir: (s = "") => join(tmpdir(), "acp-routes-vendor", s),
            },
            log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
            onDispose: (fn: () => void | Promise<void>) => {
                disposers.push(fn);
                return () => {};
            },
        } as unknown as ExtensionContext);

        try {
            expect(activation.server?.extractPathAgents).toBe(false);
            const mounted: Array<[string, { request: unknown }]> = [];
            const app = { route: (basePath: string, sub: { request: unknown }) => mounted.push([basePath, sub]) };
            activation.server!.mountRoutes!(app as never, "/api/extensions/acp-agents");
            expect(mounted).toHaveLength(2);
            expect(mounted[0][0]).toBe("/api/extensions/acp-agents");
            expect(mounted[1][0]).toBe("/api/extensions/acp-agents");
            expect(typeof mounted[0][1].request).toBe("function");
            expect(typeof mounted[1][1].request).toBe("function");
        } finally {
            await activation.server?.onStop?.();
            for (const fn of disposers.reverse()) await fn();
        }
    });
});
