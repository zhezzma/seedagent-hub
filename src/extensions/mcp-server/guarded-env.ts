/**
 * GuardedExecutionEnv — 包装 pi-durable 的 NodeExecutionEnv。
 *
 * 所有 pi-durable 官方工具（read / write / edit / bash / powershell）的磁盘与命令
 * 操作全部经 ExecutionEnv 接口进入；在此单点实施：
 * - 多根目录白名单与 symlink/ADS 路径守卫；
 * - allowRead / allowWrite / allowDelete / allowShell 实时权限校验；
 * - 交互式 shell 命令拦截（复用核心 @/utils/interactive-commands）与超时封顶；
 * - 强制最小环境变量白名单（inheritEnv: false），严禁将 BEARER_TOKEN / API Key / DATA_DIR
 *   等宿主敏感环境变量透传给子进程；
 * - 临时溢出文件追踪与 cleanup() 清理。
 *
 * 安全边界说明：allowShell 仅约束初始工作目录 cwd 并剥离敏感环境变量，无法提供 OS 级
 * 文件系统隔离（容器/chroot），开启即等同授予当前系统用户级命令执行能力。
 */
import { constants as fsConstants } from "node:fs";
import { lstat, mkdir, open as fsOpen, rm, unlink, type FileHandle } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import type { Context } from "@earendil-works/chord/context";
import {
    err,
    ok,
    ExecutionError,
    FileError,
    type BinaryReader,
    type DirReader,
    type ExecutionEnv,
    type FileChange,
    type FileInfo,
    type FileSearch,
    type FileSearchOptions,
    type FileWatcher,
    type ListFilesOptions,
    type FileListing,
    type Result,
    type ShellExecOptions,
    type ShellExecResult,
    type TextLine,
    type TextLineReader,
    type WatchTarget,
} from "@earendil-works/pi-durable/env";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { INTERACTIVE_BLOCKED_REASON, isInteractiveCommand, parseInteractiveShellCommand } from "../../shared/interactive-commands.js";
import { resolveBashShellPath } from "../../shared/shell-detect.js";
import { createSlotLimiter } from "./slot-limiter.js";
import { getMcpServerContext } from "./ctx.js";
import { MAX_SHELL_TIMEOUT_SEC, resolveDataRootReal, type McpServerPermissions, type ResolvedRoot } from "./config.js";
import { isForbiddenSearchEntry, resolveAllowedPath, McpPathGuardError } from "./path-guard.js";

/** 最小安全环境变量白名单（按大写键名比对，兼容 Windows 大小写不敏感）。 */
const SAFE_ENV_ALLOWLIST = new Set([
    "PATH",
    "PATHEXT",
    "SYSTEMROOT",
    "SYSTEMDRIVE",
    "COMSPEC",
    "WINDIR",
    "HOME",
    "USERPROFILE",
    "HOMEDRIVE",
    "HOMEPATH",
    "TEMP",
    "TMP",
    "TMPDIR",
    "LANG",
    "LC_ALL",
    "LC_CTYPE",
    "TERM",
    "SHELL",
    "USER",
    "USERNAME",
    "LOGNAME",
    "NO_COLOR",
    "COLORTERM",
    "PROGRAMFILES",
    "PROGRAMFILES(X86)",
    "COMMONPROGRAMFILES",
    "APPDATA",
    "LOCALAPPDATA",
    "XDG_CONFIG_HOME",
    "XDG_CACHE_HOME",
    "XDG_DATA_HOME",
]);

/** 显式黑名单模式：即使调用方额外传入也绝不放行敏感凭据环境变量。 */
const SENSITIVE_ENV_RE =
    /(?:^BEARER_TOKEN$|^DATA_DIR$|API[_-]?KEY|SECRET|PASSWORD|PASSWD|PRIVATE[_-]?KEY|CREDENTIAL|AUTH[_-]?TOKEN|(?:^|_)TOKEN(?:$|_)|(?:^|_)PASS(?:$|_))/i;

/** 构造剥离宿主敏感凭据后的子进程环境变量字典。 */
export function buildSanitizedShellEnv(
    hostEnv: NodeJS.ProcessEnv = process.env,
    extraEnv?: Record<string, string>,
): Record<string, string> {
    const out: Record<string, string> = {};
    for (const [key, value] of Object.entries(hostEnv)) {
        if (typeof value !== "string") continue;
        if (SENSITIVE_ENV_RE.test(key)) continue;
        if (!SAFE_ENV_ALLOWLIST.has(key.toUpperCase())) continue;
        out[key] = value;
    }
    if (extraEnv) {
        for (const [key, value] of Object.entries(extraEnv)) {
            if (typeof value !== "string") continue;
            if (SENSITIVE_ENV_RE.test(key)) continue;
            out[key] = value;
        }
    }
    return out;
}

