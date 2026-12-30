import type { ExtensionContext } from "@seedagent/sdk";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ConversationId } from "@earendil-works/pi-durable";
import { SessionApprovals } from "./policy.js";
import { RESULT_ALLOWED_ONCE, RESULT_ALLOWED_SESSION, RESULT_DENIED, RESULT_STALE } from "./render.js";

let configuredCtx: Pick<ExtensionContext, "sessions" | "log" | "events"> | undefined;
let canPresent: (sessionId: string) => boolean = () => true;

export function configurePermissionPending(
    ctx: Pick<ExtensionContext, "sessions" | "log" | "events">,
    available: (sessionId: string) => boolean = () => true,
): void {
    disposePermissionPending();
    configuredCtx = ctx;
    canPresent = available;
}

export type PermissionDecisionKind = "allow-once" | "allow-session" | "deny";
export interface PanelOutcome {
    kind: PermissionDecisionKind | "session-deleted" | "aborted";
    note?: string;
}
export interface ApprovalWrite {
    agentId: string;
    rootConversationId: ConversationId;
    keys: string[];
}
export interface PermissionStatus {
    pending: boolean;
    settling: boolean;
    result: string;
}
export const RESULT_ABORTED = "⏹️ 会话已中止，操作未执行";
export const MAX_SETTLED_ENTRIES = 500;
const MAX_PENDING = 2048;
const MAX_PER_SESSION = 64;
const MAX_NOTE_LENGTH = 2000;

interface PendingEntry {
    sessionKey: string;
    approval?: ApprovalWrite;
    settling?: boolean;
    settledText?: string;
    resolve?: (outcome: PanelOutcome) => void;
    detach?: () => void;
}
const pendingRequests = new Map<string, PendingEntry>();
let availabilityTimer: ReturnType<typeof setInterval> | undefined;

function available(sessionId: string): boolean {
    try { return canPresent(sessionId); } catch { return false; }
}
function stopAvailabilityCheck(): void {
    if (!availabilityTimer || [...pendingRequests.values()].some(entry => entry.resolve)) return;
    clearInterval(availabilityTimer);
    availabilityTimer = undefined;
}
function monitorAvailability(): void {
    if (availabilityTimer) return;
    availabilityTimer = setInterval(() => {
        for (const entry of pendingRequests.values()) {
            if (entry.resolve && !available(entry.sessionKey)) settleEntry(entry, { kind: "aborted" }, RESULT_STALE);
        }
    }, 1000);
    availabilityTimer.unref?.();
}
function evictSettledEntries(): void {
    let settledCount = 0;
    for (const entry of pendingRequests.values()) if (!entry.resolve) settledCount++;
    for (const [requestId, entry] of pendingRequests) {
        if (settledCount <= MAX_SETTLED_ENTRIES) break;
        if (entry.resolve) continue;
        pendingRequests.delete(requestId);
        settledCount--;
    }
}
function settleEntry(entry: PendingEntry, outcome: PanelOutcome, result: string): boolean {
    const resolve = entry.resolve;
    if (!resolve) return false;
    entry.detach?.();
    entry.detach = undefined;
    entry.approval = undefined;
    entry.settling = false;
    entry.resolve = undefined;
    entry.settledText = result;
    resolve(outcome);
    evictSettledEntries();
    stopAvailabilityCheck();
    return true;
}
function broadcastSettled(entry: PendingEntry, requestId: string): void {
    configuredCtx?.events.broadcast({ sessionId: entry.sessionKey, event: "ext.permission_state", refreshMessages: "always", data: { id: requestId } });
}

/** Register before publishing the conversation entry. Fail closed if no working view or capacity. */
export function awaitPermissionDecision(
    requestId: string,
    sessionKey: string,
    approval: ApprovalWrite | undefined,
    signal?: AbortSignal,
): Promise<PanelOutcome> {
    if (signal?.aborted || !available(sessionKey) || pendingRequests.has(requestId)) {
        return Promise.resolve({ kind: "aborted" });
    }
    const live = [...pendingRequests.values()].filter(entry => entry.resolve);
    if (live.length >= MAX_PENDING || live.filter(entry => entry.sessionKey === sessionKey).length >= MAX_PER_SESSION) {
        return Promise.resolve({ kind: "aborted" });
    }
    return new Promise<PanelOutcome>(resolve => {
        const entry: PendingEntry = { sessionKey, approval, resolve };
        pendingRequests.set(requestId, entry);
        if (signal) {
            const onAbort = () => { settleEntry(entry, { kind: "aborted" }, RESULT_ABORTED); };
            signal.addEventListener("abort", onAbort, { once: true });
            entry.detach = () => signal.removeEventListener("abort", onAbort);
            if (signal.aborted) onAbort();
        }
        if (entry.resolve) monitorAvailability();
    });
}

