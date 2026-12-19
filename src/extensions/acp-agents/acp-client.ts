/**
 * acp-client.ts — ACP（Agent Client Protocol）client 侧封装。
 *
 * 角色：seedagent 是 ACP **client**（编辑器位），被拉起的 agent（Antigravity / claude /
 * codex 等 ACP agent）是协议对端。走官方 @agentclientprotocol/sdk 的 ClientApp：
 * spawn 子进程 → ndJsonStream 拼流 → connect。
 * SDK（@agentclientprotocol/sdk + zod）已直接随扩展打包进 index.cjs，开箱即用；
 * 类型用 acp-sdk-runtime.ts 声明的公共消费面，兼容性由 npm run typecheck 的 acp-sdk-compat.ts 校验。
 *
 * 协议版本（2026-12 对三家 adapter 实测）：**优先 ACP v2，对端不是 v2 时回退 v1**。
 * SDK 的包版本号（2.x）不是协议版本——默认入口是 v1，v2 在 ./experimental/v2。
 * claude-agent-acp / codex-acp 是双栈（client 请求 2 就给 v2）；Antigravity（agy acp）
 * 与 Gemini CLI 至今钉在 v1。协商点在 initialize：v2 client 收到 v1 形状的应答会直接抛错并关连接，
 * 所以回退 = 重拉子进程按 v1 握手（isNotV2Agent 是这个判定的唯一依据）。
 * 回退只认「对端不是 v2」这一类失败；命令不存在、未登录、子进程秒退等两版同样失败，不白拉第二次。
 *
 * 对真实世界的防御（每条都对应一种真实 agent 的毛病）：
 * - **握手超时**：agent 起来了却不应答 initialize（典型：首次运行卡在交互式登录 / 许可协议），
 *   到上限就收场并分类成 timeout，而不是把调用方挂死；
 * - **stdout 噪声**：启动横幅、进度提示等非 JSON 行混在协议流里，会让 NDJSON 解析器直接报错。
 *   在子进程 stdout 与 SDK 之间按行过滤：是 JSON 对象才放行，否则记进调试日志（noise）；
 * - **崩溃**：agent 中途退出时 pending 请求要干净地失败；SDK 随后往已死进程的 stdin 写入
 *   会触发 EPIPE——必须有人接住这个 error 事件，否则整个 seedagent 进程崩；
 * - **登录方式**：initialize 应答里的 authMethods 两版字段名不同，这里归一化（见 AcpAuthMethod）。
 *
 * 回调面（agent → client 的反向请求）：
 * - session/request_permission：交给 onPermission 回调按策略定夺；
 * - fs/* 与 terminal/*（v1 的 client 能力）：声明了 capabilities 就必须实现，处理器由调用方经
 *   extendApp 挂上（见 client-capabilities.ts）——未声明时 agent 不会发，发了由兜底回 -32601。
 */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createInterface } from "node:readline";
import { Readable, Transform, Writable } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import {
    resolveAcpSdk,
    type AcpAgentInfo,
    type AcpPromptCapabilities,
    type AcpAuthMethod,
    type AcpClientApp,
    type AcpClientConnection,
    type AcpClientContext,
    type AcpPermissionOutcome,
    type AcpProtocol,
    type AcpRequestPermissionRequest,
    type AcpSdk,
    type AcpV1ClientApp,
} from "./acp-sdk-runtime.js";
import type { AcpFrameDir } from "./debug-log.js";
import { getAcpContext } from "./ctx.js";
import { killWinProcessTree } from "../../shared/process-tree.js";
import {
    getEnvCaseInsensitive,
    mergeEnvCaseInsensitive,
    quoteWinCmdArg,
    quoteWinCmdExecutable,
    resolveWinBatchSpawn,
    resolveWinSystemExe,
} from "../../shared/win-process.js";
import { ACP_EXTRA_WIN_LOCAL_DIRS } from "./presets.js";

export { killWinProcessTree, quoteWinCmdArg, quoteWinCmdExecutable, resolveWinBatchSpawn };

/** 同步强杀选项（供 `killSync` / `killAllSync` 透传平台与测试桩）。 */
export interface KillSyncOptions {
    platform?: NodeJS.Platform;
    spawnSyncImpl?: typeof spawnSync;
}

/** 权限回调：返回用户裁决对应的 outcome（见 RequestPermissionOutcome）；signal 在 v2 $/cancel_request 到达时触发。 */
export type PermissionHandler = (request: AcpRequestPermissionRequest, signal?: AbortSignal) => Promise<AcpPermissionOutcome>;

