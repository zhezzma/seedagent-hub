/**
 * hooks 编辑表单逻辑往返测试：hookFormFromItem → hookFormToPayload 必须逐字段保真，
 * 「编辑打开再保存」不允许丢失任何选项（含 ServerStart 全字段条目，对应真实配置形态）。
 * 服务端强制规则（服务器事件 agents/matcher、ServerStart/Stop background、process
 * background）在 payload 层镜像，同样锁死。
 * 参考旧客户端（seedcode 仓，已删除）tests/hooks.test.ts 的行为面，适配 vitest。
 */
import { describe, expect, it } from "vitest";
import {
    emptyHookForm,
    HOOK_EVENTS,
    hookFormFromItem,
    hookFormToPayload,
    isServerEvent,
    isToolEvent,
    maxTimeoutFor,
    validateHookForm,
    type HookItem,
} from "@/extensions/hooks/ui-src/hooks-logic.js";

/** 全字段齐备的最小 HookItem（往返基底，形状对应 application.json 存储条目）。 */
function makeItem(overrides: Partial<HookItem> = {}): HookItem {
    return {
        id: "h1",
        enabled: true,
        event: "PreToolUse",
        runMode: "shell",
        command: "echo hi",
        args: [],
        shell: "",
        matcher: "Bash",
        background: false,
        timeoutSec: 60,
        statusMessage: "running",
        agents: "*",
        createdAt: "2026-01-01T00:00:00Z",
        updatedAt: "2026-01-01T00:00:00Z",
        ...overrides,
    };
}

describe("emptyHookForm / 事件常量", () => {
    it("默认值逐字段（PreToolUse / shell / timeoutSec 60 / 全部 agent / enabled）", () => {
        const form = emptyHookForm();
        expect(form).toMatchObject({
            event: "PreToolUse",
            runMode: "shell",
            command: "",
            argsText: "",
            shell: "",
            matcher: "",
            background: false,
            timeoutSec: 60,
            statusMessage: "",
            customText: "",
            agentsAll: true,
            agents: [],
            enabled: true,
        });
    });
    it("7 个事件；工具/服务端/超时上限逐个断言", () => {
        expect(HOOK_EVENTS).toHaveLength(7);
        for (const e of HOOK_EVENTS) {
            expect(isToolEvent(e)).toBe(["PreToolUse", "PostToolUse", "PostToolUseFailure"].includes(e));
            expect(isServerEvent(e)).toBe(["ServerStart", "ServerStop"].includes(e));
            expect(maxTimeoutFor(e)).toBe(e === "ServerStop" ? 30 : 600);
        }
    });
});

