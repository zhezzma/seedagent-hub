import { describe, expect, it, beforeEach, afterEach, vi } from "vitest";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Hono } from "hono";
import { setMcpServerContext } from "@/extensions/mcp-server/ctx.js";
import * as mcpConfigMod from "@/extensions/mcp-server/config.js";
import * as mcpToolsetMod from "@/extensions/mcp-server/toolset.js";
import {
    MCP_SERVER_EXTENSION_ID,
    type McpServerConfig,
} from "@/extensions/mcp-server/config.js";
import { mountMcpPublicRoutes, createMcpServerAdminRoutes } from "@/extensions/mcp-server/http-routes.js";
import { McpOAuthStore } from "@/extensions/mcp-server/auth.js";
import { mcpAuditLog } from "@/extensions/mcp-server/audit.js";
import { createMockExtensionContext } from "../../helpers/mock-ctx.js";

const TEST_SECRET = "test-secret-key-0123456789abcdef";

function makeConfig(rootDir: string, overrides: Partial<McpServerConfig> = {}): McpServerConfig {
    return {
        secretKey: TEST_SECRET,
        allowedRoots: [rootDir],
        allowedAgentWorkspaces: [],
        publicOrigin: "",
        allowOAuth: true,
        includeAgentsMd: true,
        defaultShellTimeoutSec: 30,
        permissions: {
            allowRead: true,
            allowWrite: true,
            allowDelete: true,
            allowShell: true,
            allowCodemode: true,
            allowAgents: false,
            ...(overrides.permissions ?? {}),
        },
        ...overrides,
        ...(overrides.permissions
            ? {
                  permissions: {
                      allowRead: true,
                      allowWrite: true,
                      allowDelete: true,
                      allowShell: true,
                      allowCodemode: true,
                      allowAgents: false,
                      ...overrides.permissions,
                  },
              }
            : {}),
    };
}