export interface AcpClientOptions {
    command: string;
    args?: string[];
    env?: Record<string, string>;
    cwd?: string;
    /** 权限策略回调；未提供时不注册 session/request_permission，收到请求将由通配兜底返回 -32601。 */
    onPermission?: PermissionHandler;
    /** 指定协议版本；缺省协商（v2 优先，对端不是 v2 时回退 v1）。 */
    protocol?: AcpProtocol;
    /** 握手（拉起到 initialize 应答）的墙钟上限（毫秒，默认 60 秒）。 */
    handshakeTimeoutMs?: number;
    /**
     * client 能力声明。fs / terminal 是 v1 的文件与终端透传：声明了就必须经 extendApp 挂上处理器。
     * authTerminal（两版都有，默认开）：声明「能把 agent 的启动配置在交互终端里复现」，
     * agent 才会报终端型登录方式——acp_login 正是这么做的。
     */
    capabilities?: { fs?: boolean; terminal?: boolean; authTerminal?: boolean };
    /**
     * 往 v1 连接的 app 上挂 fs/terminal 处理器（v1 声明了能力就必须挂）。只在按 v1 握手时调用——
     * v2 的 SDK 方法表里没有这些方法，在那里注册会直接抛错。
     */
    extendV1App?: (app: AcpV1ClientApp) => void;
    /** 帧钩子：send/recv 是解析成功的 JSON-RPC 帧，noise 是 stdout 里混入的非 JSON 行。 */
    onFrame?: (dir: AcpFrameDir, payload: unknown) => void;
    /** 发送侧帧观测开关（如 () => debugLogEnabled）：返回 false 时 sendTap 零开销直透，不执行 StringDecoder 与 JSON.parse；支持运行期热切换。 */
    isFrameObserved?: () => boolean;
    /** agent 的 stderr 逐行回调（登录流程把登录网址 / 提示流回工具；平时不接）。 */
    onStderrLine?: (line: string) => void;
    /** 建连取消信号（如 closeAll / restartSlot 时立即中止在途握手并阻止 v2→v1 回退）。 */
    signal?: AbortSignal;
    /** 登记握手期间在途子进程的同步强杀回调（供 session-pool.killAllSync 在 process.once("exit") 期间同步清理握手期子进程）。 */
    onInFlightKillSync?: (killSync: ((options?: KillSyncOptions) => void) | undefined) => void;
}

export type ChildExit = { code: number | null; signal: string | null };

/** 一条已建立的 ACP 连接及其子进程。 */
export interface AcpConnection {
    readonly context: AcpClientContext;
    /** 实际协商到的协议版本。 */
    readonly protocol: AcpProtocol;
    /** agent 报告的输入能力（图片 / 音频；未声明 = 不支持，对齐 Zed 的输入框行为）。 */
    readonly promptCapabilities: AcpPromptCapabilities;
    readonly pid: number | undefined;
    /** agent 自述（name / version，缺省字段为 undefined）。 */
    readonly agentInfo: AcpAgentInfo;
    /** agent 报告的登录方式（已归一化）；为空 = 不需要登录。终端型由本端起子进程，其余走 authenticate / auth/login。 */
    readonly authMethods: AcpAuthMethod[];
    /** 协议层关闭并终止子进程（SIGTERM，5 秒未退 SIGKILL），返回退出结果。 */
    close(): Promise<ChildExit>;
    /** 同步强杀兜底（供 process.once("exit") 调用：exit 回调里异步 Promise 永不执行）。 */
    killSync?(options?: KillSyncOptions): void;
    /** 子进程退出（无论何种原因：正常结束、崩溃、被本端终止、spawn 失败）。 */
    readonly exited: Promise<ChildExit>;
}

/** 连接期失败的分类：调用方据此决定重试、提示登录还是直接报错。 */
export type AcpLoadErrorKind = "timeout" | "exited" | "unsupported" | "auth-required" | "other";

/** 连接期失败：message 面向用户（带 stderr 尾部），kind 供程序分支。 */
export class AcpLoadError extends Error {
    readonly exited: Promise<ChildExit>;
    constructor(
        message: string,
        readonly kind: AcpLoadErrorKind,
        detail: { exitCode?: number | null; signal?: string | null; cause?: unknown; exited?: Promise<ChildExit> } = {},
    ) {
        super(message);
        this.name = "AcpLoadError";
        this.exitCode = detail.exitCode ?? null;
        this.signal = detail.signal ?? null;
        this.cause = detail.cause;
        this.exited = detail.exited ?? Promise.resolve({ code: detail.exitCode ?? null, signal: detail.signal ?? null });
    }
    readonly exitCode: number | null;
    readonly signal: string | null;
    readonly cause: unknown;
}

/** stderr 环形缓冲行数上限与单行截断上限。 */
const STDERR_TAIL_LINES = 50;
const STDERR_LINE_MAX_CHARS = 2000;
/** 协议流单行 UTF-8 字节上限（16MiB，低于 SDK 32MiB 上限，防止 CJK 等多字节大帧穿过滤镜掐断整条连接或无换行撑爆内存）。 */
export const MAX_FRAME_BUFFER_BYTES = 16 * 1024 * 1024;
/** 握手超时缺省值。 */
export const DEFAULT_HANDSHAKE_TIMEOUT_MS = 60 * 1000;
/** 终止子进程的宽限期：SIGTERM 之后这么久还没退就 SIGKILL。 */
export const TERMINATE_GRACE_MS = 5 * 1000;
/** 子进程 exit 后等待 stdio 管道 close 的宽限期：防孙进程继承 stdout/stderr 导致 close 永不触发。 */
const EXIT_CLOSE_GRACE_MS = 1500;

/** client 身份：v2 的 initialize 要求带 info（name + version）；与 src/mcp/connection-manager.ts 的 CLIENT_NAME / CLIENT_VERSION 同款硬编码。 */
const CLIENT_INFO = { name: "seedagent", version: "1.0.0" };

/**
 * v2 握手失败是否因为「对端不是 v2」——只有这类才值得换 v1 重连。
 * 认两种形态（SDK 2.12.1，真实 v2 client 对接真实子进程实证；与 Zed 的判定同款）：
 * 1. 对端回了 v1 形状的 initialize 应答（缺 v2 必填的 info），v2 client 解析失败抛 **ZodError**。
 *    没有路由器的 v1-only agent（Antigravity / Gemini CLI）、挂了官方 agentProtocolRouter 但只注册 v1 的
 *    过渡形态（路由器把请求谈回 v1 再应答）都是它；
 * 2. 对端按规范明确拒绝：**-32022 + data.supported 含 1 且不含 2**（只认 v1）。supported 里有 2
 *    或没有 1 都不算——换了版本也没用。
 * 其余失败（ACP connection closed、spawn ENOENT、超时）都与版本无关，不回退。
 */
