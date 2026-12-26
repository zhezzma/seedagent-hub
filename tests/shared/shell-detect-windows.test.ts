/**
 * Windows 探测顺序与路径回归（对齐 seedagent/src/utils/shell-detect.ts /
 * pi-durable env/node.js 新实现）：
 * - git 侧定位（`git var GIT_SHELL_PATH` 自报 + cmd/bin 布局推断兑底）必须先于
 *   `where bash`，否则 Git 装在非 Program Files + WSL 启用时先命中 System32\bash.exe；
 * - Windows 路径显式按 win32 语义 normalize/join，`git var` 返回正斜杠路径也能映射到
 *   `<root>\bin\bash.exe`；
 * - WindowsApps App Execution Alias 若 fs 不可验证则跳过，选择真实 bash；
 * - 异步预热与同步探测共享缓存和同一套 Windows 路径规则。
 *
 * 独立成文件是因为模块级 vi.mock 会波及同文件其他用例对真实 fs 的依赖
 * （resolveBashShellPath 存在性检查）。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs";
import { execSync, execFileSync, spawnSync } from "node:child_process";

const execAsyncMock = vi.hoisted(() => vi.fn());
const execFileAsyncMock = vi.hoisted(() => vi.fn());

vi.mock("node:fs", async (importOriginal) => {
    const actual = await importOriginal<typeof import("node:fs")>();
    return {
        ...actual,
        existsSync: vi.fn(),
        promises: { ...actual.promises, access: vi.fn() },
    };
});
vi.mock("node:child_process", async (importOriginal) => {
    const actual = await importOriginal<typeof import("node:child_process")>();
    const exec = vi.fn() as unknown as Record<PropertyKey, unknown>;
    exec[Symbol.for("nodejs.util.promisify.custom")] = execAsyncMock;
    const execFile = vi.fn() as unknown as Record<PropertyKey, unknown>;
    execFile[Symbol.for("nodejs.util.promisify.custom")] = execFileAsyncMock;
    return {
        ...actual,
        exec,
        execFile,
        execSync: vi.fn(),
        execFileSync: vi.fn(),
        spawnSync: vi.fn(() => ({ error: new Error("skip powershell probe") })),
    };
});

const GIT_EXE = "D:\\Tools\\Git\\cmd\\git.exe";
const GIT_BASH = "D:\\Tools\\Git\\bin\\bash.exe";
const WSL_BASH = "C:\\Windows\\System32\\bash.exe";
const SHIM_GIT = "D:\\scoop\\shims\\git.exe";
const GIT_ROOT = "D:\\Tools\\Git";

describe("Windows shell 探测顺序与路径", () => {
    const originalPlatform = process.platform;

    beforeEach(() => {
        vi.resetModules();
        Object.defineProperty(process, "platform", { value: "win32" });
        vi.mocked(fs.existsSync).mockReset();
        vi.mocked(fs.promises.access).mockReset();
        vi.mocked(execSync).mockReset();
        vi.mocked(execFileSync).mockReset();
        vi.mocked(spawnSync).mockReset().mockReturnValue({ error: new Error("skip powershell probe") } as never);
        execAsyncMock.mockReset();
        execFileAsyncMock.mockReset();
    });

    afterEach(() => {
        Object.defineProperty(process, "platform", { value: originalPlatform });
        vi.restoreAllMocks();
    });

    it("where bash 命中 System32 WSL 启动器时，git 布局推断的 Git Bash 胜出（旧版 Git：git var 退出非零）", async () => {
        vi.mocked(execSync).mockImplementation((command: string) => {
            if (command === "where git") return `${GIT_EXE}\r\n`;
            if (command === "where bash") return `${WSL_BASH}\r\n`;
            throw new Error(`unexpected command: ${command}`);
        });
        vi.mocked(execFileSync).mockImplementation(() => {
            throw new Error("git < 2.47: unknown var GIT_SHELL_PATH");
        });
        vi.mocked(fs.existsSync).mockImplementation(
            (p: fs.PathLike) => p === GIT_EXE || p === GIT_BASH || p === WSL_BASH,
        );

        const { getDetectedBashPath } = await import("@/shared/shell-detect.js");
        expect(getDetectedBashPath()).toBe(GIT_BASH);
    });

    it("git var GIT_SHELL_PATH 返回正斜杠 Windows 路径时仍按 win32 映射到 bin\\bash.exe 启动器", async () => {
        // scoop 等 shim 布局：git.exe 父目录是 shims，布局推断拿不到 bash；
        // git 代理到真实安装后 GIT_SHELL_PATH 报 <root>/usr/bin/sh.exe（正斜杠）。
        const expectedBash = `${GIT_ROOT}\\bin\\bash.exe`;
        vi.mocked(execSync).mockImplementation((command: string) => {
            if (command === "where git") return `${SHIM_GIT}\r\n`;
            if (command === "where bash") return `${WSL_BASH}\r\n`;
            throw new Error(`unexpected command: ${command}`);
        });
        vi.mocked(execFileSync).mockImplementation((file: string, args: readonly string[]) => {
            if (file === SHIM_GIT && args[0] === "var" && args[1] === "GIT_SHELL_PATH") {
                return `${GIT_ROOT}/usr/bin/sh.exe\r\n`;
            }
            throw new Error(`unexpected execFileSync: ${file} ${args.join(" ")}`);
        });
        vi.mocked(fs.existsSync).mockImplementation(
            (p: fs.PathLike) => p === SHIM_GIT || p === expectedBash || p === WSL_BASH,
        );

        const { getDetectedBashPath } = await import("@/shared/shell-detect.js");
        expect(getDetectedBashPath()).toBe(expectedBash);
    });

    it("WindowsApps 别名 fs 不可验证时跳过，命中后面的真实 bash", async () => {
        const windowsAppsAlias = "C:\\Users\\u\\AppData\\Local\\Microsoft\\WindowsApps\\bash.exe";
        vi.mocked(execSync).mockImplementation((command: string) => {
            if (command === "where git") throw new Error("git not found");
            if (command === "where bash") return `${windowsAppsAlias}\r\n${GIT_BASH}\r\n`;
            throw new Error(`unexpected command: ${command}`);
        });
        vi.mocked(fs.existsSync).mockImplementation((p: fs.PathLike) => p === GIT_BASH);

        const { getDetectedBashPath } = await import("@/shared/shell-detect.js");
        expect(getDetectedBashPath()).toBe(GIT_BASH);
    });

    it("异步预热复用同一 win32 路径规则、并发请求合并，并写入共享缓存", async () => {
        const expectedBash = `${GIT_ROOT}\\bin\\bash.exe`;
        vi.mocked(fs.promises.access).mockImplementation(async (p: fs.PathLike) => {
            if (p === SHIM_GIT || p === expectedBash) return;
            throw new Error("ENOENT");
        });
        execAsyncMock.mockImplementation(async (command: string) => {
            if (command === "where git") return { stdout: `${SHIM_GIT}\r\n`, stderr: "" };
            throw new Error(`unexpected execAsync: ${command}`);
        });
        execFileAsyncMock.mockImplementation(async (file: string, args: readonly string[]) => {
            if (file === SHIM_GIT && args[0] === "var" && args[1] === "GIT_SHELL_PATH") {
                return { stdout: `${GIT_ROOT}/usr/bin/sh.exe\r\n`, stderr: "" };
            }
            throw new Error(`unexpected execFileAsync: ${file} ${args.join(" ")}`);
        });

        const { getDetectedBashPath, warmDetectedShells } = await import("@/shared/shell-detect.js");
        const [first, second] = await Promise.all([warmDetectedShells(), warmDetectedShells()]);
        expect(first).toBe(expectedBash);
        expect(second).toBe(expectedBash);
        expect(getDetectedBashPath()).toBe(expectedBash);
        expect(execAsyncMock).toHaveBeenCalledTimes(1);
        expect(execSync).not.toHaveBeenCalled();
    });
});
