import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { ChildProcess } from "node:child_process";

import { configureOcrInstaller, ocrLauncherPath } from "@/extensions/open-code-review/installer.js";
configureOcrInstaller({ vendorDir: join(tmpdir(), "ocr-runner-test-vendor") });

import {
    OcrRunError,
    STDOUT_MAX_BYTES,
    buildOcrArgs,
    buildOcrEnv,
    parseStderrProgress,
    redactDiagnostics,
    resolveOcrLauncher,
    runOcr,
    terminateChild,
    type SpawnImpl,
} from "@/extensions/open-code-review/runner.js";
import type { OcrAuth } from "@/extensions/open-code-review/auth.js";

const AUTH: OcrAuth = { llmUrl: "https://api.example.com", llmToken: "sk-test", useAnthropic: false };

function fakeSpawn(script: (child: ChildProcess) => void): SpawnImpl {
    return ((_command: string, _args: readonly string[], _options: unknown) => {
        const child = new EventEmitter() as ChildProcess;
        (child as unknown as { stdout: EventEmitter }).stdout = new EventEmitter();
        (child as unknown as { stderr: EventEmitter }).stderr = new EventEmitter();
        (child as unknown as { kill: () => boolean }).kill = () => {
            child.emit("close", null, "SIGKILL");
            return true;
        };
        queueMicrotask(() => script(child));
        return child;
    }) as unknown as SpawnImpl;
}

