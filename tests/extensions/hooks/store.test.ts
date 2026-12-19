/**
 * hooks 配置存储测试（Task 3）。
 *
 * store.ts 经 configManager 把钩子条目落在 application.json 的
 * extensions.hooks.hooks 数组（{ version: 1, hooks }）。
 * mock 用内存对象实现 getExtensionConfig / updateExtensionConfig
 * （updater 合并语义，写法同 tests/extensions/scheduler/routes.test.ts）。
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

import { parsedByPosixShell } from "@/extensions/hooks/runner.js";
import {
    createHook,
    deleteHook,
    listHooks,
    updateHook,
    validateHookInput,
    type HookInputBody,
} from "@/extensions/hooks/store.js";

/** 合法输入基底：其余字段缺省，validate 补默认值 */
const base = { event: "PreToolUse", runMode: "shell", command: "echo hi" } as unknown as HookInputBody;

function mustValidate(raw: unknown): HookInputBody {
    const result = validateHookInput(raw);
    if (!result.ok) throw new Error(`unexpected rejection: ${result.message}`);
    return result.value;
}

function resetConfig(hooks?: unknown[]): void {
    state.config = hooks ? { version: 1, hooks } : {};
}

beforeEach(() => {
    resetConfig();
    vi.clearAllMocks();
});

describe("validateHookInput", () => {
    it("缺省字段补默认值", () => {
        const value = mustValidate(base);
        expect(value).toEqual({
            enabled: true,
            event: "PreToolUse",
            runMode: "shell",
            command: "echo hi",
            args: [],
            shell: "",
            matcher: "",
            background: false,
            timeoutSec: 60,
            statusMessage: "",
            agents: "*",
        });
        expect("custom" in value).toBe(false);
    });

    it.each([
        ["未知 event", { ...base, event: "Nope" }],
        ["runMode 非法", { ...base, runMode: "x" }],
        ["command 空", { ...base, command: "" }],
        ["command 只有空白", { ...base, command: "   " }],
        ["command 长度 2001", { ...base, command: "x".repeat(2001) }],
        ["args 101 项", { ...base, args: Array.from({ length: 101 }, (_, i) => `a${i}`) }],
        ["args 含非字符串", { ...base, args: ["ok", 3] }],
        ["timeoutSec 0", { ...base, timeoutSec: 0 }],
        ["timeoutSec 601", { ...base, timeoutSec: 601 }],
        ["timeoutSec 1.5（非整数）", { ...base, timeoutSec: 1.5 }],
        ["statusMessage 长度 201", { ...base, statusMessage: "x".repeat(201) }],
        ["matcher 长度 501", { ...base, matcher: "x".repeat(501) }],
        ["custom 是数组", { ...base, custom: [1] }],
        ["custom 是字符串", { ...base, custom: "x" }],
        ["custom 序列化后超过 16KB", { ...base, custom: { blob: "x".repeat(17000) } }],
        ["agents 空数组", { ...base, agents: [] }],
        ["agents 含非字符串", { ...base, agents: [1] }],
    ])("拒绝：%s", (_name, raw) => {
        const result = validateHookInput(raw);
        expect(result.ok).toBe(false);
        if (!result.ok) expect(result.message.length).toBeGreaterThan(0);
    });

    it("ServerStop timeoutSec 31 → 拒绝；30 → 通过", () => {
        expect(validateHookInput({ ...base, event: "ServerStop", timeoutSec: 31 }).ok).toBe(false);
        expect(validateHookInput({ ...base, event: "ServerStop", timeoutSec: 30 }).ok).toBe(true);
    });

    it("ServerStart 强制 agents=*, matcher 空, background=true", () => {
        const value = mustValidate({
            ...base,
            event: "ServerStart",
            agents: ["a1"],
            matcher: "bash",
            background: false,
        });
        expect(value.agents).toBe("*");
        expect(value.matcher).toBe("");
        expect(value.background).toBe(true);
    });

    it("ServerStop 强制 background=false", () => {
        const value = mustValidate({ ...base, event: "ServerStop", timeoutSec: 30, background: true });
        expect(value.background).toBe(false);
    });

    it("process 模式强制 background=false", () => {
        const value = mustValidate({ ...base, runMode: "process", background: true });
        expect(value.background).toBe(false);
    });

    describe("script 模式校验与强制规则", () => {
        const scriptBase = { event: "PreToolUse", runMode: "script" };

        it.each([
            "/scripts/guard.js",
            "/scripts/guard.cjs",
            "/scripts/guard.mjs",
            "/scripts/guard.ts",
            "/scripts/guard.cts",
            "/scripts/guard.mts",
            "~/scripts/guard.ts",
            "file:///D:/scripts/guard.js",
        ])("允许合法脚本路径：%s", (command) => {
            const value = mustValidate({ ...scriptBase, command });
            expect(value.runMode).toBe("script");
            expect(value.command).toBe(command);
        });

        // 盘符路径只在对 win32 路径语义有意义的平台上是绝对路径（Linux CI 上 D:\… 会被 400）
        it.runIf(process.platform === "win32").each([
            "D:\\scripts\\guard.ts",
            "D:/scripts/guard.mts",
        ])("允许 Windows 盘符脚本路径：%s", (command) => {
            const value = mustValidate({ ...scriptBase, command });
            expect(value.runMode).toBe("script");
            expect(value.command).toBe(command);
        });

        it.each([
            ["扩展名 .sh", "/scripts/guard.sh", "脚本路径必须以 .js/.cjs/.mjs/.ts/.cts/.mts 结尾"],
            ["扩展名 .py", "/scripts/guard.py", "脚本路径必须以 .js/.cjs/.mjs/.ts/.cts/.mts 结尾"],
            ["无后缀", "/scripts/guard", "脚本路径必须以 .js/.cjs/.mjs/.ts/.cts/.mts 结尾"],
            ["大写扩展名 .TS（Node 按小写扩展名判定模块格式）", "/scripts/GUARD.TS", "脚本路径必须以 .js/.cjs/.mjs/.ts/.cts/.mts 结尾"],
            ["大写扩展名 .JS", "/scripts/GUARD.JS", "脚本路径必须以 .js/.cjs/.mjs/.ts/.cts/.mts 结尾"],
            ["大写扩展名 .MJS", "/scripts/GUARD.MJS", "脚本路径必须以 .js/.cjs/.mjs/.ts/.cts/.mts 结尾"],
            ["双引号包裹", '"D:\\scripts\\guard.ts"', "脚本路径首尾不能带引号"],
            ["单引号包裹", "'/scripts/guard.js'", "脚本路径首尾不能带引号"],
            ["相对路径 ./", "./guard.ts", "脚本路径必须是绝对路径（或以 ~/ 开头）"],
            ["相对路径裸文件名", "guard.ts", "脚本路径必须是绝对路径（或以 ~/ 开头）"],
            ["相对路径子目录", "scripts/guard.js", "脚本路径必须是绝对路径（或以 ~/ 开头）"],
        ])("拒绝：%s", (_name, command, expectedMessage) => {
            const result = validateHookInput({ ...scriptBase, command });
            expect(result.ok).toBe(false);
            if (!result.ok) expect(result.message).toBe(expectedMessage);
        });

        it("script 模式普通事件强制 background=false，ServerStart 仍强制 background=true", () => {
            const normal = mustValidate({ ...scriptBase, command: "/scripts/guard.ts", background: true });
            expect(normal.background).toBe(false);

            const start = mustValidate({
                ...scriptBase,
                event: "ServerStart",
                command: "/scripts/guard.ts",
                background: false,
            });
            expect(start.background).toBe(true);
            expect(start.agents).toBe("*");
            expect(start.matcher).toBe("");
        });

        it("parsedByPosixShell 对 script 模式恒返回 false", () => {
            expect(parsedByPosixShell({ runMode: "script", shell: "" })).toBe(false);
            expect(parsedByPosixShell({ runMode: "script", shell: "bash" })).toBe(false);
        });
    });
});

