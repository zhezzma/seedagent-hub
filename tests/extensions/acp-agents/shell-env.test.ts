/**
 * 登录 shell 的 PATH 捕获：服务进程常拿不到交互 shell 的 PATH（agy 装在 ~/.local/bin）。
 * 注入 spawn 桩覆盖：成功 / 输出不含冒号 / 非零退出 / 超时 / Windows。
 */
import { describe, it, expect, vi } from "vitest";
import { EventEmitter } from "node:events";
import { setAcpContext } from "@/extensions/acp-agents/ctx.js";
import { captureLoginShellPath, captureWindowsRegistryPath, mergeWindowsRegistryPath } from "@/extensions/acp-agents/shell-env.js";

setAcpContext({ log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } } as any);

/** spawn 桩：按脚本写 stdout、以 code 退出；hang = 永不退出。 */
function fakeSpawn(script: { out?: string; code?: number; hang?: boolean } & { onSpawn?: (child: EventEmitter & { pid: number }) => void } = {}) {
    const calls: Array<{ command: string; args: string[] }> = [];
    const killCalls: Array<string | undefined> = [];
    const spawnImpl = ((command: string, args: string[]) => {
        calls.push({ command, args });
        const child = Object.assign(new EventEmitter(), {
            pid: 4242,
            stdout: new EventEmitter(),
            stderr: new EventEmitter(),
            kill: (signal?: string) => {
                killCalls.push(signal);
                return true;
            },
        }) as never;
        const c = child as unknown as EventEmitter & { stdout: EventEmitter };
        if (!script.hang) {
            setImmediate(() => {
                if (script.out) c.stdout.emit("data", Buffer.from(script.out));
                c.emit("close", script.code ?? 0);
            });
        }
        return child;
    }) as never;
    return { spawnImpl, calls, killCalls };
}

describe("captureLoginShellPath", () => {
    it("成功：用 $SHELL -ilc 带起止哨兵打印 PATH，剥离 rc 横幅后原样返回", async () => {
        const io = fakeSpawn({ out: "Welcome to zsh!\n__ACP_PATH_START__/Users/me/.local/bin:/opt/homebrew/bin:/usr/bin__ACP_PATH_END__\n" });
        expect(await captureLoginShellPath({ shell: "/bin/zsh", spawnImpl: io.spawnImpl, platform: "darwin" })).toBe("/Users/me/.local/bin:/opt/homebrew/bin:/usr/bin");
        expect(io.calls).toHaveLength(1);
        expect(io.calls[0].command).toBe("/bin/zsh");
        expect(io.calls[0].args[0]).toBe("-ilc");
        expect(io.calls[0].args[1]).toContain("__ACP_PATH_START__");
    });

    it("同步 spawn 抛出异常时不触发 TDZ ReferenceError，静默返回 undefined", async () => {
        const throwingSpawn = (() => {
            throw new Error("EACCES");
        }) as never;
        expect(await captureLoginShellPath({ shell: "/bin/zsh", spawnImpl: throwingSpawn, platform: "linux" })).toBeUndefined();
    });

    it("输出不是 PATH（没有冒号分隔的多段）/ 非零退出 → undefined（宁可不并入，也不污染 PATH）", async () => {
        expect(await captureLoginShellPath({ shell: "/bin/bash", spawnImpl: fakeSpawn({ out: "just some banner" }).spawnImpl, platform: "linux" })).toBeUndefined();
        expect(await captureLoginShellPath({ shell: "/bin/bash", spawnImpl: fakeSpawn({ out: "/a:/b", code: 1 }).spawnImpl, platform: "linux" })).toBeUndefined();
    });

    it("shell 挂住不退出：到超时杀进程并返回 undefined", async () => {
        const io = fakeSpawn({ hang: true });
        const started = Date.now();
        expect(await captureLoginShellPath({ shell: "/bin/bash", spawnImpl: io.spawnImpl, platform: "linux", timeoutMs: 80 })).toBeUndefined();
        expect(Date.now() - started).toBeLessThan(2000);
        expect(io.killCalls).toEqual(["SIGKILL"]);
    });

    it("fish shell 使用 string join : -- $PATH，且支持跨 chunk 多字节 UTF-8 路径无乱码", async () => {
        const calls: Array<{ command: string; args: string[] }> = [];
        const spawnImpl = ((command: string, args: string[]) => {
            calls.push({ command, args });
            const child = Object.assign(new EventEmitter(), {
                pid: 4242,
                stdout: new EventEmitter(),
                stderr: new EventEmitter(),
                kill: () => true,
            }) as never;
            const c = child as unknown as EventEmitter & { stdout: EventEmitter };
            setImmediate(() => {
                const full = Buffer.from("__ACP_PATH_START__/Users/张三/.local/bin:/usr/bin__ACP_PATH_END__", "utf8");
                // 故意在多字节中文字符中间切开 chunk
                const split = full.indexOf(Buffer.from("张", "utf8")) + 1;
                c.stdout.emit("data", full.subarray(0, split));
                c.stdout.emit("data", full.subarray(split));
                c.emit("close", 0);
            });
            return child;
        }) as never;
        expect(await captureLoginShellPath({ shell: "/opt/homebrew/bin/fish", spawnImpl, platform: "darwin" })).toBe(
            "/Users/张三/.local/bin:/usr/bin",
        );
        expect(calls[0].args[1]).toContain("string join : -- $PATH");
    });

    it("超时 kill 抛出异常与 stdout error 事件不会引发未捕获异常", async () => {
        const spawnImpl = (() => {
            const child = Object.assign(new EventEmitter(), {
                pid: 4242,
                stdout: new EventEmitter(),
                stderr: new EventEmitter(),
                kill: () => {
                    throw new Error("ESRCH");
                },
            }) as never;
            setImmediate(() => {
                (child as unknown as { stdout: EventEmitter }).stdout.emit("error", new Error("EPIPE"));
            });
            return child;
        }) as never;
        expect(await captureLoginShellPath({ shell: "/bin/bash", spawnImpl, platform: "linux", timeoutMs: 40 })).toBeUndefined();
    });

    it("没有 $SHELL / Windows：不执行任何命令，直接 undefined", async () => {
        const io = fakeSpawn({ out: "/a:/b" });
        expect(await captureLoginShellPath({ shell: undefined, spawnImpl: io.spawnImpl, platform: "linux" })).toBeUndefined();
        expect(await captureLoginShellPath({ shell: "/bin/bash", spawnImpl: io.spawnImpl, platform: "win32" })).toBeUndefined();
        expect(io.calls).toEqual([]);
    });
});

