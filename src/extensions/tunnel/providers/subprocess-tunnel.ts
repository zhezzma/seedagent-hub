/**
 * providers/subprocess-tunnel.ts — 子进程隧道通用生命周期基座（D-02）。
 *
 * 按实例完全隔离（零模块级共享可变状态），支持多条子进程隧道（如 cloudflare 与
 * devbridge）并发独立运行。封装所有协议无关的子进程状态机机制：
 *   - 请求级前置校验与 epoch 漂移守卫（防异步探测期间 stop 复活旧意图）；
 *   - startInFlight 并发去重 + stop() 清位与世代号作废；
 *   - cleanupStaleGuard 收尸 + 脱敏写 guard 文件（via process-guard）；
 *   - stdout/stderr 双流扫描（ANSI 剥离、可选逐行处理、累计缓冲就绪判定）；
 *   - READY 超时（SIGTERM → 延迟升级 killProcessTree → 终态 failed 不重连）；
 *   - 进程退出指数退避重连（1s → 60s 封顶）；
 *   - Ready 后公网可达性探测（3 次重试 + stale 守卫 + body.cancel 释放连接）；
 *   - stop() 同步收尾与进程树清理。
 *
 * 各具体 provider（cloudflare / devbridge）退化为声明式协议适配器，只需提供配置
 * 校验、前置准备、spawn 参数与就绪判定规则。
 */
import { spawn, type SpawnOptions } from "node:child_process";
import { mkdirSync, rmSync } from "node:fs";
import { dirname } from "node:path";
import { sanitizeOutput } from "@earendil-works/chord/output";

import { resolveLocalServerPort } from "../local-port.js";
import {
    cleanupStaleGuard,
    killProcessTree,
    writeGuardFile,
    type CleanupDeps,
} from "../process-guard.js";
import { assertTunnelCredentialsReady, getTunnelLog } from "../runtime.js";
import type { TunnelState } from "../tunnel-provider.js";

/** ready 等待默认超时。 */
const READY_TIMEOUT_MS = 30_000;
/** 退避重连：1s → 2s → ... → 60s 封顶（与 ssh provider 同值）。 */
const RECONNECT_INITIAL_MS = 1_000;
const RECONNECT_MAX_MS = 60_000;
/** 失败日志尾长度（ready 超时原因里携带的可观测输出）。 */
const OUTPUT_TAIL_CHARS = 500;
/** 启动期子进程输出累计缓冲上限（6KB；同时作逐行残段缓冲的防爆上限）。 */
const OUTPUT_BUFFER_LIMIT = 16 * 384;
/** ready 超时 SIGTERM 后升级 killProcessTree 的延迟（给优雅退出一个窗口）。 */
const TREE_KILL_ESCALATION_DELAY_MS = 2_000;

/** 公网探测单次尝试超时。 */
export const URL_PROBE_TIMEOUT_MS = 4_000;
/** 公网探测尝试次数/重试间隔：ready 后首探常撞边缘冷启动或瞬断，单次定论是误报。 */
export const URL_PROBE_ATTEMPTS = 3;
export const URL_PROBE_RETRY_DELAY_MS = 2_000;

/** ANSI 色码剥离（CLI 输出可能带色码，解析前先剥）——复用上游 sanitizeOutput（覆盖 OSC/DCS/CSI/控制符，tab/换行保留）。 */
export function stripAnsi(text: string): string {
    return sanitizeOutput(text);
}

export function describeError(error: unknown): string {
    if (error instanceof Error) return error.message;
    return String(error);
}

/** 终态错误标记：launchCycle 捕获后直接进 failed 终态，不调度退避重连（如 ready 超时、重建失败）。 */
export class TunnelTerminalError extends Error {}

/** 子进程句柄最小形状（真实 ChildProcess 结构兼容；测试以普通对象 mock）。 */
export interface SubprocessChildLike {
    pid?: number;
    stdout?: { on(event: "data", listener: (chunk: Buffer) => void): unknown } | null;
    stderr?: { on(event: "data", listener: (chunk: Buffer) => void): unknown } | null;
    on(event: "close", listener: (code: number | null) => void): unknown;
    on(event: "error", listener: (error: Error) => void): unknown;
    kill?(signal?: NodeJS.Signals | number): void;
}

