/**
 * permission-gate 分类器单元测试（Task 2）。
 *
 * 纯函数：文件工具固定面 + bash 分段词表/信号效果并集。
 * 用例即词表文档——改词表必须连着改这里。
 */
import { describe, expect, it } from "vitest";
import {
    classifyToolCall,
    consultedEntries,
    splitCommandSegments,
} from "@/extensions/permission-gate/classify.js";

describe("splitCommandSegments", () => {
    it("按 && || ; | 切分（|| 先于 |）", () => {
        expect(splitCommandSegments("a && b")).toHaveLength(2);
        expect(splitCommandSegments("a || b")).toHaveLength(2);
        expect(splitCommandSegments("a ; b")).toHaveLength(2);
        expect(splitCommandSegments("a | b")).toHaveLength(2);
        expect(splitCommandSegments("a | b && c || d ; e")).toHaveLength(5);
        expect(splitCommandSegments("a & b")).toHaveLength(1); // 单 & 不切
        expect(splitCommandSegments("")).toEqual([""]);
        expect(splitCommandSegments('echo "a; b" | tee out')).toHaveLength(2); // 引号内的 ; 不切
        expect(splitCommandSegments(`python -c "import os; os.remove('x')"`)).toHaveLength(1);
    });
});

describe("classifyToolCall：文件工具", () => {
    it("read → 读面", () => {
        expect(classifyToolCall("read", { path: "a.ts" })).toEqual({
            surface: "read",
            effects: ["read"],
            subject: "a.ts",
            unproven: false,
        });
    });

    it("write/edit → 写面", () => {
        expect(classifyToolCall("write", { path: "a.ts" })).toEqual({
            surface: "write",
            effects: ["write"],
            subject: "a.ts",
            unproven: false,
        });
        expect(classifyToolCall("edit", { path: "a.ts" })).toEqual({
            surface: "write",
            effects: ["write"],
            subject: "a.ts",
            unproven: false,
        });
    });

    it("非四件套 / 缺字段 / 非字符串 → undefined（直通）", () => {
        expect(classifyToolCall("tasklist", { command: "rm -rf /" })).toBeUndefined();
        expect(classifyToolCall("grep", { pattern: "x" })).toBeUndefined();
        expect(classifyToolCall("bash", { path: "a.ts" })).toBeUndefined(); // bash 要 command
        expect(classifyToolCall("read", { path: 123 })).toBeUndefined();
        expect(classifyToolCall("bash", { command: 123 })).toBeUndefined();
        expect(classifyToolCall("read", {})).toBeUndefined();
    });

    it("powershell 工具与 bash 同门禁（参数同名 command，缺 command 同样直通）", () => {
        expect(classifyToolCall("powershell", { command: 123 })).toBeUndefined();
        expect(classifyToolCall("powershell", { path: "a.ts" })).toBeUndefined();
        const c = classifyToolCall("powershell", { command: "Get-ChildItem | Select-String x" });
        expect(c).toBeDefined();
    });
});

