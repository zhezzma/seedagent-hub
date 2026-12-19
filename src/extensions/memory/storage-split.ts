/**
 * storage-split.ts — 人机分离的本地存储后端（实现 TdaiCore 的 IStorageBackend 接口）。
 *
 * 路由规则：
 * - 白盒 Markdown 键（persona.md、scene_blocks/*）→ <agentDir>/memory/
 *   客户端 agent 配置树直接可见可手改，随 agent 迁移/删除同步；白盒目录绝不生成 .meta.json 伴生文件。
 * - 机器流水与元数据键（conversations/*、records/*、.metadata/*、.backup/* 等）
 *   → <DATA_DIR>/extension-data/memory/agents/<agentId>/
 *   对配置树隐形，避免暴露数据库/WAL/锁文件。
 *
 * 写入纪律：
 * - putObject 走同目录 tmp + rename 原子替换，防止进程异常留下半截 Markdown；
 * - appendObject 走 POSIX fs.appendFile（O_APPEND 原子追加，JSONL 并发安全）；
 * - 全部 key 强制过穿越检查（拒 NUL、绝对路径、.. 段与根外逃逸）。
 */
import { randomBytes } from "node:crypto";
import { access, appendFile, mkdir, readdir, readFile, rename, rm, stat, unlink, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
import type {
    TdaiListEntry,
    TdaiListObjectsOptions,
    TdaiListResult,
    TdaiLogger,
    TdaiPutObjectOptions,
    TdaiStorageBackend,
    TdaiStorageObject,
} from "./tdai-types.js";

export interface SplitLocalStorageOptions {
    /** 白盒 Markdown 根目录：<agentDir>/memory */
    readonly whiteboxDir: string;
    /** 机器运行态根目录：<DATA_DIR>/extension-data/memory/agents/<agentId> */
    readonly machineDir: string;
    readonly logger?: TdaiLogger;
}

const MAX_SCAN_ENTRIES = 10_000;
const ATOMIC_TMP_FILE_RE = /\.tmp-\d+-[0-9a-f]{8}$/;

/** 归一化存储键：统一斜杠、去首尾冗余点前缀；拒绝 NUL、绝对路径与 .. 穿越。 */
export function normalizeStorageKey(key: string): string {
    if (!key || typeof key !== "string") {
        throw new Error(`Invalid storage key: ${JSON.stringify(key)}`);
    }
    if (key.includes("\0")) {
        throw new Error("Storage key must not contain NUL character");
    }
    if (key.startsWith("/") || key.startsWith("\\") || /^[a-zA-Z]:/.test(key)) {
        throw new Error(`Storage key must be relative, got absolute: ${key}`);
    }
    const normalized = key.replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+/g, "/");
    if (!normalized || normalized.split("/").includes("..")) {
        throw new Error(`Path traversal rejected in storage key: ${key}`);
    }
    return normalized;
}

/** 判定键是否属于白盒目录（<agentDir>/memory/）。 */
export function isWhiteboxKey(normalizedKey: string): boolean {
    const clean = normalizedKey.replace(/\/+$/, "");
    return clean === "persona.md" || clean === "scene_blocks" || normalizedKey.startsWith("scene_blocks/");
}

function resolveInside(rootDir: string, normalizedKey: string): string {
    const absRoot = resolve(rootDir);
    const trimmed = normalizedKey.replace(/\/+$/, "");
    const absTarget = trimmed ? resolve(absRoot, trimmed.split("/").join(sep)) : absRoot;
    const rootWithSep = absRoot.endsWith(sep) ? absRoot : absRoot + sep;
    if (absTarget !== absRoot && !absTarget.startsWith(rootWithSep)) {
        throw new Error(`Path traversal rejected: key "${normalizedKey}" escapes rootDir`);
    }
    return absTarget;
}

async function atomicWriteFile(filePath: string, data: Buffer): Promise<void> {
    await mkdir(dirname(filePath), { recursive: true });
    const tmpPath = `${filePath}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`;
    try {
        await writeFile(tmpPath, data);
        await rename(tmpPath, filePath);
    } catch (error) {
        await unlink(tmpPath).catch(() => {});
        throw error;
    }
}

async function pathExists(filePath: string): Promise<boolean> {
    try {
        await access(filePath);
        return true;
    } catch {
        return false;
    }
}

