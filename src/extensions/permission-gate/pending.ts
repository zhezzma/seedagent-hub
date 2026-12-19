/**
 * permission-gate 挂起请求 + a2ui 提交通道 + 清理（Task 5）。
 *
 * ask 面板**无限等待**（2026-10-20 拍板）：无 timer——超时拒绝会诱导模型转向
 * 替代路径尝试；面板常驻会话流随时可补点，解卡 = 提交或手动 abort 会话。
 * surfaceId 每请求新铸（crypto.randomUUID，由 index.ts 生成传入），不复用。
 * approvals 写入只在 HTTP 侧（本文件被 POST /api/a2ui/events 驱动）经
 * sessionOps.withAgentDocs —— 绝不在 hook（调度线）上下文写 doc。
 */
import {
    A2UI_VERSION,
    type A2uiAgentToRendererMessage,
    type A2uiRendererActionMessage,
    type ExtensionContext,
} from "@seedagent/sdk";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ConversationId } from "@earendil-works/pi-durable";
import { SessionApprovals } from "./policy.js";
import { RESULT_ALLOWED_ONCE, RESULT_ALLOWED_SESSION, RESULT_DENIED, RESULT_STALE } from "./render.js";

let configuredCtx: Pick<ExtensionContext, "events" | "sessions" | "log"> | undefined;

export function configurePermissionPending(
    ctx: Pick<ExtensionContext, "events" | "sessions" | "log">,
): void {
    configuredCtx = ctx;
}

export type PermissionDecisionKind = "allow-once" | "allow-session" | "deny";

export interface PanelOutcome {
    kind: PermissionDecisionKind | "session-deleted" | "aborted";
    note?: string;
}

/** allow-session 时要写入 SessionApprovals 的定位信息与批准键。 */
export interface ApprovalWrite {
    agentId: string;
    rootConversationId: ConversationId;
    keys: string[];
}

export const RESULT_ABORTED = "⏹️ 会话已中止，操作未执行";
export const MAX_SETTLED_ENTRIES = 500;
const MAX_NOTE_LENGTH = 2000;

interface PendingEntry {
    sessionKey: string;
    approval?: ApprovalWrite;
    /** 提交结算中（如 allow-session 等待落盘期间），防并发第二次提交抢跑。 */
    settling?: boolean;
    /** 已结算后的回填文案（迟到重复提交幂等重显）。 */
    settledText?: string;
    resolve?: (outcome: PanelOutcome) => void;
    /** abort 监听解绑句柄。 */
    detach?: () => void;
}

const pendingRequests = new Map<string, PendingEntry>();
const a2uiDisposers = new Map<string, () => void>();

/** 超上限时按 Map 插入序淘汰最旧的已结算条目并注销其 a2ui handler；绝不淘汰在飞挂起条目。 */
function evictSettledEntries(): void {
    let settledCount = 0;
    for (const entry of pendingRequests.values()) {
        if (entry.resolve === undefined) settledCount += 1;
    }
    if (settledCount <= MAX_SETTLED_ENTRIES) return;
    let toEvict = settledCount - MAX_SETTLED_ENTRIES;
    for (const [surfaceId, entry] of pendingRequests) {
        if (toEvict <= 0) break;
        if (entry.resolve !== undefined) continue;
        pendingRequests.delete(surfaceId);
        a2uiDisposers.get(surfaceId)?.();
        a2uiDisposers.delete(surfaceId);
        toEvict -= 1;
    }
}

/** 幂等结算条目：解绑 abort 监听、清空 approval、resolve 并触发已结算条目上限淘汰。 */
function settleEntry(entry: PendingEntry, outcome: PanelOutcome, settledText: string): boolean {
    const resolve = entry.resolve;
    if (!resolve) return false;
    entry.detach?.();
    entry.detach = undefined;
    entry.approval = undefined;
    entry.settling = false;
    entry.resolve = undefined;
    entry.settledText = settledText;
    resolve(outcome);
    evictSettledEntries();
    return true;
}

/**
 * 登记挂起请求并注册 action handler；返回的 promise 无限挂起直到用户提交、
 * abort 信号触发或 session 清理。
 */
