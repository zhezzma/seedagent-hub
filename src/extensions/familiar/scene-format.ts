/**
 * scene-format.ts — 陪伴精灵场景记忆（scene_blocks/*.md）的 META 头格式解析、序列化与文件名规范化。
 *
 * 约定：
 * - META 块使用 `-----META-START-----` / `-----META-END-----` 定界，避免与 Markdown 正文 `---` 冲突；
 * - 缺少合法 META 块或缺少 `origin` 的存量 `.md` 一律判定为 `origin: "manual"`、`version: 0`，
 *   确保历史手工文件永远不会被后台自动整理覆写或合并；
 * - 读取端兼容 UTF-8 BOM 与 CRLF，自动写入统一无 BOM UTF-8 + LF；
 * - 所有解析与规范化函数保持严格线性复杂度 O(n)，避免恶意长输入触发正则回溯。
 */
import {
    FAMILIAR_SCENE_SOURCE_ID_LIMIT,
    type FamiliarSceneMeta,
    type FamiliarSceneOrigin,
} from "./types.js";

export const SCENE_META_START = "-----META-START-----";
export const SCENE_META_END = "-----META-END-----";
export const SCENE_SOURCE_ID_RE = /^[a-zA-Z0-9_-]{1,64}$/;

const FORBIDDEN_DELIMITER_RE = /-----META-(?:START|END)-----|<\/?familiar_runtime_context\b/i;
const WINDOWS_RESERVED_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;
const MAX_FILENAME_RAW_INPUT = 512;

export interface ParsedSceneBlock {
    meta: FamiliarSceneMeta;
    body: string;
}

export function stripUtf8Bom(raw: string): string {
    return raw.startsWith("\uFEFF") ? raw.slice(1) : raw;
}

export function decodeSceneBytes(bytes: Uint8Array): string {
    const content = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    if (content.includes("\0")) {
        throw new Error("Scene file contains NUL character");
    }
    return content;
}

export function hasForbiddenSceneDelimiter(value: string): boolean {
    return FORBIDDEN_DELIMITER_RE.test(value);
}

export function isValidSceneSourceId(value: string): boolean {
    return SCENE_SOURCE_ID_RE.test(value);
}

export function sanitizeMetaScalar(value: string, maxChars: number): string {
    return value
        .replace(/[\r\n\t]+/g, " ")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, maxChars);
}

export function normalizeSceneKeywords(raw: string | readonly string[] | undefined): string[] {
    const items = Array.isArray(raw)
        ? raw
        : typeof raw === "string"
            ? raw.split(/[,，;；]+/)
            : [];
    const seen = new Set<string>();
    const out: string[] = [];
    for (const item of items) {
        if (typeof item !== "string") continue;
        const cleaned = sanitizeMetaScalar(item, 40);
        if (!cleaned) continue;
        const lower = cleaned.toLowerCase();
        if (seen.has(lower)) continue;
        seen.add(lower);
        out.push(cleaned);
        if (out.length >= 15) break;
    }
    return out;
}

export function normalizeSourceIds(raw: string | readonly string[] | undefined, limit = FAMILIAR_SCENE_SOURCE_ID_LIMIT): string[] {
    const items = Array.isArray(raw)
        ? raw
        : typeof raw === "string"
            ? raw.split(/[,，\s]+/)
            : [];
    const seen = new Set<string>();
    const out: string[] = [];
    for (const item of items) {
        if (typeof item !== "string") continue;
        const cleaned = item.trim();
        if (!SCENE_SOURCE_ID_RE.test(cleaned) || seen.has(cleaned)) continue;
        seen.add(cleaned);
        out.push(cleaned);
    }
    return out.length > limit ? out.slice(-limit) : out;
}

export function mergeSourceIds(
    existing: readonly string[],
    incoming: readonly string[],
    limit = FAMILIAR_SCENE_SOURCE_ID_LIMIT,
): string[] {
    return normalizeSourceIds([...existing, ...incoming], limit);
}

export function extractBodyTitle(filename: string, body: string): string {
    // 使用 [ \t]* 而非 \s*，禁止跨换行回溯（纯换行长文本保持 O(n)）
    const match = /^[ \t]*#[ \t]+(.+)$/m.exec(body);
    if (match?.[1]?.trim()) return sanitizeMetaScalar(match[1], 80);
    return filename.replace(/\.md$/i, "");
}

