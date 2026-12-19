/**
 * client-capabilities.ts — ACP v1 client 能力：fs/* 与 terminal/* 的请求处理器。
 *
 * 背景：ACP v1 的 client 可在 initialize 里声明 clientCapabilities（fs.readTextFile / fs.writeTextFile /
 * terminal）。声明之后，agent 会把「读文件 / 写文件 / 跑命令」作为 JSON-RPC **请求**发给 client：
 *   fs/read_text_file、fs/write_text_file、terminal/create、terminal/output、terminal/wait_for_exit、
 *   terminal/release、terminal/kill——client 必须逐个实现。终端型登录方式（Antigravity 的 terminal-login）
 * 只对声明了 terminal 能力的 client 提供，所以这组处理器既是功能也是「能用」的前提（设计文档 §2 / §4）。
 *
 * 边界：本模块只做「请求 → 应答 / 错误」的逻辑 + node:fs / child_process，不碰连接与握手：
 * acp-client.ts 建好 ClientApp 后 register(app) 挂上，连接关闭时 dispose() 杀掉全部终端。
 * 一个实例服务一个连接（终端表按实例隔离）。
 *
 * SDK（@agentclientprotocol/sdk）已随扩展内置打包：请求 / 应答字段名与 2.15.0 的
 * dist/v1/schema/types.gen.d.ts 对齐，本地仅声明消费面字段，RequestError 直接同步取自 resolveAcpSdk。
 */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { statSync } from "node:fs";