/** 全局并发 shell 执行上限（防止并发 batch/多请求 fork 炸弹）。 */
const MAX_CONCURRENT_SHELL_EXECS = 4;
const SHELL_WAIT_TIMEOUT_MS = 30_000;
const shellSlotLimiter = createSlotLimiter(MAX_CONCURRENT_SHELL_EXECS, SHELL_WAIT_TIMEOUT_MS);

const POSIX_LINE_READER_CHUNK_BYTES = 64 * 1024;

/**
 * POSIX 下基于已通过 O_NOFOLLOW|O_NONBLOCK 校验的 FileHandle 的流式逐行读取器。
 * 语义对齐 pi-durable NodeTextLineReader：64KB 分块解码、严格 LF (`\n`) 分行、
 * 尊重 context.abortSignal、close 后拒绝再读，并在 EOF / 错误 / close 时及时释放句柄。
 */
class PosixStreamingTextLineReader implements TextLineReader {
    private readonly fh: FileHandle;
    private readonly absPath: string;
    private readonly decoder = new TextDecoder("utf-8", { ignoreBOM: true });
    private readonly chunk = new Uint8Array(POSIX_LINE_READER_CHUNK_BYTES);
    private byteOffset = 0;
    private buffered = "";
    private started = false;
    private ended = false;
    private closed = false;
    private fhClosed = false;

    constructor(fh: FileHandle, absPath: string) {
        this.fh = fh;
        this.absPath = absPath;
    }

    private decodeChunk(bytes?: Uint8Array): string {
        const text =
            bytes === undefined
                ? this.decoder.decode()
                : this.decoder.decode(bytes, { stream: true });
        if (this.started || text === "") return text;
        this.started = true;
        return text.startsWith("\ufeff") ? text.slice(1) : text;
    }

    private async closeHandle(): Promise<void> {
        if (this.fhClosed) return;
        this.fhClosed = true;
        await this.fh.close().catch(() => {});
    }

    async readLine(context: Context): Promise<Result<TextLine | undefined, FileError>> {
        if (context.abortSignal?.aborted) {
            return err(new FileError("aborted", "aborted", this.absPath));
        }
        if (this.closed) {
            return err(new FileError("invalid", "Text line reader is closed", this.absPath));
        }
        try {
            let newline = this.buffered.indexOf("\n");
            while (newline === -1 && !this.ended) {
                const { bytesRead } = await this.fh.read(this.chunk, 0, this.chunk.length, this.byteOffset);
                if (context.abortSignal?.aborted) {
                    return err(new FileError("aborted", "aborted", this.absPath));
                }
                this.byteOffset += bytesRead;
                this.ended = bytesRead === 0;
                const text = this.ended
                    ? this.decodeChunk()
                    : this.decodeChunk(this.chunk.subarray(0, bytesRead));
                const found = text.indexOf("\n");
                if (found !== -1) {
                    newline = this.buffered.length + found;
                }
                this.buffered += text;
                if (this.ended) {
                    await this.closeHandle();
                }
            }
            if (newline !== -1) {
                const text = this.buffered.slice(0, newline);
                this.buffered = this.buffered.slice(newline + 1);
                return ok({ text, terminated: true });
            }
            if (this.buffered.length === 0) {
                await this.closeHandle();
                return ok(undefined);
            }
            const text = this.buffered;
            this.buffered = "";
            return ok({ text, terminated: false });
        } catch (error: unknown) {
            await this.closeHandle();
            const e = error as NodeJS.ErrnoException;
            const code =
                e?.code === "ABORT_ERR"
                    ? "aborted"
                    : e?.code === "ENOENT"
                      ? "not_found"
                      : e?.code === "EACCES" || e?.code === "EPERM"
                        ? "permission_denied"
                        : e?.code === "EISDIR"
                          ? "is_directory"
                          : e?.code === "ENOTDIR"
                            ? "not_directory"
                            : e?.code === "EINVAL"
                              ? "invalid"
                              : "unknown";
            return err(new FileError(code, error instanceof Error ? error.message : String(error), this.absPath));
        }
    }

    async close(_context: Context): Promise<void> {
        if (this.closed) return;
        this.closed = true;
        this.buffered = "";
        await this.closeHandle();
    }
}

interface TrustedSpill {
    readonly path: string;
    readonly dev: number;
    readonly ino: number;
    readonly reader: BinaryReader;
}

export interface GuardedEnvOptions {
    roots: readonly ResolvedRoot[];
    defaultRoot: ResolvedRoot;
    permissions: McpServerPermissions;
    defaultShellTimeoutSec: number;
    /** 可选初始 cwd（必须落在白名单根内）；省略时取 defaultRoot.path。 */
    cwd?: string;
}

