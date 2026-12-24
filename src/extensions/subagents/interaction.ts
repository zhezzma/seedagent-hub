/** Parent-scoped user interaction with a managed background child. No ordinary child-chat route. */
import { BACKGROUND_CONTEXT as CTX } from "@earendil-works/chord/context";
import type { ConversationId, Cursor, Harness, SubmissionRecord, Tx } from "@earendil-works/pi-durable";
import { decodeSessionId } from "@seedagent/sdk";
import { BackgroundAgents, SubagentProfile, type BackgroundAgentEntry } from "./subagent-docs.js";
import { BackgroundAnchor, BackgroundReporter, collectAndEmitStatus, type ReporterInput } from "./background.js";
import { getSubagentContext } from "./ctx.js";
import { loadNoSubsessionExtensions, loadSubagentSkills, refreshSubagentInstructions, resolveInstalledExtensions } from "./executor.js";

type InteractionStatus = "accepted" | SubmissionRecord["status"];
type Receipt = Pick<SubmissionRecord, "id" | "conversationId" | "requestId" | "status" | "entry" | "answer" | "reason">;
export interface InteractionView {
    canSend: boolean;
    status?: InteractionStatus;
    requestId?: string;
    reporterId?: string;
    submission?: Receipt;
    /** Reporter ended before any native input was admitted. */
    reason?: string;
}
export interface InteractionInput { message: string; requestId: string; followUp?: boolean; }
type Result = { ok: true; view: InteractionView } | { ok: false; status: 400 | 404 | 409; error: string };
const missing = (): Result => ({ ok: false, status: 404, error: "Subagent interaction not found" });
const forbidden = (): Result => ({ ok: false, status: 409, error: "Only a currently managed background subagent can receive a message" });
function parseChildId(subId: string): ConversationId | undefined {
    const id = Number(subId);
    return Number.isSafeInteger(id) && id > 0 && String(id) === subId ? id as ConversationId : undefined;
}
export function validInteractionRequestId(value: unknown): value is string {
    return typeof value === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(value);
}
function nativeRequestId(requestId: string): string { return `bg-ui:${requestId}`; }
function receiptView(canSend: boolean, requestId: string, receipt: SubmissionRecord): InteractionView {
    const { id, conversationId, status, entry, answer, reason } = receipt;
    return { canSend, requestId, status, submission: {
        id, conversationId, requestId: receipt.requestId, status, entry, answer, reason,
    } };
}
type Scope = { rootId: ConversationId; childId: ConversationId; parentId: ConversationId; profile: NonNullable<Awaited<ReturnType<typeof getProfile>>>; agent?: BackgroundAgentEntry };
async function getProfile(harness: Harness, childId: ConversationId) {
    return harness.snapshot(SubagentProfile, childId, CTX);
}
async function resolveScope(harness: Harness, sessionId: string, parentId: ConversationId, childId: ConversationId): Promise<Scope | undefined> {
    const ctx = getSubagentContext();
    const ref = decodeSessionId(sessionId);
    if (!ref) return undefined;
    const rootId = ref.conversationId as ConversationId;
    const rootMeta = await ctx.sessions.readMeta(harness, rootId, CTX);
    if (!rootMeta || rootMeta.deleted || ctx.sessions.getOwnerSessionId(rootMeta, rootId) !== String(rootId)) return undefined;
    const profile = await getProfile(harness, childId);
    if (!profile?.subagentId || profile.parentSessionId !== sessionId || profile.parentAgentId !== ref.agentId) return undefined;
    const records = await harness.commit(async tx => {
        const root = await tx.conversation(rootId);
        const child = await tx.conversation(childId);
        const anchor = child?.owner ? await tx.task(child.owner.taskId) : undefined;
        return { root, child, anchor };
    }, CTX);
    if (!records.root || records.root.owner || !records.child) return undefined;
    const state = await harness.snapshot(BackgroundAgents, parentId, CTX);
    const agent = Object.values(state?.agents ?? {}).find(item => item.conversationId === String(childId)
        && item.subagentId === profile.subagentId);
    const canSend = !ctx.host.isShuttingDown() && !ctx.agents.isExtensionDisabled(ctx.id, ref.agentId)
        && profile.parentConversationId === String(parentId)
        && records.child.owner?.conversationId === parentId
        && records.anchor?.kind === BackgroundAnchor.definition.name && agent !== undefined;
    return { rootId, childId, parentId, profile, ...(canSend ? { agent } : {}) };
}
/** Native reporter input is retained even after settlement or pruning the small registry index. */
async function findReporter(tx: Tx, parentId: ConversationId, childId: ConversationId, requestId: string) {
    let cursor: Cursor | undefined;
    do {
        const page = await tx.scanTasks({ conversationId: parentId, kind: BackgroundReporter.definition.name, order: "descending" }, 64, cursor);
        const found = page.items.find(task => {
            const input = task.input as unknown as ReporterInput;
            return input?.conversationId === String(childId) && input.requestId === nativeRequestId(requestId);
        });
        if (found) return found;
        cursor = page.next;
    } while (cursor !== undefined);
    return undefined;
}
async function interactionReceipt(tx: Tx, scope: Scope, requestId: string): Promise<InteractionView | undefined> {
    const receipt = await tx.submissionByRequest(scope.childId, nativeRequestId(requestId));
    if (receipt) return receiptView(Boolean(scope.agent), requestId, receipt);
    const originalParent = Number(scope.profile.parentConversationId);
    if (!Number.isSafeInteger(originalParent) || originalParent <= 0) return undefined;
    const reporter = await findReporter(tx, originalParent as ConversationId, scope.childId, requestId);
    if (!reporter) return undefined;
    if (reporter.state.status === "terminal") {
        const outcome = reporter.state.outcome;
        const reason = outcome.status === "aborted" ? "aborted" : outcome.error?.message ?? "Reporter ended before admission";
        return { canSend: Boolean(scope.agent), requestId, reporterId: String(reporter.id), status: "unanswered", reason };
    }
    return { canSend: Boolean(scope.agent), requestId, reporterId: String(reporter.id), status: "accepted" };
}
export async function readInteraction(sessionId: string, subId: string, requestId?: string): Promise<Result> {
    const childId = parseChildId(subId);
    if (!childId || !decodeSessionId(sessionId)) return missing();
    if (requestId !== undefined && !validInteractionRequestId(requestId)) return { ok: false, status: 400, error: "Invalid requestId" };
    const result = await getSubagentContext().sessions.withDockedBranchDocs(sessionId, async (harness, parentId): Promise<Result> => {
        const scope = await resolveScope(harness, sessionId, parentId, childId);
        if (!scope) return missing();
        const view = requestId === undefined ? undefined : await harness.commit(tx => interactionReceipt(tx, scope, requestId), CTX);
        return { ok: true, view: view ?? { canSend: Boolean(scope.agent) } };
    });
    return result ?? missing();
}

