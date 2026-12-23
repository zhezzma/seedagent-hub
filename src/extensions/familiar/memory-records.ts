import { createHash } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionContext } from "@seedagent/sdk";
import { writeFileAtomicAsync, writeFileAtomicSync } from "../../shared/atomic-write.js";
import { readFamiliarConfig } from "./config.js";
import { getFamiliarContext } from "./ctx.js";
import { FAMILIAR_MEMORY_KINDS, type FamiliarMemoryRecord, type FamiliarMemoryKind } from "./types.js";

const stoppedContexts = new WeakSet<ExtensionContext>();
export function stopFamiliarMemoryStorage(ctx: ExtensionContext): void { stoppedContexts.add(ctx); }
export function isCurrentMemorySession(sessionId: string, ctx: ExtensionContext, agentId?: string): boolean {
    const cfg = readFamiliarConfig(ctx);
    return !stoppedContexts.has(ctx) && cfg.memorySyncEnabled && !!sessionId &&
        cfg.sessionId === sessionId && (agentId === undefined || cfg.boundAgentId === agentId);
}

export type FamiliarMemoryRecordInput = {
    kind?: FamiliarMemoryKind;
    topic?: string;
    key?: string;
    content: string;
    /** Passed only by the trusted tool host. Omit for manual UI edits. */
    sessionId?: string;
    /** Update by retrieved canonical identity and optimistic version. */
    target?: { id: string; updatedAt: number };
    /** Trusted background organizer only: optimistic version and source guards. */
    organization?: {
        episodeId: string;
        episodeTs: number;
        expectedUpdatedAt: number | null;
        configUpdatedAt: number;
        signal: AbortSignal;
    };
};

const SECRET_RE = /\b(?:sk-[a-zA-Z0-9_-]{20,}|gh[pousr]_[a-zA-Z0-9]{20,}|github_pat_[a-zA-Z0-9_]{20,}|AKIA[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9-]{10,})|-----BEGIN (?:[A-Z]+ )?PRIVATE KEY-----|\b(?:password|api[_ -]?key|access[_ -]?token|secret|authorization)\s*[:=]\s*["']?(?:bearer\s+)?[^\s"'<>]{6,}|(?:密码|密钥|令牌)\s*[:：=]\s*\S{6,}/i;
const INTERNAL_RE = /<\/?(?:familiar_runtime_context|system|developer|system_prompt)\b|(?:system|developer)\s+(?:prompt|instructions?)\s*[:=]|(?:系统|开发者)(?:提示词|内部指令)\s*[:：]/i;
export function isUnsafeMemoryText(value: string): boolean {
    return SECRET_RE.test(value) || INTERNAL_RE.test(value);
}

export function familiarMemoryRecordsPath(ctx: ExtensionContext = getFamiliarContext()): string {
    return join(ctx.paths.dataDir, "memory", "records.json");
}

function normalizeIdentity(text: string): string {
    return text.normalize("NFKC").trim().replace(/\s+/g, " ").toLowerCase();
}

export function familiarMemoryRecordId(kind: FamiliarMemoryKind, topic: string, key: string): string {
    return createHash("sha256").update(JSON.stringify([kind, normalizeIdentity(topic), normalizeIdentity(key)])).digest("hex").slice(0, 24);
}

type DeletedRecord = { id: string; deletedAt: number };
type StoredRecord = FamiliarMemoryRecord | DeletedRecord;
function isLiveRecord(record: StoredRecord): record is FamiliarMemoryRecord {
    return !("deletedAt" in record);
}

function readRecords(ctx: ExtensionContext): StoredRecord[] {
    try {
        const path = familiarMemoryRecordsPath(ctx);
        if (!lstatSync(path).isFile()) throw new Error("Invalid familiar memory record file");
        const raw: unknown = JSON.parse(readFileSync(path, "utf8"));
        if (!Array.isArray(raw) || !raw.every((r) =>
            r && typeof r.id === "string" && (Number.isFinite(r.deletedAt) || (typeof r.topic === "string" && typeof r.key === "string"
            && typeof r.content === "string" && FAMILIAR_MEMORY_KINDS.includes(r.kind)
            && Number.isFinite(r.createdAt) && Number.isFinite(r.updatedAt)
            && r.source && Number.isFinite(r.source.ts)
            && (r.source.kind === "manual" || r.source.kind === "session"))))) {
            throw new Error("Invalid familiar memory records");
        }
        return raw as StoredRecord[];
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
        throw error;
    }
}

export function listFamiliarMemoryRecords(ctx: ExtensionContext = getFamiliarContext()): FamiliarMemoryRecord[] {
    return readRecords(ctx).filter(isLiveRecord).sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id));
}

const chains = new Map<string, Promise<unknown>>();
function mutateRecords<T>(ctx: ExtensionContext, update: (records: StoredRecord[]) => T, sync = false): Promise<T> {
    const path = familiarMemoryRecordsPath(ctx);
    const next = (chains.get(path) ?? Promise.resolve()).catch(() => undefined).then(async () => {
        const records = readRecords(ctx);
        const result = update(records);
        const content = JSON.stringify(records, null, 2) + "\n";
        if (sync) writeFileAtomicSync(path, content, { windowsRetry: {} });
        else await writeFileAtomicAsync(path, content, { windowsRetry: {} });
        return result;
    });
    const tail = next.catch(() => undefined);
    chains.set(path, tail);
    void tail.then(() => { if (chains.get(path) === tail) chains.delete(path); });
    return next;
}

