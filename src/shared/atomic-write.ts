import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import { mkdir as mkdirAsync, rename as renameAsync, unlink as unlinkAsync, writeFile as writeFileAsync } from "node:fs/promises";
import { setTimeout as sleepAsync } from "node:timers/promises";
import { basename, dirname, join } from "node:path";

const WIN_RETRYABLE_CODES = new Set(["EPERM", "EBUSY", "EACCES"]);
const WIN_ASYNC_RETRYABLE_CODES = new Set(["EPERM", "EBUSY", "EACCES", "ENOTEMPTY"]);
const SLEEP_BUF = new Int32Array(new SharedArrayBuffer(4));

export interface WindowsAsyncRetryOptions {
    /** Maximum rename attempts on win32 (default: 10, covering ~2s with exponential backoff). */
    maxAttempts?: number;
    /** Initial delay in ms on win32 (default: 20). */
    baseDelayMs?: number;
    /** Maximum per-step delay in ms on win32 (default: 500). */
    maxDelayMs?: number;
}

/**
 * 异步非阻塞 rename：在 Windows NTFS 下对瞬态 EPERM/EBUSY/EACCES/ENOTEMPTY 做指数退避重试
 * （默认覆盖 ~2s，不阻塞事件循环）；非 win32 零重试开销。
 */
export async function renameWithWindowsRetryAsync(
    src: string,
    dest: string,
    retry: WindowsAsyncRetryOptions = {},
): Promise<void> {
    const maxAttempts = process.platform === "win32" ? Math.max(1, retry.maxAttempts ?? 10) : 1;
    const baseDelayMs = retry.baseDelayMs ?? 20;
    const maxDelayMs = retry.maxDelayMs ?? 500;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
        try {
            await renameAsync(src, dest);
            return;
        } catch (err) {
            const code = (err as NodeJS.ErrnoException | undefined)?.code;
            if (attempt + 1 < maxAttempts && code && WIN_ASYNC_RETRYABLE_CODES.has(code)) {
                const delay = Math.min(maxDelayMs, baseDelayMs * 2 ** attempt);
                await sleepAsync(delay);
                continue;
            }
            throw err;
        }
    }
}

export interface WindowsRetryOptions {
    /** Maximum renameSync attempts on win32 (default: 6). Ignored on non-win32. */
    maxAttempts?: number;
    /** Base delay in ms multiplied by 1-based attempt number on win32 (default: 5). */
    baseDelayMs?: number;
}

export interface WriteFileAtomicSyncOptions {
    /** Ensure parent directory exists before writing (default: true). */
    ensureDir?: boolean;
    /** Mode passed to mkdirSync when creating parent directory (e.g. 0o700). */
    dirMode?: number;
    /** Text encoding when `data` is a string (default: "utf-8"). Ignored for Uint8Array. */
    encoding?: BufferEncoding;
    /** File permission mode passed to writeFileSync (e.g. 0o600). */
    mode?: number;
    /** Custom temp file prefix (e.g. ".key-rotator" -> `.key-rotator.<pid>.<ts>.<rand>.tmp`). */
    tmpPrefix?: string;
    /** Retry transient win32 EPERM/EBUSY/EACCES errors on renameSync (zero overhead off win32). */
    windowsRetry?: WindowsRetryOptions;
}

/**
 * 同步 rename，在 Windows NTFS 下对 EPERM/EBUSY/EACCES 做极短退避重试（默认最多 6 次；非 win32 零开销）。
 */
export function renameWithWindowsRetry(src: string, dest: string, retry: WindowsRetryOptions = {}): void {
    const maxAttempts = process.platform === "win32" ? Math.max(1, retry.maxAttempts ?? 6) : 1;
    const baseDelayMs = retry.baseDelayMs ?? 5;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
        try {
            fs.renameSync(src, dest);
            return;
        } catch (err) {
            const code = (err as NodeJS.ErrnoException | undefined)?.code;
            if (attempt + 1 < maxAttempts && code && WIN_RETRYABLE_CODES.has(code)) {
                Atomics.wait(SLEEP_BUF, 0, 0, baseDelayMs * (attempt + 1));
                continue;
            }
            throw err;
        }
    }
}