/** 子进程隧道通用可注入运行依赖（测试密封：spawn/fetch/时间源/guard 路径与清理）。 */
export interface SubprocessRuntimeDeps {
    spawnImpl?: typeof spawn;
    fetchImpl?: typeof fetch;
    platform?: NodeJS.Platform;
    readyTimeoutMs?: number;
    now?: () => number;
    guardPath?: string;
    guardDeps?: CleanupDeps;
}

/** 单次 spawn 的协议参数与输出判定规约（每次 spawn 重新构建，允许闭包持有本次就绪态）。 */
export interface TunnelSpawnSpec {
    /** 完整 argv（argv[0] 为可执行路径/命令名，写入 process-guard 快照）。 */
    argv: string[];
    /** 可选子进程环境变量（省略时不传 env 字段）。 */
    env?: NodeJS.ProcessEnv;
    /** 剥离 ANSI 后的累计输出判定：返回对外 URL 即视为 ready，返回 null 继续等待。 */
    parseReady: (cleanRaw: string) => string | null;
    /** 可选逐行回调（剥离 ANSI 并 trim 后的完整行；ready 后仍持续接收）。 */
    onLine?: (cleanLine: string) => void;
    /** ready 超时失败文案构造。 */
    formatReadyTimeout: (timeoutSec: number, tail: string) => string;
    /** 进程标识（用于启动失败/执行失败/提前退出文案）。 */
    processLabel: string;
    /** ready 后退出时的进程标识（缺省同 processLabel）。 */
    exitFailLabel?: string;
}

/** 协议适配器契约：描述单个子进程隧道的差异面，不含任何生命周期状态。 */
export interface SubprocessTunnelAdapter<
    TConfig,
    TRuntime extends SubprocessRuntimeDeps,
    TPrepared = void,
> {
    /** provider 机器标识（用于日志前缀，如 "cloudflare" / "devbridge"）。 */
    readonly id: string;
    /** 默认守卫文件路径（字符串或惰性求值函数）。 */
    readonly defaultGuardPath: string | (() => string);
    /** 通用运行态失败文案前缀（如 "Cloudflare 隧道启动失败"）。 */
    readonly startFailedPrefix: string;
    /** 公网探测全部失败时的可选文案后缀。 */
    readonly probeFailSuffix?: string;
    /** 连接前置校验（纯配置读取，用于面板置灰）。 */
    isConfigured(): boolean;
    /** 配置快照幂等比对（变化时触发停旧起新）。 */
    sameConfig(a: TConfig, b: TConfig): boolean;
    /**
     * start() 入口前置校验与 CLI 探测：
     * - 缺失时直接 throw（由路由层映射 4xx/502，状态保持 idle）；
     * - 异步探测结束后必须检查 isStale()，若已漂移则返回 null 静默放弃。
     */
    preflight(runtime: TRuntime, isStale: () => boolean): Promise<TConfig | null>;
    /** 可选：spawn 前的协议准备（如 DevBridge 的 ensureTunnel / ensurePorts）。 */
    beforeSpawn?(snapshot: TConfig, runtime: TRuntime, serverPort: number): Promise<TPrepared>;
    /** 构建本次 spawn 规约。 */
    buildSpawnSpec(snapshot: TConfig, runtime: TRuntime, serverPort: number, prepared: TPrepared): TunnelSpawnSpec;
    /** 可选：进入 ready 后的后置动作（如 DevBridge 续期）。 */
    afterReady?(snapshot: TConfig, runtime: TRuntime, prepared: TPrepared): Promise<void>;
}

/**
 * 子进程隧道服务实例：每条隧道独立实例化，零共享可变状态，可多实例并发运行。
 */
export class SubprocessTunnelService<
    TConfig,
    TRuntime extends SubprocessRuntimeDeps = SubprocessRuntimeDeps,
    TPrepared = void,