export class GuardedExecutionEnv implements ExecutionEnv {
    readonly id: string;
    cwd: string;
    private readonly inner: NodeExecutionEnv;
    private readonly roots: readonly ResolvedRoot[];
    private readonly defaultRoot: ResolvedRoot;
    private readonly permissions: McpServerPermissions;
    private readonly defaultShellTimeoutSec: number;
    private readonly tempFilesToClean: Set<string>;
    private readonly tempDirsToClean: Set<string>;
    private readonly ownsInner: boolean;
    /** 仅本次 shell 调用 env 私有持有：exec 返回前打开并登记的 spill 身份与官方 reader。 */
    private trustedSpill: TrustedSpill | undefined;

    constructor(
        options: GuardedEnvOptions,
        shared?: { inner: NodeExecutionEnv; tempFilesToClean: Set<string>; tempDirsToClean: Set<string> },
    ) {
        this.roots = options.roots;
        this.defaultRoot = options.defaultRoot;
        this.permissions = options.permissions;
        this.defaultShellTimeoutSec = options.defaultShellTimeoutSec;
        this.cwd = options.cwd ?? options.defaultRoot.path;
        if (shared) {
            this.inner = shared.inner;
            this.tempFilesToClean = shared.tempFilesToClean;
            this.tempDirsToClean = shared.tempDirsToClean;
            this.ownsInner = false;
        } else {
            const shellPath = resolveBashShellPath(getMcpServerContext().config.host().shellPath);
            this.inner = new NodeExecutionEnv({
                cwd: this.cwd,
                ...(shellPath ? { shellPath } : {}),
            });
            this.tempFilesToClean = new Set<string>();
            this.tempDirsToClean = new Set<string>();
            this.ownsInner = true;
        }
        this.id = `mcp-guarded:${this.inner.id}`;
    }

    /**
     * 派生一份独立 cwd 的轻量只读视图（共享底层 NodeExecutionEnv 与临时文件回收集），
     * 消除并发工具调用（如 codemode Promise.all）变异共享 ctx.env.cwd 引发的竞态。
     */
    withCwd(absCwd: string): GuardedExecutionEnv {
        const verified = resolveAllowedPath(absCwd, this.roots, {
            defaultRoot: this.defaultRoot,
            baseDir: this.cwd,
            allowRootSelf: true,
        });
        return new GuardedExecutionEnv(
            {
                roots: this.roots,
                defaultRoot: verified.root,
                permissions: this.permissions,
                defaultShellTimeoutSec: this.defaultShellTimeoutSec,
                cwd: verified.absPath,
            },
            { inner: this.inner, tempFilesToClean: this.tempFilesToClean, tempDirsToClean: this.tempDirsToClean },
        );
    }

    private guardPath(
        inputPath: string,
        mode: "read" | "write" | "delete" | "resolve",
        allowRootSelf = true,
    ): Result<string, FileError> {
        if (mode === "read" && !this.permissions.allowRead) {
            return err(new FileError("permission_denied", "Read permission is disabled in mcp-server settings", inputPath));
        }
        if (mode === "write" && !this.permissions.allowWrite) {
            return err(new FileError("permission_denied", "Write permission is disabled in mcp-server settings", inputPath));
        }
        if (mode === "delete" && !this.permissions.allowDelete) {
            return err(new FileError("permission_denied", "Delete permission is disabled in mcp-server settings", inputPath));
        }
        try {
            const resolved = resolveAllowedPath(inputPath, this.roots, {
                defaultRoot: this.defaultRoot,
                baseDir: this.cwd,
                allowRootSelf,
            });
            return ok(resolved.absPath);
        } catch (error) {
            const code = error instanceof McpPathGuardError && error.code === "INVALID" ? "invalid" : "permission_denied";
            return err(new FileError(code, error instanceof Error ? error.message : String(error), inputPath));
        }
    }

    async absolutePath(path: string, _context: Context): Promise<Result<string, FileError>> {
        return this.guardPath(path, "resolve", true);
    }

    async joinPath(parts: string[], context: Context): Promise<Result<string, FileError>> {
        const joined = await this.inner.joinPath(parts, context);
        if (!joined.ok) return joined;
        return this.guardPath(joined.value, "resolve", true);
    }