describe("create/update/delete 往返", () => {
    it("create 带时间与 id 且 list 可见", () => {
        const created = createHook(configApi as never, mustValidate(base));
        expect(created.id).toBeTruthy();
        expect(created.createdAt).toBeTruthy();
        expect(created.updatedAt).toBeTruthy();
        expect(listHooks(configApi as never, logger as never).map((h) => h.id)).toEqual([created.id]);
    });

    it("update 改 command，updatedAt 变、createdAt 不变；未知 id → undefined", async () => {
        const created = createHook(configApi as never, mustValidate(base));
        await new Promise((r) => setTimeout(r, 10));

        const updated = updateHook(configApi as never, created.id, mustValidate({ ...base, command: "echo bye" }));
        expect(updated).toBeDefined();
        expect(updated!.command).toBe("echo bye");
        expect(updated!.updatedAt).not.toBe(created.updatedAt);
        expect(updated!.createdAt).toBe(created.createdAt);
        expect(listHooks(configApi as never, logger as never)[0]!.command).toBe("echo bye");

        expect(updateHook(configApi as never, "no-such-id", mustValidate(base))).toBeUndefined();
    });

    it("delete 返回 true，list 清空；再 delete 返回 false", () => {
        const created = createHook(configApi as never, mustValidate(base));
        expect(deleteHook(configApi as never, created.id)).toBe(true);
        expect(listHooks(configApi as never, logger as never)).toEqual([]);
        expect(deleteHook(configApi as never, created.id)).toBe(false);
    });
});

describe("listHooks 坏条目跳过", () => {
    it("坏条目跳过 + warn，合法条目正常返回", () => {
        resetConfig([
            { id: "bad" },
            {
                id: "good",
                event: "PreToolUse",
                runMode: "shell",
                command: "echo hi",
                createdAt: "2026-11-14T00:00:00.000Z",
                updatedAt: "2026-11-14T00:00:00.000Z",
            },
        ]);
        const hooks = listHooks(configApi as never, logger as never);
        expect(hooks.map((h) => h.id)).toEqual(["good"]);
        expect(hooks[0]!.command).toBe("echo hi");
        expect(logger.warn).toHaveBeenCalled();
    });
});
