/**
 * team-chat 共享消息投递与中止逻辑（被 server-routes.ts 与 session-driver.ts 共用，零重复）。
 */
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ConversationId, Cursor, TaskId } from "@earendil-works/pi-durable";
import type { JsonValue } from "@earendil-works/chord/json";
import { encodeSessionId } from "@seedagent/sdk";
import { getTeamChatContext, SEED_MESSAGE_KIND, type SeedAttributedMessageData } from "./ctx.js";
import { SEEN_REQUEST_IDS_MAX, TeamGroupDoc } from "./group-doc.js";
import { HUB_AGENT_ID, invalidSessionId, readGroupDoc, shellConversationIdOf } from "./group-space.js";
import { DeciderConfigError, resolvePostResponders } from "./auto-decider.js";
import { readTranscriptLines } from "./member-prompt.js";
import { GroupTurnTask, broadcastGroupState } from "./turn-task.js";
import { notifyGroupStream } from "./stream-hub.js";
import type { GroupMemberDoc, TeamQueueProjectionItem } from "./types.js";

const CTX = BACKGROUND_CONTEXT;
export const DEFAULT_SPEAKER = "主人";

const inFlightRequests = new Map<string, Promise<DispatchGroupMessageResult>>();

function splitLeadingMentionsAndCommand(text: string, members: readonly GroupMemberDoc[]): { prefix: string; cmdPart: string } | undefined {
    const names = ["everyone", ...members.map((m) => m.name.trim()).filter(Boolean)]
        .sort((a, b) => b.length - a.length);
    let pos = 0;
    let matchedCount = 0;
    while (pos < text.length) {
        if (text[pos] !== "@") break;
        const restLower = text.slice(pos + 1).toLowerCase();
        let foundLen = 0;
        for (const name of names) {
            if (restLower.startsWith(name.toLowerCase())) {
                const afterChar = text[pos + 1 + name.length];
                if (afterChar !== undefined && /[\s，,：:]/.test(afterChar)) {
                    foundLen = name.length;
                    break;
                }
            }
        }
        if (foundLen === 0) break;
        pos += 1 + foundLen;
        while (pos < text.length && /[\s，,：:]/.test(text[pos]!)) pos += 1;
        matchedCount += 1;
    }
    if (matchedCount === 0 || text[pos] !== "/") return undefined;
    return { prefix: text.slice(0, pos), cmdPart: text.slice(pos) };
}

export async function expandGroupResourceText(text: string, members: readonly GroupMemberDoc[]): Promise<string> {
    const ctx = getTeamChatContext();
    if (text.startsWith("/")) {
        const invocation = await ctx.sessions.resolveResourceInvocation(HUB_AGENT_ID, text);
        return invocation ? await ctx.sessions.expandResource(HUB_AGENT_ID, invocation) : text;
    }
    const split = splitLeadingMentionsAndCommand(text, members);
    if (!split) return text;
    const invocation = await ctx.sessions.resolveResourceInvocation(HUB_AGENT_ID, split.cmdPart);
    if (!invocation) return text;
    const expanded = await ctx.sessions.expandResource(HUB_AGENT_ID, invocation);
    return `${split.prefix}${expanded}`;
}

export type DispatchGroupMessageResult =
    | { ok: false; status: number; error: string }
    | { ok: true; deduped: true; dispatched: true }
    | { ok: true; dispatched: false; reason: string; userMessage: SeedAttributedMessageData }
    | {
          ok: true;
          dispatched: true;
          deduped?: false;
          taskId: string;
          shellSessionId: string;
          picks: string[];
          userMessage: SeedAttributedMessageData;
          queueLength: number;
          queue: TeamQueueProjectionItem[];
      };

