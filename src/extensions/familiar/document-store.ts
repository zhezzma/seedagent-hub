import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionContext } from "@seedagent/sdk";
import { writeFileAtomicSync } from "../../shared/atomic-write.js";
import { getFamiliarContext } from "./ctx.js";
import { FAMILIAR_NAME_MAX_CHARS } from "./types.js";

const FILENAME = { identity: "IDENTITY.md", soul: "SOUL.md", user: "USER.md", memory: "MEMORY.md" } as const;
export type FamiliarDocumentId = keyof typeof FILENAME;
export interface FamiliarDocument { id: FamiliarDocumentId; content: string; revision: string }
export const FAMILIAR_DOCUMENT_MAX_CHARS = 100_000;
export const DEFAULT_IDENTITY = "Name: Dot\n";

export function isFamiliarDocumentId(value: unknown): value is FamiliarDocumentId {
    return typeof value === "string" && Object.hasOwn(FILENAME, value);
}

function documentPath(id: FamiliarDocumentId, ctx: ExtensionContext): string {
    if (!isFamiliarDocumentId(id)) throw new Error("Unknown familiar document");
    return join(ctx.paths.dataDir, FILENAME[id]);
}

function readBounded(path: string): string | undefined {
    let stat;
    try { stat = lstatSync(path); }
    catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
        throw err;
    }
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > FAMILIAR_DOCUMENT_MAX_CHARS * 4 + 3) throw new Error("Invalid familiar document file");
    const bytes = readFileSync(path);
    if (bytes.length > FAMILIAR_DOCUMENT_MAX_CHARS * 4 + 3) throw new Error("Familiar document too large");
    const content = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    if (content.length > FAMILIAR_DOCUMENT_MAX_CHARS) throw new Error("Familiar document too large");
    return content;
}

/**
 * IDENTITY.md 里承载名字的那一行：按文档顺序取第一处（围栏代码块里的行不算），前面可以有说明引用块和 `# IDENTITY.md` 标题。
 * 认首行版式 `Name: 小宋`（initializeFamiliarDocuments 写出的形状）及常见字段写法 `- **Name:** 小宋`、`- **Name**: 小宋`；
 * 加粗必须成对，值里的 `**` 不会被当成标签吞掉。只线性地匹配前缀、值用 slice 取：相邻的空白量词接上值模式会在长空白行上立方级回溯。
 */
const NAME_PREFIX = /^[ \t]*(?:[-*+][ \t]+)?(?:Name:|\*\*Name:\*\*|\*\*Name\*\*:)[ \t]*/;
const FENCE = /^ *(`{3,}|~{3,})/;

interface NameLine { index: number; prefix: string; value: string }

/** 读取与改名共用同一次查找：命中行的序号、匹配到的前缀、去掉前缀后的原始值。 */
function findNameLine(content: string): NameLine | undefined {
    // readBounded 解码时保留 BOM（ignoreBOM: true），文件可能以 U+FEFF 开头。
    const lines = content.replace(/^\uFEFF/, "").split(/\r?\n/);
    let fence: string | undefined;
    for (const [index, line] of lines.entries()) {
        const marker = FENCE.exec(line)?.[1];
        if (marker !== undefined) {
            const rest = line.slice(line.indexOf(marker) + marker.length);
            if (fence === undefined) {
                // Opening fence; CommonMark forbids a backtick in a backtick fence's info string.
                if (marker.charAt(0) !== "`" || !rest.includes("`")) fence = marker;
            } else if (marker.charAt(0) === fence.charAt(0) && marker.length >= fence.length && !rest.trim()) {
                fence = undefined; // closing fence: same marker, at least as long, nothing after it
            }
            continue;
        }
        if (fence !== undefined) continue;
        const prefix = NAME_PREFIX.exec(line)?.[0];
        if (prefix !== undefined) return { index, prefix, value: line.slice(prefix.length) };
    }
    return undefined;
}

function checkedName(value: string): string {
    const name = value.trim();
    if (!name || name.length > FAMILIAR_NAME_MAX_CHARS || /[\x00-\x1f\x7f]/.test(name)) {
        throw new Error(`IDENTITY.md needs a name line such as \`Name: Dot\` or \`- **Name:** Dot\` (1–${FAMILIAR_NAME_MAX_CHARS} characters, no control characters)`);
    }
    return name;
}