async function listUnderRoot(
    rootDir: string,
    prefix: string,
    recursive: boolean,
): Promise<TdaiListEntry[]> {
    const absRoot = resolve(rootDir);
    if (!(await pathExists(absRoot))) return [];

    const cleanPrefix = prefix ? normalizeStorageKey(prefix) : "";
    const targetPath = cleanPrefix ? resolveInside(absRoot, cleanPrefix) : absRoot;

    // 区分目录前缀与非目录文件前缀（如 "scene_blocks/a"）：
    // 前缀目标不存在时无法判别文件还是目录，回退父目录扫描（递归被前缀过滤剪枝，实际只扫父目录一层）
    let scanDir = targetPath;
    let keyPrefixFilter = "";
    const targetStat = await stat(targetPath).catch(() => null);
    if (!targetStat || !targetStat.isDirectory()) {
        if (!cleanPrefix || cleanPrefix.endsWith("/")) {
            return [];
        }
        scanDir = dirname(targetPath);
        if (!(await pathExists(scanDir))) return [];
        keyPrefixFilter = cleanPrefix;
    }

    const entries: TdaiListEntry[] = [];
    const walk = async (dir: string): Promise<void> => {
        if (entries.length >= MAX_SCAN_ENTRIES) return;
        let dirEntries;
        try {
            dirEntries = await readdir(dir, { withFileTypes: true });
        } catch {
            return;
        }
        for (const entry of dirEntries) {
            if (entries.length >= MAX_SCAN_ENTRIES) break;
            if (ATOMIC_TMP_FILE_RE.test(entry.name) || entry.name.endsWith(".meta.json")) continue;

            const absPath = join(dir, entry.name);
            const relKey = relative(absRoot, absPath).split(sep).join("/");
            if (entry.isDirectory()) {
                const dirKey = `${relKey}/`;
                if (recursive) {
                    if (!keyPrefixFilter || dirKey.startsWith(keyPrefixFilter) || keyPrefixFilter.startsWith(dirKey)) {
                        await walk(absPath);
                    }
                } else if (!keyPrefixFilter || dirKey.startsWith(keyPrefixFilter)) {
                    const st = await stat(absPath).catch(() => null);
                    entries.push({
                        key: dirKey,
                        size: 0,
                        lastModified: st?.mtime ?? new Date(0),
                        isDirectory: true,
                    });
                }
            } else if (entry.isFile()) {
                if (!keyPrefixFilter || relKey.startsWith(keyPrefixFilter)) {
                    const st = await stat(absPath).catch(() => null);
                    entries.push({
                        key: relKey,
                        size: st?.size ?? 0,
                        lastModified: st?.mtime ?? new Date(0),
                        isDirectory: false,
                    });
                }
            }
        }
    };

    await walk(scanDir);
    return entries;
}

function paginateEntries(allEntries: TdaiListEntry[], opts?: TdaiListObjectsOptions): TdaiListResult {
    const sorted = [...allEntries].sort((a, b) => a.key.localeCompare(b.key));
    const maxKeys = opts?.maxKeys ?? 1000;
    let startIdx = 0;
    if (opts?.marker) {
        const idx = sorted.findIndex((e) => e.key === opts.marker);
        if (idx >= 0) {
            startIdx = idx + 1;
        }
    }
    const page = sorted.slice(startIdx, startIdx + maxKeys);
    const hasMore = startIdx + maxKeys < sorted.length;
    return {
        entries: page,
        nextMarker: hasMore ? page[page.length - 1]?.key : undefined,
        total: sorted.length,
    };
}

export class SplitLocalStorageBackend implements TdaiStorageBackend {
    readonly type = "local" as const;
    readonly whiteboxDir: string;
    readonly machineDir: string;
    private readonly logger?: TdaiLogger;

    constructor(opts: SplitLocalStorageOptions) {
        this.whiteboxDir = resolve(opts.whiteboxDir);
        this.machineDir = resolve(opts.machineDir);
        this.logger = opts.logger;
    }

    /** 将存储键解析到对应的物理根路径（白盒或机器目录）。 */
    resolveKeyPath(key: string): { rootDir: string; filePath: string; normalized: string; whitebox: boolean } {
        const normalized = normalizeStorageKey(key);
        const whitebox = isWhiteboxKey(normalized);
        const rootDir = whitebox ? this.whiteboxDir : this.machineDir;
        const filePath = resolveInside(rootDir, normalized);
        return { rootDir, filePath, normalized, whitebox };
    }