describe("captureWindowsRegistryPath / mergeWindowsRegistryPath", () => {
    it("优先走 PowerShell UTF-8 读取含中文的路径（跨 chunk 不乱码），展开 %LOCALAPPDATA% 并去重并入", async () => {
        const calls: string[] = [];
        const spawnImpl = ((command: string) => {
            calls.push(command);
            const child = Object.assign(new EventEmitter(), {
                pid: 4242,
                stdout: new EventEmitter(),
                stderr: new EventEmitter(),
                kill: () => true,
            }) as never;
            const c = child as unknown as EventEmitter & { stdout: EventEmitter };
            setImmediate(() => {
                const payload = Buffer.from("%LOCALAPPDATA%\\agy\\bin;C:\\Users\\张三\\Tools;C:\\Windows\\System32", "utf8");
                const split = payload.indexOf(Buffer.from("张", "utf8")) + 2;
                c.stdout.emit("data", payload.subarray(0, split));
                c.stdout.emit("data", payload.subarray(split));
                c.emit("close", 0);
            });
            return child;
        }) as never;
        const env = { LOCALAPPDATA: "C:\\Users\\张三\\AppData\\Local" };
        const captured = await captureWindowsRegistryPath({ platform: "win32", spawnImpl, env });
        expect(calls).toEqual(["powershell.exe"]);
        expect(captured).toBe("C:\\Users\\张三\\AppData\\Local\\agy\\bin;C:\\Users\\张三\\Tools;C:\\Windows\\System32");
    });

    it("PowerShell 不可用时回退 reg query 读取 HKCU + HKLM，展开 %LOCALAPPDATA%、过滤乱码段并去重并入", async () => {
        const spawnImpl = ((command: string, args: string[]) => {
            const child = Object.assign(new EventEmitter(), { pid: 4242, stdout: new EventEmitter(), stderr: new EventEmitter(), kill: () => true }) as never;
            const c = child as unknown as EventEmitter & { stdout: EventEmitter };
            setImmediate(() => {
                if (command === "powershell.exe") {
                    c.emit("error", new Error("ENOENT"));
                    return;
                }
                expect(command).toBe("reg");
                const key = args[1];
                if (key.startsWith("HKCU")) {
                    c.stdout.emit("data", Buffer.from("\r\nHKEY_CURRENT_USER\\Environment\r\n    Path    REG_EXPAND_SZ    %LOCALAPPDATA%\\agy\\bin;C:\\Tools\\Bin;C:\\Bad\\\uFFFD\\Dir\r\n"));
                } else {
                    c.stdout.emit("data", Buffer.from("\r\nHKEY_LOCAL_MACHINE\\...\\Environment\r\n    Path    REG_SZ    C:\\Windows\\System32\r\n"));
                }
                c.emit("close", 0);
            });
            return child;
        }) as never;
        const env = { LOCALAPPDATA: "C:\\Users\\demo\\AppData\\Local" };
        const captured = await captureWindowsRegistryPath({ platform: "win32", spawnImpl, env });
        expect(captured).toBe("C:\\Users\\demo\\AppData\\Local\\agy\\bin;C:\\Tools\\Bin;C:\\Windows\\System32");
        expect(
            await mergeWindowsRegistryPath({
                platform: "win32",
                spawnImpl,
                env,
                currentPath: "c:\\tools\\bin;C:\\Windows\\System32",
            }),
        ).toBe(true);
        expect(
            await mergeWindowsRegistryPath({
                platform: "win32",
                spawnImpl,
                env,
                currentPath: "C:\\Users\\demo\\AppData\\Local\\agy\\bin;C:\\Tools\\Bin;C:\\Windows\\System32",
            }),
        ).toBe(false);
    });

    it("M31：SystemRoot / WINDIR 存在时使用 System32 绝对路径调用 powershell.exe 与 reg.exe，超时调用 kill", async () => {
        const seenCommands: string[] = [];
        const spawnFallback = ((command: string, args: string[]) => {
            seenCommands.push(command);
            const child = Object.assign(new EventEmitter(), {
                pid: 4242,
                stdout: new EventEmitter(),
                stderr: new EventEmitter(),
                kill: () => true,
            }) as never;
            const c = child as unknown as EventEmitter & { stdout: EventEmitter };
            setImmediate(() => {
                if (command.toLowerCase().endsWith("powershell.exe")) {
                    c.emit("error", new Error("ENOENT"));
                    return;
                }
                const key = args[1];
                if (key.startsWith("HKCU")) {
                    c.stdout.emit("data", Buffer.from("\r\n    Path    REG_SZ    C:\\Tools\\Bin\r\n"));
                } else {
                    c.stdout.emit("data", Buffer.from("\r\n    Path    REG_SZ    C:\\Windows\\System32\r\n"));
                }
                c.emit("close", 0);
            });
            return child;
        }) as never;
        const captured = await captureWindowsRegistryPath({
            platform: "win32",
            spawnImpl: spawnFallback,
            env: { SystemRoot: "C:\\Windows" },
        });
        expect(seenCommands).toEqual([
            "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
            "C:\\Windows\\System32\\reg.exe",
            "C:\\Windows\\System32\\reg.exe",
        ]);
        expect(captured).toBe("C:\\Tools\\Bin;C:\\Windows\\System32");

        // 超时场景：PowerShell 与两条 reg 均调用 SIGKILL
        const hang = fakeSpawn({ hang: true });
        expect(
            await captureWindowsRegistryPath({
                platform: "win32",
                spawnImpl: hang.spawnImpl,
                timeoutMs: 40,
                env: { WINDIR: "D:\\Win" },
            }),
        ).toBeUndefined();
        expect(hang.calls.map((c) => c.command)).toEqual([
            "D:\\Win\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
            "D:\\Win\\System32\\reg.exe",
            "D:\\Win\\System32\\reg.exe",
        ]);
        expect(hang.killCalls).toEqual(["SIGKILL", "SIGKILL", "SIGKILL"]);
    });

    it("非 Windows 平台不调用 reg，直接返回 undefined / false", async () => {
        const io = fakeSpawn({ out: "ignored" });
        expect(await captureWindowsRegistryPath({ platform: "linux", spawnImpl: io.spawnImpl })).toBeUndefined();
        expect(await mergeWindowsRegistryPath({ platform: "darwin", spawnImpl: io.spawnImpl })).toBe(false);
        expect(io.calls).toEqual([]);
    });
});