describe("mcp-server Streamable HTTP protocol & pi tool integration", () => {
    let baseTmp: string;
    let workDir: string;
    let outsideDir: string;
    let currentConfig: McpServerConfig;
    let disabledExtensions: string[];
    let app: Hono;
    let oauthStore: McpOAuthStore;

    async function rpc(
        method: string,
        params: Record<string, unknown> = {},
        opts: { path?: string; headers?: Record<string, string>; id?: number | null } = {},
    ) {
        const urlPath = opts.path ?? `/mcp/${currentConfig.secretKey}`;
        const body: Record<string, unknown> = { jsonrpc: "2.0", method, params };
        if (opts.id !== null) body.id = opts.id ?? 1;
        return app.request(urlPath, {
            method: "POST",
            headers: {
                "content-type": "application/json",
                accept: "application/json, text/event-stream",
                ...(opts.headers ?? {}),
            },
            body: JSON.stringify(body),
        });
    }

    beforeEach(() => {
        mcpAuditLog.clear();
        baseTmp = mkdtempSync(join(tmpdir(), "mcp-server-proto-"));
        workDir = join(baseTmp, "project");
        outsideDir = join(baseTmp, "outside");
        mkdirSync(join(workDir, "src"), { recursive: true });
        mkdirSync(outsideDir, { recursive: true });
        writeFileSync(join(workDir, "AGENTS.md"), "# Local Project Rules\nAlways use strict TypeScript.\n", "utf8");
        writeFileSync(join(workDir, "src", "app.ts"), "export const answer = 42;\r\nexport const name = 'seed';\r\n", "utf8");
        writeFileSync(join(outsideDir, "private.txt"), "do not read\n", "utf8");

        currentConfig = makeConfig(workDir);
        disabledExtensions = [];
        oauthStore = new McpOAuthStore(join(baseTmp, "oauth.json"));

        const fakeDataDir = join(baseTmp, "data");
        mkdirSync(fakeDataDir, { recursive: true });
        const mcpCtx = createMockExtensionContext({
            id: MCP_SERVER_EXTENSION_ID,
            dataRoot: fakeDataDir,
            overrides: {
                paths: { dataDir: join(fakeDataDir, "data", MCP_SERVER_EXTENSION_ID), rootDir: fakeDataDir },
                config: {
                    get: () => currentConfig,
                    update: (updater: (cur: Record<string, unknown>) => Record<string, unknown>) => {
                        currentConfig = updater(currentConfig as unknown as Record<string, unknown>) as unknown as McpServerConfig;
                        return currentConfig;
                    },
                    host: () => ({ serverPort: 3000, serverHost: "localhost", shellPath: undefined }),
                },
                agents: {
                    list: () => [],
                    has: () => false,
                    isExtensionDisabled: (id: string) => disabledExtensions.includes(id),
                },
            },
        });
        const mcpHost = mcpCtx.host as unknown as Record<string, unknown>;
        mcpHost.listPublicEndpoints = () => [];
        mcpHost.resolveSafePath = (base: string, rel: string) => join(base, rel || ".");
        (mcpHost.builtinTools as Record<string, unknown>).withDocumentRead = (tool: unknown) => tool;
        (mcpHost.builtinTools as Record<string, unknown>).ls = {
            tool: { name: "ls", description: "ls", parameters: { type: "object", properties: { path: { type: "string" } } } },
            run: async () => ({ text: "app.ts" }),
        };
        (mcpHost.media as Record<string, unknown>).getImagesProcessor = async () => undefined;
        setMcpServerContext(mcpCtx);

        app = new Hono();
        mountMcpPublicRoutes(app, { oauthStore });
        app.route("/api/extensions/mcp-server", createMcpServerAdminRoutes(oauthStore));
    });

    afterEach(() => {
        vi.restoreAllMocks();
        rmSync(baseTmp, { recursive: true, force: true });
    });

    it("authenticates via path, query, x-secret-key, and Bearer; rejects invalid/missing credentials", async () => {
        const noAuth = await rpc("ping", {}, { path: "/mcp" });
        expect(noAuth.status).toBe(401);
        expect(noAuth.headers.get("www-authenticate")).toContain("oauth-protected-resource");

        const badPath = await rpc("ping", {}, { path: "/mcp/wrong-secret" });
        expect(badPath.status).toBe(401);

        const okPath = await rpc("ping", {}, { path: `/mcp/${TEST_SECRET}` });
        expect(okPath.status).toBe(200);

        const okQuery = await rpc("ping", {}, { path: `/mcp?secret-key=${TEST_SECRET}` });
        expect(okQuery.status).toBe(200);

        const okHeader = await rpc("ping", {}, { path: "/mcp", headers: { "x-secret-key": TEST_SECRET } });
        expect(okHeader.status).toBe(200);

        const okBearer = await rpc("ping", {}, { path: "/mcp", headers: { authorization: `Bearer ${TEST_SECRET}` } });
        expect(okBearer.status).toBe(200);
    });

    it("handles initialize (with AGENTS.md & codemode hints), notifications (202), GET (405), DELETE (204), CORS, trailing slash, and disable gate (404)", async () => {
        const initRes = await rpc(
            "initialize",
            { protocolVersion: "2025-11-25" },
            { headers: { origin: "https://gemini.google.com" } },
        );
        expect(initRes.status).toBe(200);
        // P1-3: c.newResponse 必须保留 setMcpCorsHeaders 写入的 CORS 头（固定 * 避免反射任意 Origin）
        expect(initRes.headers.get("access-control-allow-origin")).toBe("*");
        expect(initRes.headers.get("access-control-expose-headers")).toContain("MCP-Protocol-Version");

        const initJson = (await initRes.json()) as { result: { protocolVersion: string; instructions: string; serverInfo: { name: string } } };
        expect(initJson.result.protocolVersion).toBe("2025-11-25");
        expect(initJson.result.serverInfo.name).toBe("seedagent-mcp-server");
        expect(initJson.result.instructions).toContain("Always use strict TypeScript.");
        expect(initJson.result.instructions).toContain("codemode");

        // P1-3: 尾部斜杠兼容 + 非法协议版本头不原样反射
        const trailingRes = await rpc("ping", {}, {
            path: `/mcp/${TEST_SECRET}/`,
            headers: { "mcp-protocol-version": "9999-evil-header" },
        });
        expect(trailingRes.status).toBe(200);
        expect(trailingRes.headers.get("mcp-protocol-version")).toBe("2025-11-25");

        // P0-2: allowRead=false 时不得注入 AGENTS.md
        currentConfig = makeConfig(workDir, {
            permissions: {
                allowRead: false,
                allowWrite: false,
                allowDelete: false,
                allowShell: false,
                allowCodemode: false,
                allowAgents: false,
            },
        });
        const noReadInit = await (await rpc("initialize", { protocolVersion: "2025-11-25" })).json() as any;
        expect(noReadInit.result.instructions).not.toContain("Always use strict TypeScript.");

        // P0-2: AGENTS.md 若为指向外部的符号链接，不得被读取
        currentConfig = makeConfig(workDir);
        rmSync(join(workDir, "AGENTS.md"));
        let symlinkCreated = false;
        try {
            symlinkSync(join(outsideDir, "private.txt"), join(workDir, "AGENTS.md"));
            symlinkCreated = true;
        } catch {
            // Windows 无 symlink 权限时跳过
        }
        if (symlinkCreated) {
            const symInit = await (await rpc("initialize", { protocolVersion: "2025-11-25" })).json() as any;
            expect(symInit.result.instructions).not.toContain("do not read");
        }

        // P2-6: 超过上限的 JSON-RPC batch 被拒绝
        const oversizedBatch = Array.from({ length: 51 }, (_, i) => ({ jsonrpc: "2.0", id: i + 1, method: "ping" }));
        const batchRes = await app.request(`/mcp/${TEST_SECRET}`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(oversizedBatch),
        });
        const batchJson = (await batchRes.json()) as { error?: { code: number } };
        expect(batchJson.error?.code).toBe(-32600);

        const notifRes = await rpc("notifications/initialized", {}, { id: null });
        expect(notifRes.status).toBe(202);

        const getRes = await app.request(`/mcp/${TEST_SECRET}`, { method: "GET" });
        expect(getRes.status).toBe(405);

        const delRes = await app.request(`/mcp/${TEST_SECRET}`, { method: "DELETE" });
        expect(delRes.status).toBe(204);

        // /mcp/oauth 保留段不得被 /mcp/:secret 误吞返 401，应返 404
        const oauthBareRes = await app.request("/mcp/oauth", { method: "GET" });
        expect(oauthBareRes.status).toBe(404);
        const oauthSlashRes = await app.request("/mcp/oauth/", { method: "POST" });
        expect(oauthSlashRes.status).toBe(404);

        disabledExtensions = [MCP_SERVER_EXTENSION_ID];
        const disabledRes = await rpc("ping");
        expect(disabledRes.status).toBe(404);
    });

    it("dynamically filters tools/list by permission toggles (including edit requiring allowRead)", async () => {
        currentConfig = makeConfig(workDir, {
            permissions: {
                allowRead: true,
                allowWrite: false,
                allowDelete: false,
                allowShell: false,
                allowCodemode: false,
                allowAgents: false,
            },
        });
        const roRes = await rpc("tools/list");
        const roJson = (await roRes.json()) as { result: { tools: Array<{ name: string }> } };
        const roNames = roJson.result.tools.map((t) => t.name);
        expect(roNames).toEqual(expect.arrayContaining(["list_roots", "read", "ls", "find", "grep"]));
        expect(roNames).not.toContain("write");
        expect(roNames).not.toContain("edit");
        expect(roNames).not.toContain("delete_path");
        expect(roNames).not.toContain("bash");
        expect(roNames).not.toContain("codemode");

        // P2-3: 仅开 allowWrite 而关 allowRead 时，edit 不应暴露
        currentConfig = makeConfig(workDir, {
            permissions: {
                allowRead: false,
                allowWrite: true,
                allowDelete: false,
                allowShell: false,
                allowCodemode: false,
                allowAgents: false,
            },
        });
        const woRes = await rpc("tools/list");
        const woNames = ((await woRes.json()) as { result: { tools: Array<{ name: string }> } }).result.tools.map((t) => t.name);
        expect(woNames).toContain("write");
        expect(woNames).not.toContain("edit");

        // 尝试直调被关闭的工具应被拒绝
        const callRead = await rpc("tools/call", { name: "read", arguments: { path: "src/app.ts" } });
        const callReadJson = (await callRead.json()) as { error?: { code: number } };
        expect(callReadJson.error?.code).toBe(-32602);
    });

    it("lazily caches resolveEffectiveRoots and buildMcpToolset once per JSON-RPC batch", async () => {
        const rootsSpy = vi.spyOn(mcpConfigMod, "resolveEffectiveRoots");
        const toolsetSpy = vi.spyOn(mcpToolsetMod, "buildMcpToolset");

        // 1. 纯 ping batch 不触发 roots/toolset 计算（懒加载）
        const pingBatch = [
            { jsonrpc: "2.0", id: 1, method: "ping" },
            { jsonrpc: "2.0", id: 2, method: "ping" },
        ];
        const pingRes = await app.request(`/mcp/${TEST_SECRET}`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(pingBatch),
        });
        expect(pingRes.status).toBe(200);
        expect(rootsSpy).toHaveBeenCalledTimes(0);
        expect(toolsetSpy).toHaveBeenCalledTimes(0);

        // 2. 混合 initialize + tools/list + 多次 tools/call 的 batch 仅解析一次 roots 与一次 toolset
        const mixedBatch = [
            { jsonrpc: "2.0", id: 10, method: "initialize", params: { protocolVersion: "2025-11-25" } },
            { jsonrpc: "2.0", id: 11, method: "tools/list", params: {} },
            { jsonrpc: "2.0", id: 12, method: "tools/call", params: { name: "list_roots", arguments: {} } },
            { jsonrpc: "2.0", id: 13, method: "tools/call", params: { name: "read", arguments: { path: "src/app.ts" } } },
            { jsonrpc: "2.0", id: 14, method: "tools/call", params: { name: "read", arguments: { path: "AGENTS.md" } } },
        ];
        const batchRes = await app.request(`/mcp/${TEST_SECRET}`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(mixedBatch),
        });
        expect(batchRes.status).toBe(200);
        const batchJson = (await batchRes.json()) as Array<{ id: number; result?: any; error?: any }>;
        expect(batchJson).toHaveLength(5);
        expect(batchJson.map((r) => r.id)).toEqual([10, 11, 12, 13, 14]);
        expect(batchJson[0].result?.serverInfo?.name).toBe("seedagent-mcp-server");
        expect(Array.isArray(batchJson[1].result?.tools)).toBe(true);
        expect(batchJson[2].result?.content?.[0]?.text).toContain("project");
        expect(batchJson[3].result?.content?.[0]?.text).toContain("answer = 42");
        expect(batchJson[4].result?.content?.[0]?.text).toContain("Local Project Rules");

        expect(rootsSpy).toHaveBeenCalledTimes(1);
        expect(toolsetSpy).toHaveBeenCalledTimes(1);
    });

    it("enforces architectural boundary: zero cross-extension imports inside src/extensions/mcp-server", () => {
        const extDir = resolve(process.cwd(), "src/extensions/mcp-server");
        const files = readdirSync(extDir).filter((f) => f.endsWith(".ts"));
        expect(files.length).toBeGreaterThan(5);
        for (const file of files) {
            const src = readFileSync(join(extDir, file), "utf8");
            expect(src, `${file} must not import sibling extensions`).not.toMatch(/from\s+["']@\/extensions\/(?!mcp-server)/);
            expect(src, `${file} must not relatively import sibling extensions`).not.toMatch(/from\s+["']\.\.\/(?!\.)/);
        }
    });
});