describe("buildOcrEnv", () => {
    it("映射凭据与协议；telemetry/更新检查恒关；不落 base 之外的字段", () => {
        const env = buildOcrEnv(AUTH, "gpt-5.6-luna", { PATH: "/usr/bin" });
        expect(env).toEqual({
            PATH: "/usr/bin",
            OCR_LLM_URL: "https://api.example.com",
            OCR_LLM_TOKEN: "sk-test",
            OCR_LLM_MODEL: "gpt-5.6-luna",
            // 恒显式：ocr 默认 useAnthropic=true，OpenAI 模型不显式置 0 会被按 Anthropic 协议打请求
            OCR_USE_ANTHROPIC: "0",
            OCR_ENABLE_TELEMETRY: "0",
            // launcher 冷却期后 detached 外呼更新检查，审查子进程必须关掉
            OCR_NO_UPDATE: "1",
        });
    });

    it("useAnthropic=true → OCR_USE_ANTHROPIC=1；无 baseUrl/token 时对应变量不设置", () => {
        const env = buildOcrEnv({ llmUrl: undefined, llmToken: undefined, useAnthropic: true }, "m", {});
        expect(env.OCR_USE_ANTHROPIC).toBe("1");
        expect(env).not.toHaveProperty("OCR_LLM_URL");
        expect(env).not.toHaveProperty("OCR_LLM_TOKEN");
    });

    it("extraHeaders → OCR_LLM_EXTRA_HEADERS（值含逗号/引号时双引号包裹）；保留头不再出现", () => {
        const env = buildOcrEnv(
            {
                llmUrl: "http://gw/v1",
                llmToken: "k",
                useAnthropic: false,
                extraHeaders: { "x-refresh-token": "jwt", "x-plain": "v" },
            },
            "m",
            {},
        );
        expect(env.OCR_LLM_EXTRA_HEADERS).toBe("x-refresh-token=jwt,x-plain=v");
    });

    it("extraHeaders 值含逗号 → 双引号包裹（splitHeaderPairs 尊重引号内逗号）", () => {
        const env = buildOcrEnv(
            { llmUrl: "http://gw/v1", llmToken: "k", useAnthropic: false, extraHeaders: { "x-list": "a,b" } },
            "m",
            {},
        );
        expect(env.OCR_LLM_EXTRA_HEADERS).toBe('x-list="a,b"');
    });

    it("extraHeaders 空/undefined → 不设置变量", () => {
        const env = buildOcrEnv({ llmUrl: "http://gw/v1", llmToken: "k", useAnthropic: false, extraHeaders: {} }, "m", {});
        expect(env).not.toHaveProperty("OCR_LLM_EXTRA_HEADERS");
    });

    it("extraEnv 并入子进程环境（registry 附加要求）", () => {
        const env = buildOcrEnv(
            { llmUrl: "https://x", llmToken: "k", useAnthropic: false, extraEnv: { AWS_PROFILE: "ocr" } },
            "m",
            {},
        );
        expect(env.AWS_PROFILE).toBe("ocr");
    });

    it("base 宿主环境走安全白名单：剥离 BEARER_TOKEN / API KEY，保留运行/代理/OCR_*", () => {
        const env = buildOcrEnv(AUTH, "m", {
            PATH: "/usr/bin",
            HOME: "/home/u",
            HTTPS_PROXY: "http://proxy:8080",
            http_proxy: "http://proxy:8080",
            LC_ALL: "en_US.UTF-8",
            NODE_EXTRA_CA_CERTS: "/ca.pem",
            NODE_ENV: "production",
            OCR_CUSTOM_FLAG: "1",
            BEARER_TOKEN: "secret-bearer",
            SEEDAGENT_NOTIFY_TOKEN: "secret-notify",
            TAVILY_API_KEY: "tvly-secret",
            OPENAI_API_KEY: "sk-host-secret",
        });
        expect(env.PATH).toBe("/usr/bin");
        expect(env.HOME).toBe("/home/u");
        expect(env.HTTPS_PROXY).toBe("http://proxy:8080");
        expect(env.http_proxy).toBe("http://proxy:8080");
        expect(env.LC_ALL).toBe("en_US.UTF-8");
        expect(env.NODE_EXTRA_CA_CERTS).toBe("/ca.pem");
        expect(env.NODE_ENV).toBe("production");
        expect(env.OCR_CUSTOM_FLAG).toBe("1");
        expect(env).not.toHaveProperty("BEARER_TOKEN");
        expect(env).not.toHaveProperty("SEEDAGENT_NOTIFY_TOKEN");
        expect(env).not.toHaveProperty("TAVILY_API_KEY");
        expect(env).not.toHaveProperty("OPENAI_API_KEY");
    });

    it("Windows 核心环境变量与 XDG/代理/证书变量保留；前缀 LC_/NODE_/OCR_ 大小写不敏感匹配", () => {
        const env = buildOcrEnv(AUTH, "m", {
            USERPROFILE: "C:\\Users\\dev",
            APPDATA: "C:\\Users\\dev\\AppData\\Roaming",
            LOCALAPPDATA: "C:\\Users\\dev\\AppData\\Local",
            HOMEDRIVE: "C:",
            HOMEPATH: "\\Users\\dev",
            WINDIR: "C:\\Windows",
            SYSTEMDRIVE: "C:",
            PROGRAMDATA: "C:\\ProgramData",
            PROGRAMFILES: "C:\\Program Files",
            "ProgramFiles(x86)": "C:\\Program Files (x86)",
            CommonProgramFiles: "C:\\Program Files\\Common Files",
            OS: "Windows_NT",
            NUMBER_OF_PROCESSORS: "16",
            PROCESSOR_ARCHITECTURE: "AMD64",
            ALL_PROXY: "socks5://127.0.0.1:1080",
            SSL_CERT_DIR: "/etc/ssl/certs",
            XDG_CONFIG_HOME: "/home/u/.config",
            XDG_CACHE_HOME: "/home/u/.cache",
            XDG_DATA_HOME: "/home/u/.local/share",
            // 大小写不敏感前缀匹配（Windows 环境变量名大小写不固定）
            lc_ctype: "zh_CN.UTF-8",
            Node_Options: "--max-old-space-size=4096",
            ocr_debug: "1",
            // 敏感变量仍被剥离
            SECRET_KEY: "should-strip",
        });
        expect(env.USERPROFILE).toBe("C:\\Users\\dev");
        expect(env.APPDATA).toBe("C:\\Users\\dev\\AppData\\Roaming");
        expect(env.LOCALAPPDATA).toBe("C:\\Users\\dev\\AppData\\Local");
        expect(env.HOMEDRIVE).toBe("C:");
        expect(env.HOMEPATH).toBe("\\Users\\dev");
        expect(env.WINDIR).toBe("C:\\Windows");
        expect(env.SYSTEMDRIVE).toBe("C:");
        expect(env.PROGRAMDATA).toBe("C:\\ProgramData");
        expect(env.PROGRAMFILES).toBe("C:\\Program Files");
        expect(env["ProgramFiles(x86)"]).toBe("C:\\Program Files (x86)");
        expect(env.CommonProgramFiles).toBe("C:\\Program Files\\Common Files");
        expect(env.OS).toBe("Windows_NT");
        expect(env.NUMBER_OF_PROCESSORS).toBe("16");
        expect(env.PROCESSOR_ARCHITECTURE).toBe("AMD64");
        expect(env.ALL_PROXY).toBe("socks5://127.0.0.1:1080");
        expect(env.SSL_CERT_DIR).toBe("/etc/ssl/certs");
        expect(env.XDG_CONFIG_HOME).toBe("/home/u/.config");
        expect(env.XDG_CACHE_HOME).toBe("/home/u/.cache");
        expect(env.XDG_DATA_HOME).toBe("/home/u/.local/share");
        expect(env.lc_ctype).toBe("zh_CN.UTF-8");
        expect(env.Node_Options).toBe("--max-old-space-size=4096");
        expect(env.ocr_debug).toBe("1");
        expect(env).not.toHaveProperty("SECRET_KEY");
    });
});

