/**
 * process-tree.ts — 跨平台进程树强杀的共享底层工具。
 *
 * 收敛全仓 Windows `taskkill /T /F` 与 POSIX 进程/进程组强杀：
 * - Windows：优先经 `%SystemRoot%\System32\taskkill.exe`（经 `resolveWinSystemExe` 防 PATH/cwd 劫持），
 *   强制挂 `error` / `exit` / `close` 监听、`stdio: "ignore"`、`windowsHide: true` 与超时清理，
 *   永不抛未捕获 `'error'` 事件崩宿主进程，返回永不 reject 的 Promise。
 * - POSIX：默认只杀目标 `pid`；仅当 `detachedGroup: true`（调用方确认子进程以 `detached: true` 启动）
 *   时先杀 `-pid` 进程组，失败回退单杀 `pid` 与 `onFallback`。
 */
import { spawn } from "node:child_process";
import { resolveWinSystemExe } from "./win-process.js";

const DEFAULT_TASKKILL_TIMEOUT_MS = 5_000;

export interface KillProcessTreeOptions {
    /** 覆盖目标平台（测试注入用，默认 process.platform）。 */
    readonly platform?: NodeJS.Platform;
    /** POSIX 信号（默认 "SIGKILL"）。 */
    readonly signal?: NodeJS.Signals;
    /**
     * POSIX 下是否优先向 `-pid` 进程组发信号（仅当子进程以 `detached: true` 启动时开启，
     * 默认 false，防止对非独立进程组子进程发 `-pid` 误杀宿主进程组）。
     */
    readonly detachedGroup?: boolean;
    /** Windows taskkill 超时上限（毫秒，默认 5000）。 */
    readonly timeoutMs?: number;
    /** 注入 spawn 实现（测试用，默认 node:child_process.spawn）。 */
    readonly spawnImpl?: typeof spawn;
    /** 注入 process.kill 实现（测试用，默认 process.kill）。 */
    readonly processKill?: typeof process.kill;
    /** Windows 下解析 SystemRoot/WINDIR 用的环境变量（默认 process.env）。 */
    readonly env?: Record<string, string | undefined>;
    /** fire-and-forget 场景对 taskkill 子进程调 unref()，不阻止宿主退出。 */
    readonly unref?: boolean;
    /**
     * 兜底回调（最多触发一次）：
     * - Windows：taskkill 同步抛错 / 异步 error / 非零退出 / 超时时触发；
     * - POSIX：process.kill 失败时触发。
     */
    readonly onFallback?: () => void;
    /** Windows taskkill 非零退出时回调（仅 code !== null && code !== 0）。 */
    readonly onNonZeroExit?: (code: number) => void;
    /** taskkill 同步/异步错误或 POSIX process.kill 失败时回调。 */
    readonly onError?: (error: unknown) => void;
    /** Windows taskkill 超时时回调。 */
    readonly onTimeout?: () => void;
}

/**
 * 跨平台杀进程树，永不 reject：
 * - Windows：`%SystemRoot%\System32\taskkill.exe /pid <pid> /T /F`；
 * - POSIX：`detachedGroup: true` 时先 `kill(-pid, signal)` 失败回退 `kill(pid, signal)`；否则直接 `kill(pid, signal)`。
 */
export function killProcessTree(pid: number, opts: KillProcessTreeOptions = {}): Promise<void> {
    if (!Number.isSafeInteger(pid) || pid <= 0) return Promise.resolve();

    const platform = opts.platform ?? process.platform;
    if (platform === "win32") {
        const spawnImpl = opts.spawnImpl ?? spawn;
        const timeoutMs = opts.timeoutMs ?? DEFAULT_TASKKILL_TIMEOUT_MS;
        return new Promise<void>((resolvePromise) => {
            let settled = false;
            let fallbackCalled = false;
            let timer: NodeJS.Timeout | undefined;
            const clearTimer = () => {
                if (timer) {
                    clearTimeout(timer);
                    timer = undefined;
                }
            };
            const fallbackOnce = () => {
                if (fallbackCalled) return;
                fallbackCalled = true;
                try {
                    opts.onFallback?.();
                } catch {
                    /* 忽略兜底回调异常，确保 Promise 永不 reject */
                }
            };
            const handleExit = (code: number | null) => {
                if (settled) return;
                settled = true;
                clearTimer();
                if (code !== 0) {
                    if (code !== null) {
                        try {
                            opts.onNonZeroExit?.(code);
                        } catch {
                            /* ignore */
                        }
                    }
                    fallbackOnce();
                }
                resolvePromise();
            };
            try {
                const taskkillCmd = resolveWinSystemExe("System32\\taskkill.exe", "taskkill", opts.env ?? process.env);
                const tk = spawnImpl(taskkillCmd, ["/pid", String(pid), "/T", "/F"], {
                    stdio: "ignore",
                    windowsHide: true,
                });
                if (opts.unref) {
                    tk.unref?.();
                }
                timer = setTimeout(() => {
                    if (settled) return;
                    settled = true;
                    clearTimer();
                    try {
                        opts.onTimeout?.();
                    } catch {
                        /* ignore */
                    }
                    try {
                        tk.kill?.("SIGKILL");
                    } catch {
                        /* ignore */
                    }
                    fallbackOnce();
                    resolvePromise();
                }, timeoutMs);
                timer.unref?.();
                tk.on("error", (error: Error) => {
                    if (settled) return;
                    settled = true;
                    clearTimer();
                    try {
                        opts.onError?.(error);
                    } catch {
                        /* ignore */
                    }
                    fallbackOnce();
                    resolvePromise();
                });
                tk.on("exit", (code: number | null) => handleExit(code));
                tk.on("close", (code: number | null) => handleExit(code));
            } catch (error) {
                if (settled) return;
                settled = true;
                clearTimer();
                try {
                    opts.onError?.(error);
                } catch {
                    /* ignore */
                }
                fallbackOnce();
                resolvePromise();
            }
        });
    }

    const signal = opts.signal ?? "SIGKILL";
    const killFn = opts.processKill ?? process.kill;
    if (opts.detachedGroup && pid > 1) {
        try {
            killFn(-pid, signal);
            return Promise.resolve();
        } catch {
            // 进程组不存在 / 非组首：退回单杀 pid
        }
    }
    try {
        killFn(pid, signal);
    } catch (error) {
        try {
            opts.onError?.(error);
        } catch {
            /* ignore */
        }
        try {
            opts.onFallback?.();
        } catch {
            /* ignore */
        }
    }
    return Promise.resolve();
}

/**
 * Windows 下经 `taskkill /T /F` 杀整棵进程树（兼容既有调用方的便捷封装），
 * 附带 error / 非零退出 / 超时的兜底回调；返回永不 reject 的 Promise。
 */
export function killWinProcessTree(
    pid: number,
    onFallback: () => void,
    spawnImpl: typeof spawn = spawn,
    options: { timeoutMs?: number; env?: Record<string, string | undefined> } = {},
): Promise<void> {
    return killProcessTree(pid, {
        platform: "win32",
        onFallback,
        spawnImpl,
        ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
        ...(options.env !== undefined ? { env: options.env } : {}),
    });
}
