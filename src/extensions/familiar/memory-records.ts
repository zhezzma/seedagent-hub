import { createHash } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionContext } from "@seedagent/sdk";
import { writeFileAtomicAsync, writeFileAtomicSync } from "../../shared/atomic-write.js";
import { readFamiliarConfig } from "./config.js";
import { getFamiliarContext } from "./ctx.js";
import { readFamiliarDocument } from "./document-store.js";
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
        snapshotVersions?: ReadonlyMap<string, number>;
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
    if (!content || isUnsafeMemoryText(content)) {
        throw new Error("Secrets and internal instructions must not be stored; invalid memory content");
    }
    if (content.length > 300) throw new Error("Memory content must be an atomic fact of at most 300 characters");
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
        if (!canonical && kind === "project" && /(?:^|[-_/.\s])(?:20\d{2}(?:[-_/.]\d{1,2}){1,2}|20\d{6}|\d{4}[-_/.]\d{1,2}[-_/.]\d{1,2})$/u.test(key)) {
            throw new Error("Use a stable project key without a date suffix; dates belong in the content");
        }
        // A model selecting a record must explicitly name its canonical identity;
        // an ID/version alone cannot authorize writing a different subject.
        if (input.sessionId && canonical && (input.kind !== canonical.kind
            || normalizeIdentity(input.topic ?? "") !== normalizeIdentity(canonical.topic)
            || normalizeIdentity(input.key ?? "") !== normalizeIdentity(canonical.key))) {
            throw new Error("Memory identity mismatch; use the retrieved kind, topic and key");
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
        if (organization && !previous && records.some(r => isLiveRecord(r)
            && ((organization.snapshotVersions && organization.snapshotVersions.get(r.id) !== r.updatedAt
                && (normalizeIdentity(r.topic) === normalizeIdentity(topic) || sameMemorySubject(r, topic, key, content)))
                || (r.source.ts > organization.episodeTs && sameMemorySubject(r, topic, key, content))))) {
            throw new Error("Related memory changed or is newer than this evidence; search again before creating an alias");
        }
        if (input.sessionId && stored && !isLiveRecord(stored)) throw new Error("Deleted memory must be restored manually, not recreated automatically");
        if (input.sessionId && previous && !input.target && !organization) {
            throw new Error("Existing memory requires the retrieved id and updated_at; search again");
        }
        if (input.sessionId && previous && !memoryRevisionRelated(previous, content)
            // A direct, versioned, canonical correction can replace a simple
            // scalar completely (e.g. city or name). Background extraction
            // never receives this exception.
            && !(input.target && !organization && isSimpleMemoryValue(previous.content) && isSimpleMemoryValue(content))) {
            throw new Error("Memory revision appears unrelated; preserve the original subject explicitly or create a different stable key");
        }
        if (input.sessionId && curatedContainsFact(ctx, content)) {
            throw new Error("This fact already exists in USER.md or MEMORY.md; do not duplicate curated documents");
        }
        if (input.sessionId && !previous && !isSimpleMemoryValue(content) && records.some(r => isLiveRecord(r)
            && normalizeIdentity(r.topic) === normalizeIdentity(topic)
            && normalizeIdentity(r.content) === normalizeIdentity(content))) {
            throw new Error("This fact already exists under another identity; search and reuse it");
        }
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

// Shared conservative lexical retrieval. A complete identity or full term can
// match by itself; otherwise require independent meaningful matches. Han
// bigrams are only evidence, never a single generic hit for a longer query.
const STOP_TERMS = new Set(["the", "is", "of", "to", "and", "it", "a", "an", "what", "how", "please", "help", "me", "my", "your", "this", "that", "我们", "这个", "那个", "一下", "什么", "怎么", "可以", "现在", "之前", "帮我", "请问", "记得", "我的", "你的", "继续", "已经", "是否", "需要", "完成", "处理", "进行", "问题", "提示", "成功", "失败", "了吗", "了没", "没有", "时候", "content", "new", "old", "result", "test"]);
function queryTerms(query: string): string[] {
    const cleaned = normalizeIdentity(query).replace(/这个|那个|怎么|什么|帮我|请问|一下|了吗|了没|是否|现在|之前|已经|继续|提示|成功|失败/gu, " ");
    return (cleaned.match(/[a-z0-9_]+|\p{Script=Han}+/gu) ?? []).filter(t => !STOP_TERMS.has(t));
}
export function memoryQueryTokens(query: string): string[] {
    const tokens: string[] = [];
    for (const term of queryTerms(query)) {
        if (/\p{Script=Han}/u.test(term)) {
            if (term.length <= 2) tokens.push(term);
            else for (let i = 0; i + 1 < term.length; i++) tokens.push(term.slice(i, i + 2));
        } else if (term.length >= 2) tokens.push(term);
    }
    return [...new Set(tokens)].filter(t => !STOP_TERMS.has(t));
}
function hasTerm(text: string, term: string): boolean {
    if (/\p{Script=Han}/u.test(term)) return text.includes(term);
    const words: string[] = text.match(/[a-z0-9_]+/g) ?? [];
    return words.includes(term);
}
export function memoryRelevance(query: string, identity: readonly string[], detail: string): { score: number; matchedTokens: string[] } {
    const tokens = memoryQueryTokens(query);
    if (!tokens.length) return { score: 0, matchedTokens: [] };
    const ids = identity.map(normalizeIdentity).filter(Boolean);
    const primary = ids.join(" ");
    const body = normalizeIdentity(detail);
    const terms = queryTerms(query);
    const matched = tokens.filter(t => hasTerm(primary, t) || hasTerm(body, t));
    const fullIdentity = ids.some(id => id.length >= 2 && (
        // A short exact identity/identity phrase is useful, even in a long sentence.
        id.length >= 3 && hasTerm(normalizeIdentity(query), id)
        || terms.length === 1 && terms[0] === id
    ));
    const completeQuery = terms.length === 1 && hasTerm(primary + " " + body, terms[0]!);
    const completeTerm = terms.some(t => t.length >= 3 && hasTerm(primary + " " + body, t));
    // Two overlapping Han bigrams from one 3-character phrase count as a
    // complete phrase, whereas an isolated shared generic bigram never does.
    const strong = fullIdentity || completeQuery || completeTerm || matched.length >= 2;
    if (!strong) return { score: 0, matchedTokens: [] };
    const weighted = matched.reduce((n, t) => n + (hasTerm(primary, t) ? 3 : 1), 0);
    return { score: weighted / tokens.length + (fullIdentity ? 2 : completeQuery ? 1 : 0), matchedTokens: matched };
}
function isSimpleMemoryValue(value: string): boolean {
    const raw = value.trim();
    if (raw.length > 24 || !/^[\p{L}\p{N} -]+$/u.test(raw)) return false;
    // A short bare value can legitimately belong to different subjects.
    // Recognize explicit subject/predicate assertions without claiming to
    // understand arbitrary prose; ambiguous values are never deduplicated.
    return !/.+(?:使用|采用|选择|偏好|改为|保持|需要|禁止|必须|包含|设置为|等于|跟随|启用|关闭|允许).+/u.test(raw)
        && !/\b(?:uses?|prefers?|requires?|is|are|must|has|have)\b/i.test(raw);
}
function sameMemorySubject(record: FamiliarMemoryRecord, topic: string, key: string, content: string): boolean {
    const sameTopic = normalizeIdentity(record.topic) === normalizeIdentity(topic);
    if (!sameTopic || (isSimpleMemoryValue(record.content) && isSimpleMemoryValue(content))) return false;
    const oldTokens = memoryQueryTokens(record.key);
    const newTokens = memoryQueryTokens(key);
    const sharedKey = oldTokens.some(t => t.length >= 3 && newTokens.includes(t));
    return sharedKey || memoryRevisionRelated(record, content);
}
function memoryRevisionRelated(previous: FamiliarMemoryRecord, next: string): boolean {
    if (normalizeIdentity(previous.content) === normalizeIdentity(next)) return true;
    // A replacement must keep the subject visible in the new assertion.
    // This is deliberately conservative, not a semantic model.
    const key = normalizeIdentity(previous.key);
    const body = normalizeIdentity(next);
    const anchored = key.length >= 2 && hasTerm(body, key);
    if (anchored) return true;
    const topic = normalizeIdentity(previous.topic);
    const before = normalizeIdentity(previous.content).split(topic).join(" ");
    const after = body.split(topic).join(" ");
    if (memoryRelevance(after, [], before).score > 0) return true;
    // Explicit corrections may replace the entire value (e.g. a person's
    // name). A shared, meaningful subject near both starts is enough here,
    // with the required canonical identity and optimistic version above.
    return memoryQueryTokens(before.slice(0, 24)).some(token =>
        /\p{Script=Han}/u.test(token) && token.length === 2 && after.slice(0, 24).includes(token));
}
export function rankMemoryRecords(query: string, records: readonly FamiliarMemoryRecord[]): Array<{ record: FamiliarMemoryRecord; score: number }> {
    const seen = new Set<string>();
    return [...records].sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id)).flatMap(record => {
        if (isUnsafeMemoryText([record.topic, record.key, record.content].join("\n"))) return [];
        const identity = familiarMemoryRecordId(record.kind, record.topic, record.key);
        if (seen.has(identity)) return [];
        seen.add(identity);
        const match = memoryRelevance(query, [record.topic, record.key], record.content);
        return match.score ? [{ record, score: match.score }] : [];
    }).sort((a, b) => b.score - a.score || b.record.updatedAt - a.record.updatedAt);
}
function curatedDocuments(ctx: ExtensionContext): Array<{ id: "user" | "memory"; content: string }> {
    return (["user", "memory"] as const).flatMap(id => {
        try {
            const content = readFamiliarDocument(id, ctx).content;
            return content.trim() && !isUnsafeMemoryText(content) ? [{ id, content }] : [];
        } catch { return []; }
    });
}
function curatedContainsFact(ctx: ExtensionContext, fact: string): boolean {
    if (isSimpleMemoryValue(fact)) return false;
    const normalized = normalizeIdentity(fact);
    // Exact whole-line/paragraph facts only; never reject a contradictory or
    // merely similar fact by fuzzy matching an authoritative document.
    return curatedDocuments(ctx).some(({ content }) => content.split(/\r?\n/).some(line =>
        normalizeIdentity(line.replace(/^\s*(?:[-*+]\s+|\d+\.\s+)/, "")) === normalized));
}
export function extractCuratedDedupHints(ctx: ExtensionContext): string[] {
    return curatedDocuments(ctx).map(({ id, content }) => {
        const headings = content.split(/\r?\n/).filter(line => /^[ \t]*#{1,3}[ \t]+/.test(line)).map(line => line.trim()).slice(0, 6);
        const summary = content.replace(/\s+/g, " ").trim().slice(0, 380);
        return `${id.toUpperCase()}.md: ${[headings.join(" | "), summary].filter(Boolean).join(" — ").slice(0, 760)}`;
    });
}
