/**
 * 空间（Spaces）持久化仓库：
 * - 目录即真相：<dataDir>/<appId>/{manifest.json, index.html, data/_kv.json, data/<col>.json}
 * - 使用 shared/atomic-write.ts 原子写盘，保留最近 12 份修改前的 HTML；业务数据独立。
 */
import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { writeFileAtomicSync } from "../../shared/atomic-write.js";
import {
    APP_ID_RE,
    COLLECTION_NAME_RE,
    KV_KEY_RE,
    RECORD_ID_RE,
    type CreateSpaceInput,
    type QueryRecordsOptions,
    type SpaceBatchOp,
    type SpaceCollectionSchema,
    type SpaceDetail,
    type SpaceHtmlEdit,
    type SpaceHistory,
    type SpaceVersion,
    type SpaceVersionSummary,
    type SpaceManifest,
    type SpaceRecord,
    type SpaceSummary,
    type UpdateSpaceInput,
} from "./types.js";

import { SpaceValidationError, SpaceNotFoundError, SpaceConflictError } from "./errors.js";
import { createSpaceAssetStore, type SpaceAssetStore } from "./assets.js";
export { SpaceValidationError, SpaceNotFoundError, SpaceConflictError } from "./errors.js";

const RESERVED_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const MAX_HTML_BYTES = 1024 * 1024; // 1 MB
const MAX_BATCH_OPS = 2000;
const MAX_HISTORY_VERSIONS = 12;

function nowIso(): string {
    return new Date().toISOString();
}

function nextUpdatedAt(prev: string): string {
    const previous = Date.parse(prev);
    const now = Date.now();
    return new Date(Math.max(now, Number.isFinite(previous) ? previous + 1 : 0)).toISOString();
}