    /** POSIX 下用 O_NOFOLLOW | O_NONBLOCK 原子打开常规文件（防 TOCTOU 符号链接及 FIFO 永久阻塞）。 */
    private async openPosixNoFollow(
        absPath: string,
        flags: number,
        mode?: number,
    ): Promise<Result<FileHandle, FileError>> {
        const noFollow = typeof fsConstants.O_NOFOLLOW === "number" ? fsConstants.O_NOFOLLOW : 0;
        const nonBlock = typeof fsConstants.O_NONBLOCK === "number" ? fsConstants.O_NONBLOCK : 0;
        let fh: FileHandle;
        try {
            fh = await fsOpen(absPath, flags | noFollow | nonBlock, mode);
        } catch (error: unknown) {
            const e = error as NodeJS.ErrnoException;
            const code = e?.code;
            if (code === "ELOOP" || code === "EMLINK") {
                return err(new FileError("permission_denied", `Symlinks are not allowed: ${absPath}`, absPath));
            }
            if (code === "ENXIO") {
                return err(new FileError("invalid", `Path is not a regular file: ${absPath}`, absPath));
            }
            if (code === "ENOENT") {
                return err(new FileError("not_found", e.message, absPath));
            }
            if (code === "EISDIR") {
                return err(new FileError("is_directory", e.message, absPath));
            }
            if (code === "ENOTDIR") {
                return err(new FileError("not_directory", e.message, absPath));
            }
            if (code === "EACCES" || code === "EPERM") {
                return err(new FileError("permission_denied", e.message, absPath));
            }
            return err(new FileError("unknown", e?.message ?? String(error), absPath));
        }

        try {
            const st = await fh.stat();
            if (st.isDirectory()) {
                await fh.close().catch(() => {});
                return err(new FileError("is_directory", `Path is a directory: ${absPath}`, absPath));
            }
            if (!st.isFile()) {
                await fh.close().catch(() => {});
                return err(new FileError("invalid", `Path is not a regular file: ${absPath}`, absPath));
            }
            return ok(fh);
        } catch (error: unknown) {
            await fh.close().catch(() => {});
            return err(new FileError("unknown", error instanceof Error ? error.message : String(error), absPath));
        }
    }

    /** 写入前确保父目录存在且不含符号链接（供 POSIX O_NOFOLLOW 写入路径使用）。 */
    private async ensureGuardedParentDir(absFilePath: string): Promise<Result<void, FileError>> {
        const parentDir = dirname(absFilePath);
        const parentChecked = this.guardPath(parentDir, "write", true);
        if (!parentChecked.ok) return parentChecked;
        try {
            await mkdir(parentChecked.value, { recursive: true });
        } catch (error: unknown) {
            const e = error as NodeJS.ErrnoException;
            return err(new FileError(e?.code === "EACCES" || e?.code === "EPERM" ? "permission_denied" : "unknown", e?.message ?? String(error), parentDir));
        }
        // 创建后再复核一次全路径无符号链接
        const rechecked = this.guardPath(absFilePath, "write", false);
        if (!rechecked.ok) return rechecked;
        return ok(undefined);
    }

    /**
     * POSIX 下统一的 O_NOFOLLOW 文件句柄执行器（win32 交由 winFallback 委托底层 NodeExecutionEnv）：
     * 负责路径权限守卫、可选父目录防符号链接创建、打开/校验常规文件、异常收敛与 finally 关闭句柄。
     */
    private async withPosixFileHandle<T>(
        inputPath: string,
        mode: "read" | "write",
        allowRootSelf: boolean,
        openFlags: number,
        winFallback: (absPath: string) => Promise<Result<T, FileError>>,
        fn: (fh: FileHandle, absPath: string) => Promise<T>,
        options?: { ensureParentDir?: boolean; createMode?: number },
    ): Promise<Result<T, FileError>> {
        const checked = this.guardPath(inputPath, mode, allowRootSelf);
        if (!checked.ok) return checked;
        if (process.platform === "win32") {
            return winFallback(checked.value);
        }
        if (options?.ensureParentDir) {
            const parentReady = await this.ensureGuardedParentDir(checked.value);
            if (!parentReady.ok) return parentReady;
        }
        const opened = await this.openPosixNoFollow(checked.value, openFlags, options?.createMode);
        if (!opened.ok) return opened;
        try {
            return ok(await fn(opened.value, checked.value));
        } catch (error: unknown) {
            return err(new FileError("unknown", error instanceof Error ? error.message : String(error), checked.value));
        } finally {
            await opened.value.close().catch(() => {});
        }
    }

    async readTextFile(path: string, context: Context): Promise<Result<string, FileError>> {
        return this.withPosixFileHandle(
            path,
            "read",
            true,
            fsConstants.O_RDONLY,
            (abs) => this.inner.readTextFile(abs, context),
            async (fh) => (await fh.readFile()).toString("utf8"),
        );
    }

