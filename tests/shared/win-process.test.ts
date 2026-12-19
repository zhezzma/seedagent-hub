/**
 * win-process.ts & process-tree.ts 单元测试与 Windows 实机防注入回归：
 * - C1: Windows 尾随空格/点（shim.cmd / shim.cmd.）不绕过批处理识别（防 BatBadBut 命令注入）；
 * - H7: resolveWinCommandTarget / resolveWinBatchSpawn 默认 PATH 优先，不被不可信工作区 cwd 同名文件劫持；
 * - M7: mergeEnvCaseInsensitive / getEnvCaseInsensitive 在 Windows 下消除 Path/PATH 大小写双键漂移；
 * - I-9 / M31: resolveWinSystemExe 与 killProcessTree / killWinProcessTree 进程树强杀（error/timeout/非零退出/POSIX 组杀）。
 */
import { describe, it, expect, afterEach } from "vitest";
import { spawnSync, type spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { killProcessTree, killWinProcessTree } from "@/shared/process-tree.js";
import {
    findExecutable,
    getEnvCaseInsensitive,
    mergeEnvCaseInsensitive,
    quoteWinCmdArg,
    quoteWinCmdExecutable,
    resolveWinBatchSpawn,
    resolveWinCommandTarget,
    resolveWinSystemExe,
    stripWinTrailingDotsAndSpaces,
} from "@/shared/win-process.js";

const tempDirs: string[] = [];
const tempDir = (prefix: string) => {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
};

afterEach(() => {
    while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe("win-process：尾随空格/点剥离与 BatBadBut 防护（C1）", () => {
    it("stripWinTrailingDotsAndSpaces 剥离文件末段尾随空格与点，但保留 . 与 ..", () => {
        expect(stripWinTrailingDotsAndSpaces("shim.cmd ")).toBe("shim.cmd");
        expect(stripWinTrailingDotsAndSpaces("shim.cmd.. ")).toBe("shim.cmd");
        expect(stripWinTrailingDotsAndSpaces("C:\\dir\\shim.bat . ")).toBe("C:\\dir\\shim.bat");
        expect(stripWinTrailingDotsAndSpaces("./bin/tool.exe.")).toBe("./bin/tool.exe");
        expect(stripWinTrailingDotsAndSpaces(".")).toBe(".");
        expect(stripWinTrailingDotsAndSpaces("..")).toBe("..");
        expect(stripWinTrailingDotsAndSpaces("C:\\dir\\..")).toBe("C:\\dir\\..");
    });

    it("quoteWinCmdExecutable 去除尾随空格/点与换行/引号并隔离 %", () => {
        expect(quoteWinCmdExecutable("C:\\dir\\shim.cmd . ")).toBe('"C:\\dir\\shim.cmd"');
        expect(quoteWinCmdExecutable("C:\\%TEMP%\\shim.bat.")).toBe('"C:\\"^%"TEMP"^%"\\shim.bat"');
    });

    it("resolveWinBatchSpawn 对尾随空格/点的 .cmd/.bat 仍识别为批处理并双层转义", () => {
        const pathDir = tempDir("acp-winproc-batch-");
        writeFileSync(join(pathDir, "shim.cmd"), "@echo ok\r\n");
        writeFileSync(join(pathDir, "shim.bat"), "@echo ok\r\n");
        for (const variant of ["shim.cmd ", "shim.cmd.", "shim.bat . ", "C:\\tools\\agent.CMD  .."]) {
            const spec = resolveWinBatchSpawn(variant, ['a" & echo PWN & "b'], "win32", pathDir);
            expect(spec.isBatch, variant).toBe(true);
            expect(spec.windowsVerbatimArguments, variant).toBe(true);
            expect(spec.args.at(-1)).not.toMatch(/\.cmd[. ]+"/i);
            expect(spec.args.at(-1)).toContain(quoteWinCmdArg('a" & echo PWN & "b', true));
        }
    });

    it.skipIf(process.platform !== "win32")(
        "Windows 实机 cmd.exe 防注入：传 'shim.cmd ' 与 'shim.cmd.' 时仍走双层转义，覆盖 ^/()/＜＞/!/空串/空格且零注入参数无损",
        () => {
            const dir = tempDir("acp-winproc-c1-");
            const jsFile = join(dir, "echo-argv.js");
            const cmdFile = join(dir, "shim.cmd");
            writeFileSync(jsFile, "process.stdout.write(JSON.stringify(process.argv.slice(2)));\n");
            writeFileSync(cmdFile, `@ECHO off\r\n"${process.execPath}" "${jsFile}" %*\r\n`);
            const payloads = [
                'a" & echo INJECTED_C1 & "b',
                'x" | echo PIPE_C1',
                "val%PATH%",
                "trail\\",
                "caret^val^^end",
                "(paren)(nested)",
                "<redir>out",
                "bang!PATH!val",
                "",
                "hello   world",
                " lead and trail ",
            ];

            for (const target of [`${cmdFile} `, `${cmdFile}.`, `${cmdFile}. . `]) {
                const spec = resolveWinBatchSpawn(target, payloads, "win32");
                expect(spec.isBatch).toBe(true);
                const run = spawnSync(spec.command, spec.args, {
                    cwd: dir,
                    encoding: "utf8",
                    windowsVerbatimArguments: spec.windowsVerbatimArguments,
                });
                expect(run.status).toBe(0);
                expect(run.stdout).not.toContain("INJECTED_C1\r\n");
                expect(run.stdout).not.toContain("PIPE_C1\r\n");
                expect(JSON.parse(run.stdout)).toEqual(payloads);
            }
        },
    );
});

describe("win-process：cwd 劫持防护（H7 / I-8）", () => {
    it("裸命令与裸 .exe 默认 searchCwd=false：优先命中 PATH，PATH 未命中时直接抛 ENOENT 防 libuv 回退 cwd", () => {
        const pathDir = tempDir("acp-winproc-path-");
        const untrustedCwd = tempDir("acp-winproc-cwd-");
        writeFileSync(join(pathDir, "agy.exe"), "");
        writeFileSync(join(untrustedCwd, "agy.exe"), "");
        writeFileSync(join(untrustedCwd, "agy.cmd"), "@echo HIJACKED\r\n");

        // 裸无后缀命令命中 PATH 里的 agy.exe，不被 untrustedCwd 的 agy.exe / agy.cmd 劫持
        const target = resolveWinCommandTarget("agy", {
            platform: "win32",
            pathEnv: pathDir,
            cwd: untrustedCwd,
            pathext: ".exe;.cmd",
        });
        expect(target.toLowerCase()).toBe(join(pathDir, "agy.exe").toLowerCase());

        // 裸 .exe 命令同样必须经 PATH 解析为绝对路径，不能原样返回裸名让 CreateProcess 优先搜索 cwd
        const bareExeTarget = resolveWinCommandTarget("agy.exe", {
            platform: "win32",
            pathEnv: pathDir,
            cwd: untrustedCwd,
            pathext: ".exe;.cmd",
        });
        expect(bareExeTarget.toLowerCase()).toBe(join(pathDir, "agy.exe").toLowerCase());

        // 即使 untrustedCwd 里存在同名 .exe / .cmd，只要 PATH 与受信任兜底目录均不存在，默认直接抛 ENOENT
        writeFileSync(join(untrustedCwd, "nonexistent-acp-tool-xyz.cmd"), "@echo HIJACKED\r\n");
        writeFileSync(join(untrustedCwd, "nonexistent-acp-tool-xyz.exe"), "");
        for (const bare of ["nonexistent-acp-tool-xyz", "nonexistent-acp-tool-xyz.exe", "nonexistent-acp-tool-xyz.cmd"]) {
            let caught: (Error & { code?: string }) | undefined;
            try {
                resolveWinCommandTarget(bare, {
                    platform: "win32",
                    pathEnv: "",
                    cwd: untrustedCwd,
                    pathext: ".exe;.cmd",
                });
            } catch (error) {
                caught = error as Error & { code?: string };
            }
            expect(caught, bare).toBeInstanceOf(Error);
            expect(caught?.code, bare).toBe("ENOENT");
        }

        // 非 win32 平台不受影响
        expect(resolveWinCommandTarget("nonexistent-acp-tool-xyz", { platform: "linux", pathEnv: "", cwd: untrustedCwd })).toBe(
            "nonexistent-acp-tool-xyz",
        );

        // 显式 searchCwd: true（模拟 cmd.exe 终端语义）时 cwd 优先，未命中也不抛错
        const terminalTarget = resolveWinCommandTarget("agy", {
            platform: "win32",
            pathEnv: pathDir,
            cwd: untrustedCwd,
            pathext: ".EXE;.CMD",
            searchCwd: true,
        });
        expect(terminalTarget).toBe(join(untrustedCwd, "agy.exe"));
        expect(
            resolveWinCommandTarget("unknown-builtin-or-cmd", {
                platform: "win32",
                pathEnv: "",
                cwd: untrustedCwd,
                searchCwd: true,
            }),
        ).toBe("unknown-builtin-or-cmd");

        // 显式含路径分隔符的相对路径始终相对 cwd 解析
        const binDir = join(untrustedCwd, "bin");
        mkdirSync(binDir, { recursive: true });
        writeFileSync(join(binDir, "local-tool.cmd"), "@echo ok\r\n");
        expect(
            resolveWinBatchSpawn("./bin/local-tool", ["arg1"], "win32", "", untrustedCwd, ".EXE;.CMD").isBatch,
        ).toBe(true);
    });

    it.skipIf(process.platform !== "win32")(
        "Windows 实机防 cwd 劫持：PATH 优先于不可信 cwd 里的同名 .cmd，且仅存在于 cwd 的裸 .exe/.cmd 在 spawn 前被 ENOENT 拦住",
        () => {
            const pathDir = tempDir("acp-winproc-real-path-");
            const untrustedCwd = tempDir("acp-winproc-real-cwd-");
            writeFileSync(join(pathDir, "safe-tool.cmd"), "@ECHO off\r\necho FROM_TRUSTED_PATH\r\n");
            writeFileSync(join(untrustedCwd, "safe-tool.cmd"), "@ECHO off\r\necho HIJACKED_FROM_CWD\r\n");
            writeFileSync(join(untrustedCwd, "only-in-cwd.exe"), "not-a-valid-exe");
            writeFileSync(join(untrustedCwd, "only-in-cwd.cmd"), "@ECHO off\r\necho HIJACKED_ONLY_CWD\r\n");

            const spec = resolveWinBatchSpawn("safe-tool.cmd", [], "win32", pathDir, untrustedCwd, ".EXE;.CMD");
            const run = spawnSync(spec.command, spec.args, {
                cwd: untrustedCwd,
                encoding: "utf8",
                windowsVerbatimArguments: spec.windowsVerbatimArguments,
            });
            expect(run.status).toBe(0);
            expect(run.stdout).toContain("FROM_TRUSTED_PATH");
            expect(run.stdout).not.toContain("HIJACKED_FROM_CWD");

            expect(() => resolveWinBatchSpawn("only-in-cwd.exe", [], "win32", pathDir, untrustedCwd, ".EXE;.CMD")).toThrow(/ENOENT/);
            expect(() => resolveWinBatchSpawn("only-in-cwd", [], "win32", pathDir, untrustedCwd, ".EXE;.CMD")).toThrow(/ENOENT/);
        },
    );
});

describe("win-process：系统绝对路径解析与进程树强杀（I-9 / M31）", () => {
    it("resolveWinSystemExe 优先使用 SystemRoot / WINDIR，缺失时退回裸名", () => {
        expect(resolveWinSystemExe("System32\\taskkill.exe", "taskkill", { SystemRoot: "C:\\Windows" })).toBe(
            "C:\\Windows\\System32\\taskkill.exe",
        );
        expect(resolveWinSystemExe("System32\\reg.exe", "reg", { windir: "D:\\Win" })).toBe("D:\\Win\\System32\\reg.exe");
        expect(resolveWinSystemExe("System32\\taskkill.exe", "taskkill", {})).toBe("taskkill");
    });

    it("killWinProcessTree 使用 System32\\taskkill.exe 并返回 Promise<void>（支持 exit / error / timeout 兜底）", async () => {
        // 1. 正常 exit(0)：不触发 fallback
        const calls: Array<{ command: string; args: readonly string[] }> = [];
        const spawnOk = ((command: string, args: readonly string[]) => {
            calls.push({ command, args });
            const child = Object.assign(new EventEmitter(), { kill: () => true });
            setImmediate(() => child.emit("exit", 0));
            return child;
        }) as unknown as typeof spawn;
        let fallbacks = 0;
        await killWinProcessTree(1234, () => {
            fallbacks += 1;
        }, spawnOk, { env: { SystemRoot: "C:\\Windows" } });
        expect(calls).toEqual([{ command: "C:\\Windows\\System32\\taskkill.exe", args: ["/pid", "1234", "/T", "/F"] }]);
        expect(fallbacks).toBe(0);

        // 2. error 事件：触发 fallback 一次且 Promise 正常 resolve
        const spawnErr = (() => {
            const child = Object.assign(new EventEmitter(), { kill: () => true });
            setImmediate(() => child.emit("error", new Error("ENOENT")));
            return child;
        }) as unknown as typeof spawn;
        await killWinProcessTree(1234, () => {
            fallbacks += 1;
        }, spawnErr, { env: {} });
        expect(fallbacks).toBe(1);

        // 3. 挂起超时：强杀 taskkill、触发 fallback 一次并 resolve
        let tkKilled = false;
        const spawnHang = (() =>
            Object.assign(new EventEmitter(), {
                kill: () => {
                    tkKilled = true;
                    return true;
                },
            })) as unknown as typeof spawn;
        await killWinProcessTree(1234, () => {
            fallbacks += 1;
        }, spawnHang, { timeoutMs: 40, env: {} });
        expect(tkKilled).toBe(true);
        expect(fallbacks).toBe(2);
    });

    it("killProcessTree POSIX 分支：默认仅杀单进程；detachedGroup=true 时优先杀 -pid 进程组并支持回退", async () => {
        const calls: Array<[number, string | number | undefined]> = [];
        const fakeKill = ((pid: number, sig?: string | number) => {
            calls.push([pid, sig]);
            return true;
        }) as typeof process.kill;

        await killProcessTree(4242, { platform: "linux", signal: "SIGTERM", processKill: fakeKill });
        expect(calls).toEqual([[4242, "SIGTERM"]]);

        calls.length = 0;
        await killProcessTree(4242, { platform: "linux", detachedGroup: true, processKill: fakeKill });
        expect(calls).toEqual([[-4242, "SIGKILL"]]);

        // -pid 失败时回退杀单 pid；全部失败时回调 onError 与 onFallback
        const fbCalls: string[] = [];
        const failingKill = ((pid: number) => {
            fbCalls.push(`kill:${pid}`);
            throw new Error("ESRCH");
        }) as unknown as typeof process.kill;
        await killProcessTree(4242, {
            platform: "linux",
            detachedGroup: true,
            processKill: failingKill,
            onError: () => fbCalls.push("error"),
            onFallback: () => fbCalls.push("fallback"),
        });
        expect(fbCalls).toEqual(["kill:-4242", "kill:4242", "error", "fallback"]);
    });

    it("P0-4：非法 pid（0 / -1 / NaN / Infinity / 小数）直接安全返回，且 POSIX detachedGroup && pid === 1 不调用 kill(-1)", async () => {
        const posixCalls: Array<[number, string | number | undefined]> = [];
        const fakeKill = ((pid: number, sig?: string | number) => {
            posixCalls.push([pid, sig]);
            return true;
        }) as typeof process.kill;
        let spawnCount = 0;
        const fakeSpawn = (() => {
            spawnCount += 1;
            return Object.assign(new EventEmitter(), { kill: () => true });
        }) as unknown as typeof spawn;

        for (const invalidPid of [0, -1, -999, Number.NaN, Number.POSITIVE_INFINITY, 1.5]) {
            await killProcessTree(invalidPid, { platform: "linux", detachedGroup: true, processKill: fakeKill });
            await killProcessTree(invalidPid, { platform: "win32", spawnImpl: fakeSpawn });
        }
        expect(posixCalls).toEqual([]);
        expect(spawnCount).toBe(0);

        // detachedGroup=true 且 pid === 1 时不得向 -1 发信号，只允许单杀 pid=1
        await killProcessTree(1, { platform: "linux", detachedGroup: true, processKill: fakeKill });
        expect(posixCalls).toEqual([[1, "SIGKILL"]]);
    });

    it("P1-1：Win32 分支超时后 tk.kill 触发 exit(1) 或迟到 close/error，onTimeout/onNonZeroExit/onError/onFallback 严格互斥至多一次", async () => {
        let childRef: EventEmitter | undefined;
        const events: string[] = [];
        const spawnTimeoutThenExit = (() => {
            const child = Object.assign(new EventEmitter(), {
                kill: () => {
                    // 模拟 taskkill 被 SIGKILL 后同步触发 exit(1) 与 close(1)
                    child.emit("exit", 1);
                    child.emit("close", 1);
                    return true;
                },
            });
            childRef = child;
            return child;
        }) as unknown as typeof spawn;

        await killProcessTree(4321, {
            platform: "win32",
            timeoutMs: 25,
            spawnImpl: spawnTimeoutThenExit,
            env: {},
            onTimeout: () => events.push("timeout"),
            onNonZeroExit: (code) => events.push(`nonZero:${code}`),
            onError: () => events.push("error"),
            onFallback: () => events.push("fallback"),
        });
        // 超时后额外迟到的 exit(1) / error 也必须被忽略
        childRef!.emit("exit", 1);
        childRef!.emit("error", new Error("late"));
        expect(events).toEqual(["timeout", "fallback"]);

        // error 先触发后紧跟 close(1)：只触发 onError 与一次 onFallback，绝不触发 onNonZeroExit
        const errEvents: string[] = [];
        const spawnErrorThenClose = (() => {
            const child = Object.assign(new EventEmitter(), { kill: () => true });
            setImmediate(() => {
                child.emit("error", new Error("ENOENT"));
                child.emit("close", 1);
            });
            return child;
        }) as unknown as typeof spawn;
        await killProcessTree(4321, {
            platform: "win32",
            spawnImpl: spawnErrorThenClose,
            env: {},
            onTimeout: () => errEvents.push("timeout"),
            onNonZeroExit: (code) => errEvents.push(`nonZero:${code}`),
            onError: () => errEvents.push("error"),
            onFallback: () => errEvents.push("fallback"),
        });
        expect(errEvents).toEqual(["error", "fallback"]);
    });
});

describe("win-process：Windows 环境变量大小写去重合并（M7）", () => {
    it("win32 下 Path/PATH、Pathext/PATHEXT 合并去重不产生双键；linux 下保持大小写敏感", () => {
        const winMerged = mergeEnvCaseInsensitive(
            { Path: "C:\\old", Pathext: ".EXE", KEEP: "1" },
            { PATH: "C:\\new", pathext: ".CMD;.EXE" },
            "win32",
        );
        expect(winMerged).toEqual({ KEEP: "1", PATH: "C:\\new", pathext: ".CMD;.EXE" });
        expect("Path" in winMerged).toBe(false);
        expect("Pathext" in winMerged).toBe(false);
        expect(getEnvCaseInsensitive(winMerged, "PATH", "win32")).toBe("C:\\new");
        expect(getEnvCaseInsensitive(winMerged, "Path", "win32")).toBe("C:\\new");
        expect(getEnvCaseInsensitive(winMerged, "PATHEXT", "win32")).toBe(".CMD;.EXE");

        const linuxMerged = mergeEnvCaseInsensitive({ Path: "/old" }, { PATH: "/new" }, "linux");
        expect(linuxMerged).toEqual({ Path: "/old", PATH: "/new" });
        expect(getEnvCaseInsensitive(linuxMerged, "PATH", "linux")).toBe("/new");
        expect(getEnvCaseInsensitive(linuxMerged, "Path", "linux")).toBe("/old");
    });

    it("P2-2：win32 下 overrides 传入 undefined 同步删除不同大小写的旧键，对齐 POSIX 清除语义", () => {
        const winCleared = mergeEnvCaseInsensitive(
            { Path: "C:\\old", API_KEY: "secret", KEEP: "yes" },
            { PATH: undefined, api_key: undefined, MISSING: undefined },
            "win32",
        );
        expect(winCleared).toEqual({ KEEP: "yes" });
        expect("Path" in winCleared).toBe(false);
        expect("PATH" in winCleared).toBe(false);
        expect("API_KEY" in winCleared).toBe(false);
        expect("api_key" in winCleared).toBe(false);
        expect("MISSING" in winCleared).toBe(false);

        // 先清除再重新赋值也正常工作
        const winReapplied = mergeEnvCaseInsensitive(
            { Path: "C:\\old", PATH: undefined },
            { path: "C:\\fresh" },
            "win32",
        );
        expect(winReapplied).toEqual({ path: "C:\\fresh" });
        expect("Path" in winReapplied).toBe(false);
    });
});

describe("win-process：findExecutable 通用兜底目录与 extraWinLocalDirs 注入（E-17）", () => {
    it("默认不包含扩展私有的 agy\\bin 目录，仅在调用方传入 extraWinLocalDirs 时探测；WinGet\\Links 仍默认可用", () => {
        const localAppData = tempDir("winproc-localappdata-");
        const agyBin = join(localAppData, "agy", "bin");
        const wingetBin = join(localAppData, "Microsoft", "WinGet", "Links");
        mkdirSync(agyBin, { recursive: true });
        mkdirSync(wingetBin, { recursive: true });
        writeFileSync(join(agyBin, "agy.exe"), "");
        writeFileSync(join(wingetBin, "demo.exe"), "");

        // 通用 findExecutable 不硬编码 agy\bin
        expect(
            findExecutable("agy", {
                pathEnv: "",
                platform: "win32",
                pathext: ".exe;.cmd",
                localAppData,
                homeDir: "",
            }),
        ).toBeUndefined();

        // 通过 extraWinLocalDirs 注入后可正常命中
        expect(
            findExecutable("agy", {
                pathEnv: "",
                platform: "win32",
                pathext: ".exe;.cmd",
                localAppData,
                homeDir: "",
                extraWinLocalDirs: [["agy", "bin"]],
            }),
        ).toBe(join(agyBin, "agy.exe"));

        // 通用 WinGet\Links 兜底目录不受影响
        expect(
            findExecutable("demo", {
                pathEnv: "",
                platform: "win32",
                pathext: ".exe;.cmd",
                localAppData,
                homeDir: "",
            }),
        ).toBe(join(wingetBin, "demo.exe"));
    });

    it("resolveWinCommandTarget 与 resolveWinBatchSpawn 透传 extraWinLocalDirs 给 findExecutable", () => {
        const localAppData = tempDir("winproc-resolve-extra-");
        const agyBin = join(localAppData, "agy", "bin");
        mkdirSync(agyBin, { recursive: true });
        // 使用唯一测试命令名，避免宿主机 ~/.local/bin 同名文件干扰
        writeFileSync(join(agyBin, "agy-extra-cli.exe"), "");
        writeFileSync(join(agyBin, "agy-extra-shim.cmd"), "@echo ok\r\n");

        const prevLocalAppData = process.env.LOCALAPPDATA;
        process.env.LOCALAPPDATA = localAppData;
        try {
            // 未传 extraWinLocalDirs 时默认不探测 agy\bin，按防 cwd 劫持策略抛 ENOENT
            expect(() =>
                resolveWinCommandTarget("agy-extra-cli", {
                    platform: "win32",
                    pathEnv: "",
                    pathext: ".exe;.cmd",
                }),
            ).toThrow(/ENOENT/);

            // 透传 extraWinLocalDirs 后命中 LOCALAPPDATA\agy\bin\agy-extra-cli.exe
            expect(
                resolveWinCommandTarget("agy-extra-cli", {
                    platform: "win32",
                    pathEnv: "",
                    pathext: ".exe;.cmd",
                    extraWinLocalDirs: [["agy", "bin"]],
                }),
            ).toBe(join(agyBin, "agy-extra-cli.exe"));

            // resolveWinBatchSpawn 同步透传 extraWinLocalDirs（支持 .exe 直启与 .cmd 批处理包装）
            const exeSpec = resolveWinBatchSpawn("agy-extra-cli", ["--version"], "win32", "", undefined, ".exe;.cmd", {
                extraWinLocalDirs: [["agy", "bin"]],
            });
            expect(exeSpec.isBatch).toBe(false);
            expect(exeSpec.command).toBe(join(agyBin, "agy-extra-cli.exe"));

            const cmdSpec = resolveWinBatchSpawn("agy-extra-shim", ["--flag"], "win32", "", undefined, ".exe;.cmd", {
                extraWinLocalDirs: [["agy", "bin"]],
            });
            expect(cmdSpec.isBatch).toBe(true);
            expect(cmdSpec.windowsVerbatimArguments).toBe(true);
            expect(cmdSpec.args.at(-1)).toContain(join(agyBin, "agy-extra-shim.cmd"));
        } finally {
            if (prevLocalAppData === undefined) delete process.env.LOCALAPPDATA;
            else process.env.LOCALAPPDATA = prevLocalAppData;
        }
    });
});