export async function dispatchGroupMessage(args: {
    sessionId: string;
    text: string;
    speaker?: string;
    requestId?: string;
}): Promise<DispatchGroupMessageResult> {
    const { sessionId, requestId } = args;
    if (invalidSessionId(sessionId)) return { ok: false, status: 404, error: `群不存在: ${sessionId}` };
    const text = args.text.trim();
    if (!text) return { ok: false, status: 400, error: "消息不能为空" };
    const shellConversationId = shellConversationIdOf(sessionId);
    if (shellConversationId === undefined) return { ok: false, status: 404, error: `群不存在: ${sessionId}` };

    const state = await readGroupDoc(sessionId);
    if (!state) return { ok: false, status: 404, error: `群不存在: ${sessionId}` };
    const info = (await getTeamChatContext().sessions.info(sessionId)) as { deleted?: boolean } | undefined;
    if (!info || info.deleted) return { ok: false, status: 404, error: `群不存在: ${sessionId}` };

    // 幂等前检：已落盘直接 deduped；若有同 requestId 在途，等待其真实结果（成功才返 deduped，失败透传错误），
    // 确保中途路由/落盘抛错时并发观察者不会被误判 deduped 吞掉消息。
    let inFlightKey: string | undefined;
    if (requestId !== undefined) {
        if ((state.seenRequestIds ?? []).includes(requestId)) {
            return { ok: true, dispatched: true, deduped: true };
        }
        inFlightKey = `${sessionId}:${requestId}`;
        const existing = inFlightRequests.get(inFlightKey);
        if (existing) {
            const prior = await existing;
            return prior.ok ? { ok: true, dispatched: true, deduped: true } : prior;
        }
    }

    const executeDispatch = async (): Promise<DispatchGroupMessageResult> => {
        const speakerName = args.speaker?.trim() || DEFAULT_SPEAKER;

        let recentLines: Array<{ speaker: string; text: string }> | undefined;
        if (state.defaultResponder.kind === "auto") {
            try {
                const all = await readTranscriptLines(shellConversationId as ConversationId);
                recentLines = all.slice(-6);
            } catch { /* ignore */ }
        }

        // 显式 deciderModel 配置错误（DeciderConfigError）归类为客户端可读 400 错误，
        // 使群聊直连接口与主聊天 session-driver 统一返回 400 而非 500 崩溃。
        let resolution: Awaited<ReturnType<typeof resolvePostResponders>>;
        try {
            resolution = await resolvePostResponders(text, state, speakerName, sessionId, recentLines);
        } catch (err) {
            if (err instanceof DeciderConfigError) {
                return { ok: false, status: 400, error: err.message };
            }
            throw err;
        }
        const deliverText = await expandGroupResourceText(text, state.members);

        const userMessage: SeedAttributedMessageData = {
            role: "user",
            content: text,
            sender: { key: "user", name: speakerName },
            ts: Date.now(),
        };

        if (resolution.kind === "skip") {
            let skipDeduped = false;
        await getTeamChatContext().sessions.withSessionDocs(sessionId, async (harness, conversationId) => {
            await harness.commit(async (tx) => {
                const gdoc = await tx.doc(TeamGroupDoc, conversationId);
                if (requestId !== undefined) {
                    if ((gdoc.seenRequestIds ?? []).includes(requestId)) {
                        skipDeduped = true;
                        return undefined;
                    }
                    gdoc.seenRequestIds = [...(gdoc.seenRequestIds ?? []), requestId].slice(-SEEN_REQUEST_IDS_MAX);
                }
                await tx.appendEntry(conversationId, {
                    kind: SEED_MESSAGE_KIND,
                    data: userMessage as unknown as JsonValue,
                });
                return undefined;
            }, CTX);
        });
            if (skipDeduped) return { ok: true, dispatched: true, deduped: true };
            return { ok: true, dispatched: false, reason: resolution.reason, userMessage };
        }

        // 在同一 durable 事务内原子完成 requestId 去重校验、用户气泡落盘与任务入队创建：
        // 消除任务抢跑于用户气泡之前以及“建任务成功但写气泡失败被去重吞掉重试”的竞态窗口。
        let deduped = false;
        let createdTaskId = "";
        let queueLength = 0;
        let queueSnapshot: TeamQueueProjectionItem[] = [];
        await getTeamChatContext().sessions.withSessionDocs(sessionId, async (harness, conversationId) => {
            await harness.commit(async (tx) => {
                const gdoc = await tx.doc(TeamGroupDoc, conversationId);
                if (requestId !== undefined) {
                    if ((gdoc.seenRequestIds ?? []).includes(requestId)) {
                        deduped = true;
                        return undefined;
                    }
                    gdoc.seenRequestIds = [...(gdoc.seenRequestIds ?? []), requestId].slice(-SEEN_REQUEST_IDS_MAX);
                }
                await tx.appendEntry(conversationId, {
                    kind: SEED_MESSAGE_KIND,
                    data: userMessage as unknown as JsonValue,
                });
                const prevTaskId = gdoc.queue.length > 0 ? gdoc.queue[gdoc.queue.length - 1]!.taskId : undefined;
                const newTaskId = await tx.createTask(
                    GroupTurnTask,
                    {
                        shellConversationId: Number(conversationId),
                        speakerName,
                        message: deliverText,
                        picks: resolution.picks,
                        relayDepth: 0,
                        answered: [],
                        ...(prevTaskId !== undefined ? { prevTaskId } : {}),
                    },
                    {
                        ownership: { kind: "conversation" },
                        background: true,
                        conversationId,
                    },
                );
                gdoc.queue.push({
                    taskId: String(newTaskId),
                    message: text,
                    picks: resolution.picks,
                    enqueuedAt: Date.now(),
                });
                createdTaskId = String(newTaskId);
                queueLength = gdoc.queue.length;
                queueSnapshot = gdoc.queue.map((q) => ({
                    taskId: q.taskId,
                    message: q.message,
                    picks: [...q.picks],
                    enqueuedAt: q.enqueuedAt,
                }));
                return undefined;
            }, CTX);
        });

        if (deduped) return { ok: true, dispatched: true, deduped: true };

        // 实时广播最新队列投影（含排队/follow-up 场景，供 GroupTurnBar 立即刷新队列与 picks，
        // 并通知客户端在落盘后刷新群消息流）
        await broadcastGroupState(shellConversationId as ConversationId, {
            busy: true,
            queueLength,
            headTaskId: queueSnapshot[0]?.taskId,
            queue: queueSnapshot,
            refreshMessages: "always",
        });

        return {
            ok: true,
            dispatched: true,
            taskId: createdTaskId,
            shellSessionId: sessionId,
            picks: resolution.picks,
            userMessage,
            queueLength,
            queue: queueSnapshot,
        };
    };

    if (inFlightKey === undefined) {
        return await executeDispatch();
    }
    const workPromise = executeDispatch();
    inFlightRequests.set(inFlightKey, workPromise);
    try {
        return await workPromise;
    } finally {
        if (inFlightRequests.get(inFlightKey) === workPromise) {
            inFlightRequests.delete(inFlightKey);
        }
    }
}

