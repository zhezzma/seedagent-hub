/**
 * parsedByPosixShell 的真实判定：isWindowsBashExe / shellInvocation 不 mock，
 * 只 mock 掉会碰文件系统与探测的 resolveBashShellPath 和 configManager。
 * 断言与 spawnTarget 的选路一致——凡是被 `-c` 调用的 shell 都会吞未加引号的反斜杠。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/shared/shell-detect.js", () => ({ resolveBashShellPath: vi.fn() }));

import { resolveBashShellPath } from "@/shared/shell-detect.js";
import { configureHookRunner, parsedByPosixShell, shellInvocation } from "@/extensions/hooks/runner.js";

configureHookRunner({ getShellPath: () => "" });

const detect = vi.mocked(resolveBashShellPath);
const shell = (s: string) => parsedByPosixShell({ runMode: "shell", shell: s });

const PLATFORM_DESCRIPTOR = Object.getOwnPropertyDescriptor(process, "platform")!;

describe("parsedByPosixShell（win32，真实 isWindowsBashExe / shellInvocation）", () => {
    beforeEach(() => {
        Object.defineProperty(process, "platform", { ...PLATFORM_DESCRIPTOR, value: "win32", writable: true });
        detect.mockReset();
    });
    afterEach(() => {
        Object.defineProperty(process, "platform", PLATFORM_DESCRIPTOR);
    });

    it("process 与 script 模式一律 false", () => {
        expect(parsedByPosixShell({ runMode: "process", shell: "" })).toBe(false);
        expect(parsedByPosixShell({ runMode: "process", shell: "bash" })).toBe(false);
        expect(parsedByPosixShell({ runMode: "script", shell: "" })).toBe(false);
        expect(parsedByPosixShell({ runMode: "script", shell: "bash" })).toBe(false);
    });

    it("Windows 真 bash 路径 → true", () => {
        expect(shell("C:\\Program Files\\Git\\bin\\bash.exe")).toBe(true);
        expect(shell("C:/Program Files/Git/BASH.EXE")).toBe(true);
        expect(shell("D:\\Applications\\Scoop\\apps\\git\\current\\bin\\bash.exe")).toBe(true);
    });

    it("裸名 bash/sh/zsh 与 legacy WSL 启动器：spawnTarget 走 shellInvocation 的 -c → true", () => {
        for (const s of ["bash", "bash.exe", "sh", "sh.exe", "zsh", "fish",
            "C:\\Program Files\\Git\\usr\\bin\\sh.exe", "C:\\Windows\\System32\\bash.exe",
            "C:\\Users\\u\\AppData\\Local\\Microsoft\\WindowsApps\\bash.exe"]) {
            expect(shellInvocation(s, "")[1][0], s).toBe("-c");
            expect(shell(s), s).toBe(true);
        }
    });

    it("cmd / powershell / pwsh（含路径与大小写变体）→ false", () => {
        for (const s of ["cmd", "cmd.exe", "C:\\Windows\\System32\\cmd.exe", "powershell", "PowerShell.EXE", "pwsh", "pwsh.exe"]) {
            expect(shellInvocation(s, "")[1][0], s).not.toBe("-c");
            expect(shell(s), s).toBe(false);
        }
    });

    it("默认 shell：探测到 bash → true；探测不到（退回 cmd.exe）→ false；探测到 cmd 路径 → false", () => {
        detect.mockReturnValue("D:\\Applications\\Scoop\\apps\\git\\current\\bin\\bash.exe");
        expect(shell("")).toBe(true);
        detect.mockReturnValue("C:\\Windows\\System32\\bash.exe");
        expect(shell("")).toBe(true);
        detect.mockReturnValue("C:\\Windows\\System32\\cmd.exe");
        expect(shell("")).toBe(false);
        detect.mockReturnValue(undefined);
        expect(shell("")).toBe(false);
    });
});
