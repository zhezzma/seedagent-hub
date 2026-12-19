/**
 * 钩子执行器（spec §5.3「执行」）：启动单条钩子子进程，stdin 写 JSON，
 * 超时/中止杀进程树；script 模式经 Node IPC 收结果（spec 2026-12-18 §5）。
 * 日志由 Task 4 的 dispatch 写，runner 自己不写日志。
 *
 * 在飞进程表为模块级 Map（单一编译产物下单模块宇宙）。
 */

import { spawn, type ChildProcess } from "node:child_process";
import { stat } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, win32 } from "node:path";
import { fileURLToPath } from "node:url";
import { resolveBashShellPath } from "../../shared/shell-detect.js";
import { pathToFileURL } from "node:url";
import { killProcessTree } from "../../shared/process-tree.js";
import type { HookConfig, HookInput } from "./types.js";

function normalizeWindowsShellPath(filePath: string): string {
    if (!filePath.startsWith("/") || filePath.startsWith("//") || filePath.includes("\\")) return filePath;
    const match = filePath.match(/^\/(?:mnt\/|cygdrive\/)?([a-z])(?:\/(.*))?$/i);
    if (!match) return filePath;
    const suffix = match[2]?.replaceAll("/", "\\");
    return `${match[1].toUpperCase()}:\\${suffix ?? ""}`;
}

export function normalizePath(input: string): string {
    let normalized = input;
    if (process.platform === "win32") {
        normalized = normalizeWindowsShellPath(normalized);
    }
    const home = homedir();
    if (normalized === "~") return home;
    if (normalized.startsWith("~/") || (process.platform === "win32" && normalized.startsWith("~\\"))) {
        return join(home, normalized.slice(2));
    }
    if (/^file:\/\//.test(normalized)) {
        return fileURLToPath(normalized);
    }
    return normalized;
}

let configuredShellPathGetter: () => string | undefined = () => undefined;

/** Configure host shellPath lookup from `ctx.config.host().shellPath`. */
export function configureHookRunner(opts: { getShellPath?: () => string | undefined }): void {
    if (opts.getShellPath) configuredShellPathGetter = opts.getShellPath;
}

/** 单条钩子的运行结果（spec §5.3「结果」+ script 模式 §5.6 + 执行器内部状态）。 */
export type HookOutcome =
    | { kind: "ok"; exitCode: 0; durationMs: number }
    | { kind: "block"; reason: string; durationMs: number }
    | { kind: "script-error"; message: string; stack?: string; durationMs: number }
    | { kind: "exit"; exitCode: number; stderr: string; durationMs: number }
    | { kind: "timeout"; durationMs: number }
    | { kind: "spawn-error"; message: string; durationMs: number }
    | { kind: "aborted"; durationMs: number }
    | { kind: "background" };

export interface RunHookOptions {
    hook: HookConfig;
    cwd: string;
    input: HookInput;
    env: Record<string, string>;
    /** false：立即返回 { kind: "background" }，进程照常受超时约束 */
    wait: boolean;
    /** aborted 时立即杀进程树 */
    signal?: AbortSignal;
    /** 无论 wait 与否，进程结束后调用一次（写日志用） */
    onFinish?: (outcome: HookOutcome) => void;
}

/** stderr 最多累积 64KB（spec §5.3）。 */
const STDERR_LIMIT = 64 * 1024;

/** 超时/中止杀完进程树后等 exit 的上限。 */
const EXIT_WAIT_MS = 5_000;

/** block 拦截原因最大字符数（spec §5.6）。 */
const BLOCK_REASON_MAX = 2000;

/**
 * script 模式内联 CJS wrapper（经 node -e 传入，不落盘，spec §5.4）。
 * 只允许动态变量导入 import(url)，严禁出现带字面量说明符的导入语句，
 * 避免被 build-desktop.mjs 源码正则误扫。
 * sendAndExit 等宿主收到 IPC 消息并断开通道后再 exit(0)，消除 Windows 上
 * exit(0) 抢跑 message 的竞态，同时在脚本 return 后立即终结残留句柄。
 * 5s unref 兜底只在宿主始终不断开时起作用：此时消息已送达，用非 0 退出码让
 * 「消息丢失」表现为失败而非静默 ok（宿主侧另有 500ms 兑底，见 runHook）。
 */
