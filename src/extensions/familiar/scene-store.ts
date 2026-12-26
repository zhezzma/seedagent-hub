/**
 * scene-store.ts — 陪伴精灵场景记忆（scene_blocks/*.md）唯一存储所有者。
 *
 * 管理资产（均位于 <DATA_DIR>/extension-data/familiar/memory/）：
 * - scene_blocks/*.md       ：白盒场景文档（自动与手工共存）
 * - scene_index.json        ：轻量检索/导航索引（自动与盘面对账、损坏自愈、含 hasMeta）
 * - scene_archive/          ：软删除/合并/拆分/退役归档（保留原文与 manifest.json）
 * - scene-tombstones.json   ：已删除/退役身份墓碑（防旧批次重放复活）
 * - .scene_backup/          ：批量自动整理前增量快照与原子回滚
 */
import { createHash, randomBytes } from "node:crypto";
import {
    copyFileSync,
    existsSync,
    lstatSync,
    mkdirSync,
    readdirSync,
    readFileSync,
    rmSync,
    statSync,
    unlinkSync,
    type Stats,
} from "node:fs";
import { basename, join, resolve, sep } from "node:path";
import type { ExtensionContext } from "@seedagent/sdk";
import { writeFileAtomicSync } from "../../shared/atomic-write.js";
import { getFamiliarContext } from "./ctx.js";
import { isCurrentMemorySession, isUnsafeMemoryText, listFamiliarMemoryRecords } from "./memory-records.js";
import {
    decodeSceneBytes,
    formatSceneBlock,
    hasForbiddenSceneDelimiter,
    isValidSceneSourceId,
    makeSceneExcerpt,
    mergeSourceIds,
    normalizeSceneFilename,
    normalizeSceneKeywords,
    normalizeSourceIds,
    parseSceneBlock,
    sanitizeMetaScalar,
} from "./scene-format.js";
import {
    FAMILIAR_SCENE_ARCHIVE_KEEP,
    FAMILIAR_SCENE_AUTO_MAX_BYTES,
    FAMILIAR_SCENE_AUTO_MAX_CHARS,
    FAMILIAR_SCENE_BACKUP_KEEP,
    FAMILIAR_SCENE_MANUAL_MAX_BYTES,
    FAMILIAR_SCENE_MAX_AUTO,
    FAMILIAR_SCENE_MAX_TOTAL,
    FAMILIAR_SCENE_TOMBSTONE_KEEP,
    type FamiliarArchivedSceneSummary,
    type FamiliarMemorySceneSummary,
    type FamiliarSceneDocumentDetail,
    type FamiliarSceneOrigin,
} from "./types.js";

const INDEX_SCHEMA_VERSION = 2;
const WINDOWS_RESERVED_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;

export class FamiliarSceneConflict extends Error {
    constructor(message = "Scene changed; reload the current revision before saving") {
        super(message);
        this.name = "FamiliarSceneConflict";
    }
}

export class FamiliarSceneValidationError extends Error {
    constructor(message: string) {
        super(message);
        this.name = "FamiliarSceneValidationError";
    }
}

export interface FamiliarSceneIndexEntry {
    filename: string;
    title: string;
    topic: string;
    keywords: string[];
    summary: string;
    excerpt: string;
    origin: FamiliarSceneOrigin;
    hasMeta: boolean;
    heat: number;
    version: number;
    created: string;
    updated: string;
    sizeBytes: number;
    mtimeMs: number;
    sourceCounts: { records: number; episodes: number; activities: number };
    sensitive: boolean;
}

interface StoredSceneIndexFile {
    schemaVersion: 2;
    entries: FamiliarSceneIndexEntry[];
}

export interface SceneTombstone {
    filename: string;
    topic: string;
    deletedAt: number;
    reason: string;
}

interface ArchiveManifestEntry {
    archiveName: string;
    originalFilename: string;
    title: string;
    topic: string;
    origin: FamiliarSceneOrigin;
    archivedAt: string;
    reason: string;
    sizeBytes: number;
}

export type AutoScenePlanOp =
    | {
        op: "create";
        filename?: string;
        title: string;
        topic: string;
        keywords: string[];
        summary: string;
        content: string;
        sourceRecords?: string[];
        sourceEpisodes?: string[];
        sourceActivities?: string[];
    }
    | {
        op: "update";
        filename: string;
        expectedVersion: number;
        title: string;
        topic: string;
        keywords: string[];
        summary: string;
        content: string;
        sourceRecords?: string[];
        sourceEpisodes?: string[];
        sourceActivities?: string[];
    }
    | {
        op: "merge";
        sources: Array<{ filename: string; expectedVersion: number }>;
        targetFilename: string;
        title: string;
        topic: string;
        keywords: string[];
        summary: string;
        content: string;
        sourceRecords?: string[];
        sourceEpisodes?: string[];
        sourceActivities?: string[];
    }
    | {
        op: "retire";
        filename: string;
        expectedVersion: number;
        reason: string;
    }
    | {
        op: "split";
        sourceFilename: string;
        expectedVersion: number;
        parts: [
            {
                filename?: string;
                title: string;
                topic: string;
                keywords: string[];
                summary: string;
                content: string;
                sourceRecords?: string[];
                sourceEpisodes?: string[];
                sourceActivities?: string[];
            },
            {
                filename?: string;
                title: string;
                topic: string;
                keywords: string[];
                summary: string;
                content: string;
                sourceRecords?: string[];
                sourceEpisodes?: string[];
                sourceActivities?: string[];
            },
        ];
    };

export interface AutoSceneBatchResult {
    applied: { create: number; update: number; merge: number; retire: number; split: number };
    rejected: number;
    autoCount: number;
    manualCount: number;
    backupDir?: string;
}

// ─── 路径与安全守卫 ──────────────────────────────────────────────────────────

export function familiarSceneBlocksDir(ctx: ExtensionContext = getFamiliarContext()): string {
    return join(ctx.paths.dataDir, "memory", "scene_blocks");
}

export function familiarSceneIndexPath(ctx: ExtensionContext = getFamiliarContext()): string {
    return join(ctx.paths.dataDir, "memory", "scene_index.json");
}

export function familiarSceneArchiveDir(ctx: ExtensionContext = getFamiliarContext()): string {
    return join(ctx.paths.dataDir, "memory", "scene_archive");
}

export function familiarSceneTombstonesPath(ctx: ExtensionContext = getFamiliarContext()): string {
    return join(ctx.paths.dataDir, "memory", "scene-tombstones.json");
}

export function familiarSceneBackupRoot(ctx: ExtensionContext = getFamiliarContext()): string {
    return join(ctx.paths.dataDir, "memory", ".scene_backup");
}

function ordinaryFile(path: string): boolean {
    try {
        const st = lstatSync(path);
        return st.isFile() && st.nlink === 1;
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return true;
        return false;
    }
}

function existingOrdinaryFile(path: string): boolean {
    try {
        const st = lstatSync(path);
        return st.isFile() && st.nlink === 1;
    } catch {
        return false;
    }
}