function isZodError(error: unknown): boolean {
    const e = error as { name?: unknown; issues?: unknown } | null | undefined;
    return Boolean(e && typeof e === "object" && e.name === "ZodError" && Array.isArray(e.issues));
}

export function isNotV2Agent(error: unknown): boolean {
    const e = error as { code?: unknown; data?: { supported?: unknown; receivedProtocolVersion?: unknown }; name?: unknown; issues?: unknown } | null | undefined;
    if (!e || typeof e !== "object") return false;
    if (e.code === -32022) {
        const supported = Array.isArray(e.data?.supported) ? e.data.supported.map(Number) : [];
        return supported.includes(1) && !supported.includes(2);
    }
    // SDK v2 mapV2InitializeResponse：v1 agent 若恰好带了 info 过了 zod 但 protocolVersion=1，SDK 抛 -32600 + receivedProtocolVersion:1
    if (e.code === -32600 && Number(e.data?.receivedProtocolVersion) === 1) return true;
    // SDK 用 zod 解析应答；这里只认结构（issues 数组），不引入对 zod 的编译期依赖
    return isZodError(e);
}

/**
 * agent 是否在要求登录：规范给这个场景定了专用的 **-32000**（文案 "Authentication required"），
 * Antigravity CLI 等按此实现——出现在 initialize 或 session/prompt 的拒绝里都算。
 */
export function isAuthRequiredError(error: unknown): boolean {
    return typeof error === "object" && error !== null && (error as { code?: unknown }).code === -32000;
}

/**
 * 拉起 agent 子进程并完成 initialize 握手（协议版本见文件头）。
 * stderr 不进协议，保留尾部用于启动失败诊断。
 */
export async function connectAcpAgent(options: AcpClientOptions): Promise<AcpConnection> {
    if (options.signal?.aborted) {
        throw new AcpLoadError(`ACP agent 连接已取消（${options.command}）`, "other");
    }
    if (options.protocol) return handshake(options, options.protocol);
    try {
        return await handshake(options, "v2");
    } catch (error) {
        if (options.signal?.aborted) throw error;
        // 只有「对端是 v1-only」才值得换 v1（见 isNotV2Agent）；同样是不支持，supported 里没有 1 的换了也没用
        if (!(error instanceof AcpLoadError) || error.kind !== "unsupported" || !isNotV2Agent(error.cause)) throw error;
        getAcpContext().log.info(`[acp-agents] ${options.command} 不支持 ACP v2，按 v1 重连`);
        return handshake(options, "v1");
    }
}

async function handshake(options: AcpClientOptions, protocol: AcpProtocol): Promise<AcpConnection> {
    const sdk = resolveAcpSdk({ protocol });
    if (options.signal?.aborted) {
        throw new AcpLoadError(`ACP agent 连接已取消（${options.command}）`, "other");
    }
    return connectWithSdk(sdk, options, protocol);
}

/** 同步强杀子进程（供 Node `process.once("exit")` 兜底使用；exit 事件中异步 Promise 与定时器永不执行）。 */
export function killChildProcessSync(
    child: { kill(signal?: NodeJS.Signals): boolean; readonly pid?: number; readonly exitCode?: number | null; readonly signalCode?: NodeJS.Signals | null },
    options: { platform?: NodeJS.Platform; detachedPosixGroup?: boolean; spawnSyncImpl?: typeof spawnSync; alreadyExited?: boolean } = {},
): void {
    if (options.alreadyExited || (child.exitCode !== null && child.exitCode !== undefined) || (child.signalCode !== null && child.signalCode !== undefined)) {
        return;
    }
    const platform = options.platform ?? process.platform;
    const hasValidPid = typeof child.pid === "number" && child.pid > 0;
    if (platform === "win32" && hasValidPid) {
        try {
            const runSync = options.spawnSyncImpl ?? spawnSync;
            // 优先经 SystemRoot/WINDIR 解析系统 taskkill.exe 防止 PATH/cwd 劫持；
            // Node spawnSync 失败时不抛异常而是返回 { error } 或非零 status，仅在明确成功（!error && status === 0）时返回，否则继续走 child.kill("SIGKILL") 兜底。
            const taskkillExe = resolveWinSystemExe("System32\\taskkill.exe", "taskkill");
            const res = runSync(taskkillExe, ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true, timeout: 3000 });
            if (!res?.error && res?.status === 0) return;
        } catch {
            /* taskkill 不可用时回退直接 child.kill("SIGKILL") */
        }
    }
    if (platform !== "win32" && options.detachedPosixGroup && hasValidPid) {
        try {
            process.kill(-child.pid!, "SIGKILL");
            return;
        } catch {
            /* 进程组不存在或无权限时回退直接杀子进程 */
        }
    }
    try {
        child.kill("SIGKILL");
    } catch {
        /* 进程可能已退出 */
    }
}

/**
 * 终止子进程：
 * - 已退出的进程直接返回 exited（防止 Windows PID 复用误杀其它进程）；
 * - Windows 真实子进程（含原生 .exe 与 cmd.exe 包装树）：统一优先 taskkill /T /F 杀整棵进程树
 *   （防止孙进程占住 stdio 管道导致 close() 挂死），并保底 SIGKILL；
 * - POSIX：spawn 时独立进程组（detached: true），先向进程组（-pid）发 SIGTERM（回退直接 child.kill），
 *   TERMINATE_GRACE_MS 后仍未退出再向进程组发 SIGKILL，避免孙进程遗留占住 stdio 管道。
 */