    async putObject(key: string, content: string | Buffer, opts?: TdaiPutObjectOptions): Promise<void> {
        const { filePath, normalized, whitebox } = this.resolveKeyPath(key);
        const buf = typeof content === "string" ? Buffer.from(content, "utf-8") : content;
        await atomicWriteFile(filePath, buf);
        // 白盒目录（<agentDir>/memory/）保持纯 Markdown 洁净，不写 .meta.json 伴生文件污染配置树
        if (!whitebox && (opts?.contentType || (opts?.metadata && Object.keys(opts.metadata).length > 0))) {
            const metaPath = `${filePath}.meta.json`;
            const metaBuf = Buffer.from(
                JSON.stringify({ contentType: opts.contentType, metadata: opts.metadata }),
                "utf-8",
            );
            await atomicWriteFile(metaPath, metaBuf).catch(() => {});
        }
        this.logger?.debug?.(`[memory][storage] putObject: ${normalized} (${buf.length} bytes)`);
    }

    async appendObject(key: string, content: string | Buffer): Promise<void> {
        const { filePath, normalized } = this.resolveKeyPath(key);
        await mkdir(dirname(filePath), { recursive: true });
        const buf = typeof content === "string" ? Buffer.from(content, "utf-8") : content;
        await appendFile(filePath, buf);
        this.logger?.debug?.(`[memory][storage] appendObject: ${normalized} (${buf.length} bytes)`);
    }

    async getObject(key: string): Promise<TdaiStorageObject | null> {
        const { filePath, normalized, whitebox } = this.resolveKeyPath(key);
        try {
            const [content, st] = await Promise.all([readFile(filePath), stat(filePath)]);
            let contentType: string | undefined;
            let metadata: Record<string, string> | undefined;
            if (!whitebox) {
                const metaPath = `${filePath}.meta.json`;
                try {
                    const parsed = JSON.parse(await readFile(metaPath, "utf-8")) as {
                        contentType?: string;
                        metadata?: Record<string, string>;
                    };
                    contentType = parsed.contentType;
                    metadata = parsed.metadata;
                } catch {
                    // 忽略缺失或损坏的 sidecar
                }
            }
            return {
                key: normalized,
                content,
                contentType,
                metadata,
                size: st.size,
                lastModified: st.mtime,
            };
        } catch (error) {
            const code = (error as NodeJS.ErrnoException)?.code;
            if (code === "ENOENT" || code === "EISDIR") return null;
            throw error;
        }
    }

    async exists(key: string): Promise<boolean> {
        const { filePath } = this.resolveKeyPath(key);
        return pathExists(filePath);
    }

    async listObjects(prefix: string, opts?: TdaiListObjectsOptions): Promise<TdaiListResult> {
        const trimmed = prefix.trim();
        const recursive = opts?.recursive === true;
        if (!trimmed) {
            const [wb, mc] = await Promise.all([
                listUnderRoot(this.whiteboxDir, "", recursive),
                listUnderRoot(this.machineDir, "", recursive),
            ]);
            const byKey = new Map<string, TdaiListEntry>();
            for (const item of mc) {
                byKey.set(item.key, item);
            }
            // 白盒侧仅暴露可路由键：用户随手放进 <agentDir>/memory/ 的无关文件
            // 不纳入列举，否则 listObjects 可见而 getObject 路由去 machineDir 读不到
            for (const item of wb) {
                if (isWhiteboxKey(item.key)) {
                    byKey.set(item.key, item);
                }
            }
            return paginateEntries([...byKey.values()], opts);
        }

        const normalized = normalizeStorageKey(trimmed);
        const rootDir = isWhiteboxKey(normalized) ? this.whiteboxDir : this.machineDir;
        const entries = await listUnderRoot(rootDir, normalized, recursive);
        return paginateEntries(entries, opts);
    }

    async deleteObject(key: string): Promise<void> {
        const { filePath, whitebox } = this.resolveKeyPath(key);
        await unlink(filePath).catch((err: NodeJS.ErrnoException) => {
            if (err?.code !== "ENOENT") throw err;
        });
        if (!whitebox) {
            await unlink(`${filePath}.meta.json`).catch(() => {});
        }
    }

    async deleteByPrefix(prefix: string): Promise<number> {
        const trimmed = prefix.trim();
        if (!trimmed) return 0;
        const normalized = normalizeStorageKey(trimmed);
        const rootDir = isWhiteboxKey(normalized) ? this.whiteboxDir : this.machineDir;
        const target = resolveInside(rootDir, normalized);
        const targetStat = await stat(target).catch(() => null);
        const listed = await listUnderRoot(rootDir, normalized, true);
        if (targetStat?.isDirectory()) {
            await rm(target, { recursive: true, force: true });
            return listed.length;
        }
        for (const entry of listed) {
            await this.deleteObject(entry.key);
        }
        return listed.length;
    }
}