function makeRecordId(): string {
    return `rec_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
}

function assertAppId(raw: unknown): string {
    if (typeof raw !== "string" || !APP_ID_RE.test(raw)) {
        throw new SpaceValidationError(
            `无效的 appId（须匹配 ${APP_ID_RE.source}）`,
        );
    }
    return raw;
}

function assertCollectionName(raw: unknown): string {
    if (typeof raw !== "string" || !COLLECTION_NAME_RE.test(raw) || raw === "_kv") {
        throw new SpaceValidationError(
            `无效的集合名 "${String(raw)}"（须匹配 ${COLLECTION_NAME_RE.source} 且不可为 _kv）`,
        );
    }
    return raw;
}

function assertRecordId(raw: unknown): string {
    if (typeof raw !== "string" || !RECORD_ID_RE.test(raw)) {
        throw new SpaceValidationError(`无效的记录 ID "${String(raw)}"`);
    }
    return raw;
}

function assertKvKey(raw: unknown): string {
    if (typeof raw !== "string" || !KV_KEY_RE.test(raw) || RESERVED_KEYS.has(raw)) {
        throw new SpaceValidationError(`无效的 KV 键 "${String(raw)}"`);
    }
    return raw;
}

function assertNonEmptyName(raw: unknown, field = "name"): string {
    if (typeof raw !== "string" || !raw.trim()) {
        throw new SpaceValidationError(`${field} 不能为空`);
    }
    const trimmed = raw.trim();
    if (trimmed.length > 80) {
        throw new SpaceValidationError(`${field} 长度不能超过 80`);
    }
    return trimmed;
}

function assertHtml(raw: unknown): string {
    if (typeof raw !== "string" || !raw.trim()) {
        throw new SpaceValidationError("html 不能为空");
    }
    if (Buffer.byteLength(raw, "utf-8") > MAX_HTML_BYTES) {
        throw new SpaceValidationError(`html 大小超过上限（${MAX_HTML_BYTES} 字节）`);
    }
    return raw;
}

function normalizePlainObject(raw: unknown, field: string): Record<string, unknown> {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
        throw new SpaceValidationError(`${field} 必须是 JSON 对象`);
    }
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
        if (RESERVED_KEYS.has(k)) continue;
        out[k] = v;
    }
    return out;
}

function normalizeCollections(raw: unknown): Record<string, SpaceCollectionSchema> | undefined {
    if (raw === undefined) return undefined;
    const obj = normalizePlainObject(raw, "collections");
    const out: Record<string, SpaceCollectionSchema> = {};
    for (const [col, val] of Object.entries(obj)) {
        assertCollectionName(col);
        const schemaObj = normalizePlainObject(val, `collections.${col}`);
        const schema: SpaceCollectionSchema = {};
        if (typeof schemaObj.description === "string" && schemaObj.description.trim()) {
            schema.description = schemaObj.description.trim();
        }
        if (schemaObj.fields !== undefined) {
            const fieldsObj = normalizePlainObject(schemaObj.fields, `collections.${col}.fields`);
            const fields: Record<string, string> = {};
            for (const [fk, fv] of Object.entries(fieldsObj)) {
                if (typeof fv !== "string" || !fv.trim()) {
                    throw new SpaceValidationError(`collections.${col}.fields.${fk} 必须是非空字符串`);
                }
                fields[fk] = fv.trim();
            }
            schema.fields = fields;
        }
        out[col] = schema;
    }
    return out;
}

function applyHtmlEdits(original: string, edits: SpaceHtmlEdit[]): string {
    if (!Array.isArray(edits) || edits.length === 0) {
        throw new SpaceValidationError("edits 必须是非空数组");
    }
    let next = original;
    for (let i = 0; i < edits.length; i++) {
        const edit = edits[i];
        if (!edit || typeof edit.oldText !== "string" || typeof edit.newText !== "string") {
            throw new SpaceValidationError(`edits[${i}] 必须包含字符串 oldText 与 newText`);
        }
        if (edit.oldText.length === 0) {
            throw new SpaceValidationError(`edits[${i}].oldText 不能为空`);
        }
        const firstIdx = next.indexOf(edit.oldText);
        if (firstIdx === -1) {
            throw new SpaceValidationError(`edits[${i}].oldText 在当前 index.html 中未找到`);
        }
        if (next.indexOf(edit.oldText, firstIdx + 1) !== -1) {
            throw new SpaceValidationError(`edits[${i}].oldText 在 index.html 中匹配到多处，请补充更多上下文`);
        }
        next = next.slice(0, firstIdx) + edit.newText + next.slice(firstIdx + edit.oldText.length);
    }
    return assertHtml(next);
}

function compareValues(a: unknown, b: unknown): number {
    if (a === b) return 0;
    if (a === undefined || a === null) return 1;
    if (b === undefined || b === null) return -1;
    if (typeof a === "number" && typeof b === "number") return a - b;
    return String(a).localeCompare(String(b));
}

function matchesWhere(record: SpaceRecord, where: Record<string, unknown>): boolean {
    for (const [k, expected] of Object.entries(where)) {
        if (RESERVED_KEYS.has(k)) continue;
        if (record[k] !== expected) return false;
    }
    return true;
}

function matchesQuery(record: SpaceRecord, q: string): boolean {
    const needle = q.trim().toLowerCase();
    if (!needle) return true;
    return JSON.stringify(record).toLowerCase().includes(needle);
}

function toSummary(m: SpaceManifest): SpaceSummary {
    return {
        id: m.id,
        name: m.name,
        ...(m.icon ? { icon: m.icon } : {}),
        ...(m.description ? { description: m.description } : {}),
        pinned: Boolean(m.pinned),
        createdAt: m.createdAt,
        updatedAt: m.updatedAt,
    };
}

export interface SpacesStore extends SpaceAssetStore {
    readonly rootDir: string;
    listApps(): SpaceSummary[];
    getApp(appId: string): SpaceDetail;
    createApp(input: CreateSpaceInput): SpaceDetail;
    updateApp(appId: string, input: UpdateSpaceInput): { detail: SpaceDetail; uiUpdated: boolean; metaUpdated: boolean };
    listHistory(appId: string): SpaceHistory;
    getVersion(appId: string, revision: number): SpaceVersion;
    restoreVersion(appId: string, revision: number, expectedRevision: number): SpaceDetail;
    deleteApp(appId: string): { deleted: true; id: string };
    queryRecords(appId: string, collection: string, opts?: QueryRecordsOptions): SpaceRecord[];
    getRecord(appId: string, collection: string, id: string): SpaceRecord;
    createRecord(appId: string, collection: string, data: Record<string, unknown>, explicitId?: string): SpaceRecord;
    updateRecord(appId: string, collection: string, id: string, patch: Record<string, unknown>, expectedUpdatedAt?: string): SpaceRecord;
    deleteRecord(appId: string, collection: string, id: string): { deleted: true; id: string };
    batchData(appId: string, ops: SpaceBatchOp[]): { applied: number; collections: string[]; createdIds: string[] };
    getAllKv(appId: string): Record<string, unknown>;
    getKv(appId: string, key: string): unknown;
    setKv(appId: string, key: string, value: unknown): void;
    deleteKv(appId: string, key: string): void;
}

export function createSpacesStore(opts: {
    dataDir: string;
    /** 可选写盘注入（供单测模拟磁盘写失败）；默认走 writeFileAtomicSync */
    writeFile?: (filePath: string, content: string | Uint8Array) => void;
}): SpacesStore {
    const rootDir = opts.dataDir;
    const persistFile = opts.writeFile ?? writeFileAtomicSync;

    function appDir(appId: string): string {
        return join(rootDir, assertAppId(appId));
    }

    function manifestPath(appId: string): string {
        return join(appDir(appId), "manifest.json");
    }

    function htmlPath(appId: string): string {
        return join(appDir(appId), "index.html");
    }

    function historyDir(appId: string): string {
        return join(appDir(appId), "history");
    }

    function historyPath(appId: string, revision: number): string {
        return join(historyDir(appId), `${revision}.html`);
    }

    /** A snapshot at the current manifest revision is the uncommitted HTML write marker.
     * The manifest revision is the commit point; earlier revisions are normal history.
     */
    function recoverUncommittedHtml(id: string, revision: number): void {
        const marker = historyPath(id, revision);
        if (!existsSync(marker)) return;
        try {
            if (!lstatSync(marker).isFile()) throw new Error("Invalid history marker");
            const original = readFileSync(marker);
            assertHtml(original.toString("utf-8"));
            const file = htmlPath(id);
            // Crash before replacing index.html: it is already correct, so only remove the marker.
            if (!existsSync(file) || !readFileSync(file).equals(original)) persistFile(file, original);
            rmSync(marker, { force: true });
        } catch (cause) {
            // Do not advance revision or replace the marker if restoring the previous page fails.
            throw new Error(`空间 "${id}" 未完成的页面保存恢复失败，已保留 history/${revision}.html`, { cause });
        }
    }

    function archiveEntries(id: string, currentRevision: number): SpaceVersionSummary[] {
        const dir = historyDir(id);
        if (!existsSync(dir)) return [];
        const versions: SpaceVersionSummary[] = [];
        for (const entry of readdirSync(dir, { withFileTypes: true })) {
            if (!entry.isFile() || !/^[1-9]\d*\.html$/.test(entry.name)) continue;
            const revision = Number(entry.name.slice(0, -5));
            if (!Number.isSafeInteger(revision) || revision >= currentRevision) continue;
            const stat = statSync(historyPath(id, revision));
            versions.push({ revision, archivedAt: stat.mtime.toISOString(), bytes: stat.size });
        }
        return versions.sort((a, b) => b.revision - a.revision);
    }

    function listHistory(appId: string): SpaceHistory {
        const id = assertAppExists(appId);
        const currentRevision = readManifest(id).revision;
        return { currentRevision, versions: archiveEntries(id, currentRevision).slice(0, MAX_HISTORY_VERSIONS) };
    }

    function getVersion(appId: string, revision: number): SpaceVersion {
        if (!Number.isSafeInteger(revision) || revision < 1) throw new SpaceValidationError("无效的历史版本号");
        const id = assertAppExists(appId);
        const entry = listHistory(id).versions.find(version => version.revision === revision);
        if (!entry) throw new SpaceNotFoundError(`空间 "${id}" 不存在历史版本 ${revision}`);
        return { ...entry, html: assertHtml(readFileSync(historyPath(id, revision), "utf-8")) };
    }

    function restoreVersion(appId: string, revision: number, expectedRevision: number): SpaceDetail {
        if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 1) {
            throw new SpaceValidationError("恢复历史版本必须提供有效的 expectedRevision");
        }
        // The synchronous update applies the same CAS as source edits. Only HTML is restored.
        const version = getVersion(appId, revision);
        return updateApp(appId, { expectedRevision, html: version.html }).detail;
    }

    function pruneHistory(id: string, currentRevision: number): void {
        // The page commit is already complete. Failure to remove an older snapshot
        // must not report a failed page save; only the retained window is accessible.
        try {
            for (const old of archiveEntries(id, currentRevision).slice(MAX_HISTORY_VERSIONS)) {
                try { rmSync(historyPath(id, old.revision), { force: true }); } catch { /* retry next HTML edit */ }
            }
        } catch { /* retry next HTML edit */ }
    }

    function dataDirPath(appId: string): string {
        return join(appDir(appId), "data");
    }

    function collectionPath(appId: string, collection: string): string {
        return join(dataDirPath(appId), `${assertCollectionName(collection)}.json`);
    }

    function kvPath(appId: string): string {
        return join(dataDirPath(appId), "_kv.json");
    }

    function assertAppExists(appId: string): string {
        const id = assertAppId(appId);
        if (!existsSync(manifestPath(id))) {
            throw new SpaceNotFoundError(`空间 "${id}" 不存在`);
        }
        return id;
    }

    function readManifest(appId: string): SpaceManifest {
        const id = assertAppExists(appId);
        const raw = JSON.parse(readFileSync(manifestPath(id), "utf-8"));
        if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
            throw new Error(`空间 "${id}" 的 manifest.json 格式损坏`);
        }
        if (!Number.isSafeInteger(raw.revision) || raw.revision < 1 || typeof raw.updatedAt !== "string" || !Number.isFinite(Date.parse(raw.updatedAt))) {
            throw new SpaceValidationError(`空间 "${id}" 的 manifest.json 缺少有效 revision 或 updatedAt`);
        }
        recoverUncommittedHtml(id, raw.revision);
        return raw as SpaceManifest;
    }

    function writeManifest(manifest: SpaceManifest): void {
        persistFile(manifestPath(manifest.id), `${JSON.stringify(manifest, null, 2)}\n`);
    }

    function readCollection(appId: string, collection: string): SpaceRecord[] {
        const file = collectionPath(appId, collection);
        if (!existsSync(file)) return [];
        const raw = JSON.parse(readFileSync(file, "utf-8"));
        if (!Array.isArray(raw)) {
            throw new Error(`空间 "${appId}" 的集合 "${collection}" 数据格式损坏`);
        }
        return raw as SpaceRecord[];
    }

    function writeCollection(appId: string, collection: string, records: SpaceRecord[]): void {
        persistFile(collectionPath(appId, collection), `${JSON.stringify(records, null, 2)}\n`);
    }

    function readKvFile(appId: string): Record<string, unknown> {
        const file = kvPath(appId);
        if (!existsSync(file)) return {};
        const raw = JSON.parse(readFileSync(file, "utf-8"));
        if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
            throw new Error(`空间 "${appId}" 的 _kv.json 数据格式损坏`);
        }
        return raw as Record<string, unknown>;
    }

    function writeKvFile(appId: string, kv: Record<string, unknown>): void {
        persistFile(kvPath(appId), `${JSON.stringify(kv, null, 2)}\n`);
    }

    function touchManifestUpdatedAt(appId: string): void {
        const manifest = readManifest(appId);
        manifest.updatedAt = nextUpdatedAt(manifest.updatedAt);
        writeManifest(manifest);
    }

    /** 单集合变更 + manifest.updatedAt 原子提交：manifest 写盘失败时回滚集合文件，避免“写入成功却报失败” */
    function commitCollectionChange(appId: string, collection: string, records: SpaceRecord[]): void {
        const file = collectionPath(appId, collection);
        const existed = existsSync(file);
        const before = existed ? readFileSync(file) : undefined;
        writeCollection(appId, collection, records);
        try {
            touchManifestUpdatedAt(appId);
        } catch (err) {
            try {
                if (existed && before !== undefined) {
                    writeFileAtomicSync(file, before);
                } else {
                    rmSync(file, { force: true });
                }
            } catch {
                // best-effort rollback
            }
            throw err;
        }
    }

    function collectCollectionCounts(appId: string, manifest: SpaceManifest): Record<string, number> {
        const counts: Record<string, number> = {};
        if (manifest.collections) {
            for (const col of Object.keys(manifest.collections)) {
                counts[col] = 0;
            }
        }
        const dDir = dataDirPath(appId);
        if (existsSync(dDir)) {
            for (const ent of readdirSync(dDir, { withFileTypes: true })) {
                if (!ent.isFile() || !ent.name.endsWith(".json") || ent.name === "_kv.json") continue;
                const col = ent.name.slice(0, -".json".length);
                if (!COLLECTION_NAME_RE.test(col)) continue;
                counts[col] = readCollection(appId, col).length;
            }
        }
        return counts;
    }

    function getApp(appId: string): SpaceDetail {
        const id = assertAppExists(appId);
        const manifest = readManifest(id);
        const html = readFileSync(htmlPath(id), "utf-8");
        return {
            manifest,
            html,
            collectionCounts: collectCollectionCounts(id, manifest),
        };
    }

    function listApps(): SpaceSummary[] {
        if (!existsSync(rootDir)) return [];
        const list: SpaceSummary[] = [];
        for (const ent of readdirSync(rootDir, { withFileTypes: true })) {
            if (!ent.isDirectory() || !APP_ID_RE.test(ent.name)) continue;
            if (!existsSync(manifestPath(ent.name))) continue;
            list.push(toSummary(readManifest(ent.name)));
        }
        list.sort((a, b) => {
            if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
            return b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id);
        });
        return list;
    }

    function createApp(input: CreateSpaceInput): SpaceDetail {
        const id = assertAppId(input.id);
        if (existsSync(manifestPath(id))) {
            throw new SpaceConflictError(`空间 "${id}" 已存在`);
        }

        const name = assertNonEmptyName(input.name);
        const html = assertHtml(input.html);
        const icon = typeof input.icon === "string" && input.icon.trim()
            ? input.icon.trim().slice(0, 16)
            : undefined;
        const description = typeof input.description === "string" && input.description.trim()
            ? input.description.trim()
            : undefined;
        const collections = input.collections !== undefined
            ? normalizeCollections(input.collections)
            : undefined;
        const aiGuide = typeof input.aiGuide === "string" && input.aiGuide.trim()
            ? input.aiGuide.trim()
            : undefined;

        const ts = nowIso();
        const manifest: SpaceManifest = {
            id,
            name,
            ...(icon ? { icon } : {}),
            ...(description ? { description } : {}),
            pinned: Boolean(input.pinned),
            ...(collections ? { collections } : {}),
            ...(aiGuide ? { aiGuide } : {}),
            revision: 1,
            createdAt: ts,
            updatedAt: ts,
        };

        mkdirSync(dataDirPath(id), { recursive: true });
        try {
            writeManifest(manifest);
            persistFile(htmlPath(id), html);
        } catch (err) {
            rmSync(appDir(id), { recursive: true, force: true });
            throw err;
        }

        return getApp(id);
    }

    function updateApp(
        appId: string,
        input: UpdateSpaceInput,
    ): { detail: SpaceDetail; uiUpdated: boolean; metaUpdated: boolean } {
        const id = assertAppExists(appId);
        const manifest = readManifest(id);
        let metaUpdated = false;
        let uiUpdated = false;

        if (input.expectedRevision !== undefined && input.expectedRevision !== manifest.revision) {
            throw new SpaceConflictError(
                `空间 "${id}" 源码或元信息已更新（当前 revision ${manifest.revision}），请重新加载后再保存`,
            );
        }

        if (input.html !== undefined && input.edits !== undefined) {
            throw new SpaceValidationError("不能同时传入 html 与 edits");
        }

        if (input.name !== undefined) {
            manifest.name = assertNonEmptyName(input.name);
            metaUpdated = true;
        }
        if (input.icon !== undefined) {
            if (input.icon === null || input.icon.trim() === "") {
                delete manifest.icon;
            } else {
                manifest.icon = input.icon.trim().slice(0, 16);
            }
            metaUpdated = true;
        }
        if (input.description !== undefined) {
            if (input.description === null || input.description.trim() === "") {
                delete manifest.description;
            } else {
                manifest.description = input.description.trim();
            }
            metaUpdated = true;
        }
        if (input.pinned !== undefined) {
            if (typeof input.pinned !== "boolean") {
                throw new SpaceValidationError("pinned 必须是布尔值");
            }
            manifest.pinned = input.pinned;
            metaUpdated = true;
        }
        if (input.collections !== undefined) {
            if (input.collections === null) {
                delete manifest.collections;
            } else {
                manifest.collections = normalizeCollections(input.collections);
            }
            metaUpdated = true;
        }
        if (input.aiGuide !== undefined) {
            if (input.aiGuide === null || input.aiGuide.trim() === "") {
                delete manifest.aiGuide;
            } else {
                manifest.aiGuide = input.aiGuide.trim();
            }
            metaUpdated = true;
        }

        let htmlBefore: Buffer | undefined;
        let nextHtml: string | undefined;
        if (input.html !== undefined || input.edits !== undefined) {
            htmlBefore = readFileSync(htmlPath(id));
            nextHtml = input.html !== undefined
                ? assertHtml(input.html)
                : applyHtmlEdits(htmlBefore.toString("utf-8"), input.edits!);
            uiUpdated = true;
        }

        if (metaUpdated || uiUpdated) {
            const oldRevision = manifest.revision;
            const htmlChanged = htmlBefore !== undefined && nextHtml !== undefined && !htmlBefore.equals(Buffer.from(nextHtml));
            const archive = historyPath(id, oldRevision);
            let archiveWritten = false;
            manifest.revision += 1;
            manifest.updatedAt = nextUpdatedAt(manifest.updatedAt);
            try {
                if (htmlChanged) {
                    // Archive before replacing the source. All operations are synchronous
                    // under the same revision check; each file uses atomic replacement.
                    persistFile(archive, htmlBefore!);
                    archiveWritten = true;
                    persistFile(htmlPath(id), nextHtml!);
                }
                writeManifest(manifest);
            } catch (err) {
                if (archiveWritten) {
                    try { recoverUncommittedHtml(id, oldRevision); }
                    catch (rollbackError) {
                        throw new AggregateError([err, rollbackError], `空间 "${id}" 页面回滚失败；原 HTML 已保留在 history/${oldRevision}.html`);
                    }
                }
                throw err;
            }
            if (htmlChanged) pruneHistory(id, manifest.revision);
        }

        return { detail: getApp(id), uiUpdated, metaUpdated };
    }

    function deleteApp(appId: string): { deleted: true; id: string } {
        const id = assertAppExists(appId);
        rmSync(appDir(id), { recursive: true, force: true });
        return { deleted: true, id };
    }

    function queryRecords(appId: string, collection: string, opts: QueryRecordsOptions = {}): SpaceRecord[] {
        const id = assertAppExists(appId);
        let rows = readCollection(id, collection);

        if (opts.where && Object.keys(opts.where).length > 0) {
            rows = rows.filter((r) => matchesWhere(r, opts.where!));
        }
        if (opts.q && opts.q.trim()) {
            rows = rows.filter((r) => matchesQuery(r, opts.q!));
        }
        if (opts.sort && opts.sort.trim()) {
            const rawSort = opts.sort.trim();
            const desc = rawSort.startsWith("-");
            const field = desc ? rawSort.slice(1) : rawSort;
            if (field && !RESERVED_KEYS.has(field)) {
                rows = [...rows].sort((a, b) => {
                    const cmp = compareValues(a[field], b[field]);
                    return desc ? -cmp : cmp;
                });
            }
        }
        if (opts.offset !== undefined) {
            if (!Number.isSafeInteger(opts.offset) || opts.offset < 0) throw new SpaceValidationError("offset 必须是非负整数");
            rows = rows.slice(opts.offset);
        }
        if (opts.limit !== undefined) {
            if (typeof opts.limit !== "number" || !Number.isSafeInteger(opts.limit) || opts.limit <= 0) {
                throw new SpaceValidationError("limit 必须是正整数");
            }
            rows = rows.slice(0, opts.limit);
        }
        if (opts.fields !== undefined) {
            if (!Array.isArray(opts.fields) || opts.fields.some(field => typeof field !== "string" || !field || RESERVED_KEYS.has(field))) {
                throw new SpaceValidationError("fields 必须是有效字段名数组");
            }
            rows = rows.map(row => {
                const projected: SpaceRecord = { id: row.id, createdAt: row.createdAt, updatedAt: row.updatedAt };
                for (const field of opts.fields!) {
                    if (Object.hasOwn(row, field)) projected[field] = row[field];
                }
                return projected;
            });
        }
        return rows;
    }

    function getRecord(appId: string, collection: string, recordId: string): SpaceRecord {
        const id = assertAppExists(appId);
        const recId = assertRecordId(recordId);
        const found = readCollection(id, collection).find((r) => r.id === recId);
        if (!found) {
            throw new SpaceNotFoundError(`集合 "${collection}" 中不存在记录 "${recId}"`);
        }
        return found;
    }

    function createRecord(
        appId: string,
        collection: string,
        data: Record<string, unknown>,
        explicitId?: string,
    ): SpaceRecord {
        const id = assertAppExists(appId);
        const col = assertCollectionName(collection);
        const payload = normalizePlainObject(data, "data");
        const records = readCollection(id, col);
        const recId = explicitId !== undefined
            ? assertRecordId(explicitId)
            : (payload.id !== undefined ? assertRecordId(payload.id) : makeRecordId());
        if (records.some((r) => r.id === recId)) {
            throw new SpaceConflictError(`集合 "${col}" 中记录 "${recId}" 已存在`);
        }
        const ts = nowIso();
        const record: SpaceRecord = {
            ...payload,
            id: recId,
            createdAt: ts,
            updatedAt: ts,
        };
        records.push(record);
        commitCollectionChange(id, col, records);
        return record;
    }

    function updateRecord(
        appId: string,
        collection: string,
        recordId: string,
        patch: Record<string, unknown>,
        expectedUpdatedAt?: string,
    ): SpaceRecord {
        const id = assertAppExists(appId);
        const col = assertCollectionName(collection);
        const recId = assertRecordId(recordId);
        const payload = normalizePlainObject(patch, "data");
        delete payload.id;
        delete payload.createdAt;
        const records = readCollection(id, col);
        const idx = records.findIndex((r) => r.id === recId);
        if (idx === -1) {
            throw new SpaceNotFoundError(`集合 "${col}" 中不存在记录 "${recId}"`);
        }
        if (expectedUpdatedAt !== undefined && records[idx].updatedAt !== expectedUpdatedAt) {
            throw new SpaceConflictError("记录已由其他客户端修改，请重新读取");
        }
        const updated: SpaceRecord = {
            ...records[idx],
            ...payload,
            id: recId,
            createdAt: records[idx].createdAt,
            updatedAt: nextUpdatedAt(records[idx].updatedAt),
        };
        records[idx] = updated;
        commitCollectionChange(id, col, records);
        return updated;
    }

    function deleteRecord(appId: string, collection: string, recordId: string): { deleted: true; id: string } {
        const id = assertAppExists(appId);
        const col = assertCollectionName(collection);
        const recId = assertRecordId(recordId);
        const records = readCollection(id, col);
        const idx = records.findIndex((r) => r.id === recId);
        if (idx === -1) {
            throw new SpaceNotFoundError(`集合 "${col}" 中不存在记录 "${recId}"`);
        }
        records.splice(idx, 1);
        commitCollectionChange(id, col, records);
        return { deleted: true, id: recId };
    }

    function batchData(
        appId: string,
        ops: SpaceBatchOp[],
    ): { applied: number; collections: string[]; createdIds: string[] } {
        const id = assertAppExists(appId);
        if (!Array.isArray(ops) || ops.length === 0) {
            throw new SpaceValidationError("ops 必须是非空数组");
        }
        if (ops.length > MAX_BATCH_OPS) {
            throw new SpaceValidationError(`单次 batch 最多支持 ${MAX_BATCH_OPS} 条操作`);
        }

        const cache = new Map<string, SpaceRecord[]>();
        const loadCol = (col: string): SpaceRecord[] => {
            const validCol = assertCollectionName(col);
            let list = cache.get(validCol);
            if (!list) {
                list = readCollection(id, validCol).map((r) => structuredClone(r));
                cache.set(validCol, list);
            }
            return list;
        };

        const ts = nowIso();
        const createdIds: string[] = [];

        for (let i = 0; i < ops.length; i++) {
            const op = ops[i];
            if (!op || typeof op !== "object") {
                throw new SpaceValidationError(`ops[${i}] 无效`);
            }
            const list = loadCol(op.collection);
            if (op.op === "create") {
                const payload = normalizePlainObject(op.data, `ops[${i}].data`);
                const recId = op.id !== undefined
                    ? assertRecordId(op.id)
                    : (payload.id !== undefined ? assertRecordId(payload.id) : makeRecordId());
                if (list.some((r) => r.id === recId)) {
                    throw new SpaceConflictError(`ops[${i}]: 记录 "${recId}" 已存在`);
                }
                list.push({
                    ...payload,
                    id: recId,
                    createdAt: ts,
                    updatedAt: ts,
                });
                createdIds.push(recId);
            } else if (op.op === "update") {
                const recId = assertRecordId(op.id);
                const payload = normalizePlainObject(op.data, `ops[${i}].data`);
                delete payload.id;
                delete payload.createdAt;
                const idx = list.findIndex((r) => r.id === recId);
                if (idx === -1) {
                    throw new SpaceNotFoundError(`ops[${i}]: 集合 "${op.collection}" 中不存在记录 "${recId}"`);
                }
                list[idx] = {
                    ...list[idx],
                    ...payload,
                    id: recId,
                    createdAt: list[idx].createdAt,
                    updatedAt: nextUpdatedAt(list[idx].updatedAt),
                };
            } else if (op.op === "remove") {
                const recId = assertRecordId(op.id);
                const idx = list.findIndex((r) => r.id === recId);
                if (idx === -1) {
                    throw new SpaceNotFoundError(`ops[${i}]: 集合 "${op.collection}" 中不存在记录 "${recId}"`);
                }
                list.splice(idx, 1);
            } else if (op.op === "delete_where") {
                const whereObj = normalizePlainObject(op.where, `ops[${i}].where`);
                if (Object.keys(whereObj).length === 0) {
                    throw new SpaceValidationError(`ops[${i}].where 不能为空对象`);
                }
                const kept = list.filter((r) => !matchesWhere(r, whereObj));
                list.length = 0;
                list.push(...kept);
            } else {
                throw new SpaceValidationError(`ops[${i}]: 不支持的操作类型`);
            }
        }

        const touchedCollections = [...cache.keys()];
        // 写盘前快照受影响的集合文件与 manifest，任一步失败即逆序回滚，杜绝跨集合部分提交
        const snapshots: Array<{ file: string; existed: boolean; content?: Buffer }> = touchedCollections.map((col) => {
            const file = collectionPath(id, col);
            return existsSync(file)
                ? { file, existed: true, content: readFileSync(file) }
                : { file, existed: false };
        });
        const written: Array<{ file: string; existed: boolean; content?: Buffer }> = [];
        try {
            let idx = 0;
            for (const [col, list] of cache.entries()) {
                const snap = snapshots[idx++];
                writeCollection(id, col, list);
                written.push(snap);
            }
            touchManifestUpdatedAt(id);
        } catch (err) {
            for (let i = written.length - 1; i >= 0; i--) {
                const snap = written[i];
                try {
                    if (snap.existed && snap.content !== undefined) {
                        writeFileAtomicSync(snap.file, snap.content);
                    } else {
                        rmSync(snap.file, { force: true });
                    }
                } catch {
                    // best-effort rollback
                }
            }
            throw err;
        }
        return { applied: ops.length, collections: touchedCollections, createdIds };
    }

    function getAllKv(appId: string): Record<string, unknown> {
        const id = assertAppExists(appId);
        return readKvFile(id);
    }

    function getKv(appId: string, key: string): unknown {
        const id = assertAppExists(appId);
        const k = assertKvKey(key);
        const kv = readKvFile(id);
        return k in kv ? kv[k] : null;
    }

    function setKv(appId: string, key: string, value: unknown): void {
        const id = assertAppExists(appId);
        const k = assertKvKey(key);
        const kv = readKvFile(id);
        kv[k] = value === undefined ? null : value;
        writeKvFile(id, kv);
    }

    function deleteKv(appId: string, key: string): void {
        const id = assertAppExists(appId);
        const k = assertKvKey(key);
        const kv = readKvFile(id);
        if (k in kv) {
            delete kv[k];
            writeKvFile(id, kv);
        }
    }

    return {
        ...createSpaceAssetStore({ appDirectory: appId => appDir(assertAppExists(appId)), persistFile }),
        rootDir,
        listApps,
        getApp,
        createApp,
        updateApp,
        listHistory,
        getVersion,
        restoreVersion,
        deleteApp,
        queryRecords,
        getRecord,
        createRecord,
        updateRecord,
        deleteRecord,
        batchData,
        getAllKv,
        getKv,
        setKv,
        deleteKv,
    };
}

let defaultStore: SpacesStore | undefined;

export function configureSpacesStore(opts: { dataDir: string }): SpacesStore {
    defaultStore = createSpacesStore(opts);
    return defaultStore;
}

export function getDefaultSpacesStore(): SpacesStore {
    if (!defaultStore) {
        throw new Error("Spaces store is not configured");
    }
    return defaultStore;
}