describe("buildOcrArgs", () => {
    it("review 与 scan 都用 json + human audience（human+json=进度走 stderr，agent 会完全抑制进度行）", () => {
        expect(buildOcrArgs("review")).toEqual(["review", "--format", "json", "--audience", "human"]);
        expect(buildOcrArgs("scan")).toEqual(["scan", "--format", "json", "--audience", "human"]);
    });

    it("scan 模式透传 --path（去首尾空白）；review 模式忽略 scanPath", () => {
        expect(buildOcrArgs("scan", { scanPath: " src, lib " })).toEqual([
            "scan", "--format", "json", "--audience", "human", "--path", "src, lib",
        ]);
        expect(buildOcrArgs("review", { scanPath: "src" })).toEqual(["review", "--format", "json", "--audience", "human"]);
        expect(buildOcrArgs("scan", { scanPath: "   " })).toEqual(["scan", "--format", "json", "--audience", "human"]);
    });

    it("review 模式：commit/from/to 分别透传；空白值忽略；scan 模式忽略全部", () => {
        expect(buildOcrArgs("review", { commit: " HEAD " })).toEqual([
            "review", "--format", "json", "--audience", "human", "--commit", "HEAD",
        ]);
        expect(buildOcrArgs("review", { from: "main", to: "feature-x" })).toEqual([
            "review", "--format", "json", "--audience", "human", "--from", "main", "--to", "feature-x",
        ]);
        expect(buildOcrArgs("review", { commit: "  ", from: "  ", to: "  " })).toEqual([
            "review", "--format", "json", "--audience", "human",
        ]);
        expect(buildOcrArgs("scan", { commit: "HEAD", from: "main", to: "dev" })).toEqual([
            "scan", "--format", "json", "--audience", "human",
        ]);
    });

    it("review 特有 flags：effort/background 仅 review 透传 effort，background 两模式都传", () => {
        expect(buildOcrArgs("review", { effort: "high", background: "登录限流" })).toEqual([
            "review", "--format", "json", "--audience", "human", "--effort", "high", "--background", "登录限流",
        ]);
        expect(buildOcrArgs("scan", { effort: "high", background: "登录限流" })).toEqual([
            "scan", "--format", "json", "--audience", "human", "--background", "登录限流",
        ]);
    });
});

describe("resolveOcrLauncher", () => {
    it("OCR_BIN 优先，直接作为 command", () => {
        const launcher = resolveOcrLauncher({ OCR_BIN: "/usr/local/bin/ocr" });
        expect(launcher).toEqual({ command: "/usr/local/bin/ocr", args: [] });
    });

    it("无 OCR_BIN 且数据目录未安装 → undefined（installDir 指向不存在目录，隔离真机安装状态）", () => {
        expect(resolveOcrLauncher({}, join(tmpdir(), "ocr-not-installed-"))).toBeUndefined();
    });

    it("数据目录已安装 → node <ocrLauncherPath(installDir)>", () => {
        const installDir = mkdtempSync(join(tmpdir(), "ocr-launcher-installed-"));
        try {
            const launcherJs = ocrLauncherPath(installDir);
            mkdirSync(dirname(launcherJs), { recursive: true });
            writeFileSync(launcherJs, "// fake launcher", "utf8");

            const launcher = resolveOcrLauncher({}, installDir);
            expect(launcher).toEqual({ command: process.execPath, args: [launcherJs] });
        } finally {
            rmSync(installDir, { recursive: true, force: true });
        }
    });
});

describe("redactDiagnostics", () => {
    it("掩码 sk- 与 Bearer 形态的凭据片段，保留其余内容", () => {
        const input = "auth failed: sk-abcd1234efgh and Bearer xyz789, url https://api.example.com";
        const out = redactDiagnostics(input);
        expect(out).not.toContain("sk-abcd1234efgh");
        expect(out).not.toContain("xyz789");
        expect(out).toContain("sk-***");
        expect(out).toContain("Bearer ***");
        expect(out).toContain("https://api.example.com");
    });
});

describe("parseStderrProgress", () => {
    it("完整行返回；无换行尾部保留为 rest 供下个 chunk 拼接", () => {
        const first = parseStderrProgress("[ocr] 3 file(s) chan");
        expect(first.lines).toEqual([]);
        expect(first.rest).toBe("[ocr] 3 file(s) chan");

        const second = parseStderrProgress(`${first.rest}ged, reviewing 2\n[ocr] Session: abc`);
        expect(second.lines).toEqual(["[ocr] 3 file(s) changed, reviewing 2"]);
        expect(second.rest).toBe("[ocr] Session: abc");
    });

    it("\\r 刷新帧只保留最后一帧；空白帧行丢弃", () => {
        const { lines, rest } = parseStderrProgress(
            "[ocr] 10%\r[ocr] 50%\r[ocr] 90%\n[ocr] done\n\r\n",
        );
        expect(lines).toEqual(["[ocr] 90%", "[ocr] done"]);
        expect(rest).toBe("");
    });

    it("rest 内旧帧折叠（防止 \\r 刷新无换行导致 rest 无界增长）", () => {
        const { rest } = parseStderrProgress("[ocr] 10%\r[ocr] 20%\r[ocr] 30%");
        expect(rest).toBe("[ocr] 30%");
    });

    it("JSON dump 形态行被过滤（ocr 失败时 stderr 重复 dump 一份 stdout JSON）", () => {
        const { lines } = parseStderrProgress(
            '{\n  "status": "failed",\n  "llm": {\n    "model": "probe"\n  },\n}\n[ocr] Session: abc\n',
        );
        expect(lines).toEqual(["[ocr] Session: abc"]);
    });

    it("超长行（>500 字符）过滤，正常长度行透传", () => {
        const long = "x".repeat(501);
        const { lines } = parseStderrProgress(`${long}\n[ocr] ok\n`);
        expect(lines).toEqual(["[ocr] ok"]);
    });
});

