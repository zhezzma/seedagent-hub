import { describe, expect, it } from "vitest";

import {
    getInteractiveCommands,
    isInteractiveCommand,
    parseInteractiveShellCommand,
} from "@/shared/interactive-commands.js";

describe("interactive shell command detection", () => {
    it("识别默认交互式命令", () => {
        expect(isInteractiveCommand("vim README.md")).toBe(true);
        // git rebase 已从默认列表移除（前缀匹配过宽），不再自动拦截
        expect(isInteractiveCommand("git rebase -i HEAD~3")).toBe(false);
        expect(isInteractiveCommand("kubectl exec -it pod -- bash")).toBe(true);
        expect(isInteractiveCommand("echo hello")).toBe(false);
    });

    it("识别管道末尾的交互式 pager", () => {
        expect(isInteractiveCommand("cat package.json | less")).toBe(true);
        expect(isInteractiveCommand("git log --oneline | fzf --height 40% ")).toBe(true);
        expect(isInteractiveCommand("cat x | grep y | less")).toBe(true);
    });

    it("识别 && / ; / || 连接符后的交互式命令", () => {
        expect(isInteractiveCommand("cd /tmp && vim a")).toBe(true);
        expect(isInteractiveCommand("echo hi; htop")).toBe(true);
        // git rebase 已从默认列表移除，用 !i 前缀可强制交互
        expect(isInteractiveCommand("make build || git rebase -i HEAD~2")).toBe(false);
        expect(isInteractiveCommand("cd /tmp && echo done")).toBe(false);
    });

    it("不被引号内的连接符与交互命令名误导", () => {
        expect(isInteractiveCommand('echo "done && less foo"')).toBe(false);
        expect(isInteractiveCommand("echo 'a; vim b'")).toBe(false);
        expect(isInteractiveCommand('echo "hello" && vim a')).toBe(true);
        expect(isInteractiveCommand('vim "my file.txt"')).toBe(true);
    });

    it("识别换行分隔的子命令（多行粘贴逃逸口修复，2026-10 审核 Minor 1）", () => {
        expect(isInteractiveCommand("echo hi\nvim file")).toBe(true);
        expect(isInteractiveCommand("echo hi\r\nvim file")).toBe(true);
        expect(isInteractiveCommand("cat x\nless y")).toBe(true);
        // 引号内的真实换行不是命令分隔符，不切分
        expect(isInteractiveCommand('echo "a\nvim b"')).toBe(false);
    });

    it("支持通过环境变量追加和排除命令", () => {
        expect(getInteractiveCommands({ additional: "foo, bar", exclude: "vim,foo" })).toContain("bar");
        expect(getInteractiveCommands({ additional: "foo, bar", exclude: "vim,foo" })).not.toContain("vim");
        expect(getInteractiveCommands({ additional: "foo, bar", exclude: "vim,foo" })).not.toContain("foo");
        expect(isInteractiveCommand("bar --choose", { additional: "foo, bar", exclude: "vim,foo" })).toBe(true);
    });

    it("解析 !i 强制交互前缀", () => {
        expect(parseInteractiveShellCommand("i npm init")).toEqual({ command: "npm init", forceInteractive: true });
        expect(parseInteractiveShellCommand("i\tssh host")).toEqual({ command: "ssh host", forceInteractive: true });
        expect(parseInteractiveShellCommand("npm test")).toEqual({ command: "npm test", forceInteractive: false });
    });
});