export function cancelPermissionRequest(sessionId: string, requestId: string): void {
    const entry = pendingRequests.get(requestId);
    if (entry?.sessionKey === sessionId && settleEntry(entry, { kind: "aborted" }, RESULT_ABORTED)) broadcastSettled(entry, requestId);
}
export function pendingPermissionIds(sessionId: string): string[] {
    if (!available(sessionId)) return [];
    const ids: string[] = [];
    for (const [id, entry] of pendingRequests) {
        if (entry.sessionKey === sessionId && entry.resolve && !entry.settling) ids.push(id);
    }
    return ids;
}
export function permissionStatus(sessionId: string, requestId: string): PermissionStatus {
    const entry = pendingRequests.get(requestId);
    if (!entry || entry.sessionKey !== sessionId) return { pending: false, settling: false, result: RESULT_STALE };
    if (entry.resolve && !available(sessionId)) settleEntry(entry, { kind: "aborted" }, RESULT_STALE);
    return { pending: Boolean(entry.resolve), settling: entry.settling === true, result: entry.settledText ?? "" };
}

export async function handlePermissionSubmit(
    sessionId: string,
    requestId: string,
    decision: PermissionDecisionKind | "cancel",
    rawNote?: unknown,
): Promise<PermissionStatus> {
    const entry = pendingRequests.get(requestId);
    if (!entry || entry.sessionKey !== sessionId || !entry.resolve || entry.settling || !available(sessionId)) {
        return permissionStatus(sessionId, requestId);
    }
    if (decision === "cancel") {
        if (settleEntry(entry, { kind: "aborted" }, RESULT_ABORTED)) broadcastSettled(entry, requestId);
        return permissionStatus(sessionId, requestId);
    }
    if (decision !== "allow-once" && decision !== "allow-session" && decision !== "deny") {
        return permissionStatus(sessionId, requestId);
    }
    entry.settling = true;
    const note = typeof rawNote === "string" ? rawNote.trim().slice(0, MAX_NOTE_LENGTH) : undefined;
    try {
        let resultText = decision === "allow-once" ? RESULT_ALLOWED_ONCE :
            decision === "allow-session" ? RESULT_ALLOWED_SESSION :
                note ? `${RESULT_DENIED}：${note}` : RESULT_DENIED;
        if (decision === "allow-session" && entry.approval) {
            try {
                const { agentId, rootConversationId, keys } = entry.approval;
                await configuredCtx?.sessions.withAgentDocs(agentId, async harness => {
                    if (!entry.resolve || !available(sessionId)) return;
                    await harness.commit(async tx => {
                        if (!entry.resolve || !available(sessionId)) return;
                        const doc = await tx.doc(SessionApprovals, rootConversationId);
                        if (!entry.resolve || !available(sessionId)) return;
                        doc.approvals = [...doc.approvals.filter(k => !keys.includes(k)), ...keys];
                    }, BACKGROUND_CONTEXT);
                });
            } catch {
                resultText = "✅ 已允许（本会话记忆写入失败，下次仍会询问）";
            }
        }
        const settled = !available(sessionId)
            ? settleEntry(entry, { kind: "aborted" }, RESULT_STALE)
            : settleEntry(entry, decision === "deny" && note ? { kind: "deny", note } : { kind: decision }, resultText);
        if (settled) broadcastSettled(entry, requestId);
        return permissionStatus(sessionId, requestId);
    } finally {
        entry.settling = false;
    }
}

export function cleanupPermissionSession(sessionKey: string): void {
    for (const [requestId, entry] of pendingRequests) {
        if (entry.sessionKey !== sessionKey) continue;
        if (settleEntry(entry, { kind: "session-deleted" }, RESULT_STALE)) broadcastSettled(entry, requestId);
        pendingRequests.delete(requestId);
    }
    stopAvailabilityCheck();
}
export function disposePermissionPending(): void {
    for (const entry of pendingRequests.values()) settleEntry(entry, { kind: "aborted" }, RESULT_ABORTED);
    pendingRequests.clear();
    stopAvailabilityCheck();
}
export function pendingCountForTest(): number { return pendingRequests.size; }