export function identityName(content: string): string {
    // 第一处名字行就是名字，即使它的值是空的，也不越过它去读后面的行。
    return checkedName(findNameLine(content)?.value ?? "");
}

function validateContent(id: FamiliarDocumentId, content: string): void {
    if (typeof content !== "string" || content.length > FAMILIAR_DOCUMENT_MAX_CHARS || content.includes("\0")) {
        throw new Error("Invalid familiar document content or size");
    }
    if (Buffer.from(content, "utf8").toString("utf8") !== content) throw new Error("Invalid Unicode in familiar document");
    if (id === "identity") identityName(content);
}

function snapshot(id: FamiliarDocumentId, content: string): FamiliarDocument {
    return { id, content, revision: createHash("sha256").update(content).digest("hex") };
}

/** Create missing files only. A partially interrupted migration resumes without overwriting any completed document. */
export function initializeFamiliarDocuments(
    seed: { name: string; instructions: string },
    ctx: ExtensionContext = getFamiliarContext(),
): void {
    const oldName = seed.name;
    const name = oldName.replace(/[\x00-\x1f\x7f]/g, " ").trim().slice(0, FAMILIAR_NAME_MAX_CHARS) || "Dot";
    const identity = `Name: ${name}\n` + (name !== oldName ? `\nLegacy name: ${JSON.stringify(oldName)}\n` : "");
    const legacyPersona = join(ctx.paths.dataDir, "memory", "persona.md");
    const defaults: Record<FamiliarDocumentId, string> = {
        identity,
        soul: seed.instructions,
        user: "",
        memory: "",
    };
    const missing: FamiliarDocumentId[] = [];
    for (const id of Object.keys(FILENAME) as FamiliarDocumentId[]) {
        const existing = readBounded(documentPath(id, ctx));
        if (existing === undefined) missing.push(id);
        else validateContent(id, existing);
    }
    if (missing.includes("user")) defaults.user = readBounded(legacyPersona) ?? "";
    for (const id of missing) validateContent(id, defaults[id]);
    mkdirSync(ctx.paths.dataDir, { recursive: true });
    for (const id of missing) writeFileAtomicSync(documentPath(id, ctx), defaults[id], { windowsRetry: {} });
}

export function readFamiliarDocument(id: FamiliarDocumentId, ctx: ExtensionContext = getFamiliarContext()): FamiliarDocument {
    const content = readBounded(documentPath(id, ctx));
    if (content === undefined) throw new Error("Familiar document is missing");
    validateContent(id, content);
    return snapshot(id, content);
}

export class FamiliarDocumentConflict extends Error {
    constructor() { super("Document changed; reload the current revision before saving"); }
}

export function writeFamiliarDocument(
    id: FamiliarDocumentId, content: string, revision: string, ctx: ExtensionContext = getFamiliarContext(),
): FamiliarDocument {
    validateContent(id, content);
    const current = readFamiliarDocument(id, ctx);
    if (revision !== current.revision) throw new FamiliarDocumentConflict();
    if (content === current.content) return current;
    writeFileAtomicSync(documentPath(id, ctx), content, { windowsRetry: {} });
    return snapshot(id, content);
}

/** Initial binding only; identity text remains the sole authoritative name. */
export function replaceIdentityName(name: string, ctx: ExtensionContext): void {
    const next = checkedName(name); // HTTP 边界：带换行的名字会把多余的行写进文件
    const current = readFamiliarDocument("identity", ctx);
    const found = findNameLine(current.content);
    if (!found) throw new Error("IDENTITY.md lost its name line; refusing to rename"); // readFamiliarDocument just validated one
    // Keep the line's own form and the file's line endings: a bare `Name: X` stays bare, a list field stays a list field.
    const eol = current.content.includes("\r\n") ? "\r\n" : "\n";
    const lines = current.content.replace(/^\uFEFF/, "").split(/\r?\n/);
    lines[found.index] = found.prefix + next;
    writeFamiliarDocument("identity", lines.join(eol), current.revision, ctx);
}