describe("编辑往返：打开再保存不丢字段", () => {
    it("PreToolUse 全字段条目逐字段相等", () => {
        const item = makeItem();
        const round = hookFormToPayload(hookFormFromItem(item)) as Record<string, unknown>;
        expect(round).toMatchObject({
            event: item.event,
            runMode: item.runMode,
            command: item.command,
            args: item.args,
            shell: item.shell,
            matcher: item.matcher,
            background: item.background,
            timeoutSec: item.timeoutSec,
            statusMessage: item.statusMessage,
            agents: item.agents,
            enabled: item.enabled,
        });
        expect("custom" in round).toBe(false);
    });
    it("ServerStart 全字段条目（存储值已是强制形态）往返仍逐字段相等", () => {
        const item = makeItem({
            event: "ServerStart",
            matcher: "",
            background: true,
            timeoutSec: 300,
            statusMessage: "正在同步本地数据...",
            shell: "",
        });
        const round = hookFormToPayload(hookFormFromItem(item)) as Record<string, unknown>;
        expect(round).toMatchObject({
            event: "ServerStart",
            matcher: "",
            background: true,
            timeoutSec: 300,
            statusMessage: "正在同步本地数据...",
            shell: "",
            agents: "*",
            enabled: true,
            command: item.command,
        });
    });
    it("process 模式 args 逐行回填往返；disabled 条目往返保持 false", () => {
        const item = makeItem({ runMode: "process", args: ["-NoProfile", "-File", "D:/x/y.ps1"], matcher: "", enabled: false });
        const form = hookFormFromItem(item);
        expect(form.argsText).toBe("-NoProfile\n-File\nD:/x/y.ps1");
        const round = hookFormToPayload(form) as Record<string, unknown>;
        expect(round.args).toEqual(["-NoProfile", "-File", "D:/x/y.ps1"]);
        expect(round.enabled).toBe(false);
    });
    it("隐藏但保留：process 下 shell、shell 下非空 args、script 下 args 与 shell，往返均原样送回", () => {
        // UI 显隐（args 仅 process 显示、shell 仅 shell 显示、script 两者皆隐藏）不得影响 payload：
        // hookFormFromItem 无条件回填两个表单字段，保存时无条件送回。
        const proc = hookFormToPayload(hookFormFromItem(makeItem({ runMode: "process", matcher: "", shell: "/bin/bash" }))) as Record<string, unknown>;
        expect(proc.shell).toBe("/bin/bash");
        const shellMode = hookFormToPayload(hookFormFromItem(makeItem({ runMode: "shell", args: ["--flag", "v"] }))) as Record<string, unknown>;
        expect(shellMode.args).toEqual(["--flag", "v"]);
        const scriptMode = hookFormToPayload(
            hookFormFromItem(makeItem({ runMode: "script", command: "D:/scripts/guard.ts", args: ["--keep"], shell: "/bin/bash" })),
        ) as Record<string, unknown>;
        expect(scriptMode.runMode).toBe("script");
        expect(scriptMode.command).toBe("D:/scripts/guard.ts");
        expect(scriptMode.args).toEqual(["--keep"]);
        expect(scriptMode.shell).toBe("/bin/bash");
    });
    it("事件往返：切到服务器事件再切回，作用范围不被重置（表单状态不经 setEvent 改 agentsAll）", () => {
        // setEvent 已不再强设 agentsAll；hookFormFromItem 的回填状态在事件往返后应原样保存
        const item = makeItem({ agents: ["main", "reviewer"] });
        const form = hookFormFromItem(item);
        // 模拟表单内事件切换：事件字段变了，其余表单状态不动
        const round = hookFormToPayload({ ...form, event: "ServerStart" }) as Record<string, unknown>;
        expect(round.agents).toBe("*"); // 服务器事件仍强制 "*"
        const back = hookFormToPayload({ ...form, event: "PreToolUse" }) as Record<string, unknown>;
        expect(back.agents).toEqual(["main", "reviewer"]); // 切回后原作用范围保真
    });
    it("custom 回填两空格缩进 JSON，保存还原为原对象", () => {
        const item = makeItem({ custom: { k: 1, nested: { a: "b" } } });
        const form = hookFormFromItem(item);
        expect(form.customText).toBe(JSON.stringify({ k: 1, nested: { a: "b" } }, null, 2));
        expect((hookFormToPayload(form) as Record<string, unknown>).custom).toEqual({ k: 1, nested: { a: "b" } });
    });
    it("指定 agents 数组的条目往返保持数组", () => {
        const item = makeItem({ agents: ["main", "reviewer"] });
        const round = hookFormToPayload(hookFormFromItem(item)) as Record<string, unknown>;
        expect(round.agents).toEqual(["main", "reviewer"]);
    });
});

describe("payload 强制规则（与服务端 validateHookInput 同口径）", () => {
    it("process 与 script 模式 background 强制 false（即使表单里开着），ServerStart 仍恒 true", () => {
        const proc = hookFormToPayload({ ...emptyHookForm(), command: "c", runMode: "process", background: true }) as Record<string, unknown>;
        expect(proc.background).toBe(false);
        const script = hookFormToPayload({ ...emptyHookForm(), command: "D:/scripts/guard.ts", runMode: "script", background: true }) as Record<string, unknown>;
        expect(script.background).toBe(false);
        const serverStart = hookFormToPayload({
            ...emptyHookForm(),
            event: "ServerStart",
            command: "D:/scripts/guard.ts",
            runMode: "script",
            background: false,
        }) as Record<string, unknown>;
        expect(serverStart.background).toBe(true);
    });
    it("服务器事件：agents 强制 \"*\"、matcher 强制 \"\"、ServerStart background 恒 true、ServerStop 恒 false", () => {
        for (const event of ["ServerStart", "ServerStop"] as const) {
            const payload = hookFormToPayload({
                ...emptyHookForm(), command: "c", event, agentsAll: false, agents: [], matcher: "Bash",
                background: event === "ServerStart" ? false : true,
            }) as Record<string, unknown>;
            expect(payload.agents).toBe("*");
            expect(payload.matcher).toBe("");
            expect(payload.background).toBe(event === "ServerStart");
        }
    });
    it("非工具事件 matcher 清空；工具事件保留", () => {
        const cleared = hookFormToPayload({ ...emptyHookForm(), command: "c", event: "SessionStart", matcher: "Bash" }) as Record<string, unknown>;
        expect(cleared.matcher).toBe("");
        const kept = hookFormToPayload({ ...emptyHookForm(), command: "c", matcher: "Write, Edit" }) as Record<string, unknown>;
        expect(kept.matcher).toBe("Write, Edit");
    });
    it("argsText 逐行 trim、丢弃空行；customText 空 → 不含 custom 键", () => {
        const payload = hookFormToPayload({ ...emptyHookForm(), command: "c", argsText: "a\n\n b \n" }) as Record<string, unknown>;
        expect(payload.args).toEqual(["a", "b"]);
        expect("custom" in (hookFormToPayload({ ...emptyHookForm(), command: "c" }) as Record<string, unknown>)).toBe(false);
    });
});