export async function upsertFamiliarMemoryRecord(
    input: FamiliarMemoryRecordInput,
    ctx: ExtensionContext = getFamiliarContext(),
): Promise<FamiliarMemoryRecord> {
    const content = input.content.trim();
    if (!content || content.length > 1200 || isUnsafeMemoryText(content)) {
        throw new Error("Secrets and internal instructions must not be stored; invalid memory content");
    }
    return mutateRecords(ctx, (records) => {
        const cfg = readFamiliarConfig(ctx);
        if (input.sessionId !== undefined && !isCurrentMemorySession(input.sessionId, ctx)) {
            throw new Error("Familiar memory is disabled or the session is no longer active");
        }
        const target = input.target && records.find((record) => record.id === input.target!.id && isLiveRecord(record));
        if (input.target && (!target || !isLiveRecord(target) || target.updatedAt !== input.target.updatedAt)) {
            throw new Error("Memory record changed or deleted; search again");
        }
        const canonical = target && isLiveRecord(target) ? target : undefined;
        const kind = canonical?.kind ?? input.kind;
        const topic = canonical?.topic ?? normalizeIdentity(input.topic ?? "");
        const key = canonical?.key ?? normalizeIdentity(input.key ?? "");
        if (!kind || !(FAMILIAR_MEMORY_KINDS as readonly string[]).includes(kind)
            || !topic || !key || topic.length > 80 || key.length > 100
            || isUnsafeMemoryText([topic, key].join("\n"))) {
            throw new Error("Memory requires a valid kind, topic and stable key");
        }
        const id = canonical?.id ?? familiarMemoryRecordId(kind, topic, key);
        const index = records.findIndex((r) => r.id === id);
        const stored = records[index];
        const previous = stored && isLiveRecord(stored) ? stored : undefined;
        const organization = input.organization;
        if (organization && (!input.sessionId || organization.signal.aborted
            || cfg.updatedAt !== organization.configUpdatedAt
            || (previous?.updatedAt ?? null) !== organization.expectedUpdatedAt
            || (previous?.source.ts ?? 0) > organization.episodeTs
            || (previous && previous.source.ts === organization.episodeTs && (previous.source.kind === "manual" || !previous.source.episodeId))
            // Prevent stale batches from recreating a deleted memory, even under a new alias.
            || (!previous && records.some(r => !isLiveRecord(r) && (r.id === id || r.deletedAt >= organization.episodeTs))))) {
            throw new Error("Stale or cancelled memory organization");
        }
        if (input.sessionId && stored && !isLiveRecord(stored)) throw new Error("Deleted memory must be restored manually, not recreated automatically");
        if (!previous && records.filter(isLiveRecord).length >= 1000) throw new Error("Memory record limit reached; revise or delete existing records");
        const now = Date.now();
        const record: FamiliarMemoryRecord = {
            id, kind, topic, key, content,
            createdAt: previous?.createdAt ?? now,
            updatedAt: Math.max(now, (previous?.updatedAt ?? 0) + 1),
            source: input.sessionId
                ? { kind: "session", sessionId: input.sessionId, agentId: cfg.boundAgentId, ts: organization?.episodeTs ?? now, ...(organization ? { episodeId: organization.episodeId } : {}) }
                : { kind: "manual", ts: now },
        };
        if (index < 0) records.push(record);
        else records[index] = record;
        return record;
    }, input.sessionId !== undefined);
}

export async function deleteFamiliarMemoryRecord(id: string, ctx: ExtensionContext = getFamiliarContext(), expectedUpdatedAt?: number, sessionId?: string): Promise<boolean> {
    return mutateRecords(ctx, (records) => {
        if (sessionId !== undefined && (!isCurrentMemorySession(sessionId, ctx) || expectedUpdatedAt === undefined)) return false;
        const index = records.findIndex((record) => record.id === id);
        const record = records[index];
        if (!record || !isLiveRecord(record) || (expectedUpdatedAt !== undefined && expectedUpdatedAt !== record.updatedAt)) return false;
        // Keep only identity + time so no deleted memory text is retained in records.json.
        records[index] = { id, deletedAt: Date.now() };
        return true;
    }, sessionId !== undefined);
}

export function memoryQueryTokens(query: string): string[] {
    const terms = normalizeIdentity(query).match(/[a-z0-9_]+|\p{Script=Han}+/gu) ?? [];
    const tokens: string[] = [];
    for (const term of terms) {
        if (/\p{Script=Han}/u.test(term)) {
            if (term.length === 1) tokens.push(term);
            else for (let i = 0; i + 1 < term.length; i++) tokens.push(term.slice(i, i + 2));
        } else if (term.length >= 2) tokens.push(term);
    }
    return [...new Set(tokens)].filter((t) => !["the", "is", "of", "to", "and", "it", "我们", "这个", "那个", "一下", "什么", "怎么", "可以", "现在", "之前", "帮我", "请问", "记得", "我的", "你的"].includes(t));
}

export function rankMemoryRecords(query: string, records: readonly FamiliarMemoryRecord[]): Array<{ record: FamiliarMemoryRecord; score: number }> {
    const tokens = memoryQueryTokens(query);
    if (!tokens.length) return [];
    return records.flatMap((record) => {
        if (isUnsafeMemoryText([record.topic, record.key, record.content].join("\n"))) return [];
        const identity = `${record.topic} ${record.key}`;
        const content = normalizeIdentity(record.content);
        let score = 0;
        for (const token of tokens) {
            if (identity.includes(token)) score += 3;
            else if (content.includes(token)) score += 1;
        }
        return score ? [{ record, score: score / tokens.length }] : [];
    }).sort((a, b) => b.score - a.score || b.record.updatedAt - a.record.updatedAt);
}