const SCRIPT_WRAPPER = [
    '"use strict";',
    "function sendAndExit(msg) {",
    "    if (!process.connected) process.exit(1);",
    "    process.send(msg, (err) => {",
    "        if (err || !process.connected) process.exit(0);",
    '        process.once("disconnect", () => process.exit(0));',
    "        setTimeout(() => process.exit(1), 5000).unref();",
    "    });",
    "}",
    'process.on("message", async ({ url, input }) => {',
    "    try {",
    "        const mod = await import(url);",
    '        const fn = typeof mod.default === "function" ? mod.default',
    '            : mod.default && typeof mod.default.default === "function" ? mod.default.default',
    "            : undefined;",
    '        if (!fn) throw new Error("脚本必须 export default 一个函数 (input) => result");',
    "        const result = await fn(input);",
    "        sendAndExit({ ok: true, result });",
    "    } catch (e) {",
    "        const err = e instanceof Error ? e : new Error(String(e));",
    "        try {",
    "            sendAndExit({ ok: false, error: { message: err.message, stack: err.stack } });",
    "        } catch {",
    "            process.exit(1);",
    "        }",
    "    }",
    "});",
].join("\n");

// ─── 在飞进程表（模块级单例）──────────────────────────────────────────────

interface PendingSpawns {
    /** 已进入 runHook、尚未完成 spawn 登记（或尚未早退）的钩子数 */
    count: number;
    /** count 归零时依次唤醒的等待者（killAllRunning 用） */
    waiters: Array<() => void>;
}
const running = new Map<number, ChildProcess>();
const pendingSpawns: PendingSpawns = { count: 0, waiters: [] };

/**
 * runHook 入口同步登记「即将 spawn」占位：runHook 为 async，spawn 被推到 `await stat(cwd)`
 * 之后，此窗口内 onStop → killAllRunning() 快照到空在飞表会漏杀。返回幂等释放函数
 * （spawn 登记进在飞表后、或早退/抛错路径调用）。
 */
function enterPendingSpawn(): () => void {
    pendingSpawns.count += 1;
    let released = false;
    return () => {
        if (released) return;
        released = true;
        pendingSpawns.count -= 1;
        if (pendingSpawns.count === 0 && pendingSpawns.waiters.length > 0) {
            const waiters = pendingSpawns.waiters;
            pendingSpawns.waiters = [];
            for (const wake of waiters) wake();
        }
    };
}

/** 在飞钩子进程数（测试与 onStop 前置检查用）。不含已进入 runHook 但尚未完成 spawn 的占位。 */
export function runningCount(): number {
    return running.size;
}

/** 已进入 runHook 但尚未完成 spawn 登记的钩子数（测试用）。 */
export function pendingSpawnCount(): number {
    return pendingSpawns.count;
}

/** 杀掉所有在飞钩子进程（onStop 用）。先等在途 spawn 占位归零再快照在飞表：
 *  否则 runHook 在 `await stat` 窗口内的进程会漏杀成孤儿。 */
export async function killAllRunning(): Promise<void> {
    while (pendingSpawns.count > 0) {
        await new Promise<void>((wake) => {
            pendingSpawns.waiters.push(wake);
        });
    }
    const pids = [...running.keys()];
    await Promise.all(pids.map((pid) => killProcessTree(pid, { detachedGroup: true, timeoutMs: 10_000 })));
}

// ─── Shell 调用参数 ────────────────────────────────────────────────────────

