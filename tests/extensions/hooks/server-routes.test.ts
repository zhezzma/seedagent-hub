/**
 * hooks CRUD 路由契约测试（Task 3）。
 *
 * 挂载点：/api/extensions/hooks（GET /、POST /、PUT /:id、DELETE /:id）。
 * mock 方式同 tests/extensions/hooks/store.test.ts（内存 configManager）。
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const state = { config: {} as Record<string, unknown> };
const configApi = {
    get: () => (Object.keys(state.config).length > 0 ? state.config : undefined),
    update: (updater: (cur: Record<string, unknown>) => Record<string, unknown>) => {
        state.config = updater({ ...state.config });
        return state.config;
    },
};
const logger = { warn: vi.fn(), error: vi.fn(), info: vi.fn() };

import { Hono } from "hono";
import { createHookRoutes } from "@/extensions/hooks/server-routes.js";

const app = new Hono().route("/", createHookRoutes({ config: configApi as never, log: logger as never }));

const validBody = { event: "PreToolUse", runMode: "shell", command: "echo hi" };

function json(body: unknown, method = "POST"): RequestInit {
    return { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) };
}

beforeEach(() => {
    state.config = {};
});

describe("hooks CRUD 路由", () => {
    it("GET / → 空列表", async () => {
        const res = await app.request("/");
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({ ok: true, payload: { hooks: [] } });
    });

    it("POST / 合法 → 201 且返回带 id 的条目", async () => {
        const res = await app.request("/", json(validBody));
        expect(res.status).toBe(201);
        const body = await res.json();
        expect(body.ok).toBe(true);
        expect(typeof body.payload.id).toBe("string");
        expect(body.payload.command).toBe("echo hi");
    });

    it("POST / custom:[1] → 400 + 非空 error", async () => {
        const res = await app.request("/", json({ ...validBody, custom: [1] }));
        expect(res.status).toBe(400);
        const body = await res.json();
        expect(body.ok).toBe(false);
        expect(typeof body.error).toBe("string");
        expect(body.error.length).toBeGreaterThan(0);
    });

    it("POST / 非 JSON body → 400", async () => {
        const res = await app.request("/", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: "not json",
        });
        expect(res.status).toBe(400);
    });

    it("PUT /:id 未知 → 404", async () => {
        const res = await app.request("/no-such-id", json(validBody, "PUT"));
        expect(res.status).toBe(404);
    });

    it("PUT /:id 合法 → 200 且已更新", async () => {
        const created = await app.request("/", json(validBody));
        const { payload } = await created.json();
        const res = await app.request(`/${payload.id}`, json({ ...validBody, command: "echo bye" }, "PUT"));
        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body.payload.command).toBe("echo bye");
        const list = await app.request("/");
        const { payload: listPayload } = await list.json();
        expect(listPayload.hooks).toHaveLength(1);
        expect(listPayload.hooks[0].command).toBe("echo bye");
    });

    it("DELETE /:id → 200；再次 DELETE → 404", async () => {
        const created = await app.request("/", json(validBody));
        const { payload } = await created.json();
        const res = await app.request(`/${payload.id}`, { method: "DELETE" });
        expect(res.status).toBe(200);
        const res2 = await app.request(`/${payload.id}`, { method: "DELETE" });
        expect(res2.status).toBe(404);
    });

    it("B8-08: PUT /:id 禁用存量未加引号 Windows 路径钩子（enabled: false）返回 200；POST 与 enabled: true 仍 400", async () => {
        const badPathBody = {
            event: "PreToolUse",
            runMode: "shell",
            shell: "/bin/bash",
            command: "powershell -File D:\\scripts\\guard.ps1",
        };
        // POST / 无论是否 enabled 均保持校验
        const postRes = await app.request("/", json({ ...badPathBody, enabled: false }));
        expect(postRes.status).toBe(400);

        // 预置存量坏路径钩子（模拟升级前已落盘的配置）
        const legacyId = "legacy-bad-path";
        state.config = {
            version: 1,
            hooks: [
                {
                    id: legacyId,
                    enabled: true,
                    event: "PreToolUse",
                    runMode: "shell",
                    command: badPathBody.command,
                    args: [],
                    shell: "/bin/bash",
                    matcher: "",
                    background: false,
                    timeoutSec: 60,
                    statusMessage: "",
                    agents: "*",
                    createdAt: "2026-01-01T00:00:00.000Z",
                    updatedAt: "2026-01-01T00:00:00.000Z",
                },
            ],
        };

        // 禁用存量坏路径钩子 → 200 放行
        const disableRes = await app.request(`/${legacyId}`, json({ ...badPathBody, enabled: false }, "PUT"));
        expect(disableRes.status).toBe(200);
        const disabledJson = await disableRes.json();
        expect(disabledJson.payload.enabled).toBe(false);

        // 重新启用坏路径钩子（enabled: true）→ 仍 400 拦截
        const enableRes = await app.request(`/${legacyId}`, json({ ...badPathBody, enabled: true }, "PUT"));
        expect(enableRes.status).toBe(400);
    });
});
