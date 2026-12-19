import { describe, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { resolveBashShellPath } from "@/shared/shell-detect.js";
import { buildHookEnv, killAllRunning, pendingSpawnCount, runHook, runningCount, shellInvocation } from "@/extensions/hooks/runner.js";
import type { HookConfig, HookInput } from "@/extensions/hooks/types.js";

/**
 * runner 测试：用 process.execPath 起真实 node 子进程，覆盖 stdin 送达、
 * 退出码、超时杀进程树、启动失败、EPIPE、后台运行、中止。
 * 「派生长寿孙进程」用例依赖真实 bash，找不到时跳过。
 */

function makeHook(overrides: Partial<HookConfig> = {}): HookConfig {
    return {
        id: "h1",
        enabled: true,
        event: "PreToolUse",
        runMode: "process",
        command: process.execPath,
        args: [],
        shell: "",
        matcher: "",
        background: false,
        timeoutSec: 5,
        statusMessage: "",
        agents: "*",
        createdAt: "2026-01-01T00:00:00Z",
        updatedAt: "2026-01-01T00:00:00Z",
        ...overrides,
    };
}

function makeInput(overrides: Partial<HookInput> = {}): HookInput {
    return {
        hook_event_name: "PreToolUse",
        hook_id: "h1",
        cwd: process.cwd(),
        ...overrides,
    };
}

const READER_SCRIPT = "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>process.exit(JSON.parse(s).hook_event_name==='PreToolUse'?0:9))";

function baseOpts(overrides: Partial<Parameters<typeof runHook>[0]> = {}): Parameters<typeof runHook>[0] {
    return {
        hook: makeHook(),
        cwd: process.cwd(),
        input: makeInput(),
        env: {},
        wait: true,
        ...overrides,
    };
}

function sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

async function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
    const dir = mkdtempSync(join(tmpdir(), "hooks-script-"));
    try {
        return await fn(dir);
    } finally {
        rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
}

function makeScriptHook(scriptPath: string, overrides: Partial<HookConfig> = {}): HookConfig {
    return makeHook({
        runMode: "script",
        command: scriptPath,
        args: [],
        shell: "",
        ...overrides,
    });
}

describe("runHook 进程模式", () => {
    it("stdin 送达且 exit 0 → ok", async () => {
        const outcome = await runHook(baseOpts({
            hook: makeHook({ args: ["-e", READER_SCRIPT] }),
        }));
        expect(outcome).toMatchObject({ kind: "ok", exitCode: 0 });
    });

    it("exit 2 → kind exit + stderr", async () => {
        const outcome = await runHook(baseOpts({
            hook: makeHook({ args: ["-e", "process.stderr.write('no');process.exit(2)"] }),
        }));
        expect(outcome).toMatchObject({ kind: "exit", exitCode: 2 });
        expect(outcome.kind === "exit" && outcome.stderr).toBe("no");
    });

    it("exit 1 → kind exit", async () => {
        const outcome = await runHook(baseOpts({
            hook: makeHook({ args: ["-e", "process.exit(1)"] }),
        }));
        expect(outcome).toMatchObject({ kind: "exit", exitCode: 1 });
    });

    it("超时 → timeout 且进程树被杀", async () => {
        const outcome = await runHook(baseOpts({
            hook: makeHook({ args: ["-e", "setInterval(()=>{},1000)"], timeoutSec: 1 }),
        }));
        expect(outcome.kind).toBe("timeout");
        expect(outcome.kind === "timeout" && outcome.durationMs).toBeLessThan(3000);
        expect(runningCount()).toBe(0);
    });

    it("不存在的命令 → spawn-error", async () => {
        const outcome = await runHook(baseOpts({
            hook: makeHook({ command: "definitely-not-a-command-xyz" }),
        }));
        expect(outcome).toMatchObject({ kind: "spawn-error" });
        expect(outcome.kind === "spawn-error" && outcome.message).toBeTruthy();
    });

    it("不读 stdin 的子进程不报 EPIPE", async () => {
        const outcome = await runHook(baseOpts({
            hook: makeHook({ args: ["-e", "process.exit(0)"] }),
            input: makeInput({ prompt: "x".repeat(1024 * 1024) }),
        }));
        expect(outcome.kind).toBe("ok");
    });

    it("cwd 不存在时直接返回 spawn-error，绝不静默切到 DATA_DIR 执行", async () => {
        const onFinish = vi.fn();
        const missingCwd = join(tmpdir(), "nope-" + Date.now());
        const outcome = await runHook(baseOpts({
            hook: makeHook({ args: ["-e", "process.exit(0)"] }),
            cwd: missingCwd,
            onFinish,
        }));
        expect(outcome.kind).toBe("spawn-error");
        expect(outcome.kind === "spawn-error" && outcome.message).toContain(missingCwd);
        expect(onFinish).toHaveBeenCalledTimes(1);
        expect(onFinish).toHaveBeenCalledWith(outcome);
    });
});

describe("runHook shell 模式", () => {
    // 派生长寿孙进程的钩子要在 2 秒内返回：bash 的 & 让孙进程脱离，钩子本身 exit 0。
    // 孙进程 5 秒后自行退出，无需清理。仅在找得到 bash 时运行。
    it.skipIf(!resolveBashShellPath())("派生长寿孙进程的钩子 2 秒内返回", async () => {
        const outcome = await runHook(baseOpts({
            hook: makeHook({
                runMode: "shell",
                shell: "",
                command: `"${process.execPath.replace(/\\/g, "/")}" -e "setTimeout(()=>{},5000)" & exit 0`,
            }),
        }));
        expect(outcome.kind).toBe("ok");
        expect(outcome.kind !== "background" && outcome.durationMs).toBeLessThan(2000);
    });
});

describe("runHook 后台与中止", () => {
    it("wait:false → 立即 background，进程仍受超时约束", async () => {
        const onFinish = vi.fn();
        const started = Date.now();
        const outcome = await runHook(baseOpts({
            hook: makeHook({ args: ["-e", "setInterval(()=>{},1000)"], timeoutSec: 1 }),
            wait: false,
            onFinish,
        }));
        expect(Date.now() - started).toBeLessThan(1000);
        expect(outcome).toEqual({ kind: "background" });

        await sleep(2500);
        expect(runningCount()).toBe(0);
        expect(onFinish).toHaveBeenCalledTimes(1);
        expect(onFinish.mock.calls[0][0].kind).toBe("timeout");
    });

    it("signal 中止 → aborted", async () => {
        const controller = new AbortController();
        setTimeout(() => controller.abort(), 100);
        const outcome = await runHook(baseOpts({
            hook: makeHook({ args: ["-e", "setInterval(()=>{},1000)"] }),
            signal: controller.signal,
        }));
        expect(outcome.kind).toBe("aborted");
    });
});

describe("shellInvocation（纯函数）", () => {
    it("cmd 用 /d /s /c", () => {
        expect(shellInvocation("cmd.exe", "x")).toEqual(["cmd.exe", ["/d", "/s", "/c", "x"]]);
    });

    it("powershell/pwsh 用 -NoProfile -NonInteractive -Command", () => {
        expect(shellInvocation("pwsh", "x")).toEqual(["pwsh", ["-NoProfile", "-NonInteractive", "-Command", "x"]]);
    });

    it("其他 shell 一律 -c", () => {
        expect(shellInvocation("/bin/zsh", "x")).toEqual(["/bin/zsh", ["-c", "x"]]);
    });
});

describe("buildHookEnv（剥离宿主敏感管理凭据）", () => {
    it("剥离 BEARER_TOKEN / SEEDAGENT_NOTIFY_TOKEN / TAVILY_API_KEY 等，保留 PATH/HOME/代理及显式 opts.env", () => {
        const env = buildHookEnv(
            {
                PATH: "/usr/bin",
                HOME: "/home/u",
                HTTPS_PROXY: "http://proxy:8080",
                http_proxy: "http://proxy:8080",
                BEARER_TOKEN: "secret-bearer",
                SEEDAGENT_NOTIFY_TOKEN: "secret-notify",
                TAVILY_API_KEY: "tvly-secret",
                OPENAI_API_KEY: "sk-host",
                AWS_SECRET_ACCESS_KEY: "aws-secret",
                CUSTOM_FLAG: "keep",
            },
            {
                SEEDAGENT_HOOK_EVENT: "PreToolUse",
                EXPLICIT_API_KEY: "caller-provided",
            },
        );
        expect(env.PATH).toBe("/usr/bin");
        expect(env.HOME).toBe("/home/u");
        expect(env.HTTPS_PROXY).toBe("http://proxy:8080");
        expect(env.http_proxy).toBe("http://proxy:8080");
        expect(env.CUSTOM_FLAG).toBe("keep");
        expect(env.SEEDAGENT_HOOK_EVENT).toBe("PreToolUse");
        expect(env.EXPLICIT_API_KEY).toBe("caller-provided");
        expect(env).not.toHaveProperty("BEARER_TOKEN");
        expect(env).not.toHaveProperty("SEEDAGENT_NOTIFY_TOKEN");
        expect(env).not.toHaveProperty("TAVILY_API_KEY");
        expect(env).not.toHaveProperty("OPENAI_API_KEY");
        expect(env).not.toHaveProperty("AWS_SECRET_ACCESS_KEY");
    });

    it("剥离无前缀裸敏感变量名（API_KEY / SECRET / AUTH_TOKEN 等），保留 PATH / HOME / LANG", () => {
        const env = buildHookEnv(
            {
                PATH: "/usr/bin",
                HOME: "/home/u",
                LANG: "en_US.UTF-8",
                API_KEY: "bare-api-key",
                API_TOKEN: "bare-api-token",
                AUTH_TOKEN: "bare-auth-token",
                SECRET: "bare-secret",
                SECRET_KEY: "bare-secret-key",
                ACCESS_KEY: "bare-access-key",
                SESSION_TOKEN: "bare-session-token",
                PRIVATE_KEY: "bare-private-key",
                api_key: "bare-lower-api-key",
            },
            {},
        );
        expect(env.PATH).toBe("/usr/bin");
        expect(env.HOME).toBe("/home/u");
        expect(env.LANG).toBe("en_US.UTF-8");
        expect(env).not.toHaveProperty("API_KEY");
        expect(env).not.toHaveProperty("API_TOKEN");
        expect(env).not.toHaveProperty("AUTH_TOKEN");
        expect(env).not.toHaveProperty("SECRET");
        expect(env).not.toHaveProperty("SECRET_KEY");
        expect(env).not.toHaveProperty("ACCESS_KEY");
        expect(env).not.toHaveProperty("SESSION_TOKEN");
        expect(env).not.toHaveProperty("PRIVATE_KEY");
        expect(env).not.toHaveProperty("api_key");
    });
});

// pi-durable 1.8.0 #12340 对齐：Windows bash 命令的 env 传输。运行器串与
// isWindowsBashExe 判定均无导出，从源码文本字节级钉住（对齐本仓 view-wiring
// 类测试模式：防手滑改坏转义或丢失 WSL 排除）
describe("Windows bash env 传输（源码钉子）", () => {
    const src = readFileSync(new URL("../../../src/extensions/hooks/runner.ts", import.meta.url), "utf8");

    it("WINDOWS_ENV_COMMAND_RUNNER 与上游 env/node.js 逐字符一致", () => {
        const upstream = readFileSync("node_modules/@earendil-works/pi-durable/dist/env/node.js", "utf8");
        const local = src.match(/const WINDOWS_ENV_COMMAND_RUNNER = (`[^`]+`)/)![1];
        const remote = upstream.match(/WINDOWS_ENV_COMMAND_RUNNER = (`[^`]+`)/)![1];
        // 两边模板串都是 \${VAR?…} + eval -- "unset VAR; $VAR" 形态：变量名占位
        // 形式可能不同（字面量 vs 插值）、$ 转义写法可能不同（\$ 与 $ 在模板串中
        // 求值等价），求值归一后必须逐字符一致
        const evalSide = (tpl: string) =>
            tpl.replaceAll("${SHELL_COMMAND_ENV_VAR}", "PI_BASH_COMMAND").replaceAll("\\$", "$");
        expect(evalSide(local)).toBe(evalSide(remote));
    });

    it("isWindowsBashExe 保留两级 WSL 排除（WindowsApps + System32/Sysnative）", () => {
        expect(src).toContain("isLegacyWslBashPath");
        expect(src).toContain('"windowsapps"');
        expect(src).toContain('"Sysnative"');
        // 裸名（不含路径分隔符）排除：spawn 按 PATH 解析可能命中 System32 WSL 启动器，
        // env 传输到不了 Linux 侧——裸名必须保持原 argv 形态
        expect(src).toContain("if (!/[/\\\\]/.test(path)) return false;");
        // 判定先于 env 传输分支使用（两处调用点）
        expect(src.match(/isWindowsBashExe\(/g)!.length).toBeGreaterThanOrEqual(3);
    });
});

describe("runHook script 模式", () => {
    describe("模块形态", () => {
        it("无 package.json 的 ESM .js 正常执行并收到完整 input", async () => {
            await withTempDir(async (dir) => {
                const file = join(dir, "guard.js");
                writeFileSync(file, `
export default async (input) => {
    if (input.hook_event_name === "PreToolUse" && input.tool_name === "Bash") {
        return { block: "esm-js:" + input.tool_input.command };
    }
};
`, "utf8");
                const outcome = await runHook(baseOpts({
                    hook: makeScriptHook(file),
                    input: makeInput({ tool_name: "Bash", tool_input: { command: "rm -rf /" } }),
                }));
                expect(outcome).toMatchObject({ kind: "block", reason: "esm-js:rm -rf /" });
            });
        });

        it(".mjs 正常执行", async () => {
            await withTempDir(async (dir) => {
                const file = join(dir, "guard.mjs");
                writeFileSync(file, `export default (input) => ({ block: "mjs:" + input.hook_id });\n`, "utf8");
                const outcome = await runHook(baseOpts({ hook: makeScriptHook(file) }));
                expect(outcome).toMatchObject({ kind: "block", reason: "mjs:h1" });
            });
        });

        it(".cjs 支持 module.exports = fn 与 __esModule 双层 default", async () => {
            await withTempDir(async (dir) => {
                const direct = join(dir, "direct.cjs");
                writeFileSync(direct, `module.exports = (input) => ({ block: "cjs-direct:" + input.hook_id });\n`, "utf8");
                const r1 = await runHook(baseOpts({ hook: makeScriptHook(direct) }));
                expect(r1).toMatchObject({ kind: "block", reason: "cjs-direct:h1" });

                const transpiled = join(dir, "transpiled.cjs");
                writeFileSync(
                    transpiled,
                    `Object.defineProperty(exports, "__esModule", { value: true });\nexports.default = async (input) => ({ block: "cjs-esm:" + input.hook_id });\n`,
                    "utf8",
                );
                const r2 = await runHook(baseOpts({ hook: makeScriptHook(transpiled) }));
                expect(r2).toMatchObject({ kind: "block", reason: "cjs-esm:h1" });
            });
        });

        it("含 interface 与类型注解的 .ts 通过 Node 原生类型剥离正常执行", async () => {
            await withTempDir(async (dir) => {
                const file = join(dir, "guard.ts");
                writeFileSync(file, `
interface Payload {
    hook_event_name: string;
    tool_name?: string;
}
export default async (input: Payload): Promise<{ block?: string } | undefined> => {
    const name: string = input.tool_name ?? "none";
    return { block: "ts:" + name };
};
`, "utf8");
                const outcome = await runHook(baseOpts({
                    hook: makeScriptHook(file),
                    input: makeInput({ tool_name: "Write" }),
                }));
                expect(outcome).toMatchObject({ kind: "block", reason: "ts:Write" });
            });
        });

        it("含 enum 的 .ts → script-error 且 message 含 strip-only", async () => {
            await withTempDir(async (dir) => {
                const file = join(dir, "enum.ts");
                writeFileSync(file, `enum Mode { A = 1 }\nexport default () => ({ block: String(Mode.A) });\n`, "utf8");
                const outcome = await runHook(baseOpts({ hook: makeScriptHook(file) }));
                expect(outcome.kind).toBe("script-error");
                expect(outcome.kind === "script-error" && outcome.message).toContain("strip-only");
            });
        });
    });

    describe("返回值映射", () => {
        it.each([
            ["undefined", "undefined"],
            ["null", "null"],
            ["数字", "42"],
            ["字符串", '"hello"'],
            ["布尔值", "true"],
            ["数组", '["block"]'],
            ["{ block: false }", "{ block: false }"],
            ["无 block 字段对象", "{ ok: true }"],
        ])("返回 %s → ok", async (_label, expr) => {
            await withTempDir(async (dir) => {
                const file = join(dir, "ret.mjs");
                writeFileSync(file, `export default () => (${expr});\n`, "utf8");
                const outcome = await runHook(baseOpts({ hook: makeScriptHook(file) }));
                expect(outcome).toMatchObject({ kind: "ok", exitCode: 0 });
            });
        });

        it("{ block: '  原因  ' } → block 且 reason 已 trim；{ block: true } 与空白串 → reason 为 ''", async () => {
            await withTempDir(async (dir) => {
                const f1 = join(dir, "b1.mjs");
                writeFileSync(f1, `export default () => ({ block: "  禁止操作  " });\n`, "utf8");
                expect(await runHook(baseOpts({ hook: makeScriptHook(f1) }))).toMatchObject({
                    kind: "block",
                    reason: "禁止操作",
                });

                const f2 = join(dir, "b2.mjs");
                writeFileSync(f2, `export default () => ({ block: true });\n`, "utf8");
                expect(await runHook(baseOpts({ hook: makeScriptHook(f2) }))).toMatchObject({
                    kind: "block",
                    reason: "",
                });

                const f3 = join(dir, "b3.mjs");
                writeFileSync(f3, `export default () => ({ block: "   " });\n`, "utf8");
                expect(await runHook(baseOpts({ hook: makeScriptHook(f3) }))).toMatchObject({
                    kind: "block",
                    reason: "",
                });
            });
        });

        it("超长 block reason 截断到 2000 字", async () => {
            await withTempDir(async (dir) => {
                const file = join(dir, "long.mjs");
                writeFileSync(file, `export default () => ({ block: "x".repeat(2500) });\n`, "utf8");
                const outcome = await runHook(baseOpts({ hook: makeScriptHook(file) }));
                expect(outcome.kind).toBe("block");
                expect(outcome.kind === "block" && outcome.reason).toHaveLength(2000);
            });
        });
    });

    describe("错误处理与退出码协议", () => {
        it.each([
            ["同步 throw", `export default () => { throw new Error("sync-boom"); };`],
            ["异步 reject", `export default async () => { throw new Error("async-boom"); };`],
            ["顶层 throw", `throw new Error("top-boom");\nexport default () => {};`],
            ["默认导出非函数", `export default { notFn: true };`],
            ["返回 BigInt（不可序列化）", `export default () => ({ value: 123n });`],
        ])("%s → script-error", async (_label, code) => {
            await withTempDir(async (dir) => {
                const file = join(dir, "err.mjs");
                writeFileSync(file, code + "\n", "utf8");
                const outcome = await runHook(baseOpts({ hook: makeScriptHook(file) }));
                expect(outcome.kind).toBe("script-error");
                expect(outcome.kind === "script-error" && outcome.message.length).toBeGreaterThan(0);
            });
        });

        it("脚本自行 process.exit(2) + stderr 仍走退出码协议", async () => {
            await withTempDir(async (dir) => {
                const file = join(dir, "exit2.mjs");
                writeFileSync(file, `export default () => { process.stderr.write("exit-block"); process.exit(2); };\n`, "utf8");
                const outcome = await runHook(baseOpts({ hook: makeScriptHook(file) }));
                expect(outcome).toMatchObject({ kind: "exit", exitCode: 2, stderr: "exit-block" });
            });
        });
    });

    describe("路径处理", () => {
        it("文件不存在 / 是目录 / 存量相对路径 → spawn-error 且不起进程", async () => {
            await withTempDir(async (dir) => {
                const missing = join(dir, "nope.mjs");
                const r1 = await runHook(baseOpts({ hook: makeScriptHook(missing) }));
                expect(r1.kind).toBe("spawn-error");
                expect(runningCount()).toBe(0);

                const r2 = await runHook(baseOpts({ hook: makeScriptHook(dir) }));
                expect(r2.kind).toBe("spawn-error");
                expect(runningCount()).toBe(0);

                const r3 = await runHook(baseOpts({ hook: makeScriptHook("./relative-guard.mjs") }));
                expect(r3.kind).toBe("spawn-error");
                expect(runningCount()).toBe(0);
            });
        });

        it("支持 ~/ 路径、正斜杠路径及含空格/中文/# 的路径", async () => {
            await withTempDir(async (dir) => {
                // 正斜杠 + 空格 + 中文 + #
                const specialDir = join(dir, "space dir", "中文#1");
                mkdirSync(specialDir, { recursive: true });
                const specialFile = join(specialDir, "guard.mjs");
                writeFileSync(specialFile, `export default () => ({ block: "special-ok" });\n`, "utf8");

                const forwardSlash = specialFile.replace(/\\/g, "/");
                const r1 = await runHook(baseOpts({ hook: makeScriptHook(forwardSlash) }));
                expect(r1).toMatchObject({ kind: "block", reason: "special-ok" });

                // ~/ 路径：临时将 USERPROFILE/HOME 指向 tmp dir，避免污染真实主目录
                const homeScript = join(dir, "home-guard.mjs");
                writeFileSync(homeScript, `export default () => ({ block: "tilde-ok" });\n`, "utf8");
                const prevUserProfile = process.env.USERPROFILE;
                const prevHome = process.env.HOME;
                process.env.USERPROFILE = dir;
                process.env.HOME = dir;
                try {
                    const r2 = await runHook(baseOpts({ hook: makeScriptHook("~/home-guard.mjs") }));
                    expect(r2).toMatchObject({ kind: "block", reason: "tilde-ok" });
                } finally {
                    if (prevUserProfile === undefined) delete process.env.USERPROFILE;
                    else process.env.USERPROFILE = prevUserProfile;
                    if (prevHome === undefined) delete process.env.HOME;
                    else process.env.HOME = prevHome;
                }
            });
        });
    });

    describe("隔离与生命周期", () => {
        it("脚本内 process.cwd() === opts.cwd", async () => {
            await withTempDir(async (dir) => {
                const workDir = join(dir, "session-cwd");
                mkdirSync(workDir, { recursive: true });
                const file = join(dir, "cwd.mjs");
                writeFileSync(file, `export default () => ({ block: process.cwd() });\n`, "utf8");
                const outcome = await runHook(baseOpts({ hook: makeScriptHook(file), cwd: workDir }));
                expect(outcome.kind).toBe("block");
                expect(outcome.kind === "block" && outcome.reason.toLowerCase()).toBe(workDir.toLowerCase());
            });
        });

        it("脚本内 spawnSync 2.5s 任务、timeoutSec: 1 → timeout 且进程树被杀", async () => {
            await withTempDir(async (dir) => {
                const file = join(dir, "slow-sync.mjs");
                writeFileSync(file, `
import { spawnSync } from "node:child_process";
export default () => {
    spawnSync(process.execPath, ["-e", "setTimeout(() => {}, 2500)"]);
};
`, "utf8");
                const outcome = await runHook(baseOpts({
                    hook: makeScriptHook(file, { timeoutSec: 1 }),
                }));
                expect(outcome.kind).toBe("timeout");
                expect(outcome.kind === "timeout" && outcome.durationMs).toBeLessThan(2500);
                expect(runningCount()).toBe(0);
            });
        });

        it("AbortController.abort() → aborted", async () => {
            await withTempDir(async (dir) => {
                const file = join(dir, "hang.mjs");
                writeFileSync(file, `export default () => new Promise(() => {});\n`, "utf8");
                const controller = new AbortController();
                setTimeout(() => controller.abort(), 150);
                const outcome = await runHook(baseOpts({
                    hook: makeScriptHook(file, { timeoutSec: 10 }),
                    signal: controller.signal,
                }));
                expect(outcome.kind).toBe("aborted");
                expect(runningCount()).toBe(0);
            });
        });

        it("wait: false → 立即 background 且 onFinish 恰好一次", async () => {
            await withTempDir(async (dir) => {
                const file = join(dir, "bg.mjs");
                writeFileSync(file, `export default async () => { await new Promise((r) => setTimeout(r, 150)); };\n`, "utf8");
                let finishedOutcome: unknown;
                let resolveFinish!: () => void;
                const finishDone = new Promise<void>((r) => { resolveFinish = r; });
                const onFinish = vi.fn((o: unknown) => {
                    finishedOutcome = o;
                    resolveFinish();
                });

                const started = Date.now();
                const outcome = await runHook(baseOpts({
                    hook: makeScriptHook(file),
                    wait: false,
                    onFinish,
                }));
                expect(outcome).toEqual({ kind: "background" });
                expect(Date.now() - started).toBeLessThan(500);

                await finishDone;
                await sleep(100);
                expect(onFinish).toHaveBeenCalledTimes(1);
                expect(finishedOutcome).toMatchObject({ kind: "ok", exitCode: 0 });
                expect(runningCount()).toBe(0);
            });
        });

        it("killAllRunning() 收尸在飞脚本进程", async () => {
            await withTempDir(async (dir) => {
                const file = join(dir, "forever.mjs");
                writeFileSync(file, `export default () => new Promise(() => {});\n`, "utf8");
                const promise = runHook(baseOpts({
                    hook: makeScriptHook(file, { timeoutSec: 30 }),
                }));
                for (let i = 0; i < 50 && runningCount() === 0; i++) {
                    await sleep(20);
                }
                expect(runningCount()).toBeGreaterThanOrEqual(1);

                await killAllRunning();
                const outcome = await promise;
                expect(outcome.kind).toBe("exit");
                expect(runningCount()).toBe(0);
            });
        });

        it("killAllRunning() 在 runHook 的 await stat 窗口内调用也漏不掉（pending 占位归零后再快照）", async () => {
            // runHook 为 async：spawn 被推到 await stat(cwd) 之后，调用方同步紧接着 onStop 时
            // 在飞表仍为空——旧实现快照为空直接返回，进程活到 60s 超时成孤儿
            const hook = makeHook({ args: ["-e", "setInterval(() => {}, 1000)"], timeoutSec: 60 });
            const promise = runHook(baseOpts({ hook }));
            expect(runningCount()).toBe(0);
            expect(pendingSpawnCount()).toBe(1);

            const startedAt = Date.now();
            await killAllRunning();
            const outcome = await promise;
            expect(Date.now() - startedAt).toBeLessThan(10_000);
            expect(outcome.kind).toBe("exit");
            expect(runningCount()).toBe(0);
            expect(pendingSpawnCount()).toBe(0);
        });

        it("runHook 早退（cwd 不存在）释放 pending 占位：killAllRunning 不被挂住", async () => {
            const promise = runHook(baseOpts({ cwd: join(tmpdir(), "hooks-runner-no-such-dir-" + process.pid) }));
            expect(pendingSpawnCount()).toBe(1);
            const outcome = await promise;
            expect(outcome.kind).toBe("spawn-error");
            expect(pendingSpawnCount()).toBe(0);
            await expect(Promise.race([
                killAllRunning().then(() => "done"),
                sleep(2_000).then(() => "hung"),
            ])).resolves.toBe("done");
        });

        it("改写脚本后下一次触发立即生效；残留 setInterval 不拖到超时", async () => {
            await withTempDir(async (dir) => {
                const file = join(dir, "hot.mjs");
                writeFileSync(file, `export default () => { setInterval(() => {}, 1000); return { block: "v1" }; };\n`, "utf8");
                const r1 = await runHook(baseOpts({ hook: makeScriptHook(file, { timeoutSec: 5 }) }));
                expect(r1).toMatchObject({ kind: "block", reason: "v1" });
                expect(r1.kind === "block" && r1.durationMs).toBeLessThan(2000);

                writeFileSync(file, `export default () => ({ block: "v2" });\n`, "utf8");
                const r2 = await runHook(baseOpts({ hook: makeScriptHook(file, { timeoutSec: 5 }) }));
                expect(r2).toMatchObject({ kind: "block", reason: "v2" });
            });
        });

        it("脚本阻塞 disconnect 监听器不按期退出 → 500ms 兜底后杀进程树，不留孤儿", async () => {
            await withTempDir(async (dir) => {
                const marker = join(dir, "alive.txt");
                const file = join(dir, "sticky.mjs");
                // 宿主收到结果后 disconnect；脚本在 disconnect 里同步阻塞 1.5s 再写标记——若未被兜底杀掉，标记就会出现
                writeFileSync(file, `
import { writeFileSync } from "node:fs";
process.on("disconnect", () => {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1500);
    writeFileSync(${JSON.stringify(marker)}, "alive");
});
export default () => ({ block: "x" });
`, "utf8");
                const started = Date.now();
                const outcome = await runHook(baseOpts({ hook: makeScriptHook(file, { timeoutSec: 10 }) }));
                expect(outcome).toMatchObject({ kind: "block", reason: "x" });
                expect(Date.now() - started).toBeLessThan(2000);
                expect(runningCount()).toBe(0);
                await new Promise((resolve) => setTimeout(resolve, 2500));
                expect(existsSync(marker)).toBe(false);
            });
        });

        it("env 含 SEEDAGENT_* 且不含宿主 BEARER_TOKEN / *_API_KEY / NODE_OPTIONS", async () => {
            await withTempDir(async (dir) => {
                const file = join(dir, "env.mjs");
                writeFileSync(file, `
export default () => ({
    block: JSON.stringify({
        event: process.env.SEEDAGENT_HOOK_EVENT,
        bearer: process.env.BEARER_TOKEN ?? null,
        apiKey: process.env.HOOK_TEST_API_KEY ?? null,
        nodeOpts: process.env.NODE_OPTIONS ?? null,
    }),
});
`, "utf8");
                const prevBearer = process.env.BEARER_TOKEN;
                const prevApiKey = process.env.HOOK_TEST_API_KEY;
                const prevNodeOpts = process.env.NODE_OPTIONS;
                process.env.BEARER_TOKEN = "secret-bearer";
                process.env.HOOK_TEST_API_KEY = "secret-api-key";
                process.env.NODE_OPTIONS = "--no-warnings";
                try {
                    const outcome = await runHook(baseOpts({
                        hook: makeScriptHook(file),
                        env: { SEEDAGENT_HOOK_EVENT: "PreToolUse" },
                    }));
                    expect(outcome.kind).toBe("block");
                    const seen = JSON.parse(outcome.kind === "block" ? outcome.reason : "{}");
                    expect(seen).toEqual({
                        event: "PreToolUse",
                        bearer: null,
                        apiKey: null,
                        nodeOpts: null,
                    });
                } finally {
                    if (prevBearer === undefined) delete process.env.BEARER_TOKEN;
                    else process.env.BEARER_TOKEN = prevBearer;
                    if (prevApiKey === undefined) delete process.env.HOOK_TEST_API_KEY;
                    else process.env.HOOK_TEST_API_KEY = prevApiKey;
                    if (prevNodeOpts === undefined) delete process.env.NODE_OPTIONS;
                    else process.env.NODE_OPTIONS = prevNodeOpts;
                }
            });
        });

        it("脚本内 console.log 不出现在宿主 stdout", async () => {
            await withTempDir(async (dir) => {
                const file = join(dir, "stdout.mjs");
                writeFileSync(file, `export default () => { console.log("HOOK_SCRIPT_NOISE_999"); };\n`, "utf8");
                const writeSpy = vi.spyOn(process.stdout, "write");
                try {
                    const outcome = await runHook(baseOpts({ hook: makeScriptHook(file) }));
                    expect(outcome).toMatchObject({ kind: "ok", exitCode: 0 });
                    const written = writeSpy.mock.calls.map((c) => String(c[0])).join("");
                    expect(written).not.toContain("HOOK_SCRIPT_NOISE_999");
                } finally {
                    writeSpy.mockRestore();
                }
            });
        });
    });
});