    async openTextLineReader(path: string, context: Context): Promise<Result<TextLineReader, FileError>> {
        const checked = this.guardPath(path, "read", true);
        if (!checked.ok) return checked;
        if (process.platform === "win32") {
            return this.inner.openTextLineReader(checked.value, context);
        }
        if (context.abortSignal?.aborted) {
            return err(new FileError("aborted", "aborted", checked.value));
        }
        const opened = await this.openPosixNoFollow(checked.value, fsConstants.O_RDONLY);
        if (!opened.ok) return opened;
        if (context.abortSignal?.aborted) {
            await opened.value.close().catch(() => {});
            return err(new FileError("aborted", "aborted", checked.value));
        }
        return ok(new PosixStreamingTextLineReader(opened.value, checked.value));
    }

    async readTextLines(
        path: string,
        options: { maxLines?: number } | undefined,
        context: Context,
    ): Promise<Result<string[], FileError>> {
        const checked = this.guardPath(path, "read", true);
        if (!checked.ok) return checked;
        if (process.platform === "win32") {
            return this.inner.readTextLines(checked.value, options, context);
        }
        if (options?.maxLines !== undefined && options.maxLines <= 0) {
            return ok([]);
        }
        const opened = await this.openTextLineReader(checked.value, context);
        if (!opened.ok) return opened;
        const lines: string[] = [];
        try {
            while (options?.maxLines === undefined || lines.length < options.maxLines) {
                const line = await opened.value.readLine(context);
                if (!line.ok) return line;
                if (line.value === undefined) break;
                lines.push(line.value.text);
            }
            return ok(lines);
        } finally {
            await opened.value.close(context);
        }
    }

    async readBinaryFile(path: string, context: Context): Promise<Result<Uint8Array, FileError>> {
        return this.withPosixFileHandle(
            path,
            "read",
            true,
            fsConstants.O_RDONLY,
            (abs) => this.inner.readBinaryFile(abs, context),
            async (fh) => {
                const buf = await fh.readFile();
                return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
            },
        );
    }

    /** exec 返回前立即持有官方 reader，后续只交付该句柄，绝不按路径重开。 */
    private async captureTrustedSpill(absPath: string, context: Context): Promise<void> {
        // 单类不变量：同实例重复 exec 时先释放上一份未消费 reader，防 FD 泄漏（agy 验收 P2）。
        await this.closeUnconsumedSpillReader(context);
        let reader: BinaryReader | undefined;
        try {
            const before = await lstat(absPath);
            if (before.isSymbolicLink() || !before.isFile()) return;
            const opened = await this.inner.openBinaryReader(absPath, { noFollow: true }, context);
            if (!opened.ok) return;
            reader = opened.value;
            if (context.abortSignal?.aborted) {
                await reader.close(context);
                return;
            }
            const after = await lstat(absPath);
            if (
                after.isSymbolicLink() ||
                !after.isFile() ||
                after.dev !== before.dev ||
                after.ino !== before.ino
            ) {
                await reader.close(context);
                return;
            }
            this.trustedSpill = {
                path: absPath,
                dev: before.dev,
                ino: before.ino,
                reader,
            };
            reader = undefined;
        } catch {
            // 无法验证身份时不登记，上游回读自然失败并退回保留输出。
            if (reader) await reader.close(context).catch(() => {});
        }
    }

    private matchesTrustedSpill(path: string, trusted: TrustedSpill): boolean {
        let absPath: string;
        try {
            absPath = resolve(this.cwd, path);
        } catch {
            return false;
        }
        return process.platform === "win32"
            ? absPath.toLowerCase() === trusted.path.toLowerCase()
            : absPath === trusted.path;
    }

    async openBinaryReader(
        path: string,
        options: { noFollow?: boolean } | undefined,
        context: Context,
    ): Promise<Result<BinaryReader, FileError>> {
        const trusted = this.trustedSpill;
        if (trusted && this.matchesTrustedSpill(path, trusted)) {
            // 一次性消费：先摘除登记，再校验当前路径未被替换，最后交付已打开的官方 reader。
            this.trustedSpill = undefined;
            try {
                const current = await lstat(trusted.path);
                if (
                    current.isSymbolicLink() ||
                    !current.isFile() ||
                    current.dev !== trusted.dev ||
                    current.ino !== trusted.ino
                ) {
                    await trusted.reader.close(context);
                    return err(new FileError("permission_denied", "Spill file identity changed", trusted.path));
                }
            } catch (error: unknown) {
                await trusted.reader.close(context);
                const code = (error as NodeJS.ErrnoException)?.code === "ENOENT" ? "not_found" : "unknown";
                return err(
                    new FileError(
                        code,
                        error instanceof Error ? error.message : String(error),
                        trusted.path,
                    ),
                );
            }
            if (context.abortSignal?.aborted) {
                await trusted.reader.close(context);
                return err(new FileError("aborted", "aborted", trusted.path));
            }
            return ok(trusted.reader);
        }
        const checked = this.guardPath(path, "read", true);
        if (!checked.ok) return checked;
        // 强制 noFollow 双保险：不跟随末端符号链接
        return this.inner.openBinaryReader(checked.value, { ...options, noFollow: true }, context);
    }

