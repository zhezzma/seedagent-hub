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

export function identityName(content: string): string {
    const first = content.split(/\r?\n/, 1)[0];
    const name = /^Name:[ \t]*(.+)$/.exec(first)?.[1]?.trim();
    if (!name || name.length > FAMILIAR_NAME_MAX_CHARS || /[\x00-\x1f\x7f]/.test(name)) {
        throw new Error("IDENTITY.md must begin with Name: followed by 1–32 characters on one line");
    }
    return name;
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
    const current = readFamiliarDocument("identity", ctx);
    const end = current.content.indexOf("\n");
    const content = `Name: ${name}\n` + (end < 0 ? "" : current.content.slice(end + 1));
    writeFamiliarDocument("identity", content, current.revision, ctx);
}