> {
    private runtime: TRuntime = {} as TRuntime;
    /** 用户意图：true = 想要隧道运行（start 后），false = 已 stop。 */
    private desired = false;
    /**
     * 周期世代号：每次 stop / 新一轮 launchCycle 自增。迟到的子进程事件、探测结果、
     * 旧轮失败不得污染新一轮或已停止的状态机。
     */
    private epoch = 0;
    private configSnapshot: TConfig | null = null;
    private child: SubprocessChildLike | null = null;
    private status: TunnelState["status"] = "idle";
    private error: string | null = null;
    private url: string | null = null;
    private lastReadyAt: number | null = null;
    private urlVerified: boolean | null = null;
    private reconnectTimer: NodeJS.Timeout | null = null;
    private reconnectAttempts = 0;
    /** 在飞公网探测资源：stop() 时立即中止 fetch 与清理超时/重试定时器。 */
    private probeController: AbortController | null = null;
    private probeTimer: NodeJS.Timeout | null = null;
    private probeRetryTimer: NodeJS.Timeout | null = null;
    private probeRetryResolve: (() => void) | null = null;
    /** 在途 start 轮（并发去重：cleanupStaleGuard / beforeSpawn 均有副作用，不得双跑）。 */
    private startInFlight: Promise<TunnelState> | null = null;

    constructor(private readonly adapter: SubprocessTunnelAdapter<TConfig, TRuntime, TPrepared>) {}

    setRuntime(deps: TRuntime | null): void {
        this.runtime = deps ?? ({} as TRuntime);
    }

    getState(): TunnelState {
        return {
            status: this.status,
            url: this.url,
            error: this.error,
            lastReadyAt: this.lastReadyAt,
            pendingReconnect: this.reconnectTimer ? this.reconnectAttempts : 0,
            urlVerified: this.urlVerified,
        };
    }

    isConfigured(): boolean {
        return this.adapter.isConfigured();
    }

    async start(): Promise<TunnelState> {
        // 探测前快照周期世代号：异步探测 await 窗口内用户可能已 stop，
        // 探测 resolve 后复查，世代号漂移则本轮静默放弃。
        const epochAtEntry = this.epoch;
        const snapshot = await this.adapter.preflight(this.runtime, () => this.epoch !== epochAtEntry);
        if (snapshot === null || this.epoch !== epochAtEntry) return this.getState();

        // 并发去重：在途轮共享
        if (this.startInFlight) return this.startInFlight;

        // 幂等：活跃运行态（connecting/ready）且配置未变 → 返回当前状态；
        // failed 态或配置变化 → stop 复位后重新拉起。
        if (this.desired) {
            if (
                (this.status === "connecting" || this.status === "ready") &&
                this.configSnapshot !== null &&
                this.adapter.sameConfig(this.configSnapshot, snapshot)
            ) {
                return this.getState();
            }
            this.stop();
        }
        this.desired = true;
        this.configSnapshot = snapshot;
        this.reconnectAttempts = 0;
        const run = this.launchCycle()
            .then((): TunnelState => this.getState())
            .finally(() => {
                if (this.startInFlight === run) this.startInFlight = null;
            });
        this.startInFlight = run;
        return run;
    }

    stop(): TunnelState {
        this.desired = false;
        this.epoch += 1; // 作废在途周期与迟到的子进程事件
        // 在途轮已随 stop 作废，必须清位：否则紧随 stop 的 start() 会命中去重返回旧 promise
        this.startInFlight = null;
        this.clearReconnectTimer();
        this.cancelProbe();
        this.teardownChild();
        this.configSnapshot = null;
        this.status = "idle";
        this.error = null;
        this.url = null;
        this.urlVerified = null;
        this.reconnectAttempts = 0;
        return this.getState();
    }

    // ─── 启动周期（start 与退避重连共用）────────────────────────────────

    private async launchCycle(): Promise<void> {
        const epoch = ++this.epoch;
        try {
            await this.runCycle(epoch);
        } catch (error) {
            if (epoch !== this.epoch) return; // 旧轮迟到的失败：新一轮/停止意图优先
            if (error instanceof TunnelTerminalError) {
                this.fail(error.message);
                return;
            }
            this.fail(`${this.adapter.startFailedPrefix}: ${describeError(error)}`);
            this.scheduleReconnect();
        }
    }

    private resolveGuardPath(): string {
        if (this.runtime.guardPath) return this.runtime.guardPath;
        return typeof this.adapter.defaultGuardPath === "function"
            ? this.adapter.defaultGuardPath()
            : this.adapter.defaultGuardPath;
    }

    private async runCycle(epoch: number): Promise<void> {
        const snapshot = this.configSnapshot;
        if (snapshot === null || !this.desired) return;
        assertTunnelCredentialsReady();
        const deps = this.runtime;
        const serverPort = resolveLocalServerPort();
        this.status = "connecting";
        this.error = null;
        this.url = null;
        this.urlVerified = null;

        const prepared = this.adapter.beforeSpawn
            ? await this.adapter.beforeSpawn(snapshot, deps, serverPort)
            : (undefined as TPrepared);
        if (!this.desired || epoch !== this.epoch) return;

        await cleanupStaleGuard(this.resolveGuardPath(), deps.guardDeps);
        // spawn 前复查：cleanupStaleGuard 含异步 liveCmdline 探测，await 期间可能已 stop/新一轮
        if (!this.desired || epoch !== this.epoch) return;

        assertTunnelCredentialsReady();
        const spec = this.adapter.buildSpawnSpec(snapshot, deps, serverPort, prepared);
        const spawned = await this.spawnAndWaitReady(spec, epoch);
        if (!this.desired || epoch !== this.epoch) {
            // 作废分支：只 kill 本轮局部持有的子进程，绝不碰 this.child 或新一轮的守卫文件
            try {
                spawned.child.kill?.();
            } catch {
                /* ignore */
            }
            return;
        }

        this.status = "ready";
        this.url = spawned.url;
        this.lastReadyAt = (deps.now ?? Date.now)();
        this.reconnectAttempts = 0;
        getTunnelLog().info(`[tunnel] ${this.adapter.id} ready: ${this.url} → 127.0.0.1:${serverPort}`);

        if (this.adapter.afterReady) {
            await this.adapter.afterReady(snapshot, deps, prepared);
        }
        if (!this.desired || epoch !== this.epoch) return;
        void this.probeUrl(spawned.url, epoch);
    }

    // ─── 子进程拉起与 Ready 等待 ─────────────────────────────────────────

    private spawnAndWaitReady(
        spec: TunnelSpawnSpec,
        epoch: number,
    ): Promise<{ child: SubprocessChildLike; url: string }> {
        const deps = this.runtime;
        const spawnImpl = deps.spawnImpl ?? spawn;
        const guardPath = this.resolveGuardPath();
        const { argv, processLabel } = spec;
        const exitFailLabel = spec.exitFailLabel ?? processLabel;

        return new Promise<{ child: SubprocessChildLike; url: string }>((resolve, reject) => {
            let child: SubprocessChildLike;
            const timeoutMs = deps.readyTimeoutMs ?? READY_TIMEOUT_MS;
            // 显式标注 SpawnOptions：stdio 数组字面量按上下文类型收窄，避免 readonly 元组与
            // StdioOptions 可变数组不兼容导致的 TS2352（不再依赖 as 强转）
            const spawnOpts: SpawnOptions = spec.env
                ? { windowsHide: true, env: spec.env, stdio: ["ignore", "pipe", "pipe"] }
                : { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] };
            try {
                child = spawnImpl(argv[0]!, argv.slice(1), spawnOpts);
            } catch (error) {
                reject(new Error(`${processLabel} 启动失败: ${describeError(error)}`));
                return;
            }
            this.child = child;
            if (typeof child.pid === "number" && child.pid > 0) {
                try {
                    mkdirSync(dirname(guardPath), { recursive: true });
                    writeGuardFile(guardPath, { pid: child.pid, argv });
                } catch (error) {
                    getTunnelLog().warn(`[tunnel] ${this.adapter.id} 守卫文件写入失败（忽略，不影响隧道）: ${describeError(error)}`);
                }
            }

            let raw = "";
            let settled = false;
            let reachedReady = false;
            let exited = false;
            const removeGuard = () => {
                if (epoch !== this.epoch) return; // 旧进程的收尾不得删掉新一轮的守卫文件
                try {
                    rmSync(guardPath, { force: true });
                } catch {
                    /* ignore */
                }
            };
            const timer = setTimeout(() => {
                if (settled) return;
                settled = true;
                const tail = stripAnsi(raw).slice(-OUTPUT_TAIL_CHARS);
                raw = "";
                try {
                    child.kill?.();
                } catch {
                    /* ignore */
                }
                // 超时 SIGTERM 可能不生效：延迟升级 killProcessTree 兜底
                if (typeof child.pid === "number" && child.pid > 0) {
                    const pid = child.pid;
                    const escalate = setTimeout(() => {
                        if (exited) return;
                        void killProcessTree(pid, { platform: this.runtime.platform }).catch(() => undefined);
                    }, TREE_KILL_ESCALATION_DELAY_MS);
                    escalate.unref?.();
                }
                removeGuard();
                reject(new TunnelTerminalError(spec.formatReadyTimeout(Math.round(timeoutMs / 1000), tail)));
            }, timeoutMs);
            timer.unref?.();

            const makeOnData = () => {
                let lineBuf = "";
                return (chunk: Buffer): void => {
                    const text = chunk.toString("utf8");
                    if (spec.onLine) {
                        lineBuf += text;
                        let nlIdx = lineBuf.indexOf("\n");
                        while (nlIdx !== -1) {
                            const rawLine = lineBuf.slice(0, nlIdx).replace(/\r$/, "");
                            lineBuf = lineBuf.slice(nlIdx + 1);
                            const cleanLine = stripAnsi(rawLine).trim();
                            if (cleanLine) spec.onLine(cleanLine);
                            nlIdx = lineBuf.indexOf("\n");
                        }
                        if (lineBuf.length > OUTPUT_BUFFER_LIMIT) {
                            lineBuf = lineBuf.slice(-OUTPUT_BUFFER_LIMIT);
                        }
                    }

                    if (settled) return;
                    raw += text;
                    if (raw.length > OUTPUT_BUFFER_LIMIT) raw = raw.slice(-OUTPUT_BUFFER_LIMIT);
                    const url = spec.parseReady(stripAnsi(raw));
                    if (url !== null) {
                        settled = true;
                        reachedReady = true;
                        raw = "";
                        clearTimeout(timer);
                        resolve({ child, url });
                    }
                };
            };
            child.stdout?.on("data", makeOnData());
            child.stderr?.on("data", makeOnData());

            child.on("error", (error) => {
                exited = true;
                if (this.child === child) this.child = null;
                removeGuard();
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                reject(new Error(`${processLabel} 进程执行失败: ${describeError(error)}`));
            });

            child.on("close", (code) => {
                exited = true;
                if (this.child === child) this.child = null;
                removeGuard();
                if (!settled) {
                    settled = true;
                    clearTimeout(timer);
                    reject(new Error(`${processLabel} 进程提前退出（code ${code ?? "null"}）`));
                    return;
                }
                if (!reachedReady) return; // ready 超时路径的 kill 收尾：已 failed，不重连
                if (epoch !== this.epoch || !this.desired) return;
                this.fail(`${exitFailLabel} 进程已退出（code ${code ?? "null"}），进入退避重连`);
                this.scheduleReconnect();
            });
        });
    }

    // ─── 公网探测 / 退避重连 / 收尾 ──────────────────────────────────────

    /**
     * HTTPS GET 隧道公网 URL：连通即 true（状态码无关）。
     * 最多 URL_PROBE_ATTEMPTS 次、间隔 URL_PROBE_RETRY_DELAY_MS；每次成功即时
     * cancel response.body 释放连接池槽位；轮次间复查 stale() 避免 stop 后空转。
     */
    private async probeUrl(url: string, epoch: number): Promise<void> {
        this.cancelProbe();
        const deps = this.runtime;
        const stale = () => epoch !== this.epoch || !this.desired || this.status !== "ready";
        for (let attempt = 1; attempt <= URL_PROBE_ATTEMPTS; attempt++) {
            if (stale()) return;
            const controller = new AbortController();
            this.probeController = controller;
            const timer = setTimeout(() => controller.abort(), URL_PROBE_TIMEOUT_MS);
            timer.unref?.();
            this.probeTimer = timer;
            let succeeded = false;
            let probeError: unknown = null;
            try {
                const res = await (deps.fetchImpl ?? fetch)(url, { method: "GET", redirect: "manual", signal: controller.signal });
                await res?.body?.cancel?.().catch(() => {});
                succeeded = true;
            } catch (error) {
                probeError = error;
            } finally {
                clearTimeout(timer);
                if (this.probeTimer === timer) this.probeTimer = null;
                if (this.probeController === controller) this.probeController = null;
            }
            if (stale()) return;
            if (succeeded) {
                this.urlVerified = true;
                return;
            }
            getTunnelLog().warn(`[tunnel] ${this.adapter.id} 公网探测第 ${attempt}/${URL_PROBE_ATTEMPTS} 次失败: ${describeError(probeError)}`);
            if (attempt < URL_PROBE_ATTEMPTS) {
                await new Promise<void>((resolve) => {
                    this.probeRetryResolve = resolve;
                    const retryTimer = setTimeout(() => {
                        if (this.probeRetryTimer === retryTimer) this.probeRetryTimer = null;
                        if (this.probeRetryResolve === resolve) this.probeRetryResolve = null;
                        resolve();
                    }, URL_PROBE_RETRY_DELAY_MS);
                    retryTimer.unref?.();
                    this.probeRetryTimer = retryTimer;
                });
            }
        }
        if (stale()) return;
        this.urlVerified = false;
        getTunnelLog().warn(
            `[tunnel] ${this.adapter.id} 公网探测失败：${url} 不可达（${URL_PROBE_ATTEMPTS} 次尝试均失败）${this.adapter.probeFailSuffix ?? ""}`,
        );
    }

    /** 中止在飞公网探测（abort fetch + 清理超时与重试定时器，防止 stop 后残留句柄与挂起等待）。 */
    private cancelProbe(): void {
        if (this.probeTimer) {
            clearTimeout(this.probeTimer);
            this.probeTimer = null;
        }
        if (this.probeRetryTimer) {
            clearTimeout(this.probeRetryTimer);
            this.probeRetryTimer = null;
        }
        if (this.probeRetryResolve) {
            const resolve = this.probeRetryResolve;
            this.probeRetryResolve = null;
            resolve();
        }
        if (this.probeController) {
            const controller = this.probeController;
            this.probeController = null;
            try {
                controller.abort();
            } catch {
                /* ignore */
            }
        }
    }

    /** 指数退避：1s → 2s → 4s → ... → 60s 封顶；成功后归零。 */
    private scheduleReconnect(): void {
        if (!this.desired || this.reconnectTimer) return;
        this.reconnectAttempts += 1;
        const delay = Math.min(RECONNECT_INITIAL_MS * 2 ** (this.reconnectAttempts - 1), RECONNECT_MAX_MS);
        this.reconnectTimer = setTimeout(() => {
            this.reconnectTimer = null;
            if (!this.desired) return;
            void this.launchCycle().catch((error) => {
                getTunnelLog().warn(`[tunnel] ${this.adapter.id} 重连轮异常: ${describeError(error)}`);
            });
        }, delay);
        this.reconnectTimer.unref?.();
        getTunnelLog().info(`[tunnel] ${this.adapter.id} reconnect #${this.reconnectAttempts} in ${delay}ms`);
    }

    private clearReconnectTimer(): void {
        if (this.reconnectTimer) {
            clearTimeout(this.reconnectTimer);
            this.reconnectTimer = null;
        }
    }

    /** 终止当前子进程并删守卫文件（永不抛）。 */
    private teardownChild(): void {
        const child = this.child;
        this.child = null;
        if (child) {
            try {
                child.kill?.();
            } catch {
                /* ignore */
            }
            if (typeof child.pid === "number" && child.pid > 0) {
                void killProcessTree(child.pid, { platform: this.runtime.platform }).catch(() => undefined);
            }
        }
        try {
            rmSync(this.resolveGuardPath(), { force: true });
        } catch {
            /* ignore */
        }
    }

    private fail(reason: string): void {
        this.cancelProbe();
        this.status = "failed";
        this.error = reason;
        this.url = null;
        this.urlVerified = null;
        getTunnelLog().warn(`[tunnel] ${reason}`);
    }
}