describe("terminateChild", () => {
    const makeChild = (pid?: number) => {
        const child = new EventEmitter() as ChildProcess;
        if (pid !== undefined) (child as { pid?: number }).pid = pid;
        (child as { exitCode: number | null }).exitCode = null;
        (child as { signalCode: NodeJS.Signals | null }).signalCode = null;
        const stdoutDestroy = vi.fn();
        const stderrDestroy = vi.fn();
        (child as unknown as { stdout: { destroy: () => void } }).stdout = { destroy: stdoutDestroy };
        (child as unknown as { stderr: { destroy: () => void } }).stderr = { destroy: stderrDestroy };
        const killCalls: string[] = [];
        (child as unknown as { kill: (signal?: string) => boolean }).kill = (signal?: string) => {
            killCalls.push(signal ?? "SIGTERM");
            return true;
        };
        return { child, killCalls, stdoutDestroy, stderrDestroy };
    };
    const noopSpawn = ((_command: string, _args: readonly string[], _options: unknown) =>
        new EventEmitter() as ChildProcess) as unknown as SpawnImpl;

    it("Windows：taskkill /T /F 树杀整棵进程树（launcher 死后 Go 孙进程不留孤儿），不走 child.kill", () => {
        const { child, killCalls } = makeChild(4242);
        const spawns: { command: string; args: string[] }[] = [];
        const spawnImpl = ((command: string, args: readonly string[]) => {
            spawns.push({ command, args: [...args] });
            return new EventEmitter() as ChildProcess;
        }) as unknown as SpawnImpl;

        terminateChild(child, spawnImpl, "win32");

        expect(spawns).toHaveLength(1);
        expect(spawns[0]!.command).toMatch(/(?:^|[\\/])taskkill(?:\.exe)?$/i);
        expect(spawns[0]!.args).toEqual(["/pid", "4242", "/T", "/F"]);
        expect(killCalls).toEqual([]);
    });

    it("Windows：pid 缺失（spawn 本身失败）→ 兜底 SIGKILL，不发起 taskkill", () => {
        const { child, killCalls } = makeChild(undefined);
        const spawns: string[] = [];
        const spawnImpl = ((command: string) => {
            spawns.push(command);
            return new EventEmitter() as ChildProcess;
        }) as unknown as SpawnImpl;

        terminateChild(child, spawnImpl, "win32");

        expect(spawns).toEqual([]);
        expect(killCalls).toEqual(["SIGKILL"]);
    });

    it("Windows：taskkill 非零退出（1=拒绝访问/128=已不存在）→ console.warn 留痕；exit=0 不告警", () => {
        const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
        try {
            const { child } = makeChild(4242);
            const killers: EventEmitter[] = [];
            const spawnImpl = ((_command: string, _args: readonly string[]) => {
                const killer = new EventEmitter() as ChildProcess;
                killers.push(killer);
                return killer;
            }) as unknown as SpawnImpl;

            terminateChild(child, spawnImpl, "win32");
            terminateChild(child, spawnImpl, "win32");
            killers[0]?.emit("close", 128, null);
            killers[1]?.emit("close", 0, null);

            expect(warn).toHaveBeenCalledTimes(1);
            expect(String(warn.mock.calls[0]?.[0])).toContain("128");
        } finally {
            warn.mockRestore();
        }
    });

    it("Windows：taskkill 异步启动失败（'error' 事件）被吞掉，不崩宿主", async () => {
        const { child } = makeChild(4242);
        const spawnImpl = ((_command: string, _args: readonly string[]) => {
            const killer = new EventEmitter() as ChildProcess;
            // 无监听时 EventEmitter 的 'error' 会在微任务里以 uncaught exception 炸掉测试进程
            queueMicrotask(() => killer.emit("error", new Error("spawn taskkill ENOENT")));
            return killer;
        }) as unknown as SpawnImpl;

        expect(() => terminateChild(child, spawnImpl, "win32")).not.toThrow();
        await new Promise((resolve) => setTimeout(resolve, 10)); // error 事件已派发且被吞
    });

    it("POSIX：优先对 -child.pid 进程组发 SIGTERM，宽限期后仍存活升级 SIGKILL；失败回退 child.kill", async () => {
        const { child, killCalls } = makeChild(4242);
        const pgCalls: Array<[number, string | number | undefined]> = [];
        const fakeProcessKill = ((pid: number, sig?: string | number) => {
            pgCalls.push([pid, sig]);
            return true;
        }) as typeof process.kill;

        terminateChild(child, noopSpawn, "linux", 30, fakeProcessKill);
        expect(pgCalls).toEqual([[-4242, "SIGTERM"]]);
        expect(killCalls).toEqual([]);

        await new Promise((resolve) => setTimeout(resolve, 100));
        expect(pgCalls).toEqual([[-4242, "SIGTERM"], [-4242, "SIGKILL"]]);

        // 进程组 kill 抛错时回退 child.kill
        const { child: fbChild, killCalls: fbCalls } = makeChild(4243);
        const failingProcessKill = (() => {
            throw new Error("ESRCH");
        }) as unknown as typeof process.kill;
        terminateChild(fbChild, noopSpawn, "linux", 30, failingProcessKill);
        expect(fbCalls).toEqual(["SIGTERM"]);
        await new Promise((resolve) => setTimeout(resolve, 100));
        expect(fbCalls).toEqual(["SIGTERM", "SIGKILL"]);
    });

    it("POSIX：宽限期内已 close 则清除定时器不再升级 SIGKILL", async () => {
        const { child, killCalls, stdoutDestroy, stderrDestroy } = makeChild(4242);
        const pgCalls: Array<[number, string | number | undefined]> = [];
        const fakeProcessKill = ((pid: number, sig?: string | number) => {
            pgCalls.push([pid, sig]);
            return true;
        }) as typeof process.kill;

        terminateChild(child, noopSpawn, "linux", 30, fakeProcessKill);
        // 宽限期内收到 close 事件 → 取消 SIGKILL 定时器
        child.emit("close", 0, null);
        await new Promise((resolve) => setTimeout(resolve, 100));

        expect(pgCalls).toEqual([[-4242, "SIGTERM"]]);
        expect(killCalls).toEqual([]);
        expect(stdoutDestroy).not.toHaveBeenCalled();
        expect(stderrDestroy).not.toHaveBeenCalled();
    });

    it("POSIX：launcher 先退出（exitCode !== null）但未 close 时，宽限期后仍向 -pid 发送 SIGKILL 并销毁 stdio 管道", async () => {
        const { child, killCalls, stdoutDestroy, stderrDestroy } = makeChild(4242);
        // 模拟 Node launcher 已退出（exitCode=0），但 Go 孙进程仍占用 stdout/stderr 管道，close 尚未触发
        (child as { exitCode: number | null }).exitCode = 0;
        const pgCalls: Array<[number, string | number | undefined]> = [];
        const fakeProcessKill = ((pid: number, sig?: string | number) => {
            pgCalls.push([pid, sig]);
            return true;
        }) as typeof process.kill;

        terminateChild(child, noopSpawn, "linux", 30, fakeProcessKill);
        expect(pgCalls).toEqual([[-4242, "SIGTERM"]]);

        await new Promise((resolve) => setTimeout(resolve, 100));

        expect(pgCalls).toEqual([[-4242, "SIGTERM"], [-4242, "SIGKILL"]]);
        expect(killCalls).toEqual([]);
        expect(stdoutDestroy).toHaveBeenCalledTimes(1);
        expect(stderrDestroy).toHaveBeenCalledTimes(1);
    });

    it("POSIX：宽限期升级 SIGKILL 遇 ESRCH 时忽略异常并仍销毁 stdio 管道防挂死", async () => {
        const { child, stdoutDestroy, stderrDestroy } = makeChild(4244);
        let calls = 0;
        const fakeProcessKill = ((_pid: number, sig?: string | number) => {
            calls += 1;
            if (sig === "SIGKILL") {
                const err = new Error("kill ESRCH") as NodeJS.ErrnoException;
                err.code = "ESRCH";
                throw err;
            }
            return true;
        }) as typeof process.kill;

        terminateChild(child, noopSpawn, "linux", 30, fakeProcessKill);
        await new Promise((resolve) => setTimeout(resolve, 100));

        expect(calls).toBe(2);
        expect(stdoutDestroy).toHaveBeenCalledTimes(1);
        expect(stderrDestroy).toHaveBeenCalledTimes(1);
    });
});

