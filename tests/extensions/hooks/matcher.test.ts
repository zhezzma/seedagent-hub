import { describe, expect, it } from "vitest";
import {
    candidatesFor,
    inScope,
    matchesTool,
} from "@/extensions/hooks/matcher.js";
import type { HookConfig } from "@/extensions/hooks/types.js";

function makeHook(overrides: Partial<HookConfig> = {}): HookConfig {
    return {
        id: "h1",
        enabled: true,
        event: "PreToolUse",
        runMode: "process",
        command: "node",
        args: [],
        shell: "",
        matcher: "",
        background: false,
        timeoutSec: 60,
        statusMessage: "",
        agents: "*",
        createdAt: "2026-01-01T00:00:00Z",
        updatedAt: "2026-01-01T00:00:00Z",
        ...overrides,
    };
}

describe("matchesTool", () => {
    it("空 matcher 与 * 匹配所有工具", () => {
        expect(matchesTool("", "bash")).toBe(true);
        expect(matchesTool("*", "bash")).toBe(true);
        expect(matchesTool("", "mcp__github__list")).toBe(true);
    });

    it("不区分大小写", () => {
        expect(matchesTool("Bash", "bash")).toBe(true);
        expect(matchesTool("BASH", "Bash")).toBe(true);
    });

    it("逗号分隔", () => {
        expect(matchesTool("read, write", "write")).toBe(true);
        expect(matchesTool("read, write", "bash")).toBe(false);
    });

    it("竖线分隔", () => {
        expect(matchesTool("read|write", "write")).toBe(true);
        expect(matchesTool("read|write", "edit")).toBe(false);
    });

    it("前缀通配符", () => {
        expect(matchesTool("mcp__github__*", "mcp__github__list")).toBe(true);
        expect(matchesTool("mcp__github__*", "mcp__gitlab__list")).toBe(false);
    });

    it("整词匹配，不是包含", () => {
        expect(matchesTool("bash", "bashx")).toBe(false);
        expect(matchesTool("bash", "xbash")).toBe(false);
    });

    it("正则特殊字符要转义", () => {
        expect(matchesTool("a.b", "axb")).toBe(false);
        expect(matchesTool("a.b", "a.b")).toBe(true);
    });
});

describe("candidatesFor", () => {
    const hooks = [
        makeHook({ id: "a", event: "PreToolUse", matcher: "bash" }),
        makeHook({ id: "b", event: "PreToolUse", matcher: "", enabled: false }),
        makeHook({ id: "c", event: "PostToolUse", matcher: "bash" }),
        makeHook({ id: "d", event: "PreToolUse", matcher: "write|edit" }),
    ];

    it("只返回 enabled 且 event 相同的条目", () => {
        const result = candidatesFor(hooks, "PreToolUse", "bash");
        expect(result.map((h) => h.id)).toEqual(["a"]);
    });

    it("工具事件按 toolName 过滤 matcher", () => {
        const result = candidatesFor(hooks, "PreToolUse", "write");
        expect(result.map((h) => h.id)).toEqual(["d"]);
    });

    it("非工具事件忽略 matcher 和 toolName", () => {
        const nonToolHooks = [
            makeHook({ id: "s1", event: "SessionStart", matcher: "bash" }),
            makeHook({ id: "s2", event: "SessionStart", matcher: "", enabled: false }),
        ];
        const result = candidatesFor(nonToolHooks, "SessionStart");
        expect(result.map((h) => h.id)).toEqual(["s1"]);
        // toolName 传了也不影响非工具事件
        const withToolName = candidatesFor(nonToolHooks, "SessionStart", "bash");
        expect(withToolName.map((h) => h.id)).toEqual(["s1"]);
    });
});

describe("inScope", () => {
    it('agents 为 "*" 时任意 agentId 都在作用域内', () => {
        expect(inScope(makeHook({ agents: "*" }), "a1")).toBe(true);
        expect(inScope(makeHook({ agents: "*" }), undefined)).toBe(true);
    });

    it("agents 列表按成员判断", () => {
        const hook = makeHook({ agents: ["a1"] });
        expect(inScope(hook, "a1")).toBe(true);
        expect(inScope(hook, "a2")).toBe(false);
    });

    it("agentId 为 undefined 时只有 * 在作用域内", () => {
        expect(inScope(makeHook({ agents: ["a1"] }), undefined)).toBe(false);
    });
});