/** Windows bash 命令的环境变量传输（上游 pi-durable 1.8.0 env/node.js #12340
 *  修法同款）：Windows 版 bash（Git Bash/MSYS2/Cygwin）用 Cygwin 运行时解析
 *  命令行，~8KB 后静默截断带引号参数、换行处拆分未引号参数——bash -c <长命令>
 *  只会执行前半段。命令改走环境变量（要么完整到达要么进程起不来）：运行器先
 *  校验变量存在（缺失即报错，防调用方仍把命令拼 argv），eval 前同首行 unset，
 *  子进程不继承；-- 防以 - 开头的命令被读成 eval 的选项。 */
const SHELL_COMMAND_ENV_VAR = "PI_BASH_COMMAND";
const WINDOWS_ENV_COMMAND_RUNNER = `: "\${${SHELL_COMMAND_ENV_VAR}?pi: the command was not passed in ${SHELL_COMMAND_ENV_VAR}}"; eval -- "unset ${SHELL_COMMAND_ENV_VAR}; \$${SHELL_COMMAND_ENV_VAR}"`;

/** 是否 Windows 下的真 bash 启动器（非 WSL 别名）：env 传输的适用面。
 *  两级排除（上游 pi-durable 1.8.0 env/node.js 同判定）：
 *  - WindowsApps 目录：App Execution Alias（WSL 启动器）；
 *  - System32/Sysnative：legacy WSL 启动器——不接收 Windows 环境变量，
 *    PI_BASH_COMMAND 到不了 Linux 侧，运行器首行必报错退出。 */
function isWindowsBashExe(path: string): boolean {
    if (process.platform !== "win32") return false;
    // 裸名（不含路径分隔符，如 shell: "bash"）不适用 env 传输：spawn 时按 PATH
    // 解析，Windows 上通常命中 System32\bash.exe（legacy WSL 启动器），环境变量
    // 到不了 Linux 侧、运行器首行必报错——保持原 argv 形态（上游无此面：自定义
    // shell 先过 pathExists 门卫，裸名进不了判定；本仓 hook.shell 是自由字符串，
    // 门卫在判定内补上）
    if (!/[/\\]/.test(path)) return false;
    const normalized = win32.normalize(path).toLowerCase();
    if (isLegacyWslBashPath(normalized)) return false;
    const segments = normalized.split("\\");
    const name = segments.pop() ?? "";
    return (name === "bash.exe" || name === "bash") && !segments.includes("windowsapps");
}

/** legacy WSL 启动器判定（上游 isLegacyWslBashPath 逐字移植）：SystemRoot 已知时
 *  按 <SystemRoot>\System32|Sysnative\bash.exe 精确匹配；未知时回落常规路径。 */
function isLegacyWslBashPath(normalized: string): boolean {
    const systemRoot = process.env.SystemRoot;
    if (systemRoot) {
        if (!/^[a-z]:[\\/]/i.test(systemRoot)) return false;
        return ["System32", "Sysnative"].some((directory) => normalized === win32.join(systemRoot, directory, "bash.exe").toLowerCase());
    }
    return /^[a-z]:\\windows\\(?:system32|sysnative)\\bash\.exe$/.test(normalized);
}

/**
 * 自定义 Shell 的调用参数：返回 [可执行文件, 参数]。按 basename 判断
 * （去 .exe、不区分大小写）：cmd 用 /d /s /c，powershell/pwsh 用
 * -NoProfile -NonInteractive -Command，其他一律 -c（spec §5.3）。
 */
export function shellInvocation(shell: string, command: string): [string, string[]] {
    const base = (shell.split(/[\\/]/).pop() ?? shell).replace(/\.exe$/i, "").toLowerCase();
    if (base === "cmd") {
        return [shell, ["/d", "/s", "/c", command]];
    }
    if (base === "powershell" || base === "pwsh") {
        return [shell, ["-NoProfile", "-NonInteractive", "-Command", command]];
    }
    return [shell, ["-c", command]];
}