describe("classifyToolCall：bash 段效果", () => {
    const fx = (command: string) => {
        const c = classifyToolCall("bash", { command });
        expect(c).toBeDefined();
        return c!;
    };

    /** PowerShell 工具名同门禁（参数同名 command）。 */
    const ps = (command: string) => {
        const c = classifyToolCall("powershell", { command });
        expect(c).toBeDefined();
        return c!;
    };

    it("读词表", () => {
        for (const cmd of ["cat x", "head x", "tail x", "ls", "grep x f", "rg x", "find . -name x", "wc -l f", "stat f", "file f", "du", "df", "pwd", "which node", "whoami", "env", "printenv", "date", "uname -a"]) {
            expect(fx(cmd), cmd).toEqual({ surface: undefined, effects: ["read"], subject: cmd, unproven: false });
        }
        for (const cmd of ["git log", "git status", "git diff"]) {
            expect(fx(cmd), cmd).toEqual({ surface: undefined, effects: ["read"], subject: cmd, unproven: false });
        }
        // PowerShell 读词（Get-* 家族与别名；cat/type/dir 在 PS 里也是读）
        for (const cmd of ["Get-Content f", "GC f", "type f", "Get-ChildItem", "gci -Recurse", "dir", "Get-Item f", "gi f", "Select-String x f"]) {
            expect(ps(cmd).effects, cmd).toEqual(["read"]);
        }
    });

    it("写信号", () => {
        for (const cmd of ["tee f", "mv a b", "cp a b", "mkdir d", "touch f", "chmod +x f", "chown u f", "ln -s a b", "dd if=a of=b", "patch -p1 < d"]) {
            expect(fx(cmd).effects, cmd).toEqual(["write"]);
            expect(fx(cmd).unproven, cmd).toBe(false);
        }
        expect(fx("sed -i s/a/b/ f").effects).toEqual(["write"]);
        expect(fx("sed -ni s/a/b/ f").effects).toEqual(["write"]);
        expect(fx("git checkout -- f").effects).toEqual(["write"]);
        expect(fx("git reset --hard").effects).toEqual(["write"]);
        expect(fx("echo hi > out").effects).toEqual(["write"]);
        expect(fx("cmd >> log").effects).toEqual(["write"]);
        // PowerShell 写词（Set-/Copy-/Move-/New-* 家族与别名）
        for (const cmd of ["Set-Content f v", "Add-Content f v", "Copy-Item a b", "ci a b", "Move-Item a b", "mi a b", "New-Item f", "ni f", "Out-File f"]) {
            expect(ps(cmd).effects, cmd).toEqual(["write"]);
        }
    });

    it("sed 无 -i 不是写（unproven → execute 兜底）", () => {
        const c = fx("sed -n 1p f");
        expect(c.effects).toEqual([]);
        expect(c.unproven).toBe(true);
    });

    it("重定向：纯 fd 复制不算写，真输出重定向算", () => {
        expect(fx("cmd 2>&1").unproven).toBe(true); // 剥掉 2>&1 后无信号
        expect(fx("ls >&2").effects).toEqual(["read"]); // 剥掉 >&2 后剩读信号，fd 复制未叠加写
        expect(fx("cmd > out 2>&1").effects).toEqual(["write"]);
    });

    it("删信号（含 sudo/doas 头词）", () => {
        for (const cmd of ["rm x", "rmdir d", "unlink f", "del f", "rd d", "trash f"]) {
            expect(fx(cmd).effects, cmd).toEqual(["delete"]);
            expect(fx(cmd).unproven, cmd).toBe(false);
        }
        expect(fx("sudo rm -rf x").effects).toEqual(["delete"]); // sudo 头词 → 删面（预填 sudo * 可达）
        expect(fx("doas rm x").effects).toEqual(["delete"]);
        expect(fx("sudo apt install x").effects).toEqual(["delete"]); // 预填 sudo * 命中
    });

    it("PowerShell 删信号（Remove-Item 家族 + 别名）", () => {
        for (const cmd of ["Remove-Item x", "remove-item -recurse -force d", "RI x", "rm x", "erase f", "Clear-Content f"]) {
            expect(ps(cmd).effects, cmd).toEqual(["delete"]);
        }
        expect(ps("sudo Remove-Item -Recurse x").effects).toEqual(["delete"]); // sudo 头词
        // PS 语句分隔符 ; 同样切段
        expect(ps("Get-Content a; Remove-Item b").effects).toEqual(["read", "delete"]);
    });

    it("内联脚本删除惯用法", () => {
        expect(fx(`node -e "fs.rmSync('x', {recursive:true})"`).effects).toEqual(["delete"]);
        expect(fx(`node -e "fs.unlinkSync('x')"`).effects).toEqual(["delete"]);
        expect(fx(`node --eval "require('fs').rmSync('x')"`).effects).toEqual(["delete"]);
        expect(fx(`python -c "import os; os.remove('x')"`).effects).toEqual(["delete"]);
        expect(fx(`python3 -c "import shutil; shutil.rmtree('d')"`).effects).toEqual(["delete"]);
        expect(fx(`python2 -c "os.unlink('x')"`).effects).toEqual(["delete"]);
        // 非删除脚本 → 无信号 unproven
        expect(fx(`node -e "console.log(1)"`).unproven).toBe(true);
        expect(fx(`python -c "print(1)"`).unproven).toBe(true);
    });

    it("分段并集与 unproven 传播", () => {
        const multi = fx("cat a && rm b");
        expect(multi.effects).toEqual(["read", "delete"]); // SURFACES 序去重
        expect(multi.unproven).toBe(false);

        expect(fx("ls | grep x")).toEqual({ surface: undefined, effects: ["read"], subject: "ls | grep x", unproven: false });

        const withNpm = fx("npm install && cat x");
        expect(withNpm.effects).toEqual(["read"]);
        expect(withNpm.unproven).toBe(true); // npm 段无信号

        const echoTee = fx("echo hi | tee out");
        expect(echoTee.effects).toEqual(["write"]);
        expect(echoTee.unproven).toBe(true); // echo 段无信号

        expect(fx("rm x > log").effects).toEqual(["write", "delete"]); // SURFACES 序：write 先于 delete
        expect(fx("").unproven).toBe(true);
    });
});