import { lstat, readFile, readlink, realpath, stat, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { StringDecoder } from "node:string_decoder";
import type { Readable, Writable } from "node:stream";
import { getAcpContext } from "./ctx.js";
import { resolveAcpSdk, type AcpRequestContext, type AcpV1ClientApp } from "./acp-sdk-runtime.js";
import { killChildProcessSync } from "./acp-client.js";
import { killWinProcessTree } from "../../shared/process-tree.js";
import {
    getEnvCaseInsensitive,
    mergeEnvCaseInsensitive,
    quoteWinCmdArg,
    quoteWinCmdExecutable,
    resolveWinCommandTarget,
    stripWinTrailingDotsAndSpaces,
} from "../../shared/win-process.js";

// ─── 导出的接口 ────────────────────────────────────────────────────────────

/** 终端事件：输出（已解码的文本块）与退出（退出码 / 信号），给轨迹与进度用。 */
export type TerminalEvent =
    | { type: "output"; terminalId: string; data: string; sessionId?: string }
    | { type: "exit"; terminalId: string; exitCode: number | null; signal: string | null; sessionId?: string };

export interface ClientCapabilitiesDeps {
    /** 允许读写的根目录（会话 cwd + 附加目录）的绝对路径；支持按 sessionId 隔离。 */
    allowedDirs: (sessionId?: string) => string[];
    /** 终端输出 / 退出事件（给轨迹与进度用）。 */
    onTerminalEvent?: (event: TerminalEvent) => void;
    spawnImpl?: typeof spawn;
    /** spawnSync 注入（Windows 同步强杀测试）。 */
    spawnSyncImpl?: typeof spawnSync;
    /** 每个终端的输出环形缓冲上限（字节），默认 1MB。 */
    maxBufferBytes?: number;
    /** 单个连接内允许并存的未退出（活跃）终端上限，默认 16。 */
    maxActiveTerminals?: number;
    /** 单个连接内 terminals Map 的总条目上限（含已退出未 release 的历史终端），默认 64。 */
    maxTotalTerminals?: number;
}

export interface ClientCapabilities {
    /** 把 fs/* 与 terminal/* 的处理器挂到 client app 上。 */
    /** 只能挂在 v1 的 ClientApp 上（v2 没有这些方法）。 */
    register(app: AcpV1ClientApp): void;
    /** 关闭全部终端（连接关闭时调用）。 */
    dispose(): void;
    /** 同步兜底强杀全部在册终端并清空 Map（供 process.once("exit") 调用）。 */
    killAllSync?(): void;
}

// ─── 请求 / 应答形状（字段名逐字照抄 SDK v1 schema；只列用到的） ──────────────

/** ReadTextFileRequest。line 为 1 基行号，limit 为最多读取的行数；协议里 null 与缺省同义。 */
interface ReadTextFileParams {
    sessionId: string;
    path: string;
    line?: number | null;
    limit?: number | null;
}
/** ReadTextFileResponse。 */
interface ReadTextFileResult {
    content: string;
}
/** WriteTextFileRequest。 */
interface WriteTextFileParams {
    sessionId: string;
    path: string;
    content: string;
}
/** CreateTerminalRequest.env 的元素。 */
interface EnvVariable {
    name: string;
    value: string;
}
/** CreateTerminalRequest。cwd 为绝对路径；outputByteLimit 为该终端保留的输出字节上限。 */
interface CreateTerminalParams {
    sessionId: string;
    command: string;
    args?: string[];
    env?: EnvVariable[];
    cwd?: string | null;
    outputByteLimit?: number | null;
}
/** TerminalOutputRequest / ReleaseTerminalRequest / WaitForTerminalExitRequest / KillTerminalRequest。 */
interface TerminalIdParams {
    sessionId: string;
    terminalId: string;
}
/** TerminalExitStatus：exitCode 在被信号终止时可为 null，signal 在正常退出时为 null。 */
interface TerminalExitStatus {
    exitCode: number | null;
    signal: string | null;
}
/** TerminalOutputResponse：output 为目前累积的终端输出（环形缓冲，非破坏性读取，对齐 ACP v1 规范与 Zed）；exitStatus 未退出时为 null。 */
interface TerminalOutputResult {
    output: string;
    truncated: boolean;
    exitStatus: TerminalExitStatus | null;
}
/** CreateTerminalResponse。 */
interface CreateTerminalResult {
    terminalId: string;
}
/** WriteTextFileResponse / ReleaseTerminalResponse / KillTerminalResponse：空对象。 */
type EmptyResult = Record<string, never>;
/** WaitForTerminalExitResponse：顶层直接是 exitCode / signal（不包在 exitStatus 里）。 */
type WaitForTerminalExitResult = TerminalExitStatus;

// ─── 常量 ─────────────────────────────────────────────────────────────────

/** JSON-RPC 错误码（与 SDK core/jsonrpc.ts 的 RequestError 静态方法同值）。 */
const INVALID_PARAMS = -32602;
const INTERNAL_ERROR = -32603;
const REQUEST_CANCELLED = -32800;

/** fs/read_text_file 的文件大小上限（10MiB）：再大就不读了，agent 该用终端。 */
const MAX_READ_BYTES = 10 * 1024 * 1024;
/** 每个终端输出环形缓冲的缺省上限（1MiB）。 */
const DEFAULT_MAX_BUFFER_BYTES = 1024 * 1024;
/** 单连接活跃（未退出）终端数上限：防 agent 泄漏子进程撑爆句柄与内存。 */
export const DEFAULT_MAX_ACTIVE_TERMINALS = 16;
/** 单连接 terminals Map 总条目上限（含已 settled 未 release 的终端）：超限时优先淘汰最老已 settled 条目。 */
export const DEFAULT_MAX_TOTAL_TERMINALS = 64;
/**
 * 进程 exit 后等 stdio 排空（close 事件）的宽限期：exitStatus 在 exit 时记录，但 wait_for_exit 的交付
 * 与 exit 事件推迟到 close——这样 output 一定能拿到完整输出。可 shell 里的命令若把管道交给了子孙进程
 * （`daemon &`），close 永远不来，所以只等到宽限期。
 */
const EXIT_DRAIN_GRACE_MS = 1000;
/** SIGTERM 后进程仍在则升级 SIGKILL 的等待。 */
const KILL_ESCALATE_MS = 5000;

// ─── 错误：code 要能跨连接到达 agent ─────────────────────────────────────

/**
 * SDK 只认自家 RequestError 的实例：client 侧 handler 抛出的其它任何 Error 都会被 SDK 的
 * errorToResult() 折成 -32603 Internal error。因此拒绝请求时直接用随扩展打包的 SDK RequestError；
 * 单元测试注入的桩若未提供 RequestError，则退回 `{ code }` 形状（保持 CANCELLED 识别为 AbortError）。
 */
function makeRpcError(code: number, message: string, data?: unknown): Error {
    const ctor = resolveAcpSdk({ protocol: "v1" }).RequestError;
    if (typeof ctor === "function") return new ctor(code, message, data);
    const error = Object.assign(new Error(message), { code });
    if (code === REQUEST_CANCELLED) error.name = "AbortError";
    return error;
}

const describeIoError = (error: unknown): string => (error instanceof Error ? error.message : String(error));
const isErrno = (error: unknown, code: string): boolean => typeof error === "object" && error !== null && (error as { code?: unknown }).code === code;

/** 剥离 Windows 扩展长度路径前缀（`\\?\` 与 `\\?\UNC\`），避免 realpath/junction 结果与普通路径比较时误拒。 */
function normalizeWinExtendedPath(filePath: string): string {
    if (filePath.startsWith("\\\\?\\UNC\\") || filePath.startsWith("\\\\?\\unc\\")) {
        return `\\\\${filePath.slice(8)}`;
    }
    if (filePath.startsWith("\\\\?\\")) {
        return filePath.slice(4);
    }
    return filePath;
}

/** 目标是否落在根内：等于根，或以「根 + 分隔符」开头（relative() 的形式同时覆盖文件系统根 "/"）。 */
function isInside(root: string, target: string): boolean {
    const rel = relative(normalizeWinExtendedPath(root), normalizeWinExtendedPath(target));
    return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

/** POSIX 单引号转义：单引号内只有单引号本身特殊，用 '\'' 拼接。 */
function posixQuote(word: string): string {
    return `'${word.replace(/'/g, `'\\''`)}'`;
}

function isExistingFileSync(filePath: string): boolean {
    try {
        return statSync(filePath).isFile();
    } catch {
        return false;
    }
}

/**
 * 组装给 POSIX shell 的命令行：args 存在时逐个单引号转义后接在 command 后；非字符串项忽略。
 * 若 command 解析为真实存在的本地文件且含空白/引号等字符（如带空格的可执行文件路径），自动对其单引号转义；
 * 否则按原样保留以兼容 `command: "printf '%s\\n'"` 这类 shell 片段写法。
 */
function commandLine(command: string, args: readonly string[] | undefined, cwd?: string): string {
    const words = (args ?? []).filter((arg): arg is string => typeof arg === "string");
    let head = command;
    if (/[\s'"]/.test(command) && (command.includes("/") || isAbsolute(command))) {
        const candidate = isAbsolute(command) ? command : cwd ? resolve(cwd, command) : command;
        if (isExistingFileSync(candidate)) head = posixQuote(command);
    }
    if (words.length === 0) return head;
    return [head, ...words.map(posixQuote)].join(" ");
}

/** Windows cmd.exe 内部命令（裸名调用时优先级高于 cwd 与 PATH 上的同名脚本/程序）。 */
const WIN_CMD_BUILTINS = new Set([
    "assoc", "break", "call", "cd", "chcp", "chdir", "cls", "color", "copy", "date", "del", "dir",
    "echo", "endlocal", "erase", "exit", "for", "ftype", "goto", "if", "md", "mkdir", "mklink",
    "move", "path", "pause", "popd", "prompt", "pushd", "rd", "rem", "ren", "rename", "rmdir",
    "set", "setlocal", "shift", "start", "time", "title", "type", "ver", "verify", "vol",
]);

/** 从 Windows shell 命令行中提取首个命令 token（支持双引号包裹的可执行路径），用于判断是否为 .cmd/.bat 批处理。 */
function extractFirstWinToken(cmd: string): string {
    if (cmd.startsWith('"')) {
        const end = cmd.indexOf('"', 1);
        return end > 1 ? cmd.slice(1, end) : cmd.slice(1);
    }
    const match = cmd.match(/^[^\s]+/);
    return match ? match[0] : "";
}

/**
 * 终端拉起规格：
 * - POSIX：经 $SHELL（缺省 /bin/sh）-c 执行（commandLine 按单引号转义 args）；
 * - Windows：带 args 时按真实搜索顺序（cmd 内置命令 → cwd → PATH，相对路径相对 cwd）解析命令——
 *   先剥离尾随空格/点防止 BatBadBut 绕过，若 command 含空白且未指向本地已存在的可执行文件（如 `"npm test"`、`"node -e ..."`），
 *   与 POSIX 同口径视作 shell 命令行片段并按首命令是否解析为 `.cmd`/`.bat` 选择单/双层 `quoteWinCmdArg` 安全拼接 args；
 *   确认为单个 `.exe`/`.com` 才直接 spawn(file, args) 避开 cmd.exe 二次解释；
 *   `.cmd`/`.bat`、无 args 的 shell 命令行、或未命中 `.exe`/`.com` 的裸命令（如 echo 等内置命令）
 *   经 %ComSpec% /d /s /v:off /c "..." + windowsVerbatimArguments（参数用 quoteWinCmdArg 防命令注入 / 尾反斜杠 / %VAR% / 换行破坏；
 *   安全裸内置命令名如 echo 不加外层引号，避免 cmd.exe 不认带引号内置命令）。
 */
function terminalSpawnSpec(
    platform: string,
    command: string,
    args: readonly string[] | undefined,
    pathEnv?: string,
    cwd?: string,
    pathext?: string,
): { file: string; argv: string[]; windowsVerbatimArguments?: boolean; usedShell: boolean } {
    const words = (args ?? []).filter((arg): arg is string => typeof arg === "string");
    if (platform === "win32") {
        if (words.length > 0) {
            const trimmedCmd = command.trim();
            const cleanedCmd = stripWinTrailingDotsAndSpaces(trimmedCmd);
            const isBareBuiltin = !cleanedCmd.includes("\\") && !cleanedCmd.includes("/") && WIN_CMD_BUILTINS.has(cleanedCmd.toLowerCase());
            const target = isBareBuiltin
                ? cleanedCmd
                : stripWinTrailingDotsAndSpaces(
                      resolveWinCommandTarget(cleanedCmd, { platform: "win32", pathEnv, cwd, pathext, searchCwd: true }),
                  );
            const resolvedTargetPath = isAbsolute(target) ? target : cwd ? resolve(cwd, target) : target;
            if (!isBareBuiltin && /\s/.test(trimmedCmd) && !isExistingFileSync(resolvedTargetPath)) {
                const firstToken = extractFirstWinToken(trimmedCmd);
                const firstCleaned = stripWinTrailingDotsAndSpaces(firstToken);
                const firstIsBuiltin =
                    !firstCleaned.includes("\\") && !firstCleaned.includes("/") && WIN_CMD_BUILTINS.has(firstCleaned.toLowerCase());
                const firstTarget =
                    firstCleaned && !firstIsBuiltin
                        ? stripWinTrailingDotsAndSpaces(
                              resolveWinCommandTarget(firstCleaned, { platform: "win32", pathEnv, cwd, pathext, searchCwd: true }),
                          )
                        : firstCleaned;
                const isBatch = /\.(cmd|bat)$/i.test(firstTarget);
                const line = [trimmedCmd, ...words.map((word) => quoteWinCmdArg(word, isBatch))].join(" ");
                return { file: process.env.ComSpec || "cmd.exe", argv: ["/d", "/s", "/v:off", "/c", `"${line}"`], windowsVerbatimArguments: true, usedShell: true };
            }
            if (/\.(exe|com)$/i.test(target)) {
                return { file: target, argv: words, usedShell: false };
            }
            const isBatch = /\.(cmd|bat)$/i.test(target);
            const isSafeBareCommand = !isBatch && !target.endsWith(".") && /^[A-Za-z0-9._-]+$/.test(target);
            const quotedCmd = isSafeBareCommand ? target : quoteWinCmdExecutable(target);
            const line = [quotedCmd, ...words.map((word) => quoteWinCmdArg(word, isBatch))].join(" ");
            return { file: process.env.ComSpec || "cmd.exe", argv: ["/d", "/s", "/v:off", "/c", `"${line}"`], windowsVerbatimArguments: true, usedShell: true };
        }
        return { file: process.env.ComSpec || "cmd.exe", argv: ["/d", "/s", "/v:off", "/c", `"${command}"`], windowsVerbatimArguments: true, usedShell: true };
    }
    return { file: process.env.SHELL || "/bin/sh", argv: ["-c", commandLine(command, words, cwd)], usedShell: true };
}

const MAX_SYMLINK_DEPTH = 16;
/** Windows 8.3 短文件名路径段（如 RUNNER~1 / PROGRA~1），词法与长路径不同需借原生 realpath 展开后再校验。 */
const WIN_SHORT_PATH_SEGMENT = /(?:^|[\\/])[^\\/]*~\d+(?:[.\\/]|$)/;

/**
 * 解析路径（或其最近已存在祖先目录）的真实路径，用于防符号链接逃出 allowedDirs。
 * 关键：遇到悬空符号链接（<root>/escape.txt -> <outside>/new.txt）或位于符号链接/联接祖先目录下的
 * 相对悬空链接（<root>/sub/dangling -> ../outside.txt）时，realpath 抛 ENOENT 但 lstat 会命中符号链接——
 * 必须先对 dirname(cursor) 取真实路径再解析相对 linkTarget 并递归追踪，绝不能按词法父目录或直接回溯放行；
 * 非 ENOENT 错误或循环链接返回 undefined（调用方 fail-closed）。
 */
async function realpathOrAncestor(target: string, depth = 0): Promise<string | undefined> {
    if (depth > MAX_SYMLINK_DEPTH) return undefined;
    const normalizedTarget = normalizeWinExtendedPath(target);
    try {
        return normalizeWinExtendedPath(await realpath(normalizedTarget));
    } catch (error) {
        if (!isErrno(error, "ENOENT")) return undefined;
    }
    let cursor = normalizedTarget;
    const tail: string[] = [];
    for (;;) {
        try {
            const info = await lstat(cursor);
            if (info.isSymbolicLink()) {
                const linkTarget = normalizeWinExtendedPath(await readlink(cursor));
                // 按真实父目录解析相对链接目标，防止符号链接/junction 祖先目录导致词法 `..` 误判在 allowedDirs 内
                const realParent = normalizeWinExtendedPath(await realpath(dirname(cursor)));
                const resolvedLink = resolve(realParent, linkTarget);
                const next = tail.length ? resolve(resolvedLink, ...tail.reverse()) : resolvedLink;
                return realpathOrAncestor(next, depth + 1);
            }
            const real = normalizeWinExtendedPath(await realpath(cursor));
            return tail.length ? resolve(real, ...tail.reverse()) : real;
        } catch (error) {
            if (!isErrno(error, "ENOENT")) return undefined;
            const parent = dirname(cursor);
            if (parent === cursor) return undefined;
            tail.push(cursor.slice(parent.length).replace(/^[/\\]+/, ""));
            cursor = parent;
        }
    }
}

/**
 * 按 line（1 基）/ limit 切行：返回文件第 line 行起的 limit 行，**保留各行原有的行尾**（即文件该区间的原文）。
 * 实现：把文本切成「含行尾的行」再切片；空文件得到空串。
 */
function sliceLines(content: string, line: number | null | undefined, limit: number | null | undefined): string {
    const lines = content.match(/[^\n]*\n|[^\n]+$/g) ?? [];
    const start = typeof line === "number" && line > 1 ? line - 1 : 0;
    return (typeof limit === "number" && limit >= 0 ? lines.slice(start, start + limit) : lines.slice(start)).join("");
}

/**
 * 从文本头部去掉至少 bytes 字节（环形缓冲丢头部）：bytes 向上取整防小数进入 subarray 截断为 0 引发死循环，
 * 结果起点对齐到 UTF-8 字符边界（跳过开头的续字节 0b10xxxxxx），因此不会把半个字符留给读者。
 */
function dropFromHead(text: string, bytes: number): string {
    const drop = Math.ceil(bytes);
    if (drop <= 0) return text;
    const buf = Buffer.from(text, "utf8");
    let start = Math.min(drop, buf.length);
    while (start < buf.length && (buf[start] & 0xc0) === 0x80) start += 1;
    return buf.subarray(start).toString("utf8");
}

// ─── 终端状态 ─────────────────────────────────────────────────────────────

interface Waiter {
    resolve: (status: TerminalExitStatus) => void;
    reject: (error: unknown) => void;
    signal?: AbortSignal;
    onAbort?: () => void;
}

interface TerminalState {
    readonly id: string;
    /** 发起这个终端的 ACP 会话（terminal/create 的 sessionId）：输出据此路由回正在跑的那一轮。 */
    readonly sessionId: string | undefined;
    readonly child: ChildProcess;
    /** 是否经 shell 拉起（Windows 杀进程树参考）。 */
    readonly usedShell: boolean;
    /** 按流各自的解码器：多字节字符跨 chunk 时不产生乱码。 */
    readonly outDecoder: StringDecoder;
    readonly errDecoder: StringDecoder;
    /** 环形缓冲：按块存放已解码文本，超限时从头部丢（整块或修头块的前几个字节，总落在字符边界上）。 */
    chunks: string[];
    totalBytes: number;
    /** 是否发生过截断（跟随整个终端生命周期的环形缓冲，非破坏性读取不清零）。 */
    truncated: boolean;
    readonly limit: number;
    /** exit 事件后记录；尚未退出为 null。 */
    exitStatus: TerminalExitStatus | null;
    /** 已向等待者交付退出（close 或宽限期到）：之后 wait_for_exit 立即返回。 */
    settled: boolean;
    waiters: Waiter[];
    /** 已被 dispose：不再向外部发事件、清理定时器。 */
    disposed: boolean;
    settleTimer?: NodeJS.Timeout;
    killTimer?: NodeJS.Timeout;
}

/** 我们总是 stdio: "pipe"，三个流一定在；ChildProcess 的类型把它们标成可空，这里收窄一次。 */
type PipedChild = ChildProcess & { stdout: Readable; stderr: Readable; stdin: Writable };

// ─── 工厂 ─────────────────────────────────────────────────────────────────

export function createClientCapabilities(deps: ClientCapabilitiesDeps): ClientCapabilities {
    const maxBufferBytes =
        typeof deps.maxBufferBytes === "number" && Number.isFinite(deps.maxBufferBytes) && deps.maxBufferBytes >= 0
            ? Math.floor(deps.maxBufferBytes)
            : DEFAULT_MAX_BUFFER_BYTES;
    const maxActiveTerminals =
        typeof deps.maxActiveTerminals === "number" && Number.isFinite(deps.maxActiveTerminals) && deps.maxActiveTerminals >= 1
            ? Math.floor(deps.maxActiveTerminals)
            : DEFAULT_MAX_ACTIVE_TERMINALS;
    const maxTotalTerminals = Math.max(
        maxActiveTerminals,
        typeof deps.maxTotalTerminals === "number" && Number.isFinite(deps.maxTotalTerminals) && deps.maxTotalTerminals >= 1
            ? Math.floor(deps.maxTotalTerminals)
            : DEFAULT_MAX_TOTAL_TERMINALS,
    );
    const spawnImpl = deps.spawnImpl ?? spawn;
    const terminals = new Map<string, TerminalState>();
    let disposed = false;
    let terminalSeq = 0;
    /** 以给定的 JSON-RPC code 拒绝：同步构造 SDK 的 RequestError。 */
    const fail = (code: number, message: string, data?: unknown): never => {
        throw makeRpcError(code, message, data);
    };

    const emit = (event: TerminalEvent): void => {
        if (!deps.onTerminalEvent) return;
        try {
            deps.onTerminalEvent(event);
        } catch (error) {
            // 回调是给轨迹 / 进度的旁路，它坏了不能影响终端数据流
            getAcpContext().log.warn(`[acp-agents] onTerminalEvent 回调抛出：${describeIoError(error)}`);
        }
    };

    // ─── 路径校验 ─────────────────────────────────────────────────────────

    /** 校验并解析 fs 请求里的 path：必须是绝对路径，词法（含 Windows 8.3 短路径规范化）与 realpath 均落在允许目录内；否则 -32602。 */
    const resolveAllowedPath = async (rawPath: unknown, sessionId?: string): Promise<{ target: string; realPath: string }> => {
        if (typeof rawPath !== "string" || rawPath === "") return fail(INVALID_PARAMS, "path 必须是非空字符串");
        if (!isAbsolute(rawPath)) return fail(INVALID_PARAMS, `path 必须是绝对路径：${rawPath}`);
        const target = resolve(normalizeWinExtendedPath(rawPath));
        // 每次请求按 sessionId 重新取 allowedDirs：空目录直接 fail-closed
        const allowed = deps.allowedDirs(sessionId).map((dir) => resolve(normalizeWinExtendedPath(dir)));
        if (allowed.length === 0) return fail(INVALID_PARAMS, `路径不在允许的目录内：${target}`);
        // 先规范化 allowedDirs（Node fs/promises.realpath 在 Windows 走 Win32 GetFinalPathNameByHandleW，会展开 8.3 短路径）
        const realAllowed = await Promise.all(allowed.map(async (dir) => (await realpathOrAncestor(dir)) ?? dir));
        const lexicalMatch = allowed.some((root) => isInside(root, target)) || realAllowed.some((root) => isInside(root, target));
        // 仅当 Windows target 含 8.3 短路径段时放行至后续 realpath 校验；其余词法越界直接 -32602，避免探测沙箱外路径
        if (!lexicalMatch && !(process.platform === "win32" && WIN_SHORT_PATH_SEGMENT.test(target))) {
            return fail(INVALID_PARAMS, `路径不在允许的目录内：${target}`);
        }
        // realpath 校验：拦住通过符号链接（含悬空符号链接）或 8.3 短路径指向允许目录之外的逃逸；解析失败 fail-closed
        const realTarget = await realpathOrAncestor(target);
        if (!realTarget) return fail(INVALID_PARAMS, `路径不在允许的目录内：${target}`);
        if (!realAllowed.some((root) => isInside(root, realTarget))) return fail(INVALID_PARAMS, `路径不在允许的目录内：${target}`);
        return { target, realPath: realTarget };
    };

    // ─── fs ───────────────────────────────────────────────────────────────

    const readTextFile = async (context: AcpRequestContext<ReadTextFileParams>): Promise<ReadTextFileResult> => {
        const params = context.params ?? ({} as ReadTextFileParams);
        const { target, realPath } = await resolveAllowedPath(params.path, params.sessionId);
        let size: number;
        try {
            const info = await stat(realPath);
            if (!info.isFile()) return fail(INTERNAL_ERROR, `不是普通文件：${target}`);
            size = info.size;
        } catch (error) {
            return fail(INTERNAL_ERROR, `无法读取文件 ${target}：${describeIoError(error)}`);
        }
        if (size > MAX_READ_BYTES) return fail(INTERNAL_ERROR, `文件过大（${size} 字节，上限 ${MAX_READ_BYTES} 字节）：${target}`);
        let content: string;
        try {
            content = await readFile(realPath, "utf8");
        } catch (error) {
            return fail(INTERNAL_ERROR, `无法读取文件 ${target}：${describeIoError(error)}`);
        }
        return { content: sliceLines(content, params.line, params.limit) };
    };

    const writeTextFile = async (context: AcpRequestContext<WriteTextFileParams>): Promise<EmptyResult> => {
        const params = context.params ?? ({} as WriteTextFileParams);
        const { target, realPath } = await resolveAllowedPath(params.path, params.sessionId);
        if (typeof params.content !== "string") return fail(INVALID_PARAMS, "content 必须是字符串");
        try {
            // 不自动建父目录：agent 给错了路径就该知道错了，替它 mkdir 只会把错误藏起来
            await writeFile(realPath, params.content, "utf8");
        } catch (error) {
            if (isErrno(error, "ENOENT")) return fail(INTERNAL_ERROR, `无法写入文件 ${target}：父目录不存在（不会自动创建目录）`);
            return fail(INTERNAL_ERROR, `无法写入文件 ${target}：${describeIoError(error)}`);
        }
        return {};
    };

    // ─── terminal：状态机 ─────────────────────────────────────────────────

    const pushChunk = (state: TerminalState, text: string): void => {
        if (!text) return;
        if (state.limit === 0) {
            state.truncated = true;
            return;
        }
        let chunk = text;
        if (Buffer.byteLength(chunk) > state.limit) {
            // 单块就超限：只留尾部 limit 字节，再把起点对齐到 UTF-8 字符边界（丢掉开头的续字节）
            const buf = Buffer.from(chunk, "utf8");
            let start = Math.ceil(buf.length - state.limit);
            while (start < buf.length && (buf[start] & 0xc0) === 0x80) start += 1;
            chunk = buf.subarray(start).toString("utf8");
            state.truncated = true;
        }
        if (!chunk) return;
        state.chunks.push(chunk);
        state.totalBytes += Buffer.byteLength(chunk);
        // 超限：从头部丢起。整块能丢就整块丢；剩下的零头只修掉头块的前几个字节——
        // 否则「一大块之后来一个小块」会把大块整个挤掉，缓冲里几乎只剩尾巴
        while (state.totalBytes > state.limit) {
            const head = state.chunks[0];
            const excess = state.totalBytes - state.limit;
            if (Buffer.byteLength(head) <= excess) {
                state.chunks.shift();
                state.totalBytes -= Buffer.byteLength(head);
            } else {
                const trimmed = dropFromHead(head, excess);
                state.chunks[0] = trimmed;
                state.totalBytes -= Buffer.byteLength(head) - Buffer.byteLength(trimmed);
            }
            state.truncated = true;
            if (state.chunks.length === 0) break;
        }
    };

    const onOutput = (state: TerminalState, text: string): void => {
        if (!text || state.disposed || state.settled) return;
        pushChunk(state, text);
        emit({ type: "output", terminalId: state.id, data: text, sessionId: state.sessionId });
    };

    /** 交付退出：所有等待者拿到同一退出状态；exit 事件只发一次（已 dispose 时不再对外发事件）。 */
    const settle = (state: TerminalState): void => {
        if (state.settled) return;
        state.settled = true;
        if (state.settleTimer) {
            clearTimeout(state.settleTimer);
            state.settleTimer = undefined;
        }
        if (state.killTimer) {
            clearTimeout(state.killTimer);
            state.killTimer = undefined;
        }
        const status = (state.exitStatus ??= { exitCode: null, signal: null });
        for (const waiter of state.waiters.splice(0)) {
            waiter.signal?.removeEventListener("abort", waiter.onAbort!);
            waiter.resolve(status);
        }
        if (!state.disposed) {
            emit({ type: "exit", terminalId: state.id, exitCode: status.exitCode, signal: status.signal, sessionId: state.sessionId });
        }
    };

    /** 杀进程：SIGTERM，KILL_ESCALATE_MS 后仍在则 SIGKILL（Windows 下 cmd.exe 壳或升级强杀时补 taskkill /T 杀进程树）。已退出的不动；重复调用不重置已启动的升级定时器。 */
    const kill = (state: TerminalState): void => {
        if (state.exitStatus !== null) return;
        const killDirect = (sig: NodeJS.Signals) => {
            if (state.exitStatus !== null) return;
            try {
                state.child.kill(sig);
            } catch {
                // 进程已经没了：忽略
            }
        };
        const armEscalation = () => {
            if (state.killTimer) return;
            state.killTimer = setTimeout(() => {
                state.killTimer = undefined;
                if (state.exitStatus !== null) return;
                if (process.platform === "win32" && !deps.spawnImpl && state.child.pid !== undefined) {
                    killWinProcessTree(state.child.pid, () => killDirect("SIGKILL"));
                } else {
                    killDirect("SIGKILL");
                }
            }, KILL_ESCALATE_MS);
            state.killTimer.unref?.();
        };
        if (process.platform === "win32" && state.usedShell && !deps.spawnImpl && state.child.pid !== undefined) {
            killWinProcessTree(state.child.pid, () => killDirect("SIGKILL"));
            armEscalation();
            return;
        }
        killDirect("SIGTERM");
        armEscalation();
    };

    const attach = (state: TerminalState): void => {
        const child = state.child as PipedChild;
        child.stdout.on("data", (chunk: Buffer) => onOutput(state, state.outDecoder.write(chunk)));
        child.stderr.on("data", (chunk: Buffer) => onOutput(state, state.errDecoder.write(chunk)));
        // 进程退出后管道上偶发的错误（EPIPE 等）只记进缓冲，不能成为未捕获异常
        const streamError = (label: string) => (error: Error) => pushChunk(state, `\n[${label} 错误：${error.message}]`);
        child.stdout.on("error", streamError("stdout"));
        child.stderr.on("error", streamError("stderr"));
        child.stdin?.on("error", () => {});
        child.once("exit", (code, signal) => {
            if (state.settled || state.exitStatus !== null) return;
            state.exitStatus = { exitCode: code, signal };
            // 等 close（stdio 排空）再交付，让 output 拿到完整输出；宽限期兜底见 EXIT_DRAIN_GRACE_MS
            state.settleTimer = setTimeout(() => settle(state), EXIT_DRAIN_GRACE_MS);
            state.settleTimer.unref?.();
        });
        child.once("close", () => {
            // 收尾：仅在尚未 settle 时冲出解码器残留字符，避免宽限期 settle 后又在 exit 之后补发 output
            if (!state.settled) {
                onOutput(state, state.outDecoder.end());
                onOutput(state, state.errDecoder.end());
            }
            settle(state);
        });
        child.once("error", (error) => {
            // 起不来（shell 缺失等）：原因进输出缓冲，按「无退出码」交付——agent 在 output 里看得到
            pushChunk(state, `终端启动失败：${error.message}\n`);
            state.exitStatus ??= { exitCode: null, signal: null };
            settle(state);
        });
    };

    const createTerminal = async (context: AcpRequestContext<CreateTerminalParams>): Promise<CreateTerminalResult> => {
        if (disposed) return fail(REQUEST_CANCELLED, "连接已关闭，无法创建终端");
        const params = context.params ?? ({} as CreateTerminalParams);
        if (typeof params.command !== "string" || params.command === "") return fail(INVALID_PARAMS, "command 必须是非空字符串");
        if (params.args !== undefined && !Array.isArray(params.args)) return fail(INVALID_PARAMS, "args 必须是数组");
        if (params.env !== undefined && !Array.isArray(params.env)) return fail(INVALID_PARAMS, "env 必须是环境变量数组");
        // cwd：请求里的优先，缺省用该会话的第一个允许目录（会话 cwd）
        const cwd = params.cwd ?? deps.allowedDirs(params.sessionId).map((dir) => resolve(dir))[0];
        if (!cwd) return fail(INVALID_PARAMS, "没有可用的工作目录：请求未带 cwd，也没有允许目录");
        if (!isAbsolute(cwd)) return fail(INVALID_PARAMS, `cwd 必须是绝对路径：${cwd}`);
        try {
            const info = await stat(cwd);
            if (!info.isDirectory()) return fail(INVALID_PARAMS, `cwd 不是目录：${cwd}`);
        } catch {
            return fail(INVALID_PARAMS, `cwd 不存在：${cwd}`);
        }
        if (disposed || context.signal?.aborted) return fail(REQUEST_CANCELLED, "连接已关闭或请求已取消，无法创建终端");
        // 注意：cwd 不按 allowedDirs 校验——终端是用户的 shell，本来就能 cd 到任何地方；
        // fs 的目录限制防的是 agent 经 client 读写，不是沙箱。
        // 先完成全部参数（含 params.env）校验，再执行配额检查与已退出条目淘汰，避免非法请求产生淘汰合法终端的副作用。
        const envOverrides: Record<string, string> = {};
        for (const variable of params.env ?? []) {
            if (!variable || typeof variable !== "object" || typeof variable.name !== "string") {
                return fail(INVALID_PARAMS, "env 条目必须包含字符串类型的 name");
            }
            if (variable.name === "" || variable.name.includes("=") || variable.name.includes("\0")) {
                return fail(INVALID_PARAMS, `无效的环境变量名：${JSON.stringify(variable.name)}`);
            }
            const value = String(variable.value ?? "");
            if (value.includes("\0")) {
                return fail(INVALID_PARAMS, `环境变量 ${variable.name} 的值不能包含 NUL 字节`);
            }
            envOverrides[variable.name] = value;
        }
        // 终端配额校验（在参数校验通过后、spawn 子进程前检查）：
        // 1. 活跃（未 settled）终端数达上限时直接返回 JSON-RPC 错误拒绝创建；
        // 2. 总条目数达上限时按插入序（Map 迭代顺序）优先淘汰最老的已 settled 终端腾出槽位。
        let activeCount = 0;
        for (const existing of terminals.values()) {
            if (!existing.settled) activeCount += 1;
        }
        if (activeCount >= maxActiveTerminals) {
            return fail(
                INTERNAL_ERROR,
                `活跃终端数量已达上限（${maxActiveTerminals}），请先释放或等待现有终端退出后再创建`,
            );
        }
        while (terminals.size >= maxTotalTerminals) {
            let evicted = false;
            for (const [id, existing] of terminals) {
                if (existing.settled) {
                    existing.disposed = true;
                    terminals.delete(id);
                    evicted = true;
                    break;
                }
            }
            if (!evicted) {
                return fail(
                    INTERNAL_ERROR,
                    `终端数量已达上限（${maxTotalTerminals}），且无已退出终端可淘汰，请先释放现有终端`,
                );
            }
        }
        const env = mergeEnvCaseInsensitive(process.env, envOverrides, process.platform);
        // agent 可用 outputByteLimit 收窄本终端的缓冲，但不能突破 maxBufferBytes（向下取整防小数引发死循环）
        const requestedLimit =
            typeof params.outputByteLimit === "number" && Number.isFinite(params.outputByteLimit) && params.outputByteLimit >= 0
                ? Math.floor(params.outputByteLimit)
                : Infinity;
        const limit = Math.min(requestedLimit, maxBufferBytes);
        const spec = terminalSpawnSpec(
            process.platform,
            params.command,
            params.args,
            getEnvCaseInsensitive(env, "PATH", process.platform),
            cwd,
            getEnvCaseInsensitive(env, "PATHEXT", process.platform),
        );
        const child = spawnImpl(spec.file, spec.argv, { cwd, env, stdio: "pipe", ...(spec.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}) });
        terminalSeq += 1;
        const state: TerminalState = {
            id: `term-${terminalSeq}-${Math.random().toString(36).slice(2, 8)}`,
            sessionId: typeof params.sessionId === "string" ? params.sessionId : undefined,
            child,
            usedShell: spec.usedShell,
            outDecoder: new StringDecoder("utf8"),
            errDecoder: new StringDecoder("utf8"),
            chunks: [],
            totalBytes: 0,
            truncated: false,
            limit,
            exitStatus: null,
            settled: false,
            waiters: [],
            disposed: false,
        };
        terminals.set(state.id, state);
        attach(state);
        // 非交互：立刻给 EOF，读 stdin 的命令不会挂死
        (child as PipedChild).stdin?.end();
        return { terminalId: state.id };
    };

    const lookupTerminal = async (terminalId: unknown, sessionId?: unknown): Promise<TerminalState> => {
        const state = typeof terminalId === "string" ? terminals.get(terminalId) : undefined;
        if (!state) return fail(INVALID_PARAMS, "未知的终端");
        if (state.sessionId !== undefined && sessionId !== state.sessionId) return fail(INVALID_PARAMS, "未知的终端");
        return state;
    };

    const terminalOutput = async (context: AcpRequestContext<TerminalIdParams>): Promise<TerminalOutputResult> => {
        const state = await lookupTerminal(context.params?.terminalId, context.params?.sessionId);
        // ACP v1 规范（与 Zed current_output 对齐）：非破坏性读取，返回至今累积的环形缓冲，不清零；
        // exitStatus 仅在 stdio 排空（settled）后暴露，避免轮询方在尾部输出未读完前提前 release
        return { output: state.chunks.join(""), truncated: state.truncated, exitStatus: state.settled ? state.exitStatus : null };
    };

    const waitForTerminalExit = async (context: AcpRequestContext<TerminalIdParams>): Promise<WaitForTerminalExitResult> => {
        const state = await lookupTerminal(context.params?.terminalId, context.params?.sessionId);
        if (state.settled) return state.exitStatus ?? { exitCode: null, signal: null };
        const signal = context.signal;
        if (signal?.aborted) return fail(REQUEST_CANCELLED, "等待终端退出已被取消");
        return new Promise<TerminalExitStatus>((resolvePromise, rejectPromise) => {
            const waiter: Waiter = { resolve: resolvePromise, reject: rejectPromise, signal };
            waiter.onAbort = () => {
                const index = state.waiters.indexOf(waiter);
                if (index >= 0) state.waiters.splice(index, 1);
                // 中止只影响这次等待，终端本身不受影响
                rejectPromise(makeRpcError(REQUEST_CANCELLED, "等待终端退出已被取消"));
            };
            signal?.addEventListener("abort", waiter.onAbort, { once: true });
            state.waiters.push(waiter);
        });
    };

    const releaseTerminal = async (context: AcpRequestContext<TerminalIdParams>): Promise<EmptyResult> => {
        const state = await lookupTerminal(context.params?.terminalId, context.params?.sessionId);
        terminals.delete(state.id);
        kill(state);
        return {};
    };

    const killTerminal = async (context: AcpRequestContext<TerminalIdParams>): Promise<EmptyResult> => {
        const state = await lookupTerminal(context.params?.terminalId, context.params?.sessionId);
        // 协议 v1 的 KillTerminalRequest 没有 signal 字段，固定 SIGTERM（SIGKILL 由升级兜底）
        kill(state);
        return {};
    };

    return {
        register(app: AcpV1ClientApp): void {
            app.onRequest("fs/read_text_file", readTextFile)
                .onRequest("fs/write_text_file", writeTextFile)
                .onRequest("terminal/create", createTerminal)
                .onRequest("terminal/output", terminalOutput)
                .onRequest("terminal/wait_for_exit", waitForTerminalExit)
                .onRequest("terminal/release", releaseTerminal)
                .onRequest("terminal/kill", killTerminal);
        },

        dispose(): void {
            disposed = true;
            for (const state of terminals.values()) {
                state.disposed = true;
                if (state.settleTimer) {
                    clearTimeout(state.settleTimer);
                    state.settleTimer = undefined;
                }
                if (state.exitStatus !== null) {
                    if (state.killTimer) {
                        clearTimeout(state.killTimer);
                        state.killTimer = undefined;
                    }
                    continue;
                }
                // 未退出终端保留已武装的 SIGKILL 升级定时器（尚未武装时由 kill(state) 启动），
                // 避免先 clearTimeout 且未置 undefined 导致忽略 SIGTERM 的子进程永久失去 SIGKILL 升级。
                kill(state);
            }
            terminals.clear();
        },

        killAllSync(): void {
            disposed = true;
            for (const state of terminals.values()) {
                state.disposed = true;
                if (state.settleTimer) {
                    clearTimeout(state.settleTimer);
                    state.settleTimer = undefined;
                }
                if (state.killTimer) {
                    clearTimeout(state.killTimer);
                    state.killTimer = undefined;
                }
                if (state.exitStatus === null) {
                    const useWinTree = process.platform === "win32" && (!deps.spawnImpl || deps.spawnSyncImpl !== undefined);
                    killChildProcessSync(state.child, {
                        platform: useWinTree ? "win32" : "linux",
                        spawnSyncImpl: deps.spawnSyncImpl,
                    });
                }
            }
            terminals.clear();
        },
    };
}
