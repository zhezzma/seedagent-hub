/** Scope from native tool invocation and docs, never from model-chosen source ids. */
import type { Context } from "@earendil-works/chord/context";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { CompactionEntry, ResetEntry, type ConversationId, type EntryRecord, type ToolExecutionApi, type Tx } from "@earendil-works/pi-durable";
import { decodeSessionId, encodeSessionId, type ExtensionContext } from "@seedagent/sdk";
import { MessagingError, type Identity } from "./store.js";
export function agentIdentity(ctx: ExtensionContext, id: string) {
    if (typeof id !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(id) || !ctx.agents.has(id)) return undefined;
    const cfg = ctx.agents.load(id);
    if (cfg.internal || typeof cfg.createdAt !== "string" || !cfg.createdAt) return undefined;
    return { agentId:id, agentCreatedAt:cfg.createdAt, name:ctx.agents.getDisplayName(id) || id, disabled:ctx.agents.isExtensionDisabled(ctx.id,id), acceptsMessages:cfg.acceptAgentMessages===true, sharesHistory:cfg.shareHistoryWithOtherAgents===true };
}
function ordinary(meta: Record<string,unknown> | undefined, root: ConversationId): meta is Record<string,unknown> {
    return !!meta && meta.ownerSessionId === String(root) && !meta.deleted && !meta.archivedAt &&
        (!meta.origin || typeof meta.origin === "object" && !Object.keys(meta.origin).length);
}
export function ordinaryDetail(detail: Record<string,unknown> | undefined, agentId: string): boolean {
    return !!detail && detail.agentId === agentId && detail.sessionCategory === "default" && !detail.ownerDisabled &&
        !detail.hiddenFromListings && !detail.archived && !detail.deleted;
}
export function peerMeta(entry: EntryRecord | undefined): Record<string,unknown> | undefined {
    if (entry?.kind !== "seed.message" || entry.data === null || typeof entry.data !== "object" || Array.isArray(entry.data)) return undefined;
    const data = entry.data as Record<string,unknown>;
    if (data.role !== "user" || !data.meta || typeof data.meta !== "object" || Array.isArray(data.meta)) return undefined;
    const marker = (data.meta as Record<string,unknown>).a2a;
    return marker && typeof marker === "object" && !Array.isArray(marker) ? marker as Record<string,unknown> : undefined;
}
async function inspect(ctx: ExtensionContext, tx: Tx, root: ConversationId,
    agent: NonNullable<ReturnType<typeof agentIdentity>>, context: Context, exactBranch?: ConversationId, requireDocked = true): Promise<Identity | undefined> {
    const rootRecord = await tx.conversation(root);
    if (!rootRecord || rootRecord.owner) return undefined;
    const rootMeta = await ctx.sessions.readMeta(tx as never,root,context);
    if (!ordinary(rootMeta,root) || !Number.isSafeInteger(rootMeta.createdAt) || Number(rootMeta.createdAt) <= 0) return undefined;
    const docked = Number(rootMeta.activeConversationId ?? root);
    if (!Number.isSafeInteger(docked) || docked <= 0) return undefined;
    const branch = exactBranch ?? docked as ConversationId;
    if (requireDocked && Number(branch) !== docked) return undefined;
    const branchRecord = await tx.conversation(branch);
    if (!branchRecord || branchRecord.owner) return undefined;
    const branchMeta = branch === root ? rootMeta : await ctx.sessions.readMeta(tx as never,branch,context);
    if (!ordinary(branchMeta,root)) return undefined;
    return {agentId:agent.agentId,agentCreatedAt:agent.agentCreatedAt,sessionId:encodeSessionId(agent.agentId,root),rootCreatedAt:Number(rootMeta.createdAt),branchId:Number(branch)};
}
async function latestPeer(tx: Tx, branchId: ConversationId): Promise<boolean> {
    // Current visible input, not arbitrary text/old peer history. A later real user input starts a new authorization context.
    let cursor: Awaited<ReturnType<Tx["scanEntries"]>>["next"];
    do {
        const page = await tx.scanEntries({conversationId:branchId,order:"descending"},64,cursor);
        for (const entry of page.items) {
            if (entry.kind === CompactionEntry.kind) continue; // Native summary is not an input or authority.
            if (entry.kind === ResetEntry.kind) return true; // A reset never inherits the previous owner authority.
            if (peerMeta(entry)) return true;
            if (entry.model?.some(message=>message.role === "user")) return entry.kind !== "pi.user";
        }
        cursor = page.next;
    } while (cursor !== undefined);
    return true; // No native user input can be established.
}
export async function sourceScope(ctx: ExtensionContext, api: ToolExecutionApi, context: Context, sending = false): Promise<Identity> {
    const id = await ctx.sessions.readAgentId(api,context);
    const agent = id && agentIdentity(ctx,id);
    if (!agent || agent.disabled) throw new MessagingError("Only an enabled ordinary agent session can use Agent messaging");
    const root = await ctx.sessions.resolveSessionScopeId(api,api.conversationId,context);
    const scope = await api.commit(async tx=>{
        const source = await inspect(ctx,tx,root,agent,context,api.conversationId);
        if (!source) return undefined;
        if (sending && await latestPeer(tx,api.conversationId)) throw new MessagingError("A non-human input cannot authorize another Agent exchange or history lookup; reply normally or wait for a real user instruction");
        return source;
    },context);
    if (!scope || !ordinaryDetail(await ctx.sessions.getSessionDetail(scope.sessionId),scope.agentId)) throw new MessagingError("Only a live ordinary docked session can use Agent messaging");
    const current = agentIdentity(ctx,scope.agentId);
    if (!current || current.disabled || current.agentCreatedAt !== scope.agentCreatedAt) throw new MessagingError("Source agent is unavailable");
    return scope;
}
export async function inspectTarget<T>(ctx: ExtensionContext, sessionId: string, agentId: string,
    read: (scope: Identity, tx: Tx)=>Promise<T>, original?: Identity): Promise<T | undefined> {
    const ref = decodeSessionId(sessionId);
    const agent = agentIdentity(ctx,agentId);
    if (!ref || ref.agentId !== agentId || !agent || agent.disabled ||
        !ordinaryDetail(await ctx.sessions.getSessionDetail(sessionId),agentId)) return undefined;
    return ctx.sessions.withSessionDocs(sessionId,async (harness,root)=>harness.commit(async tx=>{
        const current = agentIdentity(ctx,agentId);
        if (!current || current.disabled || current.agentCreatedAt !== agent.agentCreatedAt) return undefined;
        const scope = await inspect(ctx,tx,root,current,BACKGROUND_CONTEXT,original?.branchId as ConversationId|undefined,!original);
        if (!scope || original && (scope.agentCreatedAt !== original.agentCreatedAt || scope.rootCreatedAt !== original.rootCreatedAt || scope.branchId !== original.branchId)) return undefined;
        return read(scope,tx);
    },BACKGROUND_CONTEXT));
}