function terminateChild(child: ChildProcess, exited: Promise<ChildExit>, isAlreadyExited: () => boolean = () => false): Promise<ChildExit> {
    const isGone = () => isAlreadyExited() || child.exitCode !== null || child.signalCode !== null;
    if (isGone()) return exited;
    let closed = false;
    const isDone = () => closed || isGone();
    const killPosixGroup = (sig: NodeJS.Signals) => {
        if (child.pid !== undefined) {
            try {
                process.kill(-child.pid, sig);
                return;
            } catch {
                /* 进程组不存在或无权限时回退直接杀子进程 */
            }
        }
        try {
            child.kill(sig);
        } catch {
            /* 进程可能刚退 */
        }
    };
    const killDirect = () => {
        if (isDone()) return;
        try {
            child.kill("SIGKILL");
        } catch {
            /* 进程可能刚退 */
        }
    };
    const forceKill = () => {
        if (isDone()) return;
        if (process.platform === "win32" && child.pid !== undefined) {
            killWinProcessTree(child.pid, killDirect);
        } else if (process.platform !== "win32") {
            killPosixGroup("SIGKILL");
        } else {
            killDirect();
        }
    };
    const killTimer = setTimeout(forceKill, TERMINATE_GRACE_MS);
    killTimer.unref?.();
    const markDone = () => {
        closed = true;
        clearTimeout(killTimer);
    };
    child.once("exit", markDone);
    exited.then(() => {
        child.off("exit", markDone);
        markDone();
    });
    if (process.platform === "win32" && child.pid !== undefined) {
        killWinProcessTree(child.pid, killDirect);
    } else {
        killPosixGroup("SIGTERM");
    }
    return exited;
}

/** 等一个 promise 最多 maxMs；超时返回 undefined（不取消对方）。 */
export async function settledWithin<T>(promise: Promise<T>, maxMs: number): Promise<T | undefined> {
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), maxMs);
    });
    try {
        return await Promise.race([promise, timeout]);
    } finally {
        clearTimeout(timer);
    }
}

/**
 * agent 的输入能力归一化（两版位置不同）：v1 在 agentCapabilities.promptCapabilities（布尔），
 * v2 在 agentCapabilities.session.prompt（对象存在即支持）。未声明 = 不支持——与 Zed 的
 * 输入框判定一致（agent 没声明就不给它贴图，避免发过去被拒）。
 */
function promptCapabilitiesOf(protocol: AcpProtocol, agentCapabilities: { promptCapabilities?: { image?: unknown; audio?: unknown } | null; session?: { prompt?: { image?: unknown; audio?: unknown } | null } | null } | null | undefined): AcpPromptCapabilities {
    const source = protocol === "v2" ? agentCapabilities?.session?.prompt : agentCapabilities?.promptCapabilities;
    if (!source) return { image: false, audio: false };
    // v1：布尔直读；v2：对象存在（非 null）即支持（排除意外的 false / 空串）
    const yes = (value: unknown) => (protocol === "v2" ? typeof value === "object" && value !== null : value === true);
    return { image: yes(source.image), audio: yes(source.audio) };
}

/** 把 initialize 应答里的 authMethods 归一化（v1 的 id / v2 的 methodId；v1 agent 型不带 type）。 */
function normalizeAuthMethods(raw: unknown): AcpAuthMethod[] {
    if (!Array.isArray(raw)) return [];
    const result: AcpAuthMethod[] = [];
    for (const item of raw) {
        if (!item || typeof item !== "object") continue;
        const record = item as Record<string, unknown>;
        const id = record.id ?? record.methodId;
        if (typeof id !== "string") continue;
        const method: AcpAuthMethod = { type: typeof record.type === "string" ? record.type : "agent", id };
        for (const key of ["name", "description"] as const) {
            if (typeof record[key] === "string") method[key] = record[key] as string;
        }
        if (Array.isArray(record.args)) method.args = record.args.filter((arg): arg is string => typeof arg === "string");
        // env：v1 是对象，v2 是 [{name, value}] 数组
        const env = record.env;
        if (env && typeof env === "object" && !Array.isArray(env)) {
            method.env = Object.fromEntries(Object.entries(env as Record<string, unknown>).filter((pair): pair is [string, string] => typeof pair[1] === "string"));
        } else if (Array.isArray(env)) {
            method.env = Object.fromEntries(
                env.flatMap((item) => (item && typeof item === "object" && typeof (item as { name?: unknown }).name === "string" && typeof (item as { value?: unknown }).value === "string" ? [[(item as { name: string }).name, (item as { value: string }).value] as [string, string]] : [])),
            );
        }
        result.push(method);
    }
    return result;
}

function hasJsonRpcErrorCode(error: unknown): boolean {
    return typeof error === "object" && error !== null && typeof (error as { code?: unknown }).code === "number";
}