export function makeSceneExcerpt(body: string, maxChars = 140): string {
    const cleaned = body
        .replace(/^[ \t]*#+[ \t]*/gm, "")
        .replace(/\s+/g, " ")
        .trim();
    if (cleaned.length <= maxChars) return cleaned;
    return `${cleaned.slice(0, maxChars).trimEnd()}…`;
}

function parseNonNegativeInt(raw: string | undefined, fallback: number): number {
    if (!raw) return fallback;
    const n = Number.parseInt(raw.trim(), 10);
    return Number.isSafeInteger(n) && n >= 0 ? n : fallback;
}

export function parseSceneBlock(raw: string, filename: string, fallbackIso = ""): ParsedSceneBlock {
    const cleaned = stripUtf8Bom(raw);
    const lines = cleaned.split(/\r?\n/);

    let startLine = -1;
    for (let i = 0; i < lines.length; i += 1) {
        const trimmed = lines[i]!.trim();
        if (!trimmed) continue;
        if (trimmed === SCENE_META_START) startLine = i;
        break;
    }

    let endLine = -1;
    if (startLine >= 0) {
        for (let i = startLine + 1; i < lines.length; i += 1) {
            if (lines[i]!.trim() === SCENE_META_END) {
                endLine = i;
                break;
            }
        }
    }

    if (startLine < 0 || endLine < 0) {
        const body = cleaned.trim();
        return {
            meta: {
                title: extractBodyTitle(filename, body),
                topic: "",
                keywords: [],
                summary: "",
                origin: "manual",
                heat: 0,
                version: 0,
                created: fallbackIso,
                updated: fallbackIso,
                sourceRecords: [],
                sourceEpisodes: [],
                sourceActivities: [],
                hasMeta: false,
            },
            body,
        };
    }

    const fields = new Map<string, string>();
    for (let i = startLine + 1; i < endLine; i += 1) {
        const line = lines[i]!;
        const colon = line.indexOf(":");
        if (colon <= 0) continue;
        const key = line.slice(0, colon).trim().toLowerCase();
        const value = line.slice(colon + 1).trim();
        if (key && !fields.has(key)) {
            fields.set(key, value);
        }
    }

    const body = lines.slice(endLine + 1).join("\n").trim();
    const rawOrigin = fields.get("origin")?.toLowerCase();
    // 缺省或非法的 origin 强制按 manual 处理，绝对保护手工与未知来源文件
    const origin: FamiliarSceneOrigin = rawOrigin === "auto" ? "auto" : "manual";
    const title = sanitizeMetaScalar(fields.get("title") || "", 80) || extractBodyTitle(filename, body);
    const topic = sanitizeMetaScalar(fields.get("topic") || "", 80);
    const keywords = normalizeSceneKeywords(fields.get("keywords"));
    const summary = sanitizeMetaScalar(fields.get("summary") || "", 200);
    const heat = parseNonNegativeInt(fields.get("heat"), origin === "auto" ? 1 : 0);
    const version = parseNonNegativeInt(fields.get("version"), 1);
    const created = sanitizeMetaScalar(fields.get("created") || "", 40) || fallbackIso;
    const updated = sanitizeMetaScalar(fields.get("updated") || "", 40) || fallbackIso || created;

    return {
        meta: {
            title,
            topic,
            keywords,
            summary,
            origin,
            heat,
            version,
            created,
            updated,
            sourceRecords: normalizeSourceIds(fields.get("source_records")),
            sourceEpisodes: normalizeSourceIds(fields.get("source_episodes")),
            sourceActivities: normalizeSourceIds(fields.get("source_activities")),
            hasMeta: true,
        },
        body,
    };
}

export function formatSceneBlock(
    meta: Omit<FamiliarSceneMeta, "hasMeta">,
    body: string,
): string {
    const title = sanitizeMetaScalar(meta.title, 80);
    const topic = sanitizeMetaScalar(meta.topic, 80);
    const keywords = normalizeSceneKeywords(meta.keywords);
    const summary = sanitizeMetaScalar(meta.summary, 200);
    const created = sanitizeMetaScalar(meta.created, 40) || new Date().toISOString();
    const updated = sanitizeMetaScalar(meta.updated, 40) || created;
    const sourceRecords = normalizeSourceIds(meta.sourceRecords);
    const sourceEpisodes = normalizeSourceIds(meta.sourceEpisodes);
    const sourceActivities = normalizeSourceIds(meta.sourceActivities);
    const normalizedBody = stripUtf8Bom(body).replace(/\r\n?/g, "\n").trim();

    const scalarFields = [title, topic, summary, created, updated, ...keywords, ...sourceRecords, ...sourceEpisodes, ...sourceActivities];
    if (scalarFields.some((v) => v.includes("\0") || hasForbiddenSceneDelimiter(v))) {
        throw new Error("Scene metadata contains forbidden delimiter or NUL character");
    }
    if (normalizedBody.includes("\0") || hasForbiddenSceneDelimiter(normalizedBody)) {
        throw new Error("Scene content contains forbidden delimiter or NUL character");
    }

    const headerLines = [
        SCENE_META_START,
        `title: ${title}`,
        `topic: ${topic}`,
        `keywords: ${keywords.join(", ")}`,
        `summary: ${summary}`,
        `origin: ${meta.origin === "auto" ? "auto" : "manual"}`,
        `heat: ${Math.max(0, Math.floor(meta.heat))}`,
        `version: ${Math.max(1, Math.floor(meta.version))}`,
        `created: ${created}`,
        `updated: ${updated}`,
    ];
    if (sourceRecords.length > 0) headerLines.push(`source_records: ${sourceRecords.join(", ")}`);
    if (sourceEpisodes.length > 0) headerLines.push(`source_episodes: ${sourceEpisodes.join(", ")}`);
    if (sourceActivities.length > 0) headerLines.push(`source_activities: ${sourceActivities.join(", ")}`);
    headerLines.push(SCENE_META_END);

    return `${headerLines.join("\n")}\n\n${normalizedBody}\n`;
}

function sliceUtf8Bytes(text: string, maxBytes: number): string {
    if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
    let out = "";
    let used = 0;
    for (const ch of text) {
        const b = Buffer.byteLength(ch, "utf8");
        if (used + b > maxBytes) break;
        out += ch;
        used += b;
    }
    return out;
}

function isSeparatorChar(ch: string): boolean {
    return ch === "-" || ch === "_" || ch === ".";
}

function trimEdgeSeparators(text: string): string {
    let start = 0;
    let end = text.length;
    while (start < end && isSeparatorChar(text[start]!)) start += 1;
    while (end > start && isSeparatorChar(text[end - 1]!)) end -= 1;
    return text.slice(start, end);
}

/**
 * 规范化场景文件名（严格线性 O(n)，无回溯正则）：
 * - 先按最后一个路径分隔符取 basename 并截断到 512 字符，避免超长恶意输入放大开销；
 * - 仅允许 ASCII 字母数字、CJK 汉字、`-`、`_`、`.`（不可点号开头）；
 * - 空白转 `-`，折叠连续及交替分隔符，线性指针裁剪首尾分隔符；
 * - 屏蔽 Windows 保留设备名，控制字符与字节长度，统一小写 `.md`。
 */
export function normalizeSceneFilename(raw: string): string {
    const str = String(raw ?? "");
    const lastSep = Math.max(str.lastIndexOf("/"), str.lastIndexOf("\\"));
    const base = (lastSep >= 0 ? str.slice(lastSep + 1) : str).trim().slice(0, MAX_FILENAME_RAW_INPUT);
    const stemRaw = base.toLowerCase().endsWith(".md") ? base.slice(0, -3) : base;

    let stem = stemRaw
        .normalize("NFKC")
        .replace(/[\s\u00A0\u3000]+/g, "-")
        .replace(/[^a-zA-Z0-9\p{Script=Han}._-]+/gu, "")
        // 折叠连续或交替出现的 - / _ / . 分隔符，杜绝 "-_-_" 退化
        .replace(/[-_]{2,}/g, "-")
        .replace(/\.{2,}/g, ".")
        .replace(/(?:\.-|-\.|\._|_\.)+/g, "-");

    stem = trimEdgeSeparators(stem);
    stem = trimEdgeSeparators(sliceUtf8Bytes(stem.slice(0, 60), 150));

    if (!stem || WINDOWS_RESERVED_RE.test(stem)) {
        stem = "scene";
    }
    return `${stem}.md`;
}
