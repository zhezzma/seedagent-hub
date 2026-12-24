/** Local opt-in and request ownership only. Message/answer bodies stay in native conversations. */
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionContext } from "@seedagent/sdk";
import { writeFileAtomicSync } from "../../shared/atomic-write.js";

export class MessagingError extends Error {}
export type Identity = { agentId: string; agentCreatedAt: string; sessionId: string; rootCreatedAt: number; branchId: number };
export type RequestRow = { id: string; source: Identity; targetAgentId: string; targetAgentCreatedAt: string;
    target?: Identity; inputDigest: string; createdAt: number };
export const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
export const validId = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
function read(path: string): unknown {
    try { return JSON.parse(readFileSync(path, "utf8")); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw error; }
}
function object(value: unknown): value is Record<string, unknown> { return !!value && typeof value === "object" && !Array.isArray(value); }
function identity(value: unknown): value is Identity {
    return object(value) && typeof value.agentId === "string" && typeof value.agentCreatedAt === "string" &&
        typeof value.sessionId === "string" && Number.isSafeInteger(value.rootCreatedAt) && Number(value.rootCreatedAt) > 0 &&
        Number.isSafeInteger(value.branchId) && Number(value.branchId) > 0;
}
export class AgentMessagingStore {
    constructor(private readonly ctx: ExtensionContext) {}
    private write(path: string, value: unknown) { writeFileAtomicSync(path, JSON.stringify(value) + "\n", { windowsRetry: {} }); }
    private requestPath(id: string) {
        if (!validId(id)) throw new Error("Invalid request id");
        return join(this.ctx.paths.dataDir, "requests", id + ".json");
    }
    get(id: string): RequestRow | undefined {
        const raw = read(this.requestPath(id));
        if (raw === undefined) return undefined;
        if (!object(raw) || raw.id !== id || !identity(raw.source) || typeof raw.targetAgentId !== "string" ||
            typeof raw.targetAgentCreatedAt !== "string" || !validId(raw.inputDigest) || !Number.isFinite(raw.createdAt) ||
            (raw.target !== undefined && (!identity(raw.target) || raw.target.agentId !== raw.targetAgentId || raw.target.agentCreatedAt !== raw.targetAgentCreatedAt)))
            throw new Error("Invalid messaging request storage");
        return raw as RequestRow;
    }
    put(row: RequestRow) {
        mkdirSync(join(this.ctx.paths.dataDir,"requests"), { recursive:true });
        this.write(this.requestPath(row.id), row);
    }
}