function resolveInsideMarkdownDir(baseDir: string, filename: string): string | null {
    const raw = filename.trim();
    if (!raw || raw.includes("\0") || /[\x00-\x1f\x7f]/.test(raw)) return null;
    const normalized = raw.endsWith(".md") ? raw : `${raw}.md`;
    const forward = normalized.replace(/\\/g, "/").replace(/^\.\//, "");
    if (
        !forward
        || forward.startsWith(".")
        || /[\\/:*?"<>|]/.test(forward)
        || forward.includes("..")
        || WINDOWS_RESERVED_RE.test(forward)
    ) {
        return null;
    }
    const absBase = resolve(baseDir);
    const target = resolve(absBase, forward);
    const prefix = absBase.endsWith(sep) ? absBase : absBase + sep;
    if (!target.startsWith(prefix) || !ordinaryFile(target)) return null;
    return target;
}

export function resolveSafeScenePath(
    filename: string,
    ctx: ExtensionContext = getFamiliarContext(),
): string | null {
    return resolveInsideMarkdownDir(familiarSceneBlocksDir(ctx), filename);
}

function requireSafeScenePath(filename: string, ctx: ExtensionContext): string {
    const safe = resolveSafeScenePath(filename, ctx);
    if (!safe) {
        throw new FamiliarSceneValidationError(`Invalid scene filename: ${filename}`);
    }
    return safe;
}

export function resolveSafeArchivePath(
    archiveName: string,
    ctx: ExtensionContext = getFamiliarContext(),
): string | null {
    return resolveInsideMarkdownDir(familiarSceneArchiveDir(ctx), archiveName);
}

// ─── 目录级串行写锁 ──────────────────────────────────────────────────────────

const sceneLocks = new Map<string, Promise<unknown>>();

function withSceneLock<T>(ctx: ExtensionContext, fn: () => Promise<T> | T): Promise<T> {
    const key = resolve(familiarSceneBlocksDir(ctx));
    const prev = sceneLocks.get(key) ?? Promise.resolve();
    const next = prev.catch(() => undefined).then(() => fn());
    const tail = next.catch(() => undefined);
    sceneLocks.set(key, tail);
    void tail.finally(() => {
        if (sceneLocks.get(key) === tail) {
            sceneLocks.delete(key);
        }
    });
    return next;
}

// ─── 文件读写与索引对账 ──────────────────────────────────────────────────────

function sha256Hex(raw: string): string {
    return createHash("sha256").update(raw, "utf8").digest("hex");
}

function readSceneFileRaw(absPath: string, maxBytes = FAMILIAR_SCENE_MANUAL_MAX_BYTES * 2): string {
    const st = lstatSync(absPath);
    if (!st.isFile() || st.nlink !== 1 || st.size > maxBytes) {
        throw new FamiliarSceneValidationError("Invalid or oversized scene file");
    }
    const bytes = readFileSync(absPath);
    if (bytes.length > maxBytes) {
        throw new FamiliarSceneValidationError("Scene file exceeds size limit");
    }
    return decodeSceneBytes(bytes);
}

function buildIndexEntryFromDisk(absPath: string, filename: string, st: Stats): FamiliarSceneIndexEntry | null {
    try {
        if (!st.isFile() || st.nlink !== 1 || st.size > FAMILIAR_SCENE_MANUAL_MAX_BYTES * 2) return null;
        const raw = decodeSceneBytes(readFileSync(absPath));
        const fallbackIso = st.mtime.toISOString();
        const parsed = parseSceneBlock(raw, filename, fallbackIso);
        const sensitive = isUnsafeMemoryText(`${filename}\n${raw}`);
        return {
            filename,
            title: parsed.meta.title,
            topic: parsed.meta.topic,
            keywords: parsed.meta.keywords,
            summary: parsed.meta.summary,
            excerpt: parsed.meta.summary || makeSceneExcerpt(parsed.body, 140),
            origin: parsed.meta.origin,
            hasMeta: parsed.meta.hasMeta,
            heat: parsed.meta.heat,
            version: parsed.meta.version,
            created: parsed.meta.created || fallbackIso,
            updated: parsed.meta.updated || fallbackIso,
            sizeBytes: st.size,
            mtimeMs: st.mtimeMs,
            sourceCounts: {
                records: parsed.meta.sourceRecords.length,
                episodes: parsed.meta.sourceEpisodes.length,
                activities: parsed.meta.sourceActivities.length,
            },
            sensitive,
        };
    } catch {
        return null;
    }
}

function readCachedIndex(ctx: ExtensionContext): Map<string, FamiliarSceneIndexEntry> {
    const p = familiarSceneIndexPath(ctx);
    const map = new Map<string, FamiliarSceneIndexEntry>();
    if (!existingOrdinaryFile(p)) return map;
    try {
        const parsed = JSON.parse(readFileSync(p, "utf8")) as Partial<StoredSceneIndexFile>;
        if (parsed?.schemaVersion !== INDEX_SCHEMA_VERSION || !Array.isArray(parsed.entries)) return map;
        for (const item of parsed.entries) {
            if (
                item
                && typeof item.filename === "string"
                && typeof item.title === "string"
                && typeof item.topic === "string"
                && Array.isArray(item.keywords)
                && typeof item.summary === "string"
                && typeof item.excerpt === "string"
                && (item.origin === "auto" || item.origin === "manual")
                && typeof item.hasMeta === "boolean"
                && typeof item.heat === "number"
                && typeof item.version === "number"
                && typeof item.sizeBytes === "number"
                && typeof item.mtimeMs === "number"
                && item.sourceCounts
                && typeof item.sensitive === "boolean"
            ) {
                map.set(item.filename, item);
            }
        }
    } catch {
        // fail-open: corrupt index will be rebuilt from disk
    }
    return map;
}

function writeIndexFile(ctx: ExtensionContext, entries: FamiliarSceneIndexEntry[]): void {
    const payload: StoredSceneIndexFile = {
        schemaVersion: INDEX_SCHEMA_VERSION,
        entries,
    };
    writeFileAtomicSync(
        familiarSceneIndexPath(ctx),
        JSON.stringify(payload, null, 2) + "\n",
        { windowsRetry: {} },
    );
}

/**
 * 读取并对账场景索引（以 scene_blocks/*.md 盘面为准）：
 * - 每文件单次 lstatSync，不重复 stat；
 * - 移除已被手工删除或变更为不可读的僵尸条目；
 * - 增量重解析新增或 mtime/size 变动的文件；
 * - 索引缺失或损坏时自动全量重建（fail-open）。
 */
export function syncAndReadSceneIndex(ctx: ExtensionContext = getFamiliarContext()): FamiliarSceneIndexEntry[] {
    const dir = familiarSceneBlocksDir(ctx);
    const cached = readCachedIndex(ctx);
    const indexExists = existsSync(familiarSceneIndexPath(ctx));

    if (!existsSync(dir)) {
        if (cached.size > 0) {
            try { writeIndexFile(ctx, []); } catch { /* ignore */ }
        }
        return [];
    }

    let diskFiles: string[];
    try {
        diskFiles = readdirSync(dir, { withFileTypes: true })
            .filter((e) => e.isFile() && e.name.endsWith(".md") && !e.name.startsWith("."))
            .map((e) => e.name);
    } catch {
        return [];
    }

    const entries: FamiliarSceneIndexEntry[] = [];
    let dirty = !indexExists || diskFiles.length !== cached.size;

    for (const filename of diskFiles) {
        const safe = resolveSafeScenePath(filename, ctx);
        if (!safe) {
            if (cached.has(filename)) dirty = true;
            continue;
        }
        try {
            const st = lstatSync(safe);
            if (!st.isFile() || st.nlink !== 1) {
                if (cached.has(filename)) dirty = true;
                continue;
            }
            const prev = cached.get(filename);
            if (prev && prev.sizeBytes === st.size && prev.mtimeMs === st.mtimeMs) {
                entries.push(prev);
            } else {
                const rebuilt = buildIndexEntryFromDisk(safe, filename, st);
                dirty = true;
                if (rebuilt) {
                    entries.push(rebuilt);
                }
            }
        } catch {
            dirty = true;
        }
    }

    entries.sort((a, b) => (b.updated || "").localeCompare(a.updated || "") || a.filename.localeCompare(b.filename));

    if (dirty && (entries.length > 0 || indexExists)) {
        try {
            writeIndexFile(ctx, entries);
        } catch {
            // fail-open on read path
        }
    }

    return entries;
}

/** 轻量正文读取（不算 sha256、不重复 stat），专供检索与 Prompt 注入热路径。 */
export function readSceneBodySync(
    filename: string,
    ctx: ExtensionContext = getFamiliarContext(),
): { body: string; sensitive: boolean } | undefined {
    const safe = resolveSafeScenePath(filename, ctx);
    if (!safe || !existsSync(safe)) return undefined;
    try {
        const raw = readSceneFileRaw(safe);
        const sensitive = isUnsafeMemoryText(`${basename(safe)}\n${raw}`);
        if (sensitive) return { body: "", sensitive: true };
        const parsed = parseSceneBlock(raw, basename(safe));
        return { body: parsed.body, sensitive: false };
    } catch {
        return undefined;
    }
}

export function toSceneSummary(entry: FamiliarSceneIndexEntry): FamiliarMemorySceneSummary {
    return {
        filename: entry.filename,
        title: entry.title,
        excerpt: entry.excerpt,
        updatedAt: entry.updated || undefined,
        createdAt: entry.created || undefined,
        sizeBytes: entry.sizeBytes,
        topic: entry.topic,
        keywords: entry.keywords,
        summary: entry.summary,
        origin: entry.origin,
        heat: entry.heat,
        version: entry.version,
        sourceCounts: entry.sourceCounts,
        ...(entry.sensitive ? { sensitive: true } : {}),
    };
}

export function listFamiliarScenes(
    ctx: ExtensionContext = getFamiliarContext(),
    modelSafe = false,
): FamiliarMemorySceneSummary[] {
    const entries = syncAndReadSceneIndex(ctx);
    return entries
        .filter((e) => !modelSafe || !e.sensitive)
        .map(toSceneSummary);
}

export function readSceneDetailSync(
    filename: string,
    ctx: ExtensionContext = getFamiliarContext(),
): { ok: true; detail: FamiliarSceneDocumentDetail } | { ok: false; error: string } {
    const safe = resolveSafeScenePath(filename, ctx);
    if (!safe) {
        return { ok: false, error: `Invalid scene filename: ${filename}` };
    }
    const normalizedName = basename(safe);
    if (!existsSync(safe)) {
        return {
            ok: true,
            detail: {
                filename: normalizedName,
                exists: false,
                content: "",
                body: "",
                revision: "",
                meta: {
                    title: normalizedName.replace(/\.md$/i, ""),
                    topic: "",
                    keywords: [],
                    summary: "",
                    origin: "manual",
                    heat: 0,
                    version: 0,
                    created: "",
                    updated: "",
                    sourceRecords: [],
                    sourceEpisodes: [],
                    sourceActivities: [],
                    hasMeta: false,
                },
                sensitive: false,
            },
        };
    }

    try {
        const st = statSync(safe);
        const raw = readSceneFileRaw(safe);
        const parsed = parseSceneBlock(raw, normalizedName, st.mtime.toISOString());
        const sensitive = isUnsafeMemoryText(`${normalizedName}\n${raw}`);
        return {
            ok: true,
            detail: {
                filename: normalizedName,
                exists: true,
                content: raw,
                body: parsed.body,
                revision: sha256Hex(raw),
                meta: parsed.meta,
                sensitive,
            },
        };
    } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
}

// ─── Tombstones ──────────────────────────────────────────────────────────────

export function readSceneTombstones(ctx: ExtensionContext = getFamiliarContext()): SceneTombstone[] {
    const p = familiarSceneTombstonesPath(ctx);
    if (!existingOrdinaryFile(p)) return [];
    try {
        const parsed = JSON.parse(readFileSync(p, "utf8")) as unknown;
        if (!Array.isArray(parsed)) return [];
        return parsed.filter(
            (x): x is SceneTombstone =>
                Boolean(x && typeof x === "object" && typeof x.filename === "string" && Number.isFinite(x.deletedAt)),
        );
    } catch {
        return [];
    }
}

function appendSceneTombstonesSync(ctx: ExtensionContext, additions: readonly SceneTombstone[]): void {
    if (additions.length === 0) return;
    const list = readSceneTombstones(ctx);
    list.push(...additions);
    const trimmed = list.slice(-FAMILIAR_SCENE_TOMBSTONE_KEEP);
    writeFileAtomicSync(
        familiarSceneTombstonesPath(ctx),
        JSON.stringify(trimmed, null, 2) + "\n",
        { windowsRetry: {} },
    );
}

// ─── Archive（归档与恢复）───────────────────────────────────────────────────

function archiveManifestPath(ctx: ExtensionContext): string {
    return join(familiarSceneArchiveDir(ctx), "manifest.json");
}

function readArchiveManifest(ctx: ExtensionContext): ArchiveManifestEntry[] {
    const p = archiveManifestPath(ctx);
    if (!existingOrdinaryFile(p)) return [];
    try {
        const parsed = JSON.parse(readFileSync(p, "utf8")) as unknown;
        if (!Array.isArray(parsed)) return [];
        return parsed.filter(
            (x): x is ArchiveManifestEntry =>
                Boolean(x && typeof x === "object" && typeof x.archiveName === "string" && typeof x.originalFilename === "string"),
        );
    } catch {
        return [];
    }
}

function writeArchiveManifest(ctx: ExtensionContext, list: ArchiveManifestEntry[]): void {
    writeFileAtomicSync(
        archiveManifestPath(ctx),
        JSON.stringify(list, null, 2) + "\n",
        { windowsRetry: {} },
    );
}

function formatCompactStampUtc(now: Date): string {
    const pad = (n: number) => String(n).padStart(2, "0");
    return `${now.getUTCFullYear()}${pad(now.getUTCMonth() + 1)}${pad(now.getUTCDate())}_${pad(now.getUTCHours())}${pad(now.getUTCMinutes())}${pad(now.getUTCSeconds())}`;
}

/**
 * 仅写出归档副本文件，不立即修改 manifest.json（便于批量事务失败时零残渣回滚）。
 */
function writeArchiveCopyOnlySync(
    ctx: ExtensionContext,
    filename: string,
    reason: string,
    now = new Date(),
): ArchiveManifestEntry {
    const safe = requireSafeScenePath(filename, ctx);
    if (!existsSync(safe)) {
        throw new FamiliarSceneValidationError(`Scene not found: ${filename}`);
    }
    const st = lstatSync(safe);
    if (!st.isFile() || st.nlink !== 1 || st.size > FAMILIAR_SCENE_MANUAL_MAX_BYTES * 2) {
        throw new FamiliarSceneValidationError(`Invalid or oversized scene file: ${filename}`);
    }
    const rawBytes = readFileSync(safe);
    const rawText = decodeSceneBytes(rawBytes);
    const parsed = parseSceneBlock(rawText, basename(safe), st.mtime.toISOString());

    const archiveDir = familiarSceneArchiveDir(ctx);
    mkdirSync(archiveDir, { recursive: true });
    const stamp = formatCompactStampUtc(now);
    const tag = randomBytes(3).toString("hex");
    const archiveName = `${stamp}_${tag}_${basename(safe)}`;
    const dest = resolveSafeArchivePath(archiveName, ctx);
    if (!dest) {
        throw new FamiliarSceneValidationError(`Invalid archive filename: ${archiveName}`);
    }

    writeFileAtomicSync(dest, rawBytes, { windowsRetry: {} });

    return {
        archiveName,
        originalFilename: basename(safe),
        title: parsed.meta.title,
        topic: parsed.meta.topic,
        origin: parsed.meta.origin,
        archivedAt: now.toISOString(),
        reason: sanitizeMetaScalar(reason, 120) || "deleted",
        sizeBytes: rawBytes.length,
    };
}

function commitArchiveManifestSync(ctx: ExtensionContext, additions: readonly ArchiveManifestEntry[]): void {
    if (additions.length === 0) return;
    const addedNames = new Set(additions.map((a) => a.archiveName));
    const manifest = readArchiveManifest(ctx).filter((e) => !addedNames.has(e.archiveName));
    manifest.push(...additions);
    manifest.sort((a, b) => b.archivedAt.localeCompare(a.archivedAt) || b.archiveName.localeCompare(a.archiveName));

    const kept = manifest.slice(0, FAMILIAR_SCENE_ARCHIVE_KEEP);
    const removed = manifest.slice(FAMILIAR_SCENE_ARCHIVE_KEEP);
    for (const old of removed) {
        const oldPath = resolveSafeArchivePath(old.archiveName, ctx);
        if (oldPath && existsSync(oldPath)) {
            try { unlinkSync(oldPath); } catch { /* best effort */ }
        }
    }
    writeArchiveManifest(ctx, kept);
}

export function listArchivedScenes(ctx: ExtensionContext = getFamiliarContext()): FamiliarArchivedSceneSummary[] {
    const dir = familiarSceneArchiveDir(ctx);
    if (!existsSync(dir)) return [];
    const manifest = readArchiveManifest(ctx);
    const valid: FamiliarArchivedSceneSummary[] = [];
    for (const entry of manifest) {
        const p = resolveSafeArchivePath(entry.archiveName, ctx);
        if (!p || !existingOrdinaryFile(p)) continue;
        valid.push(entry);
    }
    return valid;
}

// ─── Backup & Rollback（.scene_backup）───────────────────────────────────────

function backupSceneFilesSync(ctx: ExtensionContext, filenames: readonly string[], batchTag: string): string | undefined {
    const unique = [...new Set(filenames)];
    const existing = unique
        .map((name) => ({ name, path: resolveSafeScenePath(name, ctx) }))
        .filter((item): item is { name: string; path: string } => Boolean(item.path && existingOrdinaryFile(item.path)));
    if (existing.length === 0) return undefined;

    const root = familiarSceneBackupRoot(ctx);
    const stamp = formatCompactStampUtc(new Date());
    const destDir = join(root, `${stamp}_${batchTag}`);
    mkdirSync(destDir, { recursive: true });
    for (const item of existing) {
        copyFileSync(item.path, join(destDir, item.name));
    }

    try {
        const dirs = readdirSync(root, { withFileTypes: true })
            .filter((e) => e.isDirectory())
            .map((e) => e.name)
            .sort();
        const excess = dirs.slice(0, Math.max(0, dirs.length - FAMILIAR_SCENE_BACKUP_KEEP));
        for (const old of excess) {
            try { rmSync(join(root, old), { recursive: true, force: true }); } catch { /* best effort */ }
        }
    } catch {
        // best effort
    }

    return destDir;
}

function rollbackSceneBatchSync(
    ctx: ExtensionContext,
    backupDir: string | undefined,
    createdFilenames: readonly string[],
    createdArchiveNames: readonly string[],
): void {
    for (const created of createdFilenames) {
        const p = resolveSafeScenePath(created, ctx);
        if (p && existsSync(p)) {
            try { unlinkSync(p); } catch { /* best effort */ }
        }
    }
    for (const archiveName of createdArchiveNames) {
        const p = resolveSafeArchivePath(archiveName, ctx);
        if (p && existsSync(p)) {
            try { unlinkSync(p); } catch { /* best effort */ }
        }
    }
    if (!backupDir || !existsSync(backupDir)) return;
    try {
        mkdirSync(familiarSceneBlocksDir(ctx), { recursive: true });
        for (const ent of readdirSync(backupDir, { withFileTypes: true })) {
            if (!ent.isFile() || !ent.name.endsWith(".md")) continue;
            const dest = resolveSafeScenePath(ent.name, ctx);
            if (!dest) continue;
            try {
                const bytes = readFileSync(join(backupDir, ent.name));
                writeFileAtomicSync(dest, bytes, { windowsRetry: {} });
            } catch {
                // best effort
            }
        }
    } catch {
        // best effort
    }
}

// ─── 唯一文件名分配（大小写不敏感，防 Windows NTFS 碰撞）────────────────────

function collectDiskFilenamesLower(ctx: ExtensionContext): Set<string> {
    const dir = familiarSceneBlocksDir(ctx);
    const out = new Set<string>();
    if (!existsSync(dir)) return out;
    try {
        for (const ent of readdirSync(dir, { withFileTypes: true })) {
            if (ent.isFile()) out.add(ent.name.toLowerCase());
        }
    } catch {
        // ignore
    }
    return out;
}

function resolveUniqueFilenameSync(
    ctx: ExtensionContext,
    desired: string,
    reservedLower?: ReadonlySet<string>,
    diskLower?: ReadonlySet<string>,
): string {
    const normalized = normalizeSceneFilename(desired);
    const onDisk = diskLower ?? collectDiskFilenamesLower(ctx);
    const taken = (name: string) => {
        const lower = name.toLowerCase();
        if (reservedLower?.has(lower) || onDisk.has(lower)) return true;
        const p = resolveSafeScenePath(name, ctx);
        return Boolean(p && existsSync(p));
    };
    if (!taken(normalized)) return normalized;
    const stem = normalized.slice(0, -3);
    for (let i = 2; i < 500; i += 1) {
        const candidate = `${stem}-${i}.md`;
        if (!taken(candidate)) return candidate;
    }
    throw new FamiliarSceneValidationError(`Could not allocate unique scene filename: ${desired}`);
}

function validateSceneFields(
    fields: {
        title: string;
        topic: string;
        keywords: string[];
        summary: string;
        body: string;
        sourceRecords?: readonly string[];
        sourceEpisodes?: readonly string[];
        sourceActivities?: readonly string[];
    },
    opts: { maxChars: number; maxBytes: number; rejectUnsafe: boolean; filename?: string },
): void {
    const title = sanitizeMetaScalar(fields.title, 80);
    const topic = sanitizeMetaScalar(fields.topic, 80);
    const summary = sanitizeMetaScalar(fields.summary, 200);
    const body = fields.body.trim();
    if (!title) throw new FamiliarSceneValidationError("Scene title is required");
    if (!body) throw new FamiliarSceneValidationError("Scene content is required");
    if (body.length > opts.maxChars) {
        throw new FamiliarSceneValidationError(`Scene content exceeds ${opts.maxChars} character limit`);
    }
    if (Buffer.byteLength(body, "utf8") > opts.maxBytes) {
        throw new FamiliarSceneValidationError(`Scene content exceeds ${opts.maxBytes} byte limit`);
    }

    const allSourceIds = [
        ...(fields.sourceRecords ?? []),
        ...(fields.sourceEpisodes ?? []),
        ...(fields.sourceActivities ?? []),
    ];
    for (const id of allSourceIds) {
        if (!isValidSceneSourceId(id)) {
            throw new FamiliarSceneValidationError("Scene source ID contains invalid characters");
        }
    }

    const allText = [
        opts.filename ?? "",
        title,
        topic,
        fields.keywords.join(", "),
        summary,
        body,
        ...allSourceIds,
    ].join("\n");
    if (allText.includes("\0") || hasForbiddenSceneDelimiter(allText)) {
        throw new FamiliarSceneValidationError("Scene content contains forbidden control character or delimiter");
    }
    if (opts.rejectUnsafe && isUnsafeMemoryText(allText)) {
        throw new FamiliarSceneValidationError("Secrets and internal instructions must not be stored in scene memory");
    }
}

// ─── 手工 CRUD（UI / REST）───────────────────────────────────────────────────

export interface CreateManualSceneInput {
    filename?: string;
    title: string;
    topic?: string;
    keywords?: string | string[];
    summary?: string;
    body: string;
}

export async function createManualScene(
    input: CreateManualSceneInput,
    ctx: ExtensionContext = getFamiliarContext(),
): Promise<FamiliarSceneDocumentDetail> {
    return withSceneLock(ctx, () => {
        const existing = syncAndReadSceneIndex(ctx);
        if (existing.length >= FAMILIAR_SCENE_MAX_TOTAL) {
            throw new FamiliarSceneValidationError(`Scene limit reached (${FAMILIAR_SCENE_MAX_TOTAL}); delete unused scenes first`);
        }
        const title = sanitizeMetaScalar(input.title, 80);
        const topic = sanitizeMetaScalar(input.topic ?? "", 80);
        const keywords = normalizeSceneKeywords(input.keywords);
        const summary = sanitizeMetaScalar(input.summary ?? "", 200) || makeSceneExcerpt(input.body, 100);
        validateSceneFields(
            { title, topic, keywords, summary, body: input.body },
            { maxChars: 16_000, maxBytes: FAMILIAR_SCENE_MANUAL_MAX_BYTES, rejectUnsafe: false },
        );

        const diskLower = collectDiskFilenamesLower(ctx);
        let targetFilename: string;
        if (input.filename?.trim()) {
            const candidate = normalizeSceneFilename(input.filename);
            const safe = requireSafeScenePath(candidate, ctx);
            if (diskLower.has(candidate.toLowerCase()) || existsSync(safe)) {
                throw new FamiliarSceneConflict(`Scene already exists: ${candidate}`);
            }
            targetFilename = candidate;
        } else {
            targetFilename = resolveUniqueFilenameSync(ctx, title, undefined, diskLower);
        }

        const safePath = requireSafeScenePath(targetFilename, ctx);
        const nowIso = new Date().toISOString();
        let raw: string;
        try {
            raw = formatSceneBlock(
                {
                    title,
                    topic,
                    keywords,
                    summary,
                    origin: "manual",
                    heat: 1,
                    version: 1,
                    created: nowIso,
                    updated: nowIso,
                    sourceRecords: [],
                    sourceEpisodes: [],
                    sourceActivities: [],
                },
                input.body,
            );
        } catch (err) {
            throw new FamiliarSceneValidationError(err instanceof Error ? err.message : String(err));
        }
        if (Buffer.byteLength(raw, "utf8") > FAMILIAR_SCENE_MANUAL_MAX_BYTES) {
            throw new FamiliarSceneValidationError(`Scene file exceeds ${FAMILIAR_SCENE_MANUAL_MAX_BYTES} byte limit`);
        }

        mkdirSync(familiarSceneBlocksDir(ctx), { recursive: true });
        writeFileAtomicSync(safePath, raw, { windowsRetry: {} });
        syncAndReadSceneIndex(ctx);

        const detail = readSceneDetailSync(targetFilename, ctx);
        if (!detail.ok) throw new FamiliarSceneValidationError(detail.error);
        return detail.detail;
    });
}

export interface UpdateManualSceneInput {
    revision: string;
    title?: string;
    topic?: string;
    keywords?: string | string[];
    summary?: string;
    body: string;
}

export async function updateManualScene(
    filename: string,
    input: UpdateManualSceneInput,
    ctx: ExtensionContext = getFamiliarContext(),
): Promise<FamiliarSceneDocumentDetail> {
    return withSceneLock(ctx, () => {
        const current = readSceneDetailSync(filename, ctx);
        if (!current.ok) throw new FamiliarSceneValidationError(current.error);
        if (!current.detail.exists) throw new FamiliarSceneValidationError(`Scene not found: ${filename}`);
        if (!input.revision || input.revision !== current.detail.revision) {
            throw new FamiliarSceneConflict();
        }

        const prev = current.detail.meta;
        const title = sanitizeMetaScalar(input.title ?? prev.title, 80);
        const topic = sanitizeMetaScalar(input.topic ?? prev.topic, 80);
        const keywords = input.keywords !== undefined ? normalizeSceneKeywords(input.keywords) : prev.keywords;
        const summary = sanitizeMetaScalar(input.summary ?? prev.summary, 200) || makeSceneExcerpt(input.body, 100);

        validateSceneFields(
            { title, topic, keywords, summary, body: input.body },
            { maxChars: 16_000, maxBytes: FAMILIAR_SCENE_MANUAL_MAX_BYTES, rejectUnsafe: false, filename: current.detail.filename },
        );

        const nowIso = new Date().toISOString();
        let raw: string;
        try {
            raw = formatSceneBlock(
                {
                    title,
                    topic,
                    keywords,
                    summary,
                    origin: "manual",
                    heat: Math.max(1, prev.heat),
                    version: Math.max(1, prev.version + 1),
                    created: prev.created || nowIso,
                    updated: nowIso,
                    sourceRecords: prev.sourceRecords,
                    sourceEpisodes: prev.sourceEpisodes,
                    sourceActivities: prev.sourceActivities,
                },
                input.body,
            );
        } catch (err) {
            throw new FamiliarSceneValidationError(err instanceof Error ? err.message : String(err));
        }
        if (Buffer.byteLength(raw, "utf8") > FAMILIAR_SCENE_MANUAL_MAX_BYTES) {
            throw new FamiliarSceneValidationError(`Scene file exceeds ${FAMILIAR_SCENE_MANUAL_MAX_BYTES} byte limit`);
        }

        const safePath = requireSafeScenePath(current.detail.filename, ctx);
        writeFileAtomicSync(safePath, raw, { windowsRetry: {} });
        syncAndReadSceneIndex(ctx);

        const next = readSceneDetailSync(current.detail.filename, ctx);
        if (!next.ok) throw new FamiliarSceneValidationError(next.error);
        return next.detail;
    });
}

export async function setSceneOrigin(
    filename: string,
    origin: FamiliarSceneOrigin,
    revision: string,
    ctx: ExtensionContext = getFamiliarContext(),
): Promise<FamiliarSceneDocumentDetail> {
    return withSceneLock(ctx, () => {
        const current = readSceneDetailSync(filename, ctx);
        if (!current.ok) throw new FamiliarSceneValidationError(current.error);
        if (!current.detail.exists) throw new FamiliarSceneValidationError(`Scene not found: ${filename}`);
        if (!revision || revision !== current.detail.revision) {
            throw new FamiliarSceneConflict();
        }
        const prev = current.detail.meta;
        if (prev.origin === origin && prev.hasMeta) {
            return current.detail;
        }
        const nowIso = new Date().toISOString();
        let raw: string;
        try {
            raw = formatSceneBlock(
                {
                    title: prev.title,
                    topic: prev.topic,
                    keywords: prev.keywords,
                    summary: prev.summary || makeSceneExcerpt(current.detail.body, 100),
                    origin,
                    heat: Math.max(1, prev.heat),
                    version: Math.max(1, prev.version + 1),
                    created: prev.created || nowIso,
                    updated: nowIso,
                    sourceRecords: prev.sourceRecords,
                    sourceEpisodes: prev.sourceEpisodes,
                    sourceActivities: prev.sourceActivities,
                },
                current.detail.body,
            );
        } catch (err) {
            throw new FamiliarSceneValidationError(err instanceof Error ? err.message : String(err));
        }
        const safePath = requireSafeScenePath(current.detail.filename, ctx);
        writeFileAtomicSync(safePath, raw, { windowsRetry: {} });
        syncAndReadSceneIndex(ctx);

        const next = readSceneDetailSync(current.detail.filename, ctx);
        if (!next.ok) throw new FamiliarSceneValidationError(next.error);
        return next.detail;
    });
}

export async function deleteSceneToArchive(
    filename: string,
    opts: {
        reason?: string;
        expectedVersion?: number;
        expectedRevision?: string;
        sessionId?: string;
        confirmDeleteManual?: boolean;
    } = {},
    ctx: ExtensionContext = getFamiliarContext(),
): Promise<{ deleted: true; archive: FamiliarArchivedSceneSummary }> {
    return withSceneLock(ctx, () => {
        if (opts.sessionId !== undefined) {
            if (!isCurrentMemorySession(opts.sessionId, ctx)) {
                throw new FamiliarSceneValidationError("Familiar memory is disabled or the session is no longer active");
            }
            if (opts.expectedVersion === undefined) {
                throw new FamiliarSceneValidationError("Deleting a scene requires the version from list_scenes or read_scene");
            }
        }

        const current = readSceneDetailSync(filename, ctx);
        if (!current.ok) throw new FamiliarSceneValidationError(current.error);
        if (!current.detail.exists) throw new FamiliarSceneValidationError(`Scene not found: ${filename}`);

        if (opts.expectedRevision !== undefined && opts.expectedRevision !== current.detail.revision) {
            throw new FamiliarSceneConflict();
        }
        if (opts.expectedVersion !== undefined && opts.expectedVersion !== current.detail.meta.version) {
            throw new FamiliarSceneConflict("Scene version changed; read the scene again before deleting");
        }
        if (opts.sessionId !== undefined && current.detail.meta.origin === "manual" && !opts.confirmDeleteManual) {
            throw new FamiliarSceneValidationError("Deleting a hand-maintained scene requires confirm_delete_manual=true");
        }

        const safeReason = sanitizeMetaScalar(opts.reason || "user_deleted", 120) || "user_deleted";
        if (opts.sessionId !== undefined && (hasForbiddenSceneDelimiter(safeReason) || isUnsafeMemoryText(safeReason))) {
            throw new FamiliarSceneValidationError("Invalid delete reason");
        }

        const archive = writeArchiveCopyOnlySync(ctx, current.detail.filename, safeReason);
        const safePath = requireSafeScenePath(current.detail.filename, ctx);
        try {
            unlinkSync(safePath);
        } catch (err) {
            const copyPath = resolveSafeArchivePath(archive.archiveName, ctx);
            if (copyPath && existsSync(copyPath)) {
                try { unlinkSync(copyPath); } catch { /* best effort */ }
            }
            throw err;
        }

        commitArchiveManifestSync(ctx, [archive]);
        appendSceneTombstonesSync(ctx, [{
            filename: current.detail.filename,
            topic: current.detail.meta.topic,
            deletedAt: Date.now(),
            reason: safeReason,
        }]);

        syncAndReadSceneIndex(ctx);
        return { deleted: true, archive };
    });
}

export async function restoreArchivedScene(
    archiveName: string,
    ctx: ExtensionContext = getFamiliarContext(),
): Promise<FamiliarSceneDocumentDetail> {
    return withSceneLock(ctx, () => {
        const archivePath = resolveSafeArchivePath(archiveName, ctx);
        if (!archivePath || !existingOrdinaryFile(archivePath)) {
            throw new FamiliarSceneValidationError(`Archived scene not found: ${archiveName}`);
        }
        const st = lstatSync(archivePath);
        if (!st.isFile() || st.nlink !== 1 || st.size > FAMILIAR_SCENE_MANUAL_MAX_BYTES * 2) {
            throw new FamiliarSceneValidationError(`Archived scene exceeds size limit: ${archiveName}`);
        }
        const existing = syncAndReadSceneIndex(ctx);
        if (existing.length >= FAMILIAR_SCENE_MAX_TOTAL) {
            throw new FamiliarSceneValidationError(`Scene limit reached (${FAMILIAR_SCENE_MAX_TOTAL}); cannot restore`);
        }

        const manifest = readArchiveManifest(ctx);
        const entry = manifest.find((m) => m.archiveName === basename(archivePath));
        const originalName = entry?.originalFilename
            || basename(archivePath).replace(/^\d{8}_\d{6}_[0-9a-f]{6}_/, "");
        const targetFilename = resolveUniqueFilenameSync(ctx, originalName);
        const targetPath = requireSafeScenePath(targetFilename, ctx);

        const rawBytes = readFileSync(archivePath);
        if (rawBytes.length > FAMILIAR_SCENE_MANUAL_MAX_BYTES * 2) {
            throw new FamiliarSceneValidationError(`Archived scene exceeds size limit: ${archiveName}`);
        }
        decodeSceneBytes(rawBytes);

        mkdirSync(familiarSceneBlocksDir(ctx), { recursive: true });
        writeFileAtomicSync(targetPath, rawBytes, { windowsRetry: {} });
        try { unlinkSync(archivePath); } catch { /* best effort */ }
        writeArchiveManifest(ctx, manifest.filter((m) => m.archiveName !== basename(archivePath)));

        syncAndReadSceneIndex(ctx);
        const detail = readSceneDetailSync(targetFilename, ctx);
        if (!detail.ok) throw new FamiliarSceneValidationError(detail.error);
        return detail.detail;
    });
}

// ─── 工具显式写入（familiar_memory write_scene）─────────────────────────────

export interface WriteSceneToolInput {
    sessionId: string;
    scene?: string;
    version?: number;
    title: string;
    topic: string;
    keywords: string | string[];
    summary: string;
    content: string;
    confirmOverwriteManual?: boolean;
}

export async function writeSceneFromTool(
    input: WriteSceneToolInput,
    ctx: ExtensionContext = getFamiliarContext(),
): Promise<FamiliarSceneDocumentDetail> {
    return withSceneLock(ctx, () => {
        if (!isCurrentMemorySession(input.sessionId, ctx)) {
            throw new FamiliarSceneValidationError("Familiar memory is disabled or the session is no longer active");
        }
        const title = sanitizeMetaScalar(input.title, 80);
        const topic = sanitizeMetaScalar(input.topic, 80);
        const keywords = normalizeSceneKeywords(input.keywords);
        const summary = sanitizeMetaScalar(input.summary, 200);
        if (!topic) throw new FamiliarSceneValidationError("topic is required");
        if (keywords.length === 0) throw new FamiliarSceneValidationError("At least one keyword is required");
        if (!summary) throw new FamiliarSceneValidationError("summary is required");

        validateSceneFields(
            { title, topic, keywords, summary, body: input.content },
            { maxChars: FAMILIAR_SCENE_AUTO_MAX_CHARS, maxBytes: FAMILIAR_SCENE_AUTO_MAX_BYTES, rejectUnsafe: true, filename: input.scene },
        );

        const nowIso = new Date().toISOString();
        const isUpdate = Boolean(input.scene?.trim());

        if (isUpdate) {
            if (typeof input.version !== "number" || !Number.isInteger(input.version) || input.version < 0) {
                throw new FamiliarSceneValidationError("Updating a scene requires the version from list_scenes or read_scene");
            }
            const current = readSceneDetailSync(input.scene!, ctx);
            if (!current.ok) throw new FamiliarSceneValidationError(current.error);
            if (!current.detail.exists) throw new FamiliarSceneValidationError(`Scene not found: ${input.scene}`);
            if (current.detail.meta.version !== input.version) {
                throw new FamiliarSceneConflict("Scene version changed; read the scene again before updating");
            }
            if (current.detail.meta.origin === "manual" && !input.confirmOverwriteManual) {
                throw new FamiliarSceneValidationError("Updating a hand-maintained scene requires confirm_overwrite_manual=true");
            }

            const prev = current.detail.meta;
            const raw = formatSceneBlock(
                {
                    title,
                    topic,
                    keywords,
                    summary,
                    origin: "manual",
                    heat: Math.max(1, prev.heat + 1),
                    version: Math.max(1, prev.version + 1),
                    created: prev.created || nowIso,
                    updated: nowIso,
                    sourceRecords: prev.sourceRecords,
                    sourceEpisodes: prev.sourceEpisodes,
                    sourceActivities: prev.sourceActivities,
                },
                input.content,
            );
            if (Buffer.byteLength(raw, "utf8") > FAMILIAR_SCENE_AUTO_MAX_BYTES) {
                throw new FamiliarSceneValidationError(`Scene file exceeds ${FAMILIAR_SCENE_AUTO_MAX_BYTES} byte limit`);
            }
            writeFileAtomicSync(requireSafeScenePath(current.detail.filename, ctx), raw, { windowsRetry: {} });
            syncAndReadSceneIndex(ctx);
            const next = readSceneDetailSync(current.detail.filename, ctx);
            if (!next.ok) throw new FamiliarSceneValidationError(next.error);
            return next.detail;
        }

        const existing = syncAndReadSceneIndex(ctx);
        if (existing.length >= FAMILIAR_SCENE_MAX_TOTAL) {
            throw new FamiliarSceneValidationError(`Scene limit reached (${FAMILIAR_SCENE_MAX_TOTAL})`);
        }
        const targetFilename = resolveUniqueFilenameSync(ctx, title);
        const safePath = requireSafeScenePath(targetFilename, ctx);
        const raw = formatSceneBlock(
            {
                title,
                topic,
                keywords,
                summary,
                origin: "manual",
                heat: 1,
                version: 1,
                created: nowIso,
                updated: nowIso,
                sourceRecords: [],
                sourceEpisodes: [],
                sourceActivities: [],
            },
            input.content,
        );
        if (Buffer.byteLength(raw, "utf8") > FAMILIAR_SCENE_AUTO_MAX_BYTES) {
            throw new FamiliarSceneValidationError(`Scene file exceeds ${FAMILIAR_SCENE_AUTO_MAX_BYTES} byte limit`);
        }
        mkdirSync(familiarSceneBlocksDir(ctx), { recursive: true });
        writeFileAtomicSync(safePath, raw, { windowsRetry: {} });
        syncAndReadSceneIndex(ctx);
        const created = readSceneDetailSync(targetFilename, ctx);
        if (!created.ok) throw new FamiliarSceneValidationError(created.error);
        return created.detail;
    });
}

// ─── 后台自动场景批量提交（事务校验 + 增量备份 + 零残渣原子回滚）─────────────

export interface AutoSceneEvidenceClock {
    records: ReadonlyMap<string, number>;
    recordVersions?: ReadonlyMap<string, number>;
    episodes: ReadonlyMap<string, number>;
    activities: ReadonlyMap<string, number>;
    minPendingTs: number;
}

export interface AutoSceneBatchGuard {
    isValid: () => boolean;
    batchStartedAt: number;
    batchMaxEvidenceTs: number;
    evidenceClock?: AutoSceneEvidenceClock;
    getLastManualDeleteAt: () => number;
    maxAutoScenes?: number;
}

interface PreparedWrite {
    filename: string;
    raw: string;
    isNew: boolean;
}

interface PreparedArchive {
    filename: string;
    reason: string;
    writeTombstone: boolean;
    topic: string;
}

export async function applyAutoSceneBatch(
    ops: readonly AutoScenePlanOp[],
    guard: AutoSceneBatchGuard,
    ctx: ExtensionContext = getFamiliarContext(),
): Promise<AutoSceneBatchResult> {
    return withSceneLock(ctx, () => {
        const applied = { create: 0, update: 0, merge: 0, retire: 0, split: 0 };
        const maxAuto = guard.maxAutoScenes ?? FAMILIAR_SCENE_MAX_AUTO;

        if (!guard.isValid()) {
            const current = syncAndReadSceneIndex(ctx);
            return {
                applied,
                rejected: ops.length,
                autoCount: current.filter((e) => e.origin === "auto").length,
                manualCount: current.filter((e) => e.origin === "manual").length,
            };
        }

        const currentIndex = syncAndReadSceneIndex(ctx);
        const liveByName = new Map<string, FamiliarSceneDocumentDetail>();
        for (const entry of currentIndex) {
            const detail = readSceneDetailSync(entry.filename, ctx);
            if (detail.ok && detail.detail.exists) {
                liveByName.set(entry.filename, detail.detail);
            }
        }

        const tombstones = readSceneTombstones(ctx);
        let autoCount = [...liveByName.values()].filter((d) => d.meta.origin === "auto" && d.meta.hasMeta).length;
        let totalCount = liveByName.size;
        const manualCount = totalCount - autoCount;

        const writes: PreparedWrite[] = [];
        const archives: PreparedArchive[] = [];
        const touchedExisting = new Set<string>();
        const diskLower = collectDiskFilenamesLower(ctx);
        const reservedLower = new Set<string>([...diskLower, ...[...liveByName.keys()].map((k) => k.toLowerCase())]);
        let rejected = Math.max(0, ops.length - 3);
        let createsInBatch = 0;
        const nowIso = new Date().toISOString();

        const isAutoEditable = (name: string, expectedVersion: number): FamiliarSceneDocumentDetail | undefined => {
            const lower = name.toLowerCase();
            if (touchedExisting.has(lower)) return undefined;
            const d = liveByName.get(name);
            if (!d || !d.meta.hasMeta || d.meta.origin !== "auto") return undefined;
            if (d.meta.version !== expectedVersion) return undefined;
            return d;
        };

        // Validate new citations against live storage at commit, not merely
        // syntactically plausible IDs from the model or inherited old metadata.
        const liveRecords = new Map<string, ReturnType<typeof listFamiliarMemoryRecords>[number]>();
        try { for (const record of listFamiliarMemoryRecords(ctx)) liveRecords.set(record.id, record); }
        catch { /* fail closed for new record citations, allow independent episode/scene operations */ }
        const validateAutoPayload = (
            payload: {
                title: string;
                topic: string;
                keywords: string[];
                summary: string;
                content: string;
                sourceRecords?: readonly string[];
                sourceEpisodes?: readonly string[];
                sourceActivities?: readonly string[];
            },
            filenameHint?: string,
        ): { title: string; topic: string; keywords: string[]; summary: string; body: string } | undefined => {
            try {
                if ((payload.sourceRecords ?? []).some(id => {
                    const record = liveRecords.get(id);
                    const evidence = guard.evidenceClock?.records;
                    return !record || (evidence !== undefined && evidence.get(id) !== record.source.ts)
                        || (guard.evidenceClock?.recordVersions !== undefined && guard.evidenceClock.recordVersions.get(id) !== record.updatedAt);
                })) return undefined;
                const title = sanitizeMetaScalar(payload.title, 80);
                const topic = sanitizeMetaScalar(payload.topic, 80);
                const keywords = normalizeSceneKeywords(payload.keywords);
                const summary = sanitizeMetaScalar(payload.summary, 200);
                if (!topic || keywords.length === 0 || !summary) return undefined;
                validateSceneFields(
                    {
                        title,
                        topic,
                        keywords,
                        summary,
                        body: payload.content,
                        sourceRecords: payload.sourceRecords,
                        sourceEpisodes: payload.sourceEpisodes,
                        sourceActivities: payload.sourceActivities,
                    },
                    { maxChars: FAMILIAR_SCENE_AUTO_MAX_CHARS, maxBytes: FAMILIAR_SCENE_AUTO_MAX_BYTES, rejectUnsafe: true, filename: filenameHint },
                );
                return { title, topic, keywords, summary, body: payload.content.trim() };
            } catch {
                return undefined;
            }
        };

        /**
         * 仅使用本条 create 自己引用的证据最大时间戳来判定 tombstone 防复活，
         * 避免混合批次里其他无关主题的新消息把旧主题的 tombstone 冲失效；
         * 未引用任何已知溯源 ID 时，保守使用本批 pending 的最早时间戳。
         */
        const computeCreateEvidenceTs = (op: Extract<AutoScenePlanOp, { op: "create" }>): number => {
            const clock = guard.evidenceClock;
            if (!clock) return guard.batchMaxEvidenceTs;
            const cited: number[] = [];
            for (const id of op.sourceRecords ?? []) {
                const ts = clock.records.get(id);
                if (ts !== undefined) cited.push(ts);
            }
            for (const id of op.sourceEpisodes ?? []) {
                const ts = clock.episodes.get(id);
                if (ts !== undefined) cited.push(ts);
            }
            for (const id of op.sourceActivities ?? []) {
                const ts = clock.activities.get(id);
                if (ts !== undefined) cited.push(ts);
            }
            if (cited.length > 0) return Math.max(...cited);
            return clock.minPendingTs;
        };

        const hasBlockingTombstone = (filename: string, topic: string, evidenceTs: number): boolean => {
            const normFile = filename.toLowerCase();
            const normTopic = topic.trim().toLowerCase();
            return tombstones.some(
                (t) =>
                    t.deletedAt >= evidenceTs
                    && (t.filename.toLowerCase() === normFile || (normTopic.length > 0 && t.topic.trim().toLowerCase() === normTopic)),
            );
        };

        for (const op of ops.slice(0, 3)) {
            if (!guard.isValid()) {
                rejected += 1;
                continue;
            }

            if (op.op === "create") {
                if (
                    createsInBatch >= 1
                    || autoCount >= maxAuto
                    || totalCount >= FAMILIAR_SCENE_MAX_TOTAL
                    || guard.getLastManualDeleteAt() >= guard.batchStartedAt
                ) {
                    rejected += 1;
                    continue;
                }
                const valid = validateAutoPayload(op, op.filename);
                if (!valid) { rejected += 1; continue; }
                const desired = normalizeSceneFilename(op.filename || valid.title);
                const opEvidenceTs = computeCreateEvidenceTs(op);
                if (hasBlockingTombstone(desired, valid.topic, opEvidenceTs)) { rejected += 1; continue; }
                const filename = resolveUniqueFilenameSync(ctx, desired, reservedLower, diskLower);
                const raw = formatSceneBlock(
                    {
                        title: valid.title,
                        topic: valid.topic,
                        keywords: valid.keywords,
                        summary: valid.summary,
                        origin: "auto",
                        heat: 1,
                        version: 1,
                        created: nowIso,
                        updated: nowIso,
                        sourceRecords: normalizeSourceIds(op.sourceRecords),
                        sourceEpisodes: normalizeSourceIds(op.sourceEpisodes),
                        sourceActivities: normalizeSourceIds(op.sourceActivities),
                    },
                    valid.body,
                );
                if (Buffer.byteLength(raw, "utf8") > FAMILIAR_SCENE_AUTO_MAX_BYTES) { rejected += 1; continue; }
                writes.push({ filename, raw, isNew: true });
                reservedLower.add(filename.toLowerCase());
                createsInBatch += 1;
                autoCount += 1;
                totalCount += 1;
                applied.create += 1;
                continue;
            }

            if (op.op === "update") {
                const prev = isAutoEditable(op.filename, op.expectedVersion);
                if (!prev) { rejected += 1; continue; }
                const valid = validateAutoPayload(op, prev.filename);
                if (!valid) { rejected += 1; continue; }
                const raw = formatSceneBlock(
                    {
                        title: valid.title,
                        topic: valid.topic,
                        keywords: valid.keywords,
                        summary: valid.summary,
                        origin: "auto",
                        heat: prev.meta.heat + 1,
                        version: prev.meta.version + 1,
                        created: prev.meta.created || nowIso,
                        updated: nowIso,
                        sourceRecords: mergeSourceIds(prev.meta.sourceRecords, op.sourceRecords ?? []),
                        sourceEpisodes: mergeSourceIds(prev.meta.sourceEpisodes, op.sourceEpisodes ?? []),
                        sourceActivities: mergeSourceIds(prev.meta.sourceActivities, op.sourceActivities ?? []),
                    },
                    valid.body,
                );
                if (Buffer.byteLength(raw, "utf8") > FAMILIAR_SCENE_AUTO_MAX_BYTES) { rejected += 1; continue; }
                touchedExisting.add(prev.filename.toLowerCase());
                writes.push({ filename: prev.filename, raw, isNew: false });
                applied.update += 1;
                continue;
            }

            if (op.op === "merge") {
                if (!Array.isArray(op.sources) || op.sources.length < 2 || op.sources.length > 6) { rejected += 1; continue; }
                const uniqueSrcLower = new Set(op.sources.map((s) => s.filename.toLowerCase()));
                if (uniqueSrcLower.size !== op.sources.length) { rejected += 1; continue; }
                const resolvedSources = op.sources.map((s) => isAutoEditable(s.filename, s.expectedVersion));
                if (resolvedSources.some((s) => !s)) { rejected += 1; continue; }
                const srcDetails = resolvedSources as FamiliarSceneDocumentDetail[];
                const valid = validateAutoPayload(op, op.targetFilename);
                if (!valid) { rejected += 1; continue; }

                const desiredTarget = normalizeSceneFilename(op.targetFilename || valid.title);
                const reuseSource = srcDetails.find((s) => s.filename.toLowerCase() === desiredTarget.toLowerCase());
                const targetFilename = reuseSource
                    ? reuseSource.filename
                    : resolveUniqueFilenameSync(ctx, desiredTarget, reservedLower, diskLower);

                const totalHeat = srcDetails.reduce((sum, s) => sum + Math.max(1, s.meta.heat), 0) + 1;
                const nextVersion = reuseSource ? reuseSource.meta.version + 1 : 1;
                const earliestCreated = srcDetails
                    .map((s) => s.meta.created)
                    .filter(Boolean)
                    .sort()[0] || nowIso;

                const raw = formatSceneBlock(
                    {
                        title: valid.title,
                        topic: valid.topic,
                        keywords: valid.keywords,
                        summary: valid.summary,
                        origin: "auto",
                        heat: totalHeat,
                        version: nextVersion,
                        created: earliestCreated,
                        updated: nowIso,
                        sourceRecords: mergeSourceIds(srcDetails.flatMap((s) => s.meta.sourceRecords), op.sourceRecords ?? []),
                        sourceEpisodes: mergeSourceIds(srcDetails.flatMap((s) => s.meta.sourceEpisodes), op.sourceEpisodes ?? []),
                        sourceActivities: mergeSourceIds(srcDetails.flatMap((s) => s.meta.sourceActivities), op.sourceActivities ?? []),
                    },
                    valid.body,
                );
                if (Buffer.byteLength(raw, "utf8") > FAMILIAR_SCENE_AUTO_MAX_BYTES) { rejected += 1; continue; }

                for (const s of srcDetails) touchedExisting.add(s.filename.toLowerCase());
                writes.push({ filename: targetFilename, raw, isNew: !reuseSource });
                reservedLower.add(targetFilename.toLowerCase());
                for (const s of srcDetails) {
                    if (s.filename === targetFilename) continue;
                    archives.push({
                        filename: s.filename,
                        reason: `merged_into:${targetFilename}`,
                        writeTombstone: false,
                        topic: s.meta.topic,
                    });
                }
                autoCount -= srcDetails.length - 1;
                totalCount -= srcDetails.length - 1;
                applied.merge += 1;
                continue;
            }

            if (op.op === "retire") {
                const prev = isAutoEditable(op.filename, op.expectedVersion);
                const reason = sanitizeMetaScalar(op.reason || "retired", 100) || "retired";
                if (!prev || hasForbiddenSceneDelimiter(reason) || isUnsafeMemoryText(reason)) {
                    rejected += 1;
                    continue;
                }
                touchedExisting.add(prev.filename.toLowerCase());
                archives.push({
                    filename: prev.filename,
                    reason,
                    writeTombstone: true,
                    topic: prev.meta.topic,
                });
                autoCount -= 1;
                totalCount -= 1;
                applied.retire += 1;
                continue;
            }

            if (op.op === "split") {
                if (autoCount + 1 > maxAuto || totalCount + 1 > FAMILIAR_SCENE_MAX_TOTAL) { rejected += 1; continue; }
                const prev = isAutoEditable(op.sourceFilename, op.expectedVersion);
                if (!prev || !Array.isArray(op.parts) || op.parts.length !== 2) { rejected += 1; continue; }
                const p0 = validateAutoPayload(op.parts[0], op.parts[0].filename);
                const p1 = validateAutoPayload(op.parts[1], op.parts[1].filename);
                if (!p0 || !p1) { rejected += 1; continue; }

                // 大小写不敏感预留，防止 Windows 下 Topic.md 与 topic.md 同批互相覆盖
                const localReservedLower = new Set(reservedLower);
                const f0 = resolveUniqueFilenameSync(ctx, op.parts[0].filename || p0.title, localReservedLower, diskLower);
                localReservedLower.add(f0.toLowerCase());
                const f1 = resolveUniqueFilenameSync(ctx, op.parts[1].filename || p1.title, localReservedLower, diskLower);

                const buildPartRaw = (part: typeof p0, rawPart: typeof op.parts[0]) => formatSceneBlock(
                    {
                        title: part.title,
                        topic: part.topic,
                        keywords: part.keywords,
                        summary: part.summary,
                        origin: "auto",
                        heat: Math.max(1, Math.ceil(prev.meta.heat / 2)),
                        version: 1,
                        created: prev.meta.created || nowIso,
                        updated: nowIso,
                        sourceRecords: mergeSourceIds(prev.meta.sourceRecords, rawPart.sourceRecords ?? []),
                        sourceEpisodes: mergeSourceIds(prev.meta.sourceEpisodes, rawPart.sourceEpisodes ?? []),
                        sourceActivities: mergeSourceIds(prev.meta.sourceActivities, rawPart.sourceActivities ?? []),
                    },
                    part.body,
                );
                const raw0 = buildPartRaw(p0, op.parts[0]);
                const raw1 = buildPartRaw(p1, op.parts[1]);
                if (
                    Buffer.byteLength(raw0, "utf8") > FAMILIAR_SCENE_AUTO_MAX_BYTES
                    || Buffer.byteLength(raw1, "utf8") > FAMILIAR_SCENE_AUTO_MAX_BYTES
                ) {
                    rejected += 1;
                    continue;
                }

                touchedExisting.add(prev.filename.toLowerCase());
                reservedLower.add(f0.toLowerCase());
                reservedLower.add(f1.toLowerCase());
                writes.push({ filename: f0, raw: raw0, isNew: true });
                writes.push({ filename: f1, raw: raw1, isNew: true });
                archives.push({
                    filename: prev.filename,
                    reason: `split_into:${f0},${f1}`,
                    writeTombstone: false,
                    topic: prev.meta.topic,
                });
                autoCount += 1;
                totalCount += 1;
                applied.split += 1;
                continue;
            }

            rejected += 1;
        }

        if (writes.length === 0 && archives.length === 0) {
            return { applied, rejected, autoCount, manualCount };
        }

        if (!guard.isValid()) {
            return {
                applied: { create: 0, update: 0, merge: 0, retire: 0, split: 0 },
                rejected: ops.length,
                autoCount: currentIndex.filter((e) => e.origin === "auto").length,
                manualCount: currentIndex.filter((e) => e.origin === "manual").length,
            };
        }

        const backupTargets = [
            ...writes.filter((w) => !w.isNew).map((w) => w.filename),
            ...archives.map((a) => a.filename),
        ];
        const batchTag = randomBytes(3).toString("hex");
        const backupDir = backupSceneFilesSync(ctx, backupTargets, batchTag);
        const createdFiles: string[] = [];
        const createdArchiveEntries: ArchiveManifestEntry[] = [];
        const pendingTombstones: SceneTombstone[] = [];

        try {
            mkdirSync(familiarSceneBlocksDir(ctx), { recursive: true });
            // 阶段 A：先写出全部归档副本（不改 manifest 与 tombstones）与新/更新场景文件
            for (const a of archives) {
                const entry = writeArchiveCopyOnlySync(ctx, a.filename, a.reason);
                createdArchiveEntries.push(entry);
                if (a.writeTombstone) {
                    pendingTombstones.push({
                        filename: a.filename,
                        topic: a.topic,
                        deletedAt: Date.now(),
                        reason: a.reason,
                    });
                }
            }
            for (const w of writes) {
                const dest = requireSafeScenePath(w.filename, ctx);
                writeFileAtomicSync(dest, w.raw, { windowsRetry: {} });
                if (w.isNew) createdFiles.push(w.filename);
            }
            // 阶段 B：全部归档与新文件写稳后，再 unlink 旧文件
            for (const a of archives) {
                const src = requireSafeScenePath(a.filename, ctx);
                unlinkSync(src);
            }
            // 阶段 C：一次性原子提交 manifest、tombstones 与索引
            commitArchiveManifestSync(ctx, createdArchiveEntries);
            appendSceneTombstonesSync(ctx, pendingTombstones);
            const finalIndex = syncAndReadSceneIndex(ctx);
            return {
                applied,
                rejected,
                autoCount: finalIndex.filter((e) => e.origin === "auto").length,
                manualCount: finalIndex.filter((e) => e.origin === "manual").length,
                backupDir,
            };
        } catch (err) {
            rollbackSceneBatchSync(
                ctx,
                backupDir,
                createdFiles,
                createdArchiveEntries.map((e) => e.archiveName),
            );
            try { syncAndReadSceneIndex(ctx); } catch { /* best effort */ }
            throw err;
        }
    });
}