    /** shell 调用 scope 结束时关闭尚未交给上游的 reader；已交付的由上游负责关闭。 */
    async closeUnconsumedSpillReader(context: Context): Promise<void> {
        const trusted = this.trustedSpill;
        if (!trusted) return;
        this.trustedSpill = undefined;
        await trusted.reader.close(context).catch(() => {});
    }

    async writeFile(path: string, content: string | Uint8Array, context: Context): Promise<Result<void, FileError>> {
        return this.withPosixFileHandle(
            path,
            "write",
            false,
            fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_TRUNC,
            (abs) => this.inner.writeFile(abs, content, context),
            async (fh) => {
                await fh.writeFile(content);
            },
            { ensureParentDir: true, createMode: 0o666 },
        );
    }

    async appendFile(path: string, content: string | Uint8Array, context: Context): Promise<Result<void, FileError>> {
        return this.withPosixFileHandle(
            path,
            "write",
            false,
            fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_APPEND,
            (abs) => this.inner.appendFile(abs, content, context),
            async (fh) => {
                await fh.writeFile(content);
            },
            { ensureParentDir: true, createMode: 0o666 },
        );
    }

    async truncateFile(path: string, size: number, context: Context): Promise<Result<void, FileError>> {
        return this.withPosixFileHandle(
            path,
            "write",
            false,
            fsConstants.O_WRONLY,
            (abs) => this.inner.truncateFile(abs, size, context),
            async (fh) => {
                await fh.truncate(size);
            },
        );
    }

    async flushFile(path: string, context: Context): Promise<Result<void, FileError>> {
        return this.withPosixFileHandle(
            path,
            "write",
            false,
            fsConstants.O_RDONLY,
            (abs) => this.inner.flushFile(abs, context),
            async (fh) => {
                await fh.sync();
            },
        );
    }

    async flushDir(path: string, context: Context): Promise<Result<void, FileError>> {
        const checked = this.guardPath(path, "write", true);
        if (!checked.ok) return checked;
        return this.inner.flushDir(checked.value, context);
    }

    async renameFile(sourcePath: string, destinationPath: string, context: Context): Promise<Result<void, FileError>> {
        const src = this.guardPath(sourcePath, "write", false);
        if (!src.ok) return src;
        const dst = this.guardPath(destinationPath, "write", false);
        if (!dst.ok) return dst;
        return this.inner.renameFile(src.value, dst.value, context);
    }

    async fileInfo(path: string, context: Context): Promise<Result<FileInfo, FileError>> {
        const checked = this.guardPath(path, "read", true);
        if (!checked.ok) return checked;
        return this.inner.fileInfo(checked.value, context);
    }

    async listDir(path: string, context: Context): Promise<Result<FileInfo[], FileError>> {
        const checked = this.guardPath(path, "read", true);
        if (!checked.ok) return checked;
        const res = await this.inner.listDir(checked.value, context);
        if (!res.ok) return res;
        const dataRootReal = resolveDataRootReal();
        return ok(res.value.filter((entry) => !isForbiddenSearchEntry(entry.path, this.roots, dataRootReal, entry.kind)));
    }

    async listFiles(
        path: string,
        options: ListFilesOptions | undefined,
        context: Context,
    ): Promise<Result<FileListing, FileError>> {
        const checked = this.guardPath(path, "read", true);
        if (!checked.ok) return checked;
        if (typeof (this.inner as ExecutionEnv).listFiles === "function") {
            const res = await (this.inner as ExecutionEnv).listFiles!(checked.value, options, context);
            if (!res.ok) return res;
            const dataRootReal = resolveDataRootReal();
            return ok({
                ...res.value,
                entries: res.value.entries.filter(
                    // FileListEntry.kind 是同一次遍历的权威类型（非 symlink 跳过 lstat）
                    (entry) => !isForbiddenSearchEntry(join(checked.value, entry.path), this.roots, dataRootReal, entry.kind),
                ),
            });
        }
        return err(new FileError("not_supported", "listFiles is not supported", checked.value));
    }

