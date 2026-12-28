/**
 * permission-gate 会话模式路由契约测试（Task 3）。
 *
 * 挂载点：/api/extensions/permission-gate/:sessionId/mode（GET 读 / POST 写）。
 * - GET：无 doc / 旧库 → autonomous（模式是便利层，缺省即默认档）；
 * - POST：三档白名单；无 busy 门禁（运行中切换 full 是主用例）；
 * - 会话不存在 → 404（SeedMeta 先验，tx.doc 访回即创建不能作存在判据）；
 * - 乱串 sessionId → 400；读链抛错 → 500。
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import { activate } from "@/extensions/permission-gate/index.js";
import {
    applySessionPermissionMode,
    configurePermissionServerRoutes,
    createPermissionModeRoutes,
} from "@/extensions/permission-gate/server-routes.js";
import { PermissionModeDoc } from "@/extensions/permission-gate/mode.js";
import { createMockExtensionContext } from "../../helpers/mock-ctx.js";

const store = {
    modeDoc: undefined as { mode: string } | undefined,
    meta: {} as object | undefined,
    boom: false,
    harness: { snapshot: async () => undefined, commit: async () => {} } as Record<string, unknown>,
};

const sessionsMock = {
    withAgentDocs: vi.fn(async (_agentId: string, job: (h: unknown) => Promise<unknown>) => {
        if (store.boom) throw new Error("agent boom");
        return job(store.harness);
    }),
    readMeta: vi.fn(async () => store.meta),
};

beforeEach(() => {
    store.modeDoc = undefined;
    store.meta = {};
    store.boom = false;
    store.harness.snapshot = async (token: unknown) => {
        if (token === PermissionModeDoc) return store.modeDoc;
        return undefined;
    };
    store.harness.commit = async (fn: (tx: unknown) => Promise<void>) =>
        fn({
            doc: async () => {
                store.modeDoc ??= { mode: "autonomous" };
                return store.modeDoc;
            },
        });
    configurePermissionServerRoutes(sessionsMock as never);
});

const app = new Hono();
app.route("/", createPermissionModeRoutes());

describe("GET /:sessionId/mode", () => {
    it("无 doc → 200 autonomous", async () => {
        const res = await app.request("/test-agent-42/mode");
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({ ok: true, payload: { mode: "autonomous" } });
    });

    it("有 doc → 200 回显当前档", async () => {
        store.modeDoc = { mode: "careful" };
        const res = await app.request("/test-agent-42/mode");
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({ ok: true, payload: { mode: "careful" } });
    });

    it("乱串 sessionId → 400", async () => {
        const res = await app.request("/not-a-session/mode");
        expect(res.status).toBe(400);
    });

    it("会话不存在（SeedMeta 缺失）→ 404", async () => {
        store.meta = undefined;
        const res = await app.request("/test-agent-42/mode");
        expect(res.status).toBe(404);
    });

    it("读链抛错 → 500", async () => {
        store.boom = true;
        const res = await app.request("/test-agent-42/mode");
        expect(res.status).toBe(500);
    });
});

describe("POST /:sessionId/mode", () => {
    it("合法档位 → 200 且落账", async () => {
        const res = await app.request("/test-agent-42/mode", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ mode: "full" }),
        });
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({ ok: true, payload: { mode: "full" } });
        expect(store.modeDoc).toEqual({ mode: "full" });
    });

    it("非法档位 → 400，不落账", async () => {
        const res = await app.request("/test-agent-42/mode", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ mode: "yolo" }),
        });
        expect(res.status).toBe(400);
        expect(store.modeDoc).toBeUndefined();
    });

    it("会话不存在 → 404", async () => {
        store.meta = undefined;
        const res = await app.request("/test-agent-42/mode", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ mode: "careful" }),
        });
        expect(res.status).toBe(404);
    });

    it("已 careful → 切回 autonomous → 落账 autonomous", async () => {
        store.modeDoc = { mode: "careful" };
        const res = await app.request("/test-agent-42/mode", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ mode: "autonomous" }),
        });
        expect(res.status).toBe(200);
        expect(store.modeDoc).toEqual({ mode: "autonomous" });
    });
});

describe("applySessionPermissionMode（创建期链路：/chat 首条消息体消费）", () => {
    it("合法档位 → 写入 doc 并返回 ok", async () => {
        const { applySessionPermissionMode } = await import("@/extensions/permission-gate/server-routes.js");
        const result = await applySessionPermissionMode("test-agent-42", "careful");
        expect(result).toBe("ok");
        expect(store.modeDoc).toEqual({ mode: "careful" });
    });

    it("非法档位 → invalid，不落账", async () => {
        const { applySessionPermissionMode } = await import("@/extensions/permission-gate/server-routes.js");
        const result = await applySessionPermissionMode("test-agent-42", "yolo");
        expect(result).toBe("invalid");
        expect(store.modeDoc).toBeUndefined();
    });

    it("会话不存在 → no-session", async () => {
        const { applySessionPermissionMode } = await import("@/extensions/permission-gate/server-routes.js");
        store.meta = undefined;
        const result = await applySessionPermissionMode("test-agent-42", "full");
        expect(result).toBe("no-session");
    });

    it("乱串 sessionId → invalid 同判（decode 失败不复用 400 语义）", async () => {
        const { applySessionPermissionMode } = await import("@/extensions/permission-gate/server-routes.js");
        const result = await applySessionPermissionMode("garbage", "full");
        expect(result).toBe("invalid");
    });
});

describe("chat.prompt.body hook 接线（/chat 随消息体消费扩展自有字段）", () => {
    it("body.permissionMode → 落账所选档", async () => {
        const activation = activate(createMockExtensionContext({
            id: "permission-gate",
            overrides: { sessions: sessionsMock, onDispose: () => () => {} },
        }));
        await activation.hooks!["chat.prompt.body"]!({ sessionId: "test-agent-42", agentId: "test-agent", body: { permissionMode: "full" } } as never);
        expect(store.modeDoc).toEqual({ mode: "full" });
    });

    it("无 permissionMode 字段 → no-op；非法档位 → 不落账", async () => {
        const activation = activate(createMockExtensionContext({
            id: "permission-gate",
            overrides: { sessions: sessionsMock, onDispose: () => () => {} },
        }));
        await activation.hooks!["chat.prompt.body"]!({ sessionId: "test-agent-42", agentId: "test-agent", body: {} } as never);
        expect(store.modeDoc).toBeUndefined();
        await activation.hooks!["chat.prompt.body"]!({ sessionId: "test-agent-42", agentId: "test-agent", body: { permissionMode: "yolo" } } as never);
        expect(store.modeDoc).toBeUndefined();
    });
});
