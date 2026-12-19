// src/agent/extension/npm-spawn.ts
// 扩展按需 npm 安装器共享的子进程执行、超时杀树、stderr 环形缓冲、
// npm registry dist-tags.latest 查询与 node_modules 备份/回滚工具。
// 供 acp-agents（adapter-installer）与 memory（installer）共用。
import { spawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { existsSync, readdirSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { killProcessTree } from "./process-tree.js";
import { resolveWinBatchSpawn } from "./win-process.js";

/** npm registry 默认基址（可注入以便测试）。 */
export const DEFAULT_NPM_REGISTRY = "https://registry.npmjs.org";

/** 安装超时默认 10 分钟（SDK + peer / 含平台二进制的依赖下载慢）。 */
export const DEFAULT_INSTALL_TIMEOUT_MS = 10 * 60_000;

/** 超时强杀后等待子进程退出释放文件句柄的兜底宽限（毫秒）。 */
const KILL_GRACE_MS = 2000;

/** 输出环形缓冲字符上限：只留尾部排障所需。 */
export const OUTPUT_TAIL_CHARS = 4000;

/** 升级备份目录前缀（升级前 O(1) 重命名，失败回滚；若进程强杀残留则自动恢复/清理）。 */
export const BACKUP_PREFIX = "node_modules.bak-";

/** 回滚时 `rmSync(live)` 受文件锁阻塞后临时移走的残留目录前缀。 */
export const FAILED_PREFIX = "node_modules.failed-";

export function describeError(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

export function isWinCommandNotFound(isWin32: boolean, code: number | null, stderr: string): boolean {
    if (!isWin32) return false;
    return code === 9009 || /is not recognized|不是内部或外部命令/i.test(stderr);
}

// ─── 子进程执行（环形缓冲 + 超时杀树）──────────────────────────────────

export interface NpmSpawnSpec {
    readonly command: string;
    readonly args: string[];
    readonly opts: SpawnOptions;
}

export interface ProcessRunSpec {
    readonly command: string;
    readonly args: readonly string[];
    readonly opts: SpawnOptions;
    /** 仅用于构造出错时的主语提示。 */
    readonly label: string;
    /** spawn ENOENT 时追加的根因提示。 */
    readonly enoentHint?: string;
}

export type ProcessRunResult =
    | { readonly ok: true; readonly code: number | null; readonly tail: string }
    | { readonly ok: false; readonly kind: "spawn-error"; readonly message: string; readonly enoent: boolean }
    | { readonly ok: false; readonly kind: "timeout"; readonly tail: string };

/** 构造 `npm install --prefix` 参数清单（可选通过 `extraArgs` 传入 `--ignore-scripts` 等附加标志）。 */
export function buildNpmInstallArgs(params: {
    readonly installDir: string;
    readonly packageSpec: string;
    readonly registryBase: string;
    readonly extraArgs?: readonly string[];
}): string[] {
    return [
        "install",
        "--prefix",
        params.installDir,
        params.packageSpec,
        "--registry",
        params.registryBase,
        ...(params.extraArgs ?? []),
        "--no-audit",
        "--no-fund",
        "--no-progress",
        "--loglevel=error",
    ];
}

/**
 * 构造跨平台 npm spawn 规格：
 * POSIX 参数数组直接 spawn + detached 独立进程组；
 * win32 经 PATH 锁定 npm.cmd 绝对路径走 cmd.exe + windowsVerbatimArguments 零 shell:true
 * （防止裸名调用批处理时 `%~dp0` 退化为 CWD 及 CWD 劫持；找不到 npm 时同步抛 ENOENT）。
 */
export function buildNpmSpawnSpec(
    npmArgs: readonly string[],
    platform: NodeJS.Platform = process.platform,
): NpmSpawnSpec {
    // stdout 不留管道：npm 大包的进度输出会撑爆 highWaterMark；stderr 留管道排障
    const baseOpts: SpawnOptions = { stdio: ["ignore", "ignore", "pipe"], windowsHide: true };
    if (platform === "win32") {
        const winSpec = resolveWinBatchSpawn("npm", npmArgs, "win32");
        return {
            command: winSpec.command,
            args: winSpec.args,
            opts: {
                ...baseOpts,
                ...(winSpec.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
            },
        };
    }
    return {
        command: "npm",
        args: [...npmArgs],
        opts: { ...baseOpts, detached: true },
    };
}

/**
 * 构造 `npm install --prefix <installDir> <packageSpec>` 的跨平台 spawn 规格：
 * POSIX 参数数组直接 spawn + detached 独立进程组；win32 经 PATH 解析 npm.cmd 绝对路径防劫持。
 */
export function buildNpmInstallSpec(params: {
    readonly installDir: string;
    readonly packageSpec: string;
    readonly registryBase: string;
    readonly label: string;
    readonly enoentHint: string;
    readonly isWin32: boolean;
    readonly extraArgs?: readonly string[];
}): { ok: true; spec: ProcessRunSpec } | { ok: false; message: string; enoent: boolean } {
    const npmArgs = buildNpmInstallArgs(params);
    try {
        const spawnSpec = buildNpmSpawnSpec(npmArgs, params.isWin32 ? "win32" : "linux");
        return {
            ok: true,
            spec: {
                ...spawnSpec,
                label: params.label,
                enoentHint: params.enoentHint,
            },
        };
    } catch (error) {
        const errno = error as NodeJS.ErrnoException;
        return { ok: false, message: describeError(error), enoent: errno?.code === "ENOENT" };
    }
}

/**
 * 跑子进程到退出：留了管道的 stdout/stderr 进统一环形缓冲；超时按平台杀整棵进程树
 * （Windows `taskkill /T /F`，POSIX `-pid` 进程组）并等退出释放文件句柄。
 */
export function runProcessWithTimeout(
    spec: ProcessRunSpec,
    spawnImpl: typeof spawn,
    isWin32: boolean,
    timeoutMs: number = DEFAULT_INSTALL_TIMEOUT_MS,
): Promise<ProcessRunResult> {
    return new Promise<ProcessRunResult>((resolve) => {
        let child: ChildProcess;
        try {
            child = spawnImpl(spec.command, spec.args, spec.opts);
        } catch (error) {
            const errno = error as NodeJS.ErrnoException;
            resolve({ ok: false, kind: "spawn-error", message: describeError(error), enoent: errno?.code === "ENOENT" });
            return;
        }
        let tail = "";
        const feed = (chunk: Buffer) => {
            tail = `${tail}${chunk}`.slice(-OUTPUT_TAIL_CHARS);
        };
        child.stdout?.on("error", () => {});
        child.stderr?.on("error", () => {});
        child.stdout?.on("data", feed);
        child.stderr?.on("data", feed);
        let childExited = false;
        const isChildExited = () => childExited || child.exitCode != null || child.signalCode != null;
        child.once("exit", () => {
            childExited = true;
        });
        const killTree = () => {
            // 孙进程占管道导致 close 迟到时，子进程可能已退出并释放 PID；跳过杀树防误杀复用 PID
            if (isChildExited()) return;
            const killDirect = () => {
                if (isChildExited()) return;
                try {
                    child.kill("SIGKILL");
                } catch {
                    /* 尽力而为 */
                }
            };
            if (child.pid === undefined) {
                killDirect();
                return;
            }
            if (isWin32) {
                void killProcessTree(child.pid, { platform: "win32", spawnImpl, onFallback: killDirect });
                return;
            }
            if (spec.opts.detached) {
                // POSIX 单独进程组：优先杀整组 -pid 防孙进程泄漏；失败（如测试假 pid）回退 child.kill
                void killProcessTree(child.pid, {
                    platform: "linux",
                    detachedGroup: true,
                    signal: "SIGKILL",
                    onFallback: killDirect,
                });
                return;
            }
            killDirect();
        };
        let timedOut = false;
        let finished = false;
        let timer: ReturnType<typeof setTimeout> | undefined;
        let graceTimer: ReturnType<typeof setTimeout> | undefined;
        const clearTimers = () => {
            if (timer !== undefined) clearTimeout(timer);
            timer = undefined;
            if (graceTimer !== undefined) clearTimeout(graceTimer);
            graceTimer = undefined;
        };
        const finishTimeout = () => {
            if (finished) return;
            finished = true;
            clearTimers();
            resolve({ ok: false, kind: "timeout", tail });
        };
        timer = setTimeout(() => {
            timedOut = true;
            killTree();
            // 等子进程实际退出（释放 Windows 文件句柄）再回滚与释放互斥锁；最多等 KILL_GRACE_MS 兜底
            graceTimer = setTimeout(finishTimeout, KILL_GRACE_MS);
            graceTimer.unref?.();
        }, timeoutMs);
        child.on("error", (error: NodeJS.ErrnoException) => {
            if (timedOut) {
                finishTimeout();
                return;
            }
            if (finished) return;
            finished = true;
            clearTimers();
            resolve({ ok: false, kind: "spawn-error", message: error.message, enoent: error.code === "ENOENT" });
        });
        child.on("close", (code) => {
            if (timedOut) {
                finishTimeout();
                return;
            }
            if (finished) return;
            finished = true;
            clearTimers();
            resolve({ ok: true, code, tail });
        });
    });
}

// ─── npm registry dist-tags.latest 查询 ─────────────────────────────────

/** scoped 包名的 "/" 编码成 %2F（@scope%2Fname），"@" 保持原样，与 npm 客户端一致。 */
export function encodeNpmPackageName(packageName: string): string {
    return encodeURIComponent(packageName).replace(/^%40/, "@");
}

function pickNonEmptyString(value: unknown, key: string): string | undefined {
    if (!value || typeof value !== "object") return undefined;
    const hit = (value as Record<string, unknown>)[key];
    return typeof hit === "string" && hit.trim() !== "" ? hit.trim() : undefined;
}

/** 查询 npm registry 的 `dist-tags.latest`（精简元数据 Accept 头）。 */
export async function fetchNpmDistTagLatest(
    packageName: string,
    registryBase: string = DEFAULT_NPM_REGISTRY,
    fetchImpl: typeof fetch = fetch,
): Promise<{ ok: true; version: string } | { ok: false; reason: string }> {
    const url = `${registryBase.replace(/\/+$/, "")}/${encodeNpmPackageName(packageName)}`;
    try {
        const res = await fetchImpl(url, {
            headers: { Accept: "application/vnd.npm.install-v1+json" },
            signal: AbortSignal.timeout(30_000),
        });
        if (!res.ok) {
            return { ok: false, reason: `查询 ${packageName} 最新版本失败：HTTP ${res.status}` };
        }
        const meta: unknown = await res.json();
        const latest =
            meta && typeof meta === "object"
                ? pickNonEmptyString((meta as Record<string, unknown>)["dist-tags"], "latest")
                : undefined;
        if (!latest) {
            return { ok: false, reason: `${packageName} registry 元数据缺 dist-tags.latest 字段` };
        }
        return { ok: true, version: latest };
    } catch (error) {
        return { ok: false, reason: `查询 ${packageName} 最新版本失败：${describeError(error)}` };
    }
}

// ─── node_modules 备份 / 回滚 / 崩溃自愈 ────────────────────────────────

export type RestoreBackupFsOps = Pick<typeof import("node:fs"), "existsSync" | "rmSync" | "renameSync">;

export function listPrefixedDirs(installDir: string, prefix: string): string[] {
    try {
        return readdirSync(installDir)
            .filter((name) => name.startsWith(prefix))
            .sort((a, b) => b.localeCompare(a))
            .map((name) => join(installDir, name));
    } catch {
        return [];
    }
}

export function listBackupDirs(installDir: string): string[] {
    return listPrefixedDirs(installDir, BACKUP_PREFIX);
}

/** 升级前尽力 O(1) 备份现有 live `node_modules`；受文件锁等阻碍时降级返回 undefined（原地覆写）。 */
export function backupLiveModules(installDir: string, liveModules: string): string | undefined {
    if (!existsSync(liveModules)) return undefined;
    const candidate = join(installDir, `${BACKUP_PREFIX}${Date.now()}-${Math.random().toString(36).slice(2, 6)}`);
    try {
        renameSync(liveModules, candidate);
        return candidate;
    } catch {
        return undefined;
    }
}

/**
 * 将备份目录恢复到 live `node_modules`：先尝试删除残留 live，若 `rmSync` 因文件锁/权限（EPERM/EBUSY）失败，
 * 则先尝试把残留 live 重命名移走再移回备份，避免直接跳过 `renameSync(backup, live)`；失败保留清晰告警并保留备份供下次自愈。
 */
export function restoreModulesBackup(
    installDir: string,
    liveModules: string,
    backupModules: string,
    logTag: string,
    fsOps: RestoreBackupFsOps = { existsSync, rmSync, renameSync },
): boolean {
    let trashedLive: string | undefined;
    if (fsOps.existsSync(liveModules)) {
        try {
            fsOps.rmSync(liveModules, { recursive: true, force: true });
        } catch (rmErr) {
            const candidate = join(installDir, `${FAILED_PREFIX}${Date.now()}-${Math.random().toString(36).slice(2, 6)}`);
            try {
                fsOps.renameSync(liveModules, candidate);
                trashedLive = candidate;
            } catch (moveErr) {
                console.warn(
                    `[${logTag}] 回滚前清理残留 ${liveModules} 失败（rm: ${describeError(rmErr)}; rename: ${describeError(moveErr)}），保留备份 ${backupModules} 待下次自愈`,
                );
                return false;
            }
        }
    }
    try {
        fsOps.renameSync(backupModules, liveModules);
    } catch (restoreErr) {
        console.warn(`[${logTag}] 从备份 ${backupModules} 恢复 ${liveModules} 失败：${describeError(restoreErr)}`);
        return false;
    }
    if (trashedLive) {
        try {
            fsOps.rmSync(trashedLive, { recursive: true, force: true });
        } catch {
            /* 残留目录清理尽力而为，后续成功安装会一并清理 */
        }
    }
    return true;
}

/** 崩溃自愈：进程在升级中途被强杀导致 live node_modules 缺失或半残时，自动从最近一份完好 .bak-* 恢复。 */
export function recoverOrphanBackup(
    installDir: string,
    isHealthyModulesDir: (modulesDir: string) => boolean,
    logTag: string,
): boolean {
    const liveModules = join(installDir, "node_modules");
    if (isHealthyModulesDir(liveModules)) return false;
    for (const bak of listBackupDirs(installDir)) {
        if (!isHealthyModulesDir(bak)) continue;
        if (restoreModulesBackup(installDir, liveModules, bak, logTag)) return true;
    }
    return false;
}

export function cleanupStaleBackups(installDir: string): void {
    for (const stale of [...listBackupDirs(installDir), ...listPrefixedDirs(installDir, FAILED_PREFIX)]) {
        try {
            rmSync(stale, { recursive: true, force: true });
        } catch {
            /* 清理备份尽力而为 */
        }
    }
}