/** 仅中止群聊当前队首回合（与 GroupTurnBar「停止」对齐，不误杀后续排队轮次）。 */
export async function abortCurrentGroupTurn(sessionId: string): Promise<{ stopped: boolean; remainingCount: number }> {
    const state = await readGroupDoc(sessionId);
    if (!state || state.queue.length === 0) return { stopped: false, remainingCount: 0 };
    const head = state.queue[0]!;
    let aborted = false;
    await getTeamChatContext().sessions.withSessionDocs(sessionId, async (harness) => {
        try {
            await harness.abortTask(Number(head.taskId) as TaskId, CTX);
            aborted = true;
        } catch (err) {
            getTeamChatContext().log.warn(`[team-chat] abortCurrentGroupTurn: abort ${head.taskId} failed: ${err}`, sessionId);
        }
    });
    const after = await readGroupDoc(sessionId);
    const headStillInQueue = Boolean(after?.queue.some((q) => q.taskId === head.taskId));
    // GroupTurnTask.abort 会先落盘「回合已中止」再经 broadcastGroupState 广播终态与 done；
    // 仅当任务在 abortTask 返回时已从队列移除（不会再由 abort 钩子补发 done）时兜底收尾，避免抢跑「回合已中止」落盘。
    const remainingQueue: TeamQueueProjectionItem[] = (after?.queue ?? [])
        .filter((q) => !aborted || q.taskId !== head.taskId)
        .map((q) => ({
            taskId: q.taskId,
            message: q.message,
            picks: [...q.picks],
            enqueuedAt: q.enqueuedAt,
        }));
    const remainingCount = remainingQueue.length;
    if (aborted && !headStillInQueue) {
        if (remainingCount === 0) {
            notifyGroupStream(sessionId, { kind: "state", data: { busy: false, queueLength: 0, queue: [] } });
            notifyGroupStream(sessionId, { kind: "done" });
        } else {
            notifyGroupStream(sessionId, {
                kind: "state",
                data: { busy: true, queueLength: remainingCount, headTaskId: remainingQueue[0]?.taskId, queue: remainingQueue },
            });
        }
    }
    return { stopped: aborted, remainingCount };
}

/** 扩展热禁用/停机清扫：中止 hub 库内全部非终态 GroupTurnTask，防止禁用后接力链在后台继续烧配额。 */
export async function abortAllHubGroupTurns(): Promise<{ stoppedCount: number }> {
    if (!getTeamChatContext().agents.has(HUB_AGENT_ID)) return { stoppedCount: 0 };
    const activeTasks: Array<{ taskId: TaskId; conversationId: ConversationId }> = [];
    await getTeamChatContext().sessions.withAgentDocs(HUB_AGENT_ID, async (harness) => {
        await harness.commit(async (tx) => {
            let cursor: Cursor | undefined;
            for (;;) {
                const page = await tx.scanTasks(
                    { kind: "seed.team-chat.turn", order: "descending" },
                    100,
                    cursor,
                );
                for (const record of page.items) {
                    if (record.state.status !== "terminal") {
                        activeTasks.push({ taskId: record.id, conversationId: record.conversationId });
                    }
                }
                if (!page.next) break;
                cursor = page.next;
            }
            return undefined;
        }, CTX);

        // 按 descending（新任务→旧任务）依次中止：先取消后排 waiting 任务，再取消队首 running 任务，避免唤醒后续排队项
        for (const item of activeTasks) {
            try {
                await harness.abortTask(item.taskId, CTX);
            } catch (err) {
                getTeamChatContext().log.warn(
                    `[team-chat] abortAllHubGroupTurns: abort ${String(item.taskId)} failed: ${err}`,
                    HUB_AGENT_ID,
                );
            }
        }
    });

    const notifiedConversations = new Set<string>();
    for (const item of activeTasks) {
        const convKey = String(item.conversationId);
        if (notifiedConversations.has(convKey)) continue;
        notifiedConversations.add(convKey);
        const sessionId = encodeSessionId(HUB_AGENT_ID, convKey);
        notifyGroupStream(sessionId, { kind: "state", data: { busy: false, queueLength: 0, queue: [] } });
        notifyGroupStream(sessionId, { kind: "done" });
    }
    return { stoppedCount: activeTasks.length };
}