    async openFileSearch(
        path: string,
        options: FileSearchOptions | undefined,
        context: Context,
    ): Promise<Result<FileSearch, FileError>> {
        const checked = this.guardPath(path, "read", true);
        if (!checked.ok) return checked;
        if (typeof (this.inner as ExecutionEnv).openFileSearch !== "function") {
            return err(new FileError("not_supported", "openFileSearch is not supported", checked.value));
        }
        const opened = await (this.inner as ExecutionEnv).openFileSearch!(checked.value, options, context);
        if (!opened.ok) return opened;
        const innerSearch = opened.value;
        const searchRoot = checked.value;
        const roots = this.roots;
        const dataRootReal = resolveDataRootReal();
        const guardedSearch: FileSearch = {
            query: async (text, queryOptions, queryContext) => {
                const rawLimit = queryOptions?.limit;
                const requestedLimit =
                    rawLimit === undefined
                        ? 20
                        : typeof rawLimit !== "number" || Number.isNaN(rawLimit)
                          // NaN / 非数值：按 0 处理（走空结果透传分支，保留上游校验语义）
                          ? 0
                          : rawLimit === Number.POSITIVE_INFINITY
                            ? 10_000
                            : Number.isFinite(rawLimit)
                              ? Math.floor(rawLimit)
                              : 0;
                if (requestedLimit <= 0) {
                    // limit <= 0（含 NaN / 0 < limit < 1 的 floor 结果 / -Infinity）：
                    // 原样透传以保留上游校验/scanned/complete/aborted 语义，不放大拉取，
                    // 且成功时固定返回空 matches（防止任何受禁条目泄露）（audit P2 合并分支）
                    const res = await innerSearch.query(text, queryOptions, queryContext);
                    if (!res.ok) return res;
                    return ok({ ...res.value, matches: [] });
                }
                // 适度过采样后再过滤，防止受禁条目（DATA_DIR / 越界 symlink）挤占合法结果槽位；
                // 全区间统一以 10_000 安全封顶（避免大 limit / +Infinity 导致零过采样或内存放大）
                const oversampled = Math.max(requestedLimit * 4, requestedLimit + 20);
                const fetchLimit = Math.min(oversampled, 10_000);
                const res = await innerSearch.query(text, { ...queryOptions, limit: fetchLimit }, queryContext);
                if (!res.ok) return res;
                const filtered: typeof res.value.matches = [];
                for (const match of res.value.matches) {
                    if (isForbiddenSearchEntry(
                        join(searchRoot, match.path),
                        roots,
                        dataRootReal,
                        // FileSearchMatch 契约：symlink 不跟随且计为 file——dir=true 必为真实
                        // 目录可跳过 lstat；dir=false 可能是 symlink，走旧路径判定
                        match.dir ? "directory" : undefined,
                    )) {
                        continue;
                    }
                    filtered.push(match);
                    if (filtered.length >= requestedLimit) break;
                }
                return ok({
                    ...res.value,
                    matches: filtered,
                });
            },
            close: (closeContext) => innerSearch.close(closeContext),
        };
        return ok(guardedSearch);
    }

    async openDirReader(path: string, context: Context): Promise<Result<DirReader, FileError>> {
        const checked = this.guardPath(path, "read", true);
        if (!checked.ok) return checked;
        const res = await this.inner.openDirReader(checked.value, context);
        if (!res.ok) return res;
        const innerReader = res.value;
        const roots = this.roots;
        const dataRootReal = resolveDataRootReal();
        const guardedReader: DirReader = {
            next: async (maxEntries, nextContext) => {
                while (true) {
                    const page = await innerReader.next(maxEntries, nextContext);
                    if (!page.ok) return page;
                    const entries = page.value.entries.filter(
                        (entry) => !isForbiddenSearchEntry(entry.path, roots, dataRootReal, entry.kind),
                    );
                    if (entries.length > 0 || page.value.done) {
                        return ok({ entries, done: page.value.done });
                    }
                }
            },
            close: (closeContext) => innerReader.close(closeContext),
        };
        return ok(guardedReader);
    }

    async canonicalPath(path: string, context: Context): Promise<Result<string, FileError>> {
        const checked = this.guardPath(path, "read", true);
        if (!checked.ok) return checked;
        return this.inner.canonicalPath(checked.value, context);
    }

    async exists(path: string, context: Context): Promise<Result<boolean, FileError>> {
        const checked = this.guardPath(path, "read", true);
        if (!checked.ok) return checked;
        return this.inner.exists(checked.value, context);
    }

    async createDir(
        path: string,
        options: { recursive?: boolean } | undefined,
        context: Context,
    ): Promise<Result<void, FileError>> {
        // recursive=true 对已存在的根目录执行 mkdir -p 是无害幂等操作，允许命中根自身
        const checked = this.guardPath(path, "write", options?.recursive === true);
        if (!checked.ok) return checked;
        return this.inner.createDir(checked.value, options, context);
    }

    async remove(
        path: string,
        options: { recursive?: boolean; force?: boolean } | undefined,
        context: Context,
    ): Promise<Result<void, FileError>> {
        const checked = this.guardPath(path, "delete", false);
        if (!checked.ok) return checked;
        return this.inner.remove(checked.value, options, context);
    }