export function awaitPermissionDecision(
    surfaceId: string,
    sessionKey: string,
    approval: ApprovalWrite | undefined,
    signal?: AbortSignal,
): Promise<PanelOutcome> {
    if (signal?.aborted) return Promise.resolve({ kind: "aborted" });
    return new Promise<PanelOutcome>(resolve => {
        const entry: PendingEntry = { sessionKey, approval, resolve };
        if (signal) {
            const onAbort = () => {
                settleEntry(entry, { kind: "aborted" }, RESULT_ABORTED);
            };
            signal.addEventListener("abort", onAbort, { once: true });
            entry.detach = () => signal.removeEventListener("abort", onAbort);
        }
        pendingRequests.set(surfaceId, entry);
        if (configuredCtx) {
            const dispose = configuredCtx.events.onA2uiAction(surfaceId, {
                sessionKey,
                // pinned 为活状态：仅「在飞等待」期间为 true；结算后自动降级为普通历史面板（仍可迟到
                // 提交幂等重显），让注册表上限淘汰优先回收历史面板，而非正在阻塞工具调用的面板
                get pinned() {
                    return entry.resolve !== undefined;
                },
                // 全 pinned 被强制淘汰时 fail-closed 释放挂起工具调用（settleEntry 幂等），绝不悬挂
                onEvict: () => settleEntry(entry, { kind: "aborted" }, RESULT_STALE),
                onAction: handlePermissionSubmit,
            });
            a2uiDisposers.set(surfaceId, dispose);
        }
    });
}

function backfill(surfaceId: string, value: string): A2uiAgentToRendererMessage {
    return { version: A2UI_VERSION, updateDataModel: { surfaceId, path: "/result", value } };
}

export async function handlePermissionSubmit(payload: A2uiRendererActionMessage): Promise<A2uiAgentToRendererMessage[]> {
    if (payload.action?.name !== "permission.submit") return [];
    const surfaceId = payload.action.surfaceId;
    const entry = pendingRequests.get(surfaceId);
    if (!entry) return [backfill(surfaceId, RESULT_STALE)];
    if (!entry.resolve) return [backfill(surfaceId, entry.settledText ?? RESULT_STALE)];

    const decision = payload.action.context?.decision;
    if (decision !== "allow-once" && decision !== "allow-session" && decision !== "deny") return [];

    if (entry.settling) {
        return entry.settledText ? [backfill(surfaceId, entry.settledText)] : [];
    }
    entry.settling = true;

    const rawNote = payload.surfaces?.[surfaceId]?.note;
    const note = typeof rawNote === "string" ? rawNote.trim().slice(0, MAX_NOTE_LENGTH) : undefined;

    let resultText: string;
    try {
        if (decision === "allow-once") {
            resultText = RESULT_ALLOWED_ONCE;
        } else if (decision === "allow-session") {
            resultText = RESULT_ALLOWED_SESSION;
            const approval = entry.approval;
            if (approval) {
                try {
                    const { agentId, rootConversationId, keys } = approval;
                    await configuredCtx?.sessions.withAgentDocs(agentId, async harness => {
                        if (!entry.resolve) return;
                        await harness.commit(async tx => {
                            if (!entry.resolve) return;
                            const doc = await tx.doc(SessionApprovals, rootConversationId);
                            doc.approvals = [...doc.approvals.filter(k => !keys.includes(k)), ...keys];
                        }, BACKGROUND_CONTEXT);
                    });
                } catch {
                    resultText = "✅ 已允许（本会话记忆写入失败，下次仍会询问）";
                }
            }
        } else {
            resultText = note ? `${RESULT_DENIED}：${note}` : RESULT_DENIED;
        }

        const outcome: PanelOutcome = decision === "deny" ? (note ? { kind: "deny", note } : { kind: "deny" }) : { kind: decision };
        if (!settleEntry(entry, outcome, resultText)) {
            return [backfill(surfaceId, entry.settledText ?? RESULT_STALE)];
        }
        return [backfill(surfaceId, resultText)];
    } finally {
        entry.settling = false;
    }
}

/** session 删除/结束：结算全部挂起请求为 session-deleted，回收 handler。 */
export function cleanupPermissionSession(sessionKey: string): void {
    for (const [surfaceId, entry] of pendingRequests) {
        if (entry.sessionKey !== sessionKey) continue;
        entry.detach?.();
        entry.detach = undefined;
        entry.approval = undefined;
        entry.settling = false;
        entry.resolve?.({ kind: "session-deleted" });
        entry.resolve = undefined;
        pendingRequests.delete(surfaceId);
        a2uiDisposers.delete(surfaceId);
    }
    configuredCtx?.events.clearA2uiActionsBySession(sessionKey);
}

/** 仅测试用。 */
export function pendingCountForTest(): number {
    return pendingRequests.size;
}
