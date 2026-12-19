/**
 * /permission 命令契约测试（v1.2：会话模式的命令面）。
 *
 * 契约：
 * - 无参 → 回显当前档 + 用法（无 doc → autonomous，GET /mode 同语义）；
 * - 三档白名单（大小写不敏感）→ 经 applySessionPermissionMode 落账 + 确认回执；
 * - 非法档位 → 400 不落账；会话不存在 → 404。
 * sessionOps mock：withAgentDocs 直驱 harness（server-routes.test.ts 同款替身）。
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { commands } from "@/extensions/permission-gate/index.js";
import { PermissionModeDoc } from "@/extensions/permission-gate/mode.js";
import { configurePermissionServerRoutes } from "@/extensions/permission-gate/server-routes.js";

const store = {
    modeDoc: undefined as { mode: string } | undefined,
    meta: {} as object | undefined,
    boom: false,
    harness: { snapshot: async () => undefined, commit: async () => {} } as Record<string, unknown>,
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
    configurePermissionServerRoutes({
        withAgentDocs: vi.fn(async (_agentId: string, job: (h: unknown) => Promise<unknown>) => {
            if (store.boom) throw new Error("agent boom");
            return job(store.harness);
        }) as never,
        readMeta: vi.fn(async () => store.meta) as never,
    });
});

/** 取 permission 命令条目（未导出即测试失败：命令面不存在）。 */
function permissionCommand() {
    const entry = commands.find(c => c.name === "permission");
    if (!entry) throw new Error("permission command not exported");
    return entry;
}

/** 直驱命令处理器（分发层语义：args 已 trim）。 */
async function runCommand(sessionId: string, args: string) {
    return permissionCommand().handler(sessionId, args);
}

describe("/permission 命令声明", () => {
    it("index.ts 导出小写规范名 permission + 面向用户的描述", () => {
        const entry = permissionCommand();
        expect(entry.name).toBe("permission");
        expect(entry.description.length).toBeGreaterThan(0);
    });
});

describe("/permission（无参：回显当前档 + 用法）", () => {
    it("无 doc → 当前 autonomous，用法含三档", async () => {
        const result = await runCommand("test-agent-42", "");
        expect(result.handled).toBe(true);
        expect(result.error).toBeUndefined();
        expect(result.message).toContain("autonomous");
        expect(result.message).toContain("careful");
        expect(result.message).toContain("full");
        expect(result.data).toEqual({ mode: "autonomous" });
    });

    it("doc 为 careful → 回显 careful", async () => {
        store.modeDoc = { mode: "careful" };
        const result = await runCommand("test-agent-42", "   ");
        expect(result.handled).toBe(true);
        expect(result.data).toEqual({ mode: "careful" });
        expect(result.message).toContain("careful");
    });

    it("会话不存在 → 404 错误回执", async () => {
        store.meta = undefined;
        const result = await runCommand("test-agent-42", "");
        expect(result.handled).toBe(true);
        expect(result.error).toBeDefined();
        expect(result.statusCode).toBe(404);
    });
});

describe("/permission <mode>（切档）", () => {
    it("full → 落账 + 确认回执", async () => {
        const result = await runCommand("test-agent-42", "full");
        expect(result.handled).toBe(true);
        expect(result.error).toBeUndefined();
        expect(store.modeDoc).toEqual({ mode: "full" });
        expect(result.message).toContain("full");
        expect(result.data).toEqual({ mode: "full" });
    });

    it("careful → 落账 + 确认回执", async () => {
        const result = await runCommand("test-agent-42", "careful");
        expect(store.modeDoc).toEqual({ mode: "careful" });
        expect(result.data).toEqual({ mode: "careful" });
    });

    it("已 careful → 切回 autonomous → 落账 autonomous", async () => {
        store.modeDoc = { mode: "careful" };
        const result = await runCommand("test-agent-42", "autonomous");
        expect(store.modeDoc).toEqual({ mode: "autonomous" });
        expect(result.data).toEqual({ mode: "autonomous" });
    });

    it("大小写不敏感（FULL）→ 落账 full", async () => {
        const result = await runCommand("test-agent-42", "FULL");
        expect(result.handled).toBe(true);
        expect(store.modeDoc).toEqual({ mode: "full" });
    });

    it("非法档位 → 400 不落账，错误信息列出可用档", async () => {
        const result = await runCommand("test-agent-42", "yolo");
        expect(result.handled).toBe(true);
        expect(result.error).toBeDefined();
        expect(result.error).toContain("careful");
        expect(result.statusCode).toBe(400);
        expect(store.modeDoc).toBeUndefined();
    });

    it("会话不存在 → 404 不落账", async () => {
        store.meta = undefined;
        const result = await runCommand("test-agent-42", "full");
        expect(result.handled).toBe(true);
        expect(result.statusCode).toBe(404);
        expect(store.modeDoc).toBeUndefined();
    });

    it("乱串 sessionId → 错误回执（不抛出）", async () => {
        const result = await runCommand("garbage", "full");
        expect(result.handled).toBe(true);
        expect(result.error).toBeDefined();
    });

    it("读链抛错 → 500 错误回执（不抛出）", async () => {
        store.boom = true;
        const result = await runCommand("test-agent-42", "");
        expect(result.handled).toBe(true);
        expect(result.error).toBeDefined();
        expect(result.statusCode).toBe(500);
    });
});