    async createTempDir(prefix: string | undefined, context: Context): Promise<Result<string, FileError>> {
        const res = await this.inner.createTempDir(prefix, context);
        if (res.ok) this.tempDirsToClean.add(res.value);
        return res;
    }

    async createTempFile(
        options: { prefix?: string; suffix?: string } | undefined,
        context: Context,
    ): Promise<Result<string, FileError>> {
        const res = await this.inner.createTempFile(options, context);
        if (res.ok) this.tempFilesToClean.add(res.value);
        return res;
    }

    async watch(
        _targets: readonly WatchTarget[],
        _onChange: (change: FileChange) => void,
        _context: Context,
    ): Promise<Result<FileWatcher, FileError>> {
        return err(new FileError("not_supported", "File watching is not supported in stateless MCP server"));
    }

    async exec(
        command: string | readonly string[],
        options: ShellExecOptions | undefined,
        context: Context,
    ): Promise<Result<ShellExecResult, ExecutionError>> {
        if (!this.permissions.allowShell) {
            return err(new ExecutionError("spawn_error", "Shell execution is disabled in mcp-server settings"));
        }

        const targetCwd = options?.cwd ?? this.cwd;
        let guardedCwd: string;
        try {
            guardedCwd = resolveAllowedPath(targetCwd, this.roots, {
                defaultRoot: this.defaultRoot,
                baseDir: this.cwd,
                allowRootSelf: true,
            }).absPath;
        } catch (error) {
            return err(
                new ExecutionError(
                    "spawn_error",
                    `Shell cwd rejected: ${error instanceof Error ? error.message : String(error)}`,
                ),
            );
        }

        // 拦截交互式终端命令（同核心 shell-gate 策略，避免无头子进程挂死）
        const commandText = typeof command === "string" ? command : command.join(" ");
        const parsed = parseInteractiveShellCommand(commandText);
        if (parsed.forceInteractive || isInteractiveCommand(parsed.command)) {
            return err(new ExecutionError("spawn_error", INTERACTIVE_BLOCKED_REASON));
        }

        // 超时封顶（默认 defaultShellTimeoutSec，上限 MAX_SHELL_TIMEOUT_SEC）
        const rawTimeout = options?.timeout ?? this.defaultShellTimeoutSec;
        const clampedTimeout = Math.min(MAX_SHELL_TIMEOUT_SEC, Math.max(1, rawTimeout));

        // 强制剥离宿主敏感凭据（BEARER_TOKEN / API Key / DATA_DIR 等），只传最小安全白名单
        const sanitizedEnv = buildSanitizedShellEnv(process.env, options?.env);

        const slot = await shellSlotLimiter.acquire(context.abortSignal);
        if (slot !== "acquired") {
            // 排队超时不是命令执行超时：不能用 timeout 码，否则上游会误报 "Command timed out after ..."。
            return err(
                new ExecutionError(
                    slot === "aborted" ? "aborted" : "unknown",
                    slot === "aborted"
                        ? "Command aborted while waiting for shell execution slot"
                        : `Shell queue wait timed out after ${SHELL_WAIT_TIMEOUT_MS}ms waiting for a free shell execution slot (max ${MAX_CONCURRENT_SHELL_EXECS} concurrent commands); the command did not start`,
                ),
            );
        }

        try {
            const execResult = await this.inner.exec(
                command,
                {
                    ...options,
                    cwd: guardedCwd,
                    env: sanitizedEnv,
                    inheritEnv: false,
                    timeout: clampedTimeout,
                },
                context,
            );

            // 追踪溢出临时文件并在请求结束时清理；成功结果在返回前立即持有已打开的官方 reader。
            const spillPath = execResult.ok ? execResult.value.spillPath : execResult.error.spillPath;
            if (spillPath) {
                this.tempFilesToClean.add(spillPath);
                if (execResult.ok) {
                    await this.captureTrustedSpill(resolve(spillPath), context);
                }
            }

            return execResult;
        } finally {
            shellSlotLimiter.release();
        }
    }

    async cleanup(context: Context): Promise<void> {
        // trustedSpill reader 属于实例自身：即使共享 inner（派生视图）也要释放。
        await this.closeUnconsumedSpillReader(context);
        if (!this.ownsInner) return;
        await this.inner.cleanup(context);
        for (const tempFile of this.tempFilesToClean) {
            await unlink(tempFile).catch(() => {});
        }
        this.tempFilesToClean.clear();
        for (const tempDir of this.tempDirsToClean) {
            await rm(tempDir, { recursive: true, force: true }).catch(() => {});
        }
        this.tempDirsToClean.clear();
    }
}