/**
 * 命令字符串是否会被该可执行文件按 POSIX shell 语法解析（未加引号的 `\` 会被吞）。
 * 与 spawnTarget 对自定义 shell 的选路逐字一致：Windows 真 bash 走 env 传输 + eval；
 * 其余经 shellInvocation——basename 不是 cmd/powershell/pwsh 的一律 `-c`，所以裸名
 * `bash`/`sh`/`zsh`、legacy WSL 启动器都算。
 */
function posixShellInvocation(shellExe: string): boolean {
    return isWindowsBashExe(shellExe) || shellInvocation(shellExe, "")[1][0] === "-c";
}

/**
 * shell 模式下该钩子的命令是否会被 POSIX shell 解析（未加引号的 `\` 会被吞）。
 * 选路与 spawnTarget 一致：自定义 shell 见 posixShellInvocation；默认 shell 在 Windows
 * 上探测到的 bash 无论走 env 传输还是 -c 都是 POSIX 解析，探测不到退回 cmd.exe；POSIX
 * 上退回 shell:true 的 /bin/sh。保存校验（store.windowsPathIssue）与运行期共用这一判定。
 */
export function parsedByPosixShell(hook: Pick<HookConfig, "runMode" | "shell">): boolean {
    if (hook.runMode !== "shell") return false;
    if (hook.shell) return posixShellInvocation(hook.shell);
    if (process.platform !== "win32") return true;
    const bash = resolveBashShellPath(configuredShellPathGetter());
    return bash !== undefined && posixShellInvocation(bash);
}

// ─── 启动 ─────────────────────────────────────────────────────────────────

const COMMON_SPAWN_OPTIONS = {
    windowsHide: true,
    stdio: ["pipe", "ignore", "pipe"] as const,
};

/** 组装 spawn 目标：进程模式用 argv，shell 模式按 shell 配置选参数（spec §5.3）；
 *  Windows 真 bash（自定义或自动探测）的命令走 PI_BASH_COMMAND 环境变量
 *  （见 WINDOWS_ENV_COMMAND_RUNNER 注释，上游 #12340 修法）；legacy WSL 启动器
 *  不适用 env 传输（变量到不了 Linux 侧），保持原 argv 形态——本仓 runner 的
 *  stdin 已被 hook JSON 输入占用，上游的 stdin 传输形态不可采用。 */
function spawnTarget(hook: HookConfig, cwd: string, env: NodeJS.ProcessEnv):
{ command: string; args: string[]; options: Record<string, unknown> } {
    // POSIX 放进独立进程组，超时/中止时 kill(-pid) 才能杀全组
    const base = { ...COMMON_SPAWN_OPTIONS, cwd, env, detached: process.platform !== "win32" };
    if (hook.runMode === "process") {
        return { command: hook.command, args: hook.args, options: { ...base, shell: false } };
    }
    // Windows 真 bash 的 env 传输目标（单一事实源；仅 isWindowsBashExe 通过时用）
    const windowsBashTarget = (shellExe: string) => ({
        command: shellExe,
        args: ["-c", WINDOWS_ENV_COMMAND_RUNNER],
        options: { ...base, shell: false, env: { ...base.env, [SHELL_COMMAND_ENV_VAR]: hook.command } },
    });
    if (hook.shell) {
        if (isWindowsBashExe(hook.shell)) return windowsBashTarget(hook.shell);
        const [command, args] = shellInvocation(hook.shell, hook.command);
        return { command, args, options: { ...base, shell: false } };
    }
    const bash = resolveBashShellPath(configuredShellPathGetter());
    if (bash) {
        if (isWindowsBashExe(bash)) return windowsBashTarget(bash);
        return { command: bash, args: ["-c", hook.command], options: { ...base, shell: false } };
    }
    // 找不到 bash：退回 Node 的 shell:true（Windows cmd.exe、POSIX /bin/sh）
    return { command: hook.command, args: [], options: { ...base, shell: true } };
}

/**
 * 宿主敏感管理凭据环境变量匹配：剥离宿主 BEARER_TOKEN / 通知令牌 / API Key 等，
 * 保留 PATH / HOME / 代理等常规运行环境；显式传入的 opts.env 随后覆盖叠加。
 */
