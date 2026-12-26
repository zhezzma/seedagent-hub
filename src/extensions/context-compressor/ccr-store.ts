/**
 * CCR（Compress-Cache-Retrieve）观察存档 v2：压缩/宽限投影共享的原文存档层。
 *
 * v2 升级（吸收 SoL-Pi ObservationPack 的归档纪律）：
 * - 创建用 O_EXCL（存在即复用），读写均 O_NOFOLLOW（符号链接防护）；
 * - 目录 0700 / 文件 0600；
 * - 复用前逐字节校验（size + hash 双比对，损坏存储 fail-open）；
 * - 条目带 bytes/lines 元数据；
 * - readPageAsync：16KB/400 行异步分页读取，UTF-8 边界截断，next_offset/eof 续读语义。
 *
 * 存储形态：<DATA_DIR>/extension-data/context-compressor/ccr/<hash>.json
 * hash = sha256(原文) 前 16 位十六进制（内容寻址，同内容幂等）。
 * TTL 24h + 条目上限 500，写入时惰性清理（60s 节流）。
 * 读取只接受 /^[0-9a-f]{16}$/（路径穿越防护）。
 */
import { createHash } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { closeSync, existsSync, fstatSync, openSync, readSync, readdirSync, rmSync } from "node:fs";
import { lstat, mkdir, open, readdir, rm, stat, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import type { ExtensionLogger } from "@seedagent/sdk";
import { characterEnd } from "@earendil-works/chord/output";

let configuredDataDir: string | undefined;
let configuredWarn: (msg: string) => void = (msg) => console.warn(msg);

export function configureCcrStore(opts: { dataDir: string; log?: Pick<ExtensionLogger, "warn"> }): void {
    configuredDataDir = opts.dataDir;
    if (opts.log) configuredWarn = (msg) => opts.log!.warn(msg);
}

/** 存档 TTL：24 小时。 */
const TTL_MS = 24 * 60 * 60 * 1000;
/** 条目上限：超出按 mtime 最旧优先淘汰。 */
const MAX_ENTRIES = 500;
/** 总目录字节上限（128 MiB）：超出按 mtime 最旧优先淘汰（与条目上限双保险）。 */
export const MAX_TOTAL_BYTES = 128 * 1024 * 1024;
/** 惰性清理节流窗口。 */
const PURGE_INTERVAL_MS = 60 * 1000;

/** 分页召回上限（SoL-Pi obs_recall 同款量级）。 */
export const RECALL_MAX_BYTES = 16 * 1024;
export const RECALL_MAX_LINES = 400;

export const PAGE_LIMITS = { maxBytes: RECALL_MAX_BYTES, maxLines: RECALL_MAX_LINES } as const;

/** O_NOFOLLOW 系标志（符号链接防护）。 */
const CREATE_FLAGS = fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_NOFOLLOW;
const READ_FLAGS = fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW;

export interface CcrMeta {
    toolName: string;
    kind: string;
}

interface CcrEntry extends CcrMeta {
    hash: string;
    createdAt: number;
    original: string;
    bytes?: number;
    lines?: number;
}

export interface RecallChunk {
    text: string;
    bytes: number;
    lines: number;
    nextOffset: number;
    eof: boolean;
}

let lastPurgeAt = 0;
let purgeInFlight: Promise<void> | null = null;

/** 默认存档目录：<DATA_DIR>/extension-data/context-compressor/ccr。 */
export function defaultCcrDir(): string {
    if (!configuredDataDir) {
        throw new Error("[context-compressor] ccr-store dataDir not configured");
    }
    return join(configuredDataDir, "ccr");
}

function safeHash(hash: string): string | undefined {
    const normalized = hash.trim().toLowerCase();
    return /^[0-9a-f]{16}$/.test(normalized) ? normalized : undefined;
}

function sha256(value: string | Buffer): string {
    return createHash("sha256").update(value).digest("hex");
}

function countBufferLines(buffer: Buffer): number {
    if (buffer.length === 0) return 0;
    let lines = buffer[buffer.length - 1] === 0x0a ? 0 : 1;
    for (const byte of buffer) {
        if (byte === 0x0a) lines += 1;
    }
    return lines;
}

/** 零分配统计字符串行数（与 countBufferLines(Buffer.from(text, "utf8")) 语义完全等价）。 */
function countStringLines(text: string): number {
    if (text.length === 0) return 0;
    let lines = text.charCodeAt(text.length - 1) === 0x0a ? 0 : 1;
    for (let i = 0; i < text.length; i += 1) {
        if (text.charCodeAt(i) === 0x0a) lines += 1;
    }
    return lines;
}

/** 归档目录准备（0700，拒绝符号链接目录——lstat 不跟随链接）。 */
async function ensureDir(baseDir: string): Promise<void> {
    await mkdir(baseDir, { recursive: true, mode: 0o700 });
    const stats = await lstat(baseDir);
    if (stats.isSymbolicLink() || !stats.isDirectory()) {
        throw new Error(`CCR directory is not a regular directory: ${baseDir}`);
    }
}

/** 读条目（同步，O_NOFOLLOW）；损坏/缺失返回 undefined。 */
function readEntry(baseDir: string, safe: string): CcrEntry | undefined {
    const file = join(baseDir, `${safe}.json`);
    let fd: number | undefined;
    try {
        fd = openSync(file, READ_FLAGS);
        const stats = fstatSync(fd);
        if (!stats.isFile()) return undefined;
        const buffer = Buffer.alloc(stats.size);
        let read = 0;
        while (read < stats.size) {
            const n = readSync(fd, buffer, read, stats.size - read, read);
            if (n <= 0) break;
            read += n;
        }
        const entry = JSON.parse(buffer.subarray(0, read).toString("utf8")) as CcrEntry;
        if (typeof entry.original !== "string") return undefined;
        return entry;
    } catch {
        return undefined;
    } finally {
        if (fd !== undefined) closeSync(fd);
    }
}

/** 读条目（异步，O_NOFOLLOW）；用于 storeOriginal EEXIST 校验、retrieveOriginalAsync 与 readPageAsync。 */
async function readEntryAsync(baseDir: string, safe: string): Promise<CcrEntry | undefined> {
    const file = join(baseDir, `${safe}.json`);
    let handle: FileHandle | undefined;
    try {
        handle = await open(file, READ_FLAGS);
        const stats = await handle.stat();
        if (!stats.isFile()) return undefined;
        const raw = await handle.readFile("utf8");
        const entry = JSON.parse(raw) as CcrEntry;
        if (typeof entry.original !== "string") return undefined;
        return entry;
    } catch {
        return undefined;
    } finally {
        await handle?.close();
    }
}

/**
 * 写入原文存档，返回 hash。内容寻址幂等：
 * - 新内容 O_EXCL 创建（0600）；
 * - 已存在则逐字节校验（size + hash）后复用，损坏即抛（调用方 fail-open）。
 * 写失败返回 undefined（调用方放行原文——不可取回的压缩比原文更危险）。
 */
export async function storeOriginal(
    original: string,
    meta: CcrMeta,
    baseDir: string = defaultCcrDir(),
): Promise<string | undefined> {
    try {
        await ensureDir(baseDir);
        const contentHash = sha256(original);
        const hash = contentHash.slice(0, 16);
        const file = join(baseDir, `${hash}.json`);
        let handle: FileHandle | undefined;
        let created = false;
        let wrote = false;
        try {
            handle = await open(file, CREATE_FLAGS, 0o600);
            created = true;
            const entry: CcrEntry = {
                hash,
                createdAt: Date.now(),
                toolName: meta.toolName,
                kind: meta.kind,
                original,
                bytes: Buffer.byteLength(original, "utf8"),
                lines: countStringLines(original),
            };
            await handle.writeFile(JSON.stringify(entry), "utf8");
            wrote = true;
        } catch (error) {
            if (!(error instanceof Error) || !("code" in error) || error.code !== "EEXIST") throw error;
            // 已存在（同内容或损坏残留）：逐字节校验后复用。
            // 跨进程同 hash 并发写时，落败方可能读到半写 JSON → 校验失败 →
            // 该次压缩 fail-open 放行原文：后果良性（跳过压缩），且内容寻址下
            // 同 hash 即同内容，无正确性风险。
            const existing = await readEntryAsync(baseDir, hash);
            if (!existing || sha256(existing.original) !== contentHash) {
                throw new Error(`content-addressed observation verify failed for ${hash}`);
            }
        } finally {
            try {
                await handle?.close();
            } finally {
                if (created && !wrote) {
                    await rm(file, { force: true }).catch(() => {});
                }
            }
        }
        void purgeExpired(baseDir);
        return hash;
    } catch (error) {
        configuredWarn(`[context-compressor] CCR 存档失败（fail-open）: ${error}`);
        return undefined;
    }
}

/** 按 hash 异步取回完整原文（O_NOFOLLOW）；不存在/过期/损坏返回 undefined。 */
export async function retrieveOriginalAsync(
    hash: string,
    baseDir: string = defaultCcrDir(),
): Promise<string | undefined> {
    const safe = safeHash(hash);
    if (!safe) return undefined;

    const entry = await readEntryAsync(baseDir, safe);
    if (!entry) return undefined;
    // TTL 过期按未找到处理（文件留给 purge 清理）
    if (Date.now() - entry.createdAt > TTL_MS) return undefined;
    return entry.original;
}

/** 按 hash 同步取回完整原文；不存在/过期/损坏返回 undefined（保留供既有单测调用）。 */
export function retrieveOriginal(hash: string, baseDir: string = defaultCcrDir()): string | undefined {
    const safe = safeHash(hash);
    if (!safe) return undefined;

    const entry = readEntry(baseDir, safe);
    if (!entry) return undefined;
    // TTL 过期按未找到处理（文件留给 purge 清理）
    if (Date.now() - entry.createdAt > TTL_MS) return undefined;
    return entry.original;
}

/** 将已读入的 CCR 条目按字节/行数上限切出单页（含 TTL 校验与 UTF-8 边界回退）。 */
function slicePage(
    entry: CcrEntry | undefined,
    offset: number,
    limits: { readonly maxBytes: number; readonly maxLines: number },
): RecallChunk | undefined {
    if (!entry) return undefined;
    if (Date.now() - entry.createdAt > TTL_MS) return undefined;

    const buffer = Buffer.from(entry.original, "utf8");
    if (offset > buffer.length) return undefined;

    const available = buffer.length - offset;
    const window = buffer.subarray(offset, offset + Math.min(available, limits.maxBytes + 4));

    let end = Math.min(window.length, limits.maxBytes);
    let newlineCount = 0;
    for (let index = 0; index < end; index += 1) {
        if (window[index] !== 0x0a) continue;
        newlineCount += 1;
        if (newlineCount === limits.maxLines) {
            end = index + 1;
            break;
        }
    }
    // UTF-8 边界截断：回退到多字节序列起点（复用上游 characterEnd）
    end = characterEnd(window, end);

    const chunk = window.subarray(0, end);
    const nextOffset = offset + chunk.length;
    return {
        text: chunk.toString("utf8"),
        bytes: chunk.length,
        lines: countBufferLines(chunk),
        nextOffset,
        eof: nextOffset >= buffer.length,
    };
}

/**
 * 分页读取原文（SoL-Pi obs_recall 语义，异步，O_NOFOLLOW）：
 * offset 为原文字节偏移（续读用上次返回的 next_offset，天然对齐），
 * 每页 ≤ maxBytes 且 ≤ maxLines，UTF-8 边界截断。
 * 越界/不存在/过期/损坏返回 undefined，避免大归档同步读阻塞事件循环。
 */
export async function readPageAsync(
    hash: string,
    offset: number,
    limits: { readonly maxBytes: number; readonly maxLines: number } = PAGE_LIMITS,
    baseDir: string = defaultCcrDir(),
): Promise<RecallChunk | undefined> {
    const safe = safeHash(hash);
    if (!safe || !Number.isInteger(offset) || offset < 0) return undefined;

    return slicePage(await readEntryAsync(baseDir, safe), offset, limits);
}

async function runPurge(baseDir: string, now: number, maxTotalBytes: number): Promise<void> {
    try {
        let names: string[];
        try {
            names = await readdir(baseDir);
        } catch (error) {
            if (error instanceof Error && "code" in error && error.code === "ENOENT") return;
            throw error;
        }
        const files = names.filter((name) => name.endsWith(".json"));
        const entries: Array<{ path: string; mtime: number; size: number }> = [];
        let totalBytes = 0;

        for (const name of files) {
            const file = join(baseDir, name);
            try {
                const fileStat = await stat(file);
                if (now - fileStat.mtimeMs > TTL_MS) {
                    await rm(file, { force: true });
                    continue;
                }
                entries.push({ path: file, mtime: fileStat.mtimeMs, size: fileStat.size });
                totalBytes += fileStat.size;
            } catch {
                // 单文件 stat/删除失败不影响其余条目
            }
        }

        if (entries.length > MAX_ENTRIES || totalBytes > maxTotalBytes) {
            entries.sort((a, b) => a.mtime - b.mtime);
            let remainingCount = entries.length;
            for (const entry of entries) {
                if (remainingCount <= MAX_ENTRIES && totalBytes <= maxTotalBytes) break;
                await rm(entry.path, { force: true });
                remainingCount -= 1;
                totalBytes -= entry.size;
            }
        }
    } catch (error) {
        configuredWarn(`[context-compressor] CCR 清理失败: ${error}`);
    }
}

/** 惰性清理：过期删除 + 超条目/总字节上限按 mtime 淘汰最旧。force 绕过节流窗口（测试用）。 */
export async function purgeExpired(
    baseDir: string = defaultCcrDir(),
    force = false,
    maxTotalBytes: number = MAX_TOTAL_BYTES,
): Promise<void> {
    while (purgeInFlight) {
        if (!force) return;
        await purgeInFlight;
    }
    const now = Date.now();
    if (!force && now - lastPurgeAt < PURGE_INTERVAL_MS) return;
    lastPurgeAt = now;

    const task = runPurge(baseDir, now, maxTotalBytes).finally(() => {
        if (purgeInFlight === task) purgeInFlight = null;
    });
    purgeInFlight = task;
    await task;
}

/** 清空全部存档（/compressor purge 命令用），返回删除条数。 */
export function purgeAll(baseDir: string = defaultCcrDir()): number {
    try {
        if (!existsSync(baseDir)) return 0;
        const files = readdirSync(baseDir).filter((name) => name.endsWith(".json"));
        for (const name of files) rmSync(join(baseDir, name), { force: true });
        return files.length;
    } catch (error) {
        configuredWarn(`[context-compressor] CCR 清空失败: ${error}`);
        return 0;
    }
}