describe("runOcr", () => {
    const LAUNCHER = { command: "node", args: ["/fake/ocr.js"] };
    const deps = (script: (child: ChildProcess) => void) => ({ spawnImpl: fakeSpawn(script), launcher: LAUNCHER });

    it("成功：注入环境变量与参数，stdout JSON 被解析", async () => {
        let captured: { args: string[]; env: Record<string, string>; cwd: string } | undefined;
        const spawnImpl = ((_command: string, args: readonly string[], options: { cwd: string; env: Record<string, string> }) => {
            captured = { args: [...args], env: options.env, cwd: options.cwd };
            const child = new EventEmitter() as ChildProcess;
            (child as unknown as { stdout: EventEmitter }).stdout = new EventEmitter();
            (child as unknown as { stderr: EventEmitter }).stderr = new EventEmitter();
            (child as unknown as { kill: () => boolean }).kill = () => true;
            queueMicrotask(() => {
                (child as unknown as { stdout: EventEmitter }).stdout.emit(
                    "data",
                    Buffer.from(JSON.stringify({ status: "success", comments: [] })),
                );
                child.emit("close", 0);
            });
            return child;
        }) as unknown as SpawnImpl;

        const out = await runOcr(
            { cwd: "/repo", mode: "review", auth: AUTH, model: "m", timeoutMs: 60_000 },
            { spawnImpl, launcher: LAUNCHER },
        );
        expect(out.status).toBe("success");
        expect(captured?.cwd).toBe("/repo");
        expect(captured?.env.OCR_LLM_TOKEN).toBe("sk-test");
        expect(captured?.args.slice(0, LAUNCHER.args.length)).toEqual(LAUNCHER.args);
        expect(captured?.args).toContain("--format");
    });

    it("非零退出 → OcrRunError 携带脱敏后的 stderr 尾部", async () => {
        const script = (child: ChildProcess) => {
            (child as unknown as { stderr: EventEmitter }).stderr.emit(
                "data",
                Buffer.from("boom with key sk-secret123456"),
            );
            child.emit("close", 1);
        };
        await expect(runOcr({ cwd: "/repo", mode: "review", auth: AUTH, model: "m", timeoutMs: 60_000 }, deps(script)))
            .rejects.toThrow(OcrRunError);
        try {
            await runOcr({ cwd: "/repo", mode: "review", auth: AUTH, model: "m", timeoutMs: 60_000 }, deps(script));
        } catch (error) {
            expect((error as OcrRunError).stderrTail).toContain("boom");
            expect((error as OcrRunError).stderrTail).toContain("sk-***");
            expect((error as OcrRunError).stderrTail).not.toContain("sk-secret123456");
            expect((error as OcrRunError).exitCode).toBe(1);
        }
    });

    it("海量 stderr 经尾部滚动缓冲截断，保留最后 4KB 且脱敏、不损坏多字节 UTF-8", async () => {
        const script = (child: ChildProcess) => {
            const stderr = (child as unknown as { stderr: EventEmitter }).stderr;
            // 连续写入 > 64KB（多段小 chunk + 超 8KB 单 chunk），验证滚动缓冲截留尾部
            stderr.emit("data", Buffer.from("EARLY-MARKER-SHOULD-BE-DROPPED\n"));
            for (let i = 0; i < 40; i++) {
                stderr.emit("data", Buffer.from("审".repeat(512)));
            }
            stderr.emit("data", Buffer.from("x".repeat(10_000)));
            stderr.emit("data", Buffer.from("\nFINAL-TAIL-MARKER sk-tailsecret999\n"));
            child.emit("close", 1);
        };
        let caught: OcrRunError | undefined;
        try {
            await runOcr({ cwd: "/repo", mode: "review", auth: AUTH, model: "m", timeoutMs: 60_000 }, deps(script));
        } catch (error) {
            caught = error as OcrRunError;
        }
        expect(caught).toBeInstanceOf(OcrRunError);
        expect(caught?.stderrTail).toBeDefined();
        expect(Buffer.byteLength(caught!.stderrTail!, "utf8")).toBeLessThanOrEqual(4096);
        expect(caught!.stderrTail).not.toContain("EARLY-MARKER-SHOULD-BE-DROPPED");
        expect(caught!.stderrTail).toContain("FINAL-TAIL-MARKER sk-***");
        expect(caught!.stderrTail).not.toContain("sk-tailsecret999");
        expect(caught!.stderrTail).not.toContain("\uFFFD");
    });

    it("被信号终止（exit code null）→ 错误消息区分信号形态", async () => {
        const script = (child: ChildProcess) => {
            child.emit("close", null, "SIGKILL");
        };
        await expect(runOcr({ cwd: "/repo", mode: "review", auth: AUTH, model: "m", timeoutMs: 60_000 }, deps(script)))
            .rejects.toThrow(/被信号 SIGKILL/);
    });

    it("spawn 启动失败（error 事件）→ 包装为 OcrRunError 而非裸异常", async () => {
        const spawnImpl = ((_command: string, _args: readonly string[], _options: unknown) => {
            const child = new EventEmitter() as ChildProcess;
            (child as unknown as { stdout: EventEmitter }).stdout = new EventEmitter();
            (child as unknown as { stderr: EventEmitter }).stderr = new EventEmitter();
            (child as unknown as { kill: () => boolean }).kill = () => true;
            queueMicrotask(() => child.emit("error", new Error("spawn ENOENT")));
            return child;
        }) as unknown as SpawnImpl;

        await expect(
            runOcr({ cwd: "/repo", mode: "review", auth: AUTH, model: "m", timeoutMs: 60_000 }, { spawnImpl, launcher: LAUNCHER }),
        ).rejects.toThrow(/启动失败.*ENOENT/);
    });

    it("外部 signal 已 abort（pre-aborted）→ 启动前直接抛错，不 spawn 子进程", async () => {
        let spawned = false;
        const spawnImpl = (() => {
            spawned = true;
            return new EventEmitter() as ChildProcess;
        }) as unknown as SpawnImpl;

        await expect(
            runOcr(
                { cwd: "/repo", mode: "review", auth: AUTH, model: "m", timeoutMs: 60_000, signal: AbortSignal.abort() },
                { spawnImpl, launcher: LAUNCHER },
            ),
        ).rejects.toThrow(/启动前已被中止/);
        expect(spawned).toBe(false);
    });

    it("运行中外 signal abort → 终止子进程（win32 树杀 / POSIX 信号）并抛 OcrRunError", async () => {
        const controller = new AbortController();
        const spawnCommands: string[] = [];
        const killSignals: string[] = [];
        let launcherChild: EventEmitter | undefined;
        const spawnImpl = ((_command: string, _args: readonly string[], _options: unknown) => {
            const child = new EventEmitter() as ChildProcess;
            (child as unknown as { stdout: EventEmitter }).stdout = new EventEmitter();
            (child as unknown as { stderr: EventEmitter }).stderr = new EventEmitter();
            (child as unknown as { pid?: number }).pid = 4242;
            (child as unknown as { kill: (signal?: string) => boolean }).kill = (signal?: string) => {
                killSignals.push(signal ?? "SIGTERM");
                child.emit("close", null, (signal ?? "SIGTERM") as NodeJS.Signals);
                return true;
            };
            spawnCommands.push(_command);
            if (/(?:^|[\\/])taskkill(?:\.exe)?$/i.test(_command)) {
                // 树杀生效：launcher（连同 Go 孙进程）被强制终止，close 事件照常到达
                queueMicrotask(() => launcherChild?.emit("close", 1, null));
            } else {
                launcherChild = child;
                queueMicrotask(() => controller.abort());
            }
            return child;
        }) as unknown as SpawnImpl;

        await expect(
            runOcr(
                { cwd: "/repo", mode: "review", auth: AUTH, model: "m", timeoutMs: 60_000, signal: controller.signal },
                { spawnImpl, launcher: LAUNCHER },
            ),
        ).rejects.toThrow(/超时或被中止/);
        // 终止路径按平台分治：win32 走 taskkill 树杀，POSIX 走 child.kill 信号（双平台行为细节由 terminateChild 单测覆盖）
        if (process.platform === "win32") {
            expect(spawnCommands.some((cmd) => /(?:^|[\\/])taskkill(?:\.exe)?$/i.test(cmd))).toBe(true);
        } else {
            expect(killSignals).toContain("SIGTERM");
        }
    });

    it("stdout 超过 32MB 硬上限 → 中止子进程并抛 OcrRunError", async () => {
        const script = (child: ChildProcess) => {
            const stdout = (child as unknown as { stdout: EventEmitter }).stdout;
            const big = Buffer.alloc(17 * 1024 * 1024, 0x61);
            stdout.emit("data", big);
            stdout.emit("data", big); // 累计 34MB > STDOUT_MAX_BYTES(32MB)
        };
        await expect(
            runOcr({ cwd: "/repo", mode: "review", auth: AUTH, model: "m", timeoutMs: 60_000 }, deps(script)),
        ).rejects.toThrow(new RegExp(`stdout.*${STDOUT_MAX_BYTES}`));
    });

    it("超时 → kill 子进程并抛 OcrRunError", async () => {
        const script = () => {
            /* 永不 close，等 kill */
        };
        await expect(
            runOcr({ cwd: "/repo", mode: "review", auth: AUTH, model: "m", timeoutMs: 30 }, deps(script)),
        ).rejects.toThrow(/超时或被中止/);
    }, 5_000);

    describe("onProgress 进度回调", () => {
        const OK_STDOUT = JSON.stringify({ status: "success", comments: [] });
        const emit = (child: ChildProcess, channel: "stdout" | "stderr", text: string): void => {
            (child as unknown as Record<"stdout" | "stderr", EventEmitter>)[channel].emit("data", Buffer.from(text));
        };

        it("stderr 进度行脱敏后回调；无换行残余在 close 后 flush", async () => {
            const batches: string[][] = [];
            const script = (child: ChildProcess) => {
                emit(child, "stderr", "[ocr] 2 file(s) changed, reviewing 2 in 1 group\n");
                emit(child, "stderr", "auth retry with sk-livekey123456\n");
                emit(child, "stderr", "[ocr] Session: abc-def"); // 无换行，靠 close flush
                emit(child, "stdout", OK_STDOUT);
                child.emit("close", 0);
            };
            const out = await runOcr(
                {
                    cwd: "/repo", mode: "review", auth: AUTH, model: "m", timeoutMs: 60_000,
                    onProgress: (lines) => batches.push([...lines]),
                },
                deps(script),
            );
            expect(out.status).toBe("success");
            const all = batches.flat();
            expect(all).toContain("[ocr] 2 file(s) changed, reviewing 2 in 1 group");
            expect(all).toContain("auth retry with sk-***"); // 脱敏后再回调
            expect(all).not.toContain("sk-livekey123456");
            expect(all).toContain("[ocr] Session: abc-def"); // 残余半行 flush
        });

        it("节流：300ms 窗口内到达的行合并成一批回调", async () => {
            const batches: string[][] = [];
            let stderr: EventEmitter | undefined;
            let finish: (() => void) | undefined;
            const script = (child: ChildProcess) => {
                stderr = (child as unknown as { stderr: EventEmitter }).stderr;
                finish = () => {
                    emit(child, "stdout", OK_STDOUT);
                    child.emit("close", 0);
                };
            };
            const promise = runOcr(
                {
                    cwd: "/repo", mode: "review", auth: AUTH, model: "m", timeoutMs: 60_000,
                    onProgress: (lines) => batches.push([...lines]),
                },
                deps(script),
            );
            await Promise.resolve(); // 等 queueMicrotask 跑 script，拿到 stderr/finish 引用

            stderr?.emit("data", Buffer.from("[ocr] line1\n")); // 首批立即发
            stderr?.emit("data", Buffer.from("[ocr] line2\n")); // 节流窗内 → pending
            await new Promise((r) => setTimeout(r, 60));
            expect(batches).toEqual([["[ocr] line1"]]); // line2 尚未回调

            await new Promise((r) => setTimeout(r, 400)); // 越过节流窗 → 合并发出
            expect(batches).toEqual([["[ocr] line1"], ["[ocr] line2"]]);

            // 距上次 flush 已 >300ms，同 chunk 两行应立即作为一批发出
            await new Promise((r) => setTimeout(r, 400));
            stderr?.emit("data", Buffer.from("[ocr] line3\n[ocr] line4\n"));
            expect(batches).toEqual([["[ocr] line1"], ["[ocr] line2"], ["[ocr] line3", "[ocr] line4"]]);

            finish?.();
            await promise;
        }, 5_000);

        it("非零退出也 flush 已积累的进度行（失败前的进度可见）", async () => {
            const batches: string[][] = [];
            const script = (child: ChildProcess) => {
                emit(child, "stderr", "[ocr] Plan completed for group \"a.js\"\n");
                child.emit("close", 1);
            };
            await expect(
                runOcr(
                    {
                        cwd: "/repo", mode: "review", auth: AUTH, model: "m", timeoutMs: 60_000,
                        onProgress: (lines) => batches.push([...lines]),
                    },
                    deps(script),
                ),
            ).rejects.toThrow(OcrRunError);
            expect(batches.flat()).toContain('[ocr] Plan completed for group "a.js"');
        });

        it("spawn error 路径：pending 行在 finally 中 flush，且无迟到 timer 回调", async () => {
            const batches: string[][] = [];
            const script = (child: ChildProcess) => {
                const stderr = (child as unknown as { stderr: EventEmitter }).stderr;
                stderr.emit("data", Buffer.from("[ocr] line1\n")); // 立即批
                stderr.emit("data", Buffer.from("[ocr] line2\n")); // pending + armed timer
                child.emit("error", new Error("spawn ENOENT"));
            };
            await expect(
                runOcr(
                    {
                        cwd: "/repo", mode: "review", auth: AUTH, model: "m", timeoutMs: 60_000,
                        onProgress: (lines) => batches.push([...lines]),
                    },
                    deps(script),
                ),
            ).rejects.toThrow(/启动失败/);
            // error 路径的 finally 也必须补发 pending（失败前的进度不丢）
            expect(batches.flat()).toContain("[ocr] line2");
            const count = batches.length;
            await new Promise((r) => setTimeout(r, 400));
            expect(batches.length).toBe(count); // timer 已清，无迟到回调
        }, 5_000);

        it("跨 chunk 的多字节 UTF-8 字符不损坏（CJK 诊断/路径）", async () => {
            const batches: string[][] = [];
            const raw = Buffer.from("[ocr] 审查中…\n", "utf8");
            // 「审」= E5 AE A1 三字节，在第 1 字节后切开，模拟 pipe chunk 边界落在多字节序列中间
            const cut = raw.indexOf(Buffer.from([0xe5])) + 1;
            const script = (child: ChildProcess) => {
                const stderr = (child as unknown as { stderr: EventEmitter }).stderr;
                stderr.emit("data", raw.subarray(0, cut));
                stderr.emit("data", raw.subarray(cut));
                emit(child, "stdout", OK_STDOUT);
                child.emit("close", 0);
            };
            await runOcr(
                {
                    cwd: "/repo", mode: "review", auth: AUTH, model: "m", timeoutMs: 60_000,
                    onProgress: (lines) => batches.push([...lines]),
                },
                deps(script),
            );
            const joined = batches.flat().join("\n");
            expect(joined).toContain("审查中");
            expect(joined).not.toContain("\uFFFD");
        });

        it("未传 onProgress 时不影响执行（无回调路径）", async () => {
            const script = (child: ChildProcess) => {
                emit(child, "stderr", "[ocr] noise\n");
                emit(child, "stdout", OK_STDOUT);
                child.emit("close", 0);
            };
            const out = await runOcr(
                { cwd: "/repo", mode: "review", auth: AUTH, model: "m", timeoutMs: 60_000 },
                deps(script),
            );
            expect(out.status).toBe("success");
        });
    });
});