const HOST_SENSITIVE_ENV_RE =
    /^(?:BEARER_TOKEN|SEEDAGENT_.*(?:TOKEN|SECRET|KEY)|(?:.*_)?(?:API_KEY|API_TOKEN|AUTH_TOKEN|SECRET|SECRET_KEY|ACCESS_KEY|SESSION_TOKEN|PRIVATE_KEY))$/i;

export function buildHookEnv(
    baseEnv: NodeJS.ProcessEnv,
    optsEnv: Record<string, string>,
): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = {};
    for (const [key, value] of Object.entries(baseEnv)) {
        if (value !== undefined && !HOST_SENSITIVE_ENV_RE.test(key)) {
            env[key] = value;
        }
    }
    return { ...env, ...optsEnv };
}

/** script 模式剥离 NODE_OPTIONS（Windows 环境变量大小写不敏感，统一按大写比较）。 */
function stripNodeOptions(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
    const out: NodeJS.ProcessEnv = {};
    for (const [key, value] of Object.entries(env)) {
        if (key.toUpperCase() !== "NODE_OPTIONS") {
            out[key] = value;
        }
    }
    return out;
}

/** 将脚本返回值映射为 HookOutcome（spec §5.6）。 */
function mapScriptResult(result: unknown, durationMs: number): HookOutcome {
    if (result !== null && typeof result === "object" && !Array.isArray(result)) {
        const block = (result as { block?: unknown }).block;
        if (typeof block === "string") {
            return { kind: "block", reason: block.trim().slice(0, BLOCK_REASON_MAX), durationMs };
        }
        if (block === true) {
            return { kind: "block", reason: "", durationMs };
        }
    }
    return { kind: "ok", exitCode: 0, durationMs };
}

/** 将子进程 IPC 消息映射为 HookOutcome（spec §5.5/§5.6）。 */
function mapScriptMessage(msg: unknown, durationMs: number): HookOutcome {
    if (msg === null || typeof msg !== "object") {
        return { kind: "script-error", message: "Invalid IPC message from hook script", durationMs };
    }
    const record = msg as { ok?: unknown; result?: unknown; error?: { message?: unknown; stack?: unknown } };
    if (record.ok === true) {
        return mapScriptResult(record.result, durationMs);
    }
    const message = typeof record.error?.message === "string"
        ? record.error.message
        : "Unknown hook script error";
    const stack = typeof record.error?.stack === "string" ? record.error.stack : undefined;
    return {
        kind: "script-error",
        message,
        ...(stack !== undefined ? { stack } : {}),
        durationMs,
    };
}

// ─── runHook ──────────────────────────────────────────────────────────────

export async function runHook(opts: RunHookOptions): Promise<HookOutcome> {
    // 入口同步占位（见 enterPendingSpawn）：spawn 登记进在飞表后立即释放；finally 兜底
    // 早退（cwd/脚本不存在）与抛错路径（幂等）
    const releasePending = enterPendingSpawn();
    try {
        return await spawnHook(opts, releasePending);
    } finally {
        releasePending();
    }
}