describe("consultedEntries", () => {
    it("文件工具 → 单条目", () => {
        expect(consultedEntries(classifyToolCall("read", { path: "a.ts" })!)).toEqual([
            { surface: "read", subject: "a.ts" },
        ]);
    });

    it("bash 多效果多主体同命令；unproven 追加 execute 兜底", () => {
        const multi = classifyToolCall("bash", { command: "cat a && rm b" })!;
        expect(consultedEntries(multi)).toEqual([
            { surface: "read", subject: "cat a && rm b" },
            { surface: "delete", subject: "cat a && rm b" },
        ]);
        const unproven = classifyToolCall("bash", { command: "npm install && cat x" })!;
        expect(consultedEntries(unproven)).toEqual([
            { surface: "read", subject: "npm install && cat x" },
            { surface: "execute", subject: "npm install && cat x" },
        ]);
    });
});

describe("terminal capability classification", () => {
    it("treats open and every raw input fragment as opaque read/write/delete/execute", () => {
        for (const [name, args] of [
            ["terminal_open", {}],
            ["terminal_open", { command: "echo hi" }],
            ["terminal_send", { id: "test-terminal", data: "s" }],
            ["terminal_send", { id: "test-terminal", data: "\x03" }],
            ["terminal_send", { id: "test-terminal", data: "synthetic-private-password" }],
            ["terminal_send", {}],
        ] as const) {
            const c = classifyToolCall(name, args)!;
            expect(c.opaque).toBe("terminal-shell");
            expect(consultedEntries(c).map(x => x.surface)).toEqual(["read", "write", "delete", "execute"]);
            expect(c.subject).not.toContain("synthetic-private-password");
        }
    });
    it("covers every lifecycle and observation tool, including invalid/missing arguments", () => {
        const expected = {
            terminal_list: ["read"], terminal_read: ["read"],
            terminal_resize: ["execute"], terminal_stop: ["execute"], terminal_delete: ["delete", "execute"],
        };
        for (const [name, surfaces] of Object.entries(expected)) {
            const c = classifyToolCall(name, {})!;
            expect(consultedEntries(c).map(x => x.surface)).toEqual(surfaces);
            expect(c.opaque).toBe(name === "terminal_read" ? "terminal-output" : undefined);
        }
    });
});
describe("Agent communication capability classification", () => {
    it("delegation consults all surfaces without disclosing message or arbitrary fields", () => {
        for (const args of [{ targetAgentId: "agent-two", targetSessionId: "agent-two-4", message: "synthetic-private-token" }, {}, { message: "r" }]) {
            const c = classifyToolCall("agent_send", args)!;
            expect(c.opaque).toBe("agent-delegate");
            expect(consultedEntries(c).map(x => x.surface)).toEqual(["read", "write", "delete", "execute"]);
            expect(c.subject).not.toContain("synthetic-private-token");
        }
        expect(classifyToolCall("agent_send", { targetAgentId: "agent-two" })?.subject).toContain("agent-two");
    });
    it("list and result are read-only; arbitrary result source receives independent opaque scope", () => {
        const list = classifyToolCall("agent_list", {})!;
        const result = classifyToolCall("agent_result", { requestId: "request-1" })!;
        expect(consultedEntries(list).map(x => x.surface)).toEqual(["read"]);
        expect(consultedEntries(result).map(x => x.surface)).toEqual(["read"]);
        expect(list.opaque).toBeUndefined();
        expect(result.opaque).toBe("agent-result");
    });
});
describe("Agent history capability classification", () => {
    it("both history tools consult only read with their own opaque scope and safe target", () => {
        for (const name of ["agent_history_search", "agent_history_read"]) {
            const c = classifyToolCall(name, { targetAgentId: "agent-two", query: "synthetic-private-query", sessionId: "secret-session", entryId: 17 })!;
            expect(c.opaque).toBe("agent-history");
            expect(consultedEntries(c).map(e => e.surface)).toEqual(["read"]);
            expect(c.subject).toContain("agent-two");
            expect(c.subject).not.toContain("synthetic-private-query");
            expect(c.subject).not.toContain("secret-session");
            expect(classifyToolCall(name, { targetAgentId: "unsafe\nsecret" })?.subject).not.toContain("secret");
        }
    });
});
describe("capability document read classification", () => {
    it("classifies real docs and unknown kind conservatively, not tool metadata", () => {
        for (const kind of ["extension", "skill", "unknown", undefined]) {
            const c = classifyToolCall("capability_read", { kind, id: "fixture-skill" })!;
            expect(c.opaque).toBe("capability-docs");
            expect(consultedEntries(c).map(e => e.surface)).toEqual(["read"]);
            expect(c.subject).toContain("fixture-skill");
            expect(classifyToolCall("capability_read", { kind, id: "../private/credentials", body: "secret-value" })?.subject).not.toMatch(/private|credentials|secret-value/);
        }
        expect(classifyToolCall("capability_read", {kind:"tool",id:"bash"})).toBeUndefined();
        expect(classifyToolCall("capability_list", {})).toBeUndefined();
    });
});