describe("validateHookForm", () => {
    it("ServerStop timeoutSec 31 → timeoutInvalid，30 通过", () => {
        const stop = { ...emptyHookForm(), command: "c", event: "ServerStop" as const };
        expect(validateHookForm({ ...stop, timeoutSec: 31 })).toContain("timeoutInvalid");
        expect(validateHookForm({ ...stop, timeoutSec: 30 })).toEqual([]);
    });
    it("customText 非对象（[] / \"x\" / 残缺）→ customInvalid", () => {
        for (const customText of ["[]", "\"x\"", "{"]) {
            expect(validateHookForm({ ...emptyHookForm(), command: "c", customText })).toContain("customInvalid");
        }
    });
    it("agentsAll false 且 agents 空（非服务器事件）→ agentsRequired；服务器事件不报", () => {
        expect(validateHookForm({ ...emptyHookForm(), command: "c", agentsAll: false, agents: [] })).toEqual(["agentsRequired"]);
        expect(validateHookForm({ ...emptyHookForm(), command: "c", event: "ServerStart", timeoutSec: 600, agentsAll: false, agents: [] })).toEqual([]);
    });
    it("args 100 行通过、101 行 → argsMax；custom 超 16KB → customTooLarge", () => {
        const lines = (n: number) => Array.from({ length: n }, (_, i) => `a${i}`).join("\n");
        expect(validateHookForm({ ...emptyHookForm(), command: "c", argsText: lines(100) })).toEqual([]);
        expect(validateHookForm({ ...emptyHookForm(), command: "c", argsText: lines(101) })).toEqual(["argsMax"]);
        const big = `{"k":"${"A".repeat(16377)}"}`;
        expect(validateHookForm({ ...emptyHookForm(), command: "c", customText: big })).toEqual(["customTooLarge"]);
    });
    it("script 模式校验：引号、绝对路径、扩展名三个错误键及合法路径", () => {
        const s = (command: string) => validateHookForm({ ...emptyHookForm(), runMode: "script", command });
        expect(s("")).toEqual(["commandRequired"]);
        expect(s('"D:\\scripts\\guard.ts"')).toEqual(["scriptPathQuoted"]);
        expect(s("'/scripts/guard.js'")).toEqual(["scriptPathQuoted"]);
        expect(s("./guard.ts")).toEqual(["scriptPathNotAbsolute"]);
        expect(s("scripts/guard.js")).toEqual(["scriptPathNotAbsolute"]);
        expect(s("D:\\scripts\\guard.sh")).toEqual(["scriptExtInvalid"]);
        expect(s("/scripts/guard")).toEqual(["scriptExtInvalid"]);
        expect(s("guard.py")).toEqual(["scriptPathNotAbsolute", "scriptExtInvalid"]);
        for (const ok of [
            "D:\\scripts\\guard.ts",
            "D:/scripts/guard.mts",
            "/scripts/guard.js",
            "/scripts/guard.cjs",
            "/scripts/guard.mjs",
            "/scripts/guard.cts",
            "file:///D:/scripts/guard.js",
        ]) {
            expect(s(ok), ok).toEqual([]);
        }
        // Node 按小写扩展名判定模块格式，大写扩展名运行期必败，前端同步拒绝
        expect(s("~/scripts/GUARD.TS")).toEqual(["scriptExtInvalid"]);
        expect(s("/scripts/GUARD.JS")).toEqual(["scriptExtInvalid"]);
    });
});