/**
 * 同步原子写：同目录唯一临时文件 + rename 覆盖目标。
 * 失败时尽力清理临时文件残渣，并原样重抛原始错误。
 */
export function writeFileAtomicSync(
    filePath: string,
    data: string | Uint8Array,
    options?: WriteFileAtomicSyncOptions,
): void {
    const dir = dirname(filePath);
    if (options?.ensureDir ?? true) {
        fs.mkdirSync(dir, options?.dirMode !== undefined ? { recursive: true, mode: options.dirMode } : { recursive: true });
    }
    const prefix = options?.tmpPrefix ?? `.${basename(filePath)}`;
    const tmpPath = join(dir, `${prefix}.${process.pid}.${Date.now()}.${randomBytes(4).toString("hex")}.tmp`);
    try {
        if (typeof data === "string") {
            const writeOpts: fs.WriteFileOptions = options?.mode !== undefined
                ? { encoding: options.encoding ?? "utf-8", mode: options.mode }
                : (options?.encoding ?? "utf-8");
            fs.writeFileSync(tmpPath, data, writeOpts);
        } else if (options?.mode !== undefined) {
            fs.writeFileSync(tmpPath, data, { mode: options.mode });
        } else {
            fs.writeFileSync(tmpPath, data);
        }
        if (options?.windowsRetry) {
            renameWithWindowsRetry(tmpPath, filePath, options.windowsRetry);
        } else {
            fs.renameSync(tmpPath, filePath);
        }
    } catch (error) {
        try {
            fs.unlinkSync(tmpPath);
        } catch {
            // 临时文件可能尚未创建或已被 rename，清理失败不掩盖原始错误
        }
        throw error;
    }
}

export interface WriteFileAtomicAsyncOptions {
    /** Ensure parent directory exists before writing (default: true). */
    ensureDir?: boolean;
    /** Mode passed to mkdir when creating parent directory (e.g. 0o700). */
    dirMode?: number;
    /** Text encoding when `data` is a string (default: "utf-8"). Ignored for Uint8Array. */
    encoding?: BufferEncoding;
    /** File permission mode passed to writeFile (e.g. 0o600). */
    mode?: number;
    /** Custom temp file prefix (e.g. ".task-log" -> `.task-log.<pid>.<ts>.<rand>.tmp`). */
    tmpPrefix?: string;
    /** Retry transient win32 EPERM/EBUSY/EACCES/ENOTEMPTY errors on rename (zero overhead off win32). */
    windowsRetry?: WindowsAsyncRetryOptions;
}

/**
 * 异步原子写：同目录唯一临时文件 + 异步 rename 覆盖目标（不阻塞事件循环）。
 * 失败时尽力清理临时文件残渣，并原样重抛原始错误。
 */
export async function writeFileAtomicAsync(
    filePath: string,
    data: string | Uint8Array,
    options?: WriteFileAtomicAsyncOptions,
): Promise<void> {
    const dir = dirname(filePath);
    if (options?.ensureDir ?? true) {
        await mkdirAsync(dir, options?.dirMode !== undefined ? { recursive: true, mode: options.dirMode } : { recursive: true });
    }
    const prefix = options?.tmpPrefix ?? `.${basename(filePath)}`;
    const tmpPath = join(dir, `${prefix}.${process.pid}.${Date.now()}.${randomBytes(4).toString("hex")}.tmp`);
    try {
        if (typeof data === "string") {
            const writeOpts: fs.WriteFileOptions = options?.mode !== undefined
                ? { encoding: options.encoding ?? "utf-8", mode: options.mode }
                : (options?.encoding ?? "utf-8");
            await writeFileAsync(tmpPath, data, writeOpts);
        } else if (options?.mode !== undefined) {
            await writeFileAsync(tmpPath, data, { mode: options.mode });
        } else {
            await writeFileAsync(tmpPath, data);
        }
        if (options?.windowsRetry) {
            await renameWithWindowsRetryAsync(tmpPath, filePath, options.windowsRetry);
        } else {
            await renameAsync(tmpPath, filePath);
        }
    } catch (error) {
        try {
            await unlinkAsync(tmpPath);
        } catch {
            // 临时文件可能尚未创建或已被 rename，清理失败不掩盖原始错误
        }
        throw error;
    }
}