async function connectWithSdk(sdk: AcpSdk, options: AcpClientOptions, protocol: AcpProtocol): Promise<AcpConnection> {
    const timeoutMs = options.handshakeTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS;
    const mergedEnv = mergeEnvCaseInsensitive(process.env, options.env, process.platform);
    let resolvedSpawn: ReturnType<typeof resolveWinBatchSpawn>;
    try {
        resolvedSpawn = resolveWinBatchSpawn(
            options.command,
            options.args ?? [],
            process.platform,
            getEnvCaseInsensitive(mergedEnv, "PATH", process.platform),
            options.cwd,
            getEnvCaseInsensitive(mergedEnv, "PATHEXT", process.platform),
            { extraWinLocalDirs: ACP_EXTRA_WIN_LOCAL_DIRS },
        );
    } catch (error) {
        const spawnError = error instanceof Error ? error : new Error(String(error));
        throw describeLoadError(undefined, {
            protocol,
            command: options.command,
            args: options.args ?? [],
            spawnError,
            exit: { code: null, signal: null },
            stderrTail: [],
            timedOut: false,
            timeoutMs,
        });
    }
    const child = spawn(resolvedSpawn.command, resolvedSpawn.args, {
        cwd: options.cwd,
        env: mergedEnv,
        stdio: ["pipe", "pipe", "pipe"],
        ...(process.platform !== "win32" ? { detached: true } : {}),
        ...(resolvedSpawn.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
    });
    let childClosed = false;
    let childExited = false;
    let exitGraceTimer: NodeJS.Timeout | undefined;
    let endStdoutFilter: (() => void) | undefined;
    let resolveExited!: (exit: ChildExit) => void;
    // 同时监听 close、exit（短宽限兜底防孙进程占住管道）与 error（幂等 resolve 一次）
    const exited = new Promise<ChildExit>((resolve) => {
        resolveExited = resolve;
    });
    const isChildGone = () => childExited || childClosed || child.exitCode !== null || child.signalCode !== null;
    // 登记握手期同步强杀回调：保证 process.once("exit") 触发 killAllSync 或外部直接 abort options.signal 时
    // 即使事件循环不再执行异步 microtask，也能同步强杀仍在握手中的子进程（单次幂等，避免重复强杀）。
    let handshakeSyncKilled = false;
    const syncKillHandshakeChild = (killOptions?: KillSyncOptions) => {
        if (handshakeSyncKilled) return;
        handshakeSyncKilled = true;
        killChildProcessSync(child, {
            ...killOptions,
            detachedPosixGroup: true,
            alreadyExited: isChildGone(),
        });
    };
    options.onInFlightKillSync?.(syncKillHandshakeChild);
    const finishExited = (exit: ChildExit, log = true) => {
        childExited = true;
        if (exitGraceTimer) {
            clearTimeout(exitGraceTimer);
            exitGraceTimer = undefined;
        }
        if (childClosed) return;
        childClosed = true;
        if (log) getAcpContext().log.info(`[acp-agents] agent exited: code=${exit.code} signal=${exit.signal}`);
        resolveExited(exit);
    };
    child.once("close", (code, signal) => finishExited({ code, signal }));
    child.once("exit", (code, signal) => {
        // 立刻标记已退出，避免 exit 后 1.5s 宽限期内 close() 对已退出/可能复用的 PID 调 taskkill / kill
        childExited = true;
        if (childClosed || exitGraceTimer) return;
        exitGraceTimer = setTimeout(() => {
            // Node pipe 在源流 destroy() 时不会 end() 下游 Transform：显式解除 pipe 并结束 jsonFilter，确保刷出残段并让 SDK 读侧干净结束
            endStdoutFilter?.();
            child.stdout?.destroy();
            child.stderr?.destroy();
            finishExited({ code, signal });
        }, EXIT_CLOSE_GRACE_MS);
        exitGraceTimer.unref?.();
    });

    // stderr 环形缓冲（最近 50 行，单行截断防内存膨胀）：agent 的诊断输出不进协议、不逐行打日志
    // （真实 agent 的 stderr 很吵）；仅在握手失败时随错误带出，帮助定位
    // 「命令不存在 / 未登录 / 参数错」这类启动期问题
    const stderrTail: string[] = [];
    child.stderr?.on("error", () => {});
    createInterface({ input: child.stderr! }).on("line", (line) => {
        const clipped = line.length > STDERR_LINE_MAX_CHARS ? `${line.slice(0, STDERR_LINE_MAX_CHARS)}…` : line;
        stderrTail.push(clipped);
        try {
            options.onStderrLine?.(line);
        } catch {
            /* 忽略 stderr 观察回调异常，防止 readline 抛出未捕获异常 */
        }
        if (stderrTail.length > STDERR_TAIL_LINES) stderrTail.shift();
    });
    let spawnError: Error | undefined;
    // spawn 失败（命令不存在 / 无权限）异步冒出；记录后在握手处统一报错，同时让 exited 落定
    child.on("error", (error) => {
        spawnError = error;
        finishExited({ code: null, signal: null }, false);
    });

    // ── 协议流的两个水龙头 ────────────────────────────────────────────────
    // node 流 → web stream：SDK 的 ndJsonStream 吃 ReadableStream/WritableStream。
    // 用 Node 内置转换（状态机由运行时处理）——手写 controller 桥接在连接 close 后
    // 子进程 stdout 的 end 事件仍会到达，对已关闭 controller 再 close 抛
    // ERR_INVALID_STATE（端到端测试实证的 unhandled exception）
    // 变量名对齐 SDK 形参 ndJsonStream(output, input)：output 是写端（子进程 stdin），
    // input 是读端（子进程 stdout）——按流向命名，避免 (stdin, stdout) 的方向误读
    const onFrame = options.onFrame;
    const isFrameObserved = options.isFrameObserved;
    // 观测旁路（调试日志）异常必须隔离：绝不能因为写日志失败丢弃合法协议帧或弄崩 Transform 流
    const emit = (dir: AcpFrameDir, payload: unknown) => {
        if (!onFrame) return;
        try {
            onFrame(dir, payload);
        } catch {
            /* 忽略观测回调异常 */
        }
    };

    // client → agent：SDK 写出的每一行都是 JSON-RPC 帧；边透传边看一眼（调试日志）。
    // 未开启观测时零开销直透，不执行 StringDecoder + 拼接 + JSON.parse；开启 debugLog 后下一帧立即恢复观测。
    const sendDecoder = new StringDecoder("utf8");
    let sendDecoderDirty = false;
    let sendPending = "";
    let sendPendingBytes = 0;
    let sendDiscarding = false;
    const resetSendBuffer = () => {
        if (sendPending || sendPendingBytes || sendDiscarding) {
            sendPending = "";
            sendPendingBytes = 0;
            sendDiscarding = false;
        }
        if (sendDecoderDirty) {
            sendDecoder.end();
            sendDecoderDirty = false;
        }
    };
    const consumeSendText = (text: string) => {
        let offset = 0;
        while (offset < text.length) {
            const nl = text.indexOf("\n", offset);
            if (sendDiscarding) {
                if (nl < 0) return;
                sendDiscarding = false;
                offset = nl + 1;
                continue;
            }
            const segment = nl >= 0 ? text.slice(offset, nl) : text.slice(offset);
            const segBytes = Buffer.byteLength(segment, "utf8");
            if (sendPendingBytes + segBytes > MAX_FRAME_BUFFER_BYTES) {
                sendPending = "";
                sendPendingBytes = 0;
                if (nl < 0) {
                    sendDiscarding = true;
                    return;
                }
                offset = nl + 1;
                continue;
            }
            if (nl >= 0) {
                const line = sendPending ? sendPending + segment : segment;
                sendPending = "";
                sendPendingBytes = 0;
                try {
                    emit("send", JSON.parse(line));
                } catch {
                    // SDK 发出的不该是非 JSON；真出现了也不拦，只不记帧
                }
                offset = nl + 1;
            } else {
                sendPending += segment;
                sendPendingBytes += segBytes;
                return;
            }
        }
    };
    const sendTap = new Transform({
        transform(chunk: Buffer, _encoding, callback) {
            if (!onFrame) {
                callback(null, chunk);
                return;
            }
            let observed = true;
            if (isFrameObserved) {
                try {
                    observed = Boolean(isFrameObserved());
                } catch {
                    observed = false;
                }
            }
            if (!observed) {
                resetSendBuffer();
                callback(null, chunk);
                return;
            }
            sendDecoderDirty = true;
            consumeSendText(sendDecoder.write(chunk));
            callback(null, chunk);
        },
    });
    // agent 崩溃后 SDK 还会往 stdin 写（比如 session/cancel）：EPIPE 必须有人接住，
    // 否则这个 error 事件没人监听会让整个进程崩
    child.stdin!.on("error", (error: NodeJS.ErrnoException) => {
        if (error.code !== "EPIPE") getAcpContext().log.info(`[acp-agents] agent stdin 异常（忽略）: ${error.message}`);
    });
    sendTap.pipe(child.stdin!);
    const output = Writable.toWeb(sendTap) as WritableStream<Uint8Array>;

    // agent → client：按行过滤——是 JSON 对象才放行，横幅/进度等噪声记进调试日志；按 UTF-8 字节上限防多字节大帧穿过滤镜
    const recvDecoder = new StringDecoder("utf8");
    let recvPending = "";
    let recvPendingBytes = 0;
    let recvDiscarding = false;
    const consumeRecvText = (text: string) => {
        let offset = 0;
        while (offset < text.length) {
            const nl = text.indexOf("\n", offset);
            if (recvDiscarding) {
                if (nl < 0) return;
                recvDiscarding = false;
                offset = nl + 1;
                continue;
            }
            const segment = nl >= 0 ? text.slice(offset, nl) : text.slice(offset);
            const segBytes = Buffer.byteLength(segment, "utf8");
            if (recvPendingBytes + segBytes > MAX_FRAME_BUFFER_BYTES) {
                getAcpContext().log.warn(`[acp-agents] 丢弃超限 stdout 帧（> ${MAX_FRAME_BUFFER_BYTES} bytes）`);
                emit("noise", `[oversized stdout line > ${MAX_FRAME_BUFFER_BYTES} bytes discarded]`);
                recvPending = "";
                recvPendingBytes = 0;
                if (nl < 0) {
                    recvDiscarding = true;
                    return;
                }
                offset = nl + 1;
                continue;
            }
            if (nl >= 0) {
                const line = recvPending ? recvPending + segment : segment;
                recvPending = "";
                recvPendingBytes = 0;
                forwardLine(line);
                offset = nl + 1;
            } else {
                recvPending += segment;
                recvPendingBytes += segBytes;
                return;
            }
        }
    };
    const jsonFilter = new Transform({
        transform(chunk: Buffer, _encoding, callback) {
            consumeRecvText(recvDecoder.write(chunk));
            callback();
        },
        flush(callback) {
            if (!recvDiscarding) {
                // 进程退出时最后一段没有换行结尾的残段也要判一次
                consumeRecvText(recvDecoder.end());
                if (!recvDiscarding && recvPending.trim()) {
                    forwardLine(recvPending);
                    recvPending = "";
                    recvPendingBytes = 0;
                }
            }
            callback();
        },
    });
    function forwardLine(line: string) {
        const text = line.trim();
        if (!text) return;
        let frame: unknown;
        try {
            frame = JSON.parse(text);
        } catch {
            emit("noise", text);
            return;
        }
        // 仅放行 JSON-RPC 2.0 帧：过滤 agent 误打到 stdout 的结构化 JSON 日志行（如 {"level":"info"}）
        if (!frame || typeof frame !== "object" || Array.isArray(frame) || (frame as { jsonrpc?: unknown }).jsonrpc !== "2.0") {
            emit("noise", text);
            return;
        }
        emit("recv", frame);
        jsonFilter.push(`${text}\n`);
    }
    jsonFilter.on("error", () => {});
    endStdoutFilter = () => {
        child.stdout?.unpipe(jsonFilter);
        if (!jsonFilter.writableEnded && !jsonFilter.destroyed) {
            jsonFilter.end();
        }
    };
    child.stdout!.on("error", () => {});
    child.stdout!.pipe(jsonFilter);
    const input = Readable.toWeb(jsonFilter) as ReadableStream<Uint8Array>;
    // 子进程没了就关掉写端水龙头并确保读侧过滤器收尾：SDK 再写直接失败，读侧也不会永挂
    exited.then(() => {
        sendTap.destroy();
        endStdoutFilter?.();
    });

    let connection: AcpClientConnection | undefined;
    try {
        const app = sdk
            .client({ name: CLIENT_INFO.name })
            // 反向请求兜底：未声明 capability 的方法不应到达，到达即按协议回 -32601（必须抛 SDK RequestError 实例，普通 Error 会被 SDK 折成 -32603）
            .onRequest("*", async ({ method }) => {
                const message = `seedagent 不支持 client 方法 ${method}`;
                if (sdk.RequestError) throw new sdk.RequestError(-32601, message);
                throw Object.assign(new Error(message), { code: -32601 });
            });
        if (options.onPermission) {
            app.onRequest("session/request_permission", async ({ params, signal }) => ({ outcome: await options.onPermission!(params, signal) }));
        }
        // 协议版本在此已知：v1 的 app 事实上带 fs/terminal 重载（类型哨兵校验过真实 ClientApp 满足 AcpV1ClientApp）
        if (protocol === "v1") options.extendV1App?.(app as AcpV1ClientApp);

        connection = app.connect(sdk.ndJsonStream(output, input));
        // initialize 握手：协议版本与 agent 能力在此交换；失败即整体失败并回收子进程。
        // 子进程启动失败表现为两种形态：spawn error 事件，或子进程直接退出导致流关闭
        // （握手请求被拒）——两者都带上 stderr 尾部，否则用户只看到一句「连接关闭」
        const authTerminal = options.capabilities?.authTerminal ?? true;
        const handshakeRequest = connection.agent.request(
            "initialize",
            protocol === "v2"
                ? // v2：info 必填；client 能力只剩 auth / elicitation（fs、terminal 透传在 v2 stable 已移除，我们不声明）。
                  // auth.terminal 给空对象即「支持」（v2 的形状），agent 才会报终端型登录方式
                  { protocolVersion: 2, info: CLIENT_INFO, capabilities: authTerminal ? { auth: { terminal: {} } } : {} }
                : // v1：fs / terminal 是 client 能力——声明了 agent 就会把读文件 / 跑命令交给本端；
                  // auth.terminal 是布尔，语义同上。notices / compaction / plan / configOptions
                  // 声明后 agent 才会发对应更新（对齐 Zed 的声明面），池子都有处理
                  {
                      protocolVersion: 1,
                      clientCapabilities: {
                          fs: { readTextFile: !!options.capabilities?.fs, writeTextFile: !!options.capabilities?.fs },
                          terminal: !!options.capabilities?.terminal,
                          ...(authTerminal ? { auth: { terminal: true } } : {}),
                          session: { configOptions: {}, compaction: {}, notices: {} },
                          plan: {},
                      },
                  },
        );
        // 握手请求自己没有超时：agent 起来了却不应答（首次运行等登录）会一直挂着，这里加墙钟并竞争外部取消信号
        let timeoutTimer: NodeJS.Timeout | undefined;
        let onAbort: (() => void) | undefined;
        const timedOut = new Promise<{ kind: "timed-out" }>((resolve) => {
            timeoutTimer = setTimeout(() => resolve({ kind: "timed-out" }), timeoutMs);
            timeoutTimer.unref?.();
        });
        const aborted = new Promise<{ kind: "aborted" }>((resolve) => {
            if (!options.signal) return;
            if (options.signal.aborted) {
                syncKillHandshakeChild();
                resolve({ kind: "aborted" });
                return;
            }
            onAbort = () => {
                // 同步强杀握手期子进程：若 abort 来自 process.once("exit")，异步回调永不执行，避免漏杀孤儿进程
                syncKillHandshakeChild();
                resolve({ kind: "aborted" });
            };
            options.signal.addEventListener("abort", onAbort, { once: true });
        });
        type Outcome =
            | { kind: "ok"; response: unknown }
            | { kind: "error"; error: unknown }
            | { kind: "timed-out" }
            | { kind: "aborted" };
        let outcome: Outcome;
        try {
            outcome = await Promise.race([
                handshakeRequest.then(
                    (response): Outcome => ({ kind: "ok", response }),
                    (error: unknown): Outcome => ({ kind: "error", error }),
                ),
                timedOut,
                aborted,
            ]);
        } finally {
            clearTimeout(timeoutTimer);
            if (onAbort && options.signal) options.signal.removeEventListener("abort", onAbort);
        }

        if (outcome.kind === "ok") {
            const response = (outcome.response ?? {}) as {
                info?: AcpAgentInfo | null;
                agentInfo?: AcpAgentInfo | null;
                authMethods?: unknown;
                // v1 的能力字段叫 agentCapabilities，v2 叫 capabilities
                agentCapabilities?: { promptCapabilities?: { image?: unknown; audio?: unknown } | null; session?: { prompt?: { image?: unknown; audio?: unknown } | null } | null } | null;
                capabilities?: { promptCapabilities?: { image?: unknown; audio?: unknown } | null; session?: { prompt?: { image?: unknown; audio?: unknown } | null } | null } | null;
            };
            const liveConnection = connection;
            return {
                context: liveConnection.agent,
                protocol,
                pid: child.pid,
                agentInfo: { name: response.info?.name ?? response.agentInfo?.name, version: response.info?.version ?? response.agentInfo?.version },
                authMethods: normalizeAuthMethods(response.authMethods),
                promptCapabilities: promptCapabilitiesOf(protocol, response.agentCapabilities ?? response.capabilities),
                close: () => {
                    try {
                        liveConnection.close();
                    } catch {
                        /* 忽略连接层同步异常，确保继续回收子进程 */
                    }
                    return terminateChild(child, exited, isChildGone);
                },
                killSync: (killOptions?: KillSyncOptions) => {
                    killChildProcessSync(child, { ...killOptions, detachedPosixGroup: true, alreadyExited: isChildGone() });
                },
                exited,
            };
        }
        if (outcome.kind === "aborted") {
            connection.close();
            const exit = await terminateChild(child, exited, isChildGone);
            options.onInFlightKillSync?.(undefined);
            throw new AcpLoadError(`ACP agent 连接已取消（${options.command}）`, "other", {
                exitCode: exit.code,
                signal: exit.signal,
                exited: Promise.resolve(exit),
            });
        }
        // 仅在非结构化 JSON-RPC 错误且非协议应答校验错误（ZodError）且非 spawnError 时检测是否进程已先崩溃退出，
        // 且必须在我们自己 connection.close() 之前等待，防止主动关流或对端回畸形应答后退出掩盖真实协议错误
        const earlyExit =
            outcome.kind === "error" && !spawnError && !hasJsonRpcErrorCode(outcome.error) && !isZodError(outcome.error)
                ? await settledWithin(exited, 300)
                : undefined;
        // 连接层先关：pending 的握手请求被拒，子进程随后终止
        connection.close();
        const exit = await terminateChild(child, exited, isChildGone);
        options.onInFlightKillSync?.(undefined);
        throw describeLoadError(outcome.kind === "error" ? outcome.error : undefined, {
            protocol,
            command: options.command,
            args: options.args ?? [],
            spawnError,
            earlyExit,
            exit,
            stderrTail,
            timedOut: outcome.kind === "timed-out",
            timeoutMs,
        });
    } catch (error) {
        if (error instanceof AcpLoadError) throw error;
        try {
            connection?.close();
        } catch {
            /* ignore */
        }
        await terminateChild(child, exited, isChildGone);
        options.onInFlightKillSync?.(undefined);
        throw error;
    }
}

/** 握手失败的统一描述：分类 + 面向用户的信息 + stderr 尾部。单独成函数便于对照测试。 */
function describeLoadError(
    error: unknown,
    context: { protocol: AcpProtocol; command: string; args: string[]; spawnError?: Error; earlyExit?: ChildExit; exit: ChildExit; stderrTail: string[]; timedOut: boolean; timeoutMs: number },
): AcpLoadError {
    const target = `${context.command}${context.args.length ? ` ${context.args.join(" ")}` : ""}`;
    const tail = context.stderrTail.length ? `\nagent stderr（最后 ${context.stderrTail.length} 行）：\n${context.stderrTail.join("\n")}` : "";
    const detail = error instanceof Error ? error.message : String(error);
    const base = { cause: error, exited: Promise.resolve(context.exit) };
    if (context.timedOut) {
        return new AcpLoadError(
            `ACP agent 握手超时（${context.protocol}，${context.timeoutMs}ms）：${target} 起来了但不应答 initialize（若是首次使用或等待交互式登录，可先调用 acp_login）${tail}`,
            "timeout",
            { ...base, exitCode: context.exit.code, signal: context.exit.signal },
        );
    }
    if (context.spawnError) {
        const reason = (context.spawnError as NodeJS.ErrnoException).code === "ENOENT" ? "命令不存在或没有执行权限" : context.spawnError.message;
        return new AcpLoadError(`无法启动 ACP agent（${target}）：${reason}`, "other", { ...base, exitCode: context.exit.code, signal: context.exit.signal });
    }
    if (isAuthRequiredError(error)) {
        return new AcpLoadError(`ACP agent 需要登录（${target}）：${detail}${tail}`, "auth-required", base);
    }
    // -32022 = 规范定义的「不支持该协议版本」（不管它支持哪些版本，都是「不支持」；能否回退另见 isNotV2Agent）。
    // 必须排在 earlyExit 之前：agent 回 -32022/-32000 后立即退出时，不能把协议错误掩盖成 "exited" 而破坏 v2→v1 回退；
    // 仅在 v2 握手时把 ZodError 判为 unsupported（v1 的 ZodError 是对端应答畸形而非版本不支持）
    if (
        (context.protocol === "v2" && isNotV2Agent(error)) ||
        (typeof error === "object" && error !== null && (error as { code?: unknown }).code === -32022)
    ) {
        return new AcpLoadError(`ACP agent 不支持 ACP ${context.protocol}（${target}）：${detail}${tail}`, "unsupported", base);
    }
    if (context.earlyExit) {
        return new AcpLoadError(`ACP agent 启动后即退出（code=${context.earlyExit.code}, signal=${context.earlyExit.signal}）：${target}${tail}`, "exited", { ...base, exitCode: context.earlyExit.code, signal: context.earlyExit.signal });
    }
    return new AcpLoadError(`ACP agent 握手失败（${context.protocol}，${target}）：${detail}${tail}`, "other", base);
}