async function spawnHook(opts: RunHookOptions, releasePending: () => void): Promise<HookOutcome> {
    const started = Date.now();
    const durationMs = () => Date.now() - started;

    const failEarlyOutcome = (message: string): HookOutcome => {
        const outcome: HookOutcome = { kind: "spawn-error", message, durationMs: durationMs() };
        opts.onFinish?.(outcome);
        return outcome;
    };

    // cwd 不存在时直接返回 spawn-error，绝不静默切到 DATA_DIR 执行用户钩子
    if (!opts.cwd) {
        return failEarlyOutcome(`Hook working directory does not exist: ${opts.cwd}`);
    }
    try {
        await stat(opts.cwd);
    } catch {
        return failEarlyOutcome(`Hook working directory does not exist: ${opts.cwd}`);
    }
    const cwd = opts.cwd;
    const env = buildHookEnv(process.env, opts.env);
    const isScript = opts.hook.runMode === "script";

    let scriptPath: string | undefined;
    if (isScript) {
        try {
            scriptPath = normalizePath(opts.hook.command.trim());
        } catch (error) {
            return failEarlyOutcome(`Invalid hook script path: ${opts.hook.command} (${String((error as Error)?.message ?? error)})`);
        }
        if (!isAbsolute(scriptPath)) {
            return failEarlyOutcome(`Hook script path must be absolute: ${opts.hook.command}`);
        }
        let isFile = false;
        try {
            isFile = (await stat(scriptPath)).isFile();
        } catch {
            isFile = false;
        }
        if (!isFile) {
            return failEarlyOutcome(`Hook script does not exist: ${scriptPath}`);
        }
    }

    return new Promise<HookOutcome>((resolve) => {
        const failEarly = (message: string) => {
            resolve(failEarlyOutcome(message));
        };

        let child: ChildProcess;
        try {
            if (isScript) {
                child = spawn(process.execPath, ["-e", SCRIPT_WRAPPER], {
                    cwd,
                    env: stripNodeOptions(env),
                    stdio: ["ignore", "ignore", "pipe", "ipc"],
                    windowsHide: true,
                    detached: process.platform !== "win32",
                });
            } else {
                const target = spawnTarget(opts.hook, cwd, env);
                child = spawn(target.command, target.args, target.options);
            }
        } catch (error) {
            failEarly(String((error as Error)?.message ?? error));
            return;
        }

        const pid = child.pid;
        if (pid !== undefined) {
            running.set(pid, child);
        }
        // 已登记进在飞表（或 spawn 未取得 pid）：此后 killAllRunning 的快照能看见它，释放占位
        releasePending();

        let resolved = false;      // Promise 是否已 settle（wait:false 时先于进程结束）
        let finished = false;      // 进程是否已收尾（onFinish 只调一次）
        let killed = false;        // 超时/中止已触发：exit 事件不再产生结果
        let ipcOutcome: HookOutcome | undefined; // script 模式已收到 IPC 结果，等子进程 exit 释放句柄（Windows cwd 锁）
        let timer: NodeJS.Timeout | undefined;
        let ipcExitTimer: NodeJS.Timeout | undefined;
        let exitWaiter: (() => void) | null = null;

        const removeFromTable = () => {
            if (pid !== undefined) {
                running.delete(pid);
            }
        };

        /** 结果已定但子进程未按期退出时杀整棵树：防 finish 把它移出在飞表后成了 killAllRunning 收不到的孤儿。 */
        const killIfAlive = () => {
            if (pid !== undefined && child.exitCode === null && child.signalCode === null) {
                void killProcessTree(pid, { detachedGroup: true, timeoutMs: 10_000 });
            }
        };

        const resolveNow = (outcome: HookOutcome) => {
            if (resolved) return;
            resolved = true;
            resolve(outcome);
        };

        /** 进程收尾：清计时器/监听、移出在飞表、断开 IPC、onFinish 一次。 */
        const finish = (outcome: HookOutcome) => {
            if (finished) return;
            finished = true;
            clearTimeout(timer);
            clearTimeout(ipcExitTimer);
            opts.signal?.removeEventListener("abort", onAbort);
            removeFromTable();
            child.stderr?.destroy();
            if (child.connected) {
                try {
                    child.disconnect();
                } catch {
                    /* ignore */
                }
            }
            opts.onFinish?.(outcome);
        };

        /** 超时/中止：先杀进程树，再等 exit（返回时已从在飞表移除）。 */
        const killAndSettle = async (kind: "timeout" | "aborted") => {
            if (finished || killed || ipcOutcome !== undefined) return;
            killed = true;
            clearTimeout(timer);
            // 等子进程 exit（exit 监听会移出在飞表）；最多 EXIT_WAIT_MS，防僵尸挂住返回。
            // 注册 exitWaiter 必须先于杀树：exit 若在杀树期间触发，也能立刻解除等待
            const exited = new Promise<void>((done) => {
                const t = setTimeout(done, EXIT_WAIT_MS);
                exitWaiter = () => {
                    clearTimeout(t);
                    done();
                };
            });
            if (pid !== undefined) {
                await killProcessTree(pid, { detachedGroup: true, timeoutMs: 10_000 });
            }
            await exited;
            exitWaiter = null;
            const outcome: HookOutcome = { kind, durationMs: durationMs() };
            finish(outcome);
            resolveNow(outcome);
        };

        const onAbort = () => {
            void killAndSettle("aborted");
        };

        if (opts.signal) {
            if (opts.signal.aborted) {
                onAbort();
            } else {
                opts.signal.addEventListener("abort", onAbort, { once: true });
            }
        }

        timer = setTimeout(() => {
            void killAndSettle("timeout");
        }, opts.hook.timeoutSec * 1000);

        child.on("error", (error) => {
            if (finished || killed || ipcOutcome !== undefined) return;
            const outcome: HookOutcome = { kind: "spawn-error", message: error.message, durationMs: durationMs() };
            finish(outcome);
            resolveNow(outcome);
        });

        // stderr 累积（最多 64KB）
        let stderrBuf = Buffer.alloc(0);
        child.stderr?.on("data", (chunk: Buffer) => {
            if (stderrBuf.length >= STDERR_LIMIT) return;
            stderrBuf = Buffer.concat([stderrBuf, chunk.subarray(0, STDERR_LIMIT - stderrBuf.length)]);
        });

        child.on("exit", (code) => {
            child.stderr?.destroy();
            exitWaiter?.();
            if (killed || finished) return;
            const outcome: HookOutcome = ipcOutcome ?? (code === 0
                ? { kind: "ok", exitCode: 0, durationMs: durationMs() }
                : { kind: "exit", exitCode: code ?? -1, stderr: stderrBuf.toString("utf8"), durationMs: durationMs() });
            finish(outcome);
            resolveNow(outcome);
        });

        if (isScript) {
            child.on("message", (msg) => {
                if (killed || finished || ipcOutcome !== undefined) return;
                ipcOutcome = mapScriptMessage(msg, durationMs());
                clearTimeout(timer);
                opts.signal?.removeEventListener("abort", onAbort);
                // 通知 wrapper 立即 exit(0)，等 exit 释放进程句柄（避免 Windows 立刻删 cwd 报 EPERM）
                if (child.connected) {
                    try {
                        child.disconnect();
                    } catch {
                        /* ignore */
                    }
                }
                ipcExitTimer = setTimeout(() => {
                    if (finished) return;
                    killIfAlive();
                    const outcome = ipcOutcome!;
                    finish(outcome);
                    resolveNow(outcome);
                }, 500);
                ipcExitTimer.unref();
            });
            if (!killed && !finished) {
                try {
                    child.send({ url: pathToFileURL(scriptPath!).href, input: opts.input }, (error) => {
                        if (!error || finished || killed || !child.connected) return;
                        const outcome: HookOutcome = {
                            kind: "spawn-error",
                            message: error.message,
                            durationMs: durationMs(),
                        };
                        killIfAlive();
                        finish(outcome);
                        resolveNow(outcome);
                    });
                } catch (error) {
                    if (!finished && !killed) {
                        const outcome: HookOutcome = {
                            kind: "spawn-error",
                            message: String((error as Error)?.message ?? error),
                            durationMs: durationMs(),
                        };
                        killIfAlive();
                        finish(outcome);
                        resolveNow(outcome);
                    }
                }
            }
        } else {
            // stdin：写一行 JSON 后关闭；子进程不读 stdin 时的 EPIPE 吞掉（spec §5.3）
            child.stdin?.on("error", () => { /* EPIPE：子进程不读 stdin，忽略 */ });
            child.stdin?.end(JSON.stringify(opts.input) + "\n");
        }

        if (!opts.wait) {
            resolveNow({ kind: "background" });
        }
    });
}