export async function sendInteraction(sessionId: string, subId: string, input: InteractionInput): Promise<Result> {
    const childId = parseChildId(subId);
    if (!childId || !decodeSessionId(sessionId)) return missing();
    if (!validInteractionRequestId(input?.requestId) || typeof input?.message !== "string" || !input.message.trim()
        || input.message.length > 32_000 || (input.followUp !== undefined && typeof input.followUp !== "boolean")) {
        return { ok: false, status: 400, error: "Invalid interaction message, requestId or followUp" };
    }
    const ctx = getSubagentContext();
    // Skills/extensions lookups can call other host services. Keep them outside the agent lease.
    const preflight = await ctx.sessions.withDockedBranchDocs(sessionId, async (harness, parentId) => {
        const scope = await resolveScope(harness, sessionId, parentId, childId);
        return scope && { ...scope, harness };
    });
    if (!preflight) return missing();
    if (!preflight.agent) return forbidden();
    const skills = await loadSubagentSkills(preflight.profile.parentAgentId, preflight.profile.skills);
    const installedExtensions = resolveInstalledExtensions();
    const excludedExtensions = await loadNoSubsessionExtensions();
    const result = await ctx.sessions.withDockedBranchDocs(sessionId, async (harness, parentId): Promise<Result> => {
        const scope = await resolveScope(harness, sessionId, parentId, childId);
        if (!scope) return missing();
        if (!scope.agent || harness !== preflight.harness || parentId !== preflight.parentId
            || scope.profile.subagentId !== preflight.profile.subagentId) return forbidden();
        const accepted = await harness.commit<Result & { name?: string }>(async tx => {
            // Identity and policy were checked under the same host lease. Recheck the
            // durable registry in this transaction before scheduling a new reporter.
            const existing = await interactionReceipt(tx, scope, input.requestId);
            if (existing) return { ok: true, view: existing };
            const rootMeta = await ctx.sessions.readMeta(tx as never, scope.rootId, CTX);
            if (!rootMeta || rootMeta.deleted || ctx.host.isShuttingDown()
                || ctx.agents.isExtensionDisabled(ctx.id, scope.profile.parentAgentId)) return forbidden();
            const state = await tx.doc(BackgroundAgents, parentId);
            const found = Object.entries(state.agents).find(([, item]) => item.conversationId === String(childId)
                && item.subagentId === scope.profile.subagentId);
            if (!found) return forbidden();
            const [name, agent] = found;
            await refreshSubagentInstructions(tx, childId, skills, { installedExtensions, excludedExtensions, ctx: CTX });
            agent.lastTask = input.message.slice(0, 200);
            agent.lastActivityAt = Date.now();
            const reporter = await tx.createTask(BackgroundReporter, {
                name, action: "send", conversationId: String(childId), subagentId: agent.subagentId,
                message: input.message, followUp: input.followUp === true, parentSessionId: sessionId,
                task: input.message.slice(0, 200), requestId: nativeRequestId(input.requestId),
            }, { ownership: { kind: "conversation" }, conversationId: parentId, background: true });
            return { ok: true, view: { canSend: true, requestId: input.requestId, reporterId: String(reporter), status: "accepted" }, name };
        }, CTX);
        if (accepted.ok && "name" in accepted && typeof accepted.name === "string") {
            try { await collectAndEmitStatus(harness, parentId, CTX, sessionId, accepted.name, "working"); }
            catch { /* UI observation does not alter native admission. */ }
        }
        return accepted.ok ? { ok: true, view: accepted.view } : accepted;
    });
    return result ?? missing();
}
