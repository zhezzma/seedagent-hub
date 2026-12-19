/**
 * team-chat SessionDriver 注册（send / enqueue / attach / abort / getMessages）。
 *
 * 接管标准 /api/chat/:sessionId/* 路由：客户端对群会话发起普通 POST /chat、
 * POST /follow-up、GET /attach、GET /messages、POST /abort，服务端无缝桥接到
 * 群回合任务链，客户端零群聊分流代码。
 */
import { streamSSE, type SSEStreamingApi } from "hono/streaming";
import { fail, type SessionDriver } from "@seedagent/sdk";
import { createSerialSSEWriter } from "./sse.js";
import { getTeamChatContext } from "./ctx.js";
import { abortCurrentGroupTurn, dispatchGroupMessage } from "./dispatch.js";
import { HUB_AGENT_ID, readGroupDoc, shellConversationIdOf } from "./group-space.js";
import { subscribeGroupStream } from "./stream-hub.js";
import { getLiveGroupTurnProgress } from "./turn-task.js";

async function readGroupClientMessages(sessionId: string): Promise<unknown[]> {
    const convId = shellConversationIdOf(sessionId);
    if (convId === undefined) return [];
    const ctx = getTeamChatContext();
    const entries = (await ctx.sessions.branchEntries(HUB_AGENT_ID, convId as never)) ?? [];
    return ctx.sessions.projectClientMessages(HUB_AGENT_ID, entries);
}

function buildStateSnapshot(
    state: Awaited<ReturnType<typeof readGroupDoc>>,
    liveProgress?: ReturnType<typeof getLiveGroupTurnProgress>,
): Record<string, unknown> {
    const queue = state?.queue ?? [];
    const busy = queue.length > 0;
    const headTaskId = queue[0]?.taskId;
    const matchedProgress = busy && liveProgress && (!liveProgress.taskId || !headTaskId || liveProgress.taskId === headTaskId)
        ? liveProgress
        : undefined;
    return {
        busy,
        queueLength: queue.length,
        headTaskId,
        queue: queue.map((q) => ({
            taskId: q.taskId,
            message: q.message,
            picks: q.picks,
            enqueuedAt: q.enqueuedAt,
        })),
        ...(matchedProgress?.taskId ? { taskId: matchedProgress.taskId } : {}),
        ...(matchedProgress?.activeMemberKeys ? { activeMemberKeys: matchedProgress.activeMemberKeys } : {}),
        ...(matchedProgress?.activeMemberNames ? { activeMemberNames: matchedProgress.activeMemberNames } : {}),
        ...(matchedProgress?.completedMemberKeys ? { completedMemberKeys: matchedProgress.completedMemberKeys } : {}),
        ...(matchedProgress?.picks ? { picks: matchedProgress.picks } : {}),
        ...(matchedProgress?.statusText ? { statusText: matchedProgress.statusText } : {}),
    };
}

/** 将单条群流事件写入 SSE 写链；返回 true 表示流已结束（收到 done）。 */
function forwardGroupStreamEvent(
    ev: import("./stream-hub.js").GroupStreamEvent,
    writer: ReturnType<typeof createSerialSSEWriter>,
): boolean {
    if (ev.kind === "state") {
        writer.write("ext.team_state", ev.data);
        return false;
    }
    if (ev.kind === "message") {
        // SSE 通道同步转发成员回复（WS 短暂断连时兜底；客户端按 message_end 去重吸收）
        const msg = ev.data as {
            role?: string;
            content?: unknown;
            ts?: number;
            sender?: unknown;
            meta?: unknown;
        };
        if ((msg?.role === "assistant" || msg?.role === "system") && typeof msg.content === "string" && msg.content.length > 0) {
            writer.write("message_end", {
                message: {
                    role: msg.role,
                    content: [{ type: "text", text: msg.content }],
                    timestamp: typeof msg.ts === "number" ? msg.ts : Date.now(),
                    ...(msg.sender ? { sender: msg.sender } : {}),
                    ...(msg.meta ? { meta: msg.meta } : {}),
                },
            });
        }
        return false;
    }
    return ev.kind === "done";
}

/** 串行化转发群流事件直至队列排空或流中断；done 前同步置位 finished 防双写。 */
async function streamGroupUntilIdle(
    stream: SSEStreamingApi,
    writer: ReturnType<typeof createSerialSSEWriter>,
    sessionId: string,
    preSubscribed?: {
        buffer: import("./stream-hub.js").GroupStreamEvent[];
        attachLive: (cb: (ev: import("./stream-hub.js").GroupStreamEvent) => void) => () => void;
    },
): Promise<void> {
    await new Promise<void>((resolve) => {
        let finished = false;
        let unsub: () => void = () => {};
        const cleanup = () => {
            unsub();
            clearInterval(heartbeat);
        };
        const abortFinish = () => {
            if (finished) return;
            finished = true;
            cleanup();
            resolve();
        };
        const closeWithDone = (extraState?: Record<string, unknown>) => {
            if (finished) return;
            finished = true;
            cleanup();
            if (extraState) {
                writer.write("ext.team_state", extraState);
            }
            writer.write("done", { status: "completed" });
            void writer.flush().catch(() => {}).finally(resolve);
        };

        const handleEvent = (ev: import("./stream-hub.js").GroupStreamEvent) => {
            if (finished) return;
            if (forwardGroupStreamEvent(ev, writer)) {
                closeWithDone();
            }
        };

        // 30s 心跳防代理断流（走串行写链避免并发写交错）
        const heartbeat = setInterval(() => {
            if (finished) return;
            writer.write("ping", {});
        }, 30_000);

        stream.onAbort(() => abortFinish());
        if (stream.aborted) {
            abortFinish();
            return;
        }

        if (preSubscribed) {
            unsub = preSubscribed.attachLive(handleEvent);
            for (const bufferedEv of preSubscribed.buffer.splice(0)) {
                handleEvent(bufferedEv);
                if (finished) return;
            }
        } else {
            unsub = subscribeGroupStream(sessionId, handleEvent);
        }

        // 竞态兜底：若任务在 subscribe 之前已瞬时完成，立刻收尾；读取失败时遵循 SSE 协议发 error + done
        void readGroupDoc(sessionId).then((doc) => {
            if (!finished && (!doc || doc.queue.length === 0)) {
                closeWithDone({ busy: false, queueLength: 0, queue: [] });
            }
        }).catch((err: unknown) => {
            if (finished) return;
            writer.write("error", { error: err instanceof Error ? err.message : String(err) });
            closeWithDone();
        });
    });
}

export const teamChatSessionDriver: SessionDriver = {
    ownerExtensionId: "team-chat",

    async send({ c, sessionId, body }) {
        // 先订阅并缓冲，再 dispatch，避免极快完成的成员回复或错误在 dispatch→subscribe 窗口内丢事件
        const buffer: import("./stream-hub.js").GroupStreamEvent[] = [];
        let liveHandler: ((ev: import("./stream-hub.js").GroupStreamEvent) => void) | null = null;
        const rawUnsub = subscribeGroupStream(sessionId, (ev) => {
            if (liveHandler) {
                liveHandler(ev);
            } else {
                buffer.push(ev);
            }
        });

        let result: Awaited<ReturnType<typeof dispatchGroupMessage>>;
        try {
            result = await dispatchGroupMessage({
                sessionId,
                text: typeof body.prompt === "string" ? body.prompt : "",
                requestId: typeof body.requestId === "string" ? body.requestId : undefined,
            });
        } catch (err) {
            rawUnsub();
            throw err;
        }
        if (!result.ok) {
            rawUnsub();
            return fail(c, result.error, result.status as never);
        }

        return streamSSE(c, async (stream) => {
            const writer = createSerialSSEWriter(stream);
            try {
                // 幂等重复提交或 skip（无成员应答）：即时收尾
                if ("deduped" in result && result.deduped) {
                    rawUnsub();
                    writer.write("done", { status: "completed", deduped: true });
                    await writer.flush();
                    return;
                }
                if (!result.dispatched) {
                    rawUnsub();
                    // 仅按真实队列状态投影忙闲，避免并发回合仍在运行时被 skip 误覆写为 busy: false
                    const latestDoc = await readGroupDoc(sessionId).catch(() => undefined);
                    writer.write("ext.team_state", buildStateSnapshot(latestDoc));
                    writer.write("done", { status: "completed", reason: result.reason });
                    await writer.flush();
                    return;
                }

                // 推送初始忙态（含队列明细），然后接管已缓冲的 GroupStreamHub 事件直至队列排空
                writer.write("ext.team_state", {
                    busy: true,
                    queueLength: result.queueLength,
                    headTaskId: result.queue[0]?.taskId ?? result.taskId,
                    queue: result.queue,
                });
                await streamGroupUntilIdle(stream, writer, sessionId, {
                    buffer,
                    attachLive(cb) {
                        liveHandler = cb;
                        return rawUnsub;
                    },
                });
            } finally {
                rawUnsub();
            }
        });
    },

    async isStreaming({ sessionId }) {
        const doc = await readGroupDoc(sessionId);
        return Boolean(doc && doc.queue.length > 0);
    },

    async enqueue({ sessionId, text, requestId }) {
        const result = await dispatchGroupMessage({ sessionId, text, requestId });
        if (!result.ok) {
            throw Object.assign(new Error(result.error), { status: result.status });
        }
        if ("taskId" in result) {
            // 群聊排队由 GroupTurnBar 自有展示与取消，返回 id:null + managedExternally 防止污染核心 PendingQueueBar
            return { message: "Queued", id: null, managedExternally: true };
        }
        return {
            message: "Accepted",
            id: null,
            managedExternally: true,
            ...("reason" in result && result.reason ? { reason: result.reason } : {}),
        };
    },

    async attach({ c, sessionId, afterEntryId }) {
        // 先订阅并缓冲，再读快照（对齐核心 chat.ts attach）：消除「快照读取 → 订阅建立」窗口期丢事件
        const buffer: import("./stream-hub.js").GroupStreamEvent[] = [];
        let liveHandler: ((ev: import("./stream-hub.js").GroupStreamEvent) => void) | null = null;
        const rawUnsub = subscribeGroupStream(sessionId, (ev) => {
            if (liveHandler) {
                liveHandler(ev);
            } else {
                buffer.push(ev);
            }
        });

        let state: Awaited<ReturnType<typeof readGroupDoc>>;
        let allMessages: unknown[];
        let extSnapshots: Array<{ event: string; data: unknown }>;
        try {
            [state, allMessages, extSnapshots] = await Promise.all([
                readGroupDoc(sessionId),
                readGroupClientMessages(sessionId),
                getTeamChatContext().events.collect(HUB_AGENT_ID, sessionId).catch(() => []),
            ]);
        } catch (err) {
            rawUnsub();
            throw err;
        }

        let messages = allMessages;
        let deltaMessages: unknown[] | undefined;
        if (afterEntryId) {
            const anchorIndex = allMessages.findIndex(
                (msg) => (msg as { entryId?: unknown } | null)?.entryId === afterEntryId,
            );
            if (anchorIndex !== -1) {
                deltaMessages = allMessages.slice(anchorIndex + 1);
                messages = [];
            }
        }

        const busy = Boolean(state && state.queue.length > 0);
        const statePayload = buildStateSnapshot(state, getLiveGroupTurnProgress(sessionId));

        return streamSSE(c, async (stream) => {
            const writer = createSerialSSEWriter(stream);
            try {
                writer.write("message_state", {
                    ...(deltaMessages !== undefined ? { deltaMessages } : { messages }),
                    isStreaming: busy,
                });
                for (const snap of extSnapshots) {
                    writer.write(snap.event, snap.data);
                }
                writer.write("ext.team_state", statePayload);

                // 检查订阅→快照窗口内是否已有新回合入队启动（存在未终结的 state(busy: true) 缓冲帧），
                // 若有则切换至活流接管，避免直接发 done 丢弃刚启动回合的实时事件。
                let becameBusyInWindow = false;
                if (!busy && buffer.length > 0) {
                    for (const bufferedEv of buffer) {
                        if (bufferedEv.kind === "state") {
                            const st = bufferedEv.data as { busy?: unknown } | undefined;
                            becameBusyInWindow = st?.busy === true;
                        } else if (bufferedEv.kind === "done") {
                            becameBusyInWindow = false;
                        }
                    }
                }

                if (!busy && !becameBusyInWindow) {
                    rawUnsub();
                    // 空闲快照已权威下发 ext.team_state(busy: false)，丢弃窗口期残留的陈旧 state(busy: true) 缓冲事件，
                    // 避免客户端在 done 之后卡在“进行中”；仅补发快照尚未包含的增量消息（同时按 entryId 与内容签名去重）。
                    const seenEntryIds = new Set<string>();
                    const seenSignatures = new Set<string>();
                    for (const m of allMessages) {
                        const rec = m as {
                            entryId?: unknown;
                            timestamp?: unknown;
                            meta?: { taskId?: unknown; memberKey?: unknown };
                            content?: unknown;
                        } | null;
                        if (typeof rec?.entryId === "string" && rec.entryId) seenEntryIds.add(rec.entryId);
                        const taskId = typeof rec?.meta?.taskId === "string" ? rec.meta.taskId : "";
                        const memberKey = typeof rec?.meta?.memberKey === "string" ? rec.meta.memberKey : "";
                        const ts = typeof rec?.timestamp === "number" ? rec.timestamp : 0;
                        if (taskId || memberKey || ts) {
                            seenSignatures.add(`${taskId}|${memberKey}|${ts}`);
                        }
                    }
                    for (const bufferedEv of buffer.splice(0)) {
                        if (bufferedEv.kind === "message") {
                            const data = bufferedEv.data as {
                                entryId?: unknown;
                                ts?: unknown;
                                meta?: { taskId?: unknown; memberKey?: unknown };
                            };
                            const eid = typeof data?.entryId === "string" ? data.entryId : "";
                            const sig = `${typeof data?.meta?.taskId === "string" ? data.meta.taskId : ""}|${typeof data?.meta?.memberKey === "string" ? data.meta.memberKey : ""}|${typeof data?.ts === "number" ? data.ts : 0}`;
                            if ((eid && seenEntryIds.has(eid)) || (sig !== "||0" && seenSignatures.has(sig))) {
                                continue;
                            }
                            forwardGroupStreamEvent(bufferedEv, writer);
                        }
                    }
                    writer.write("done", { status: "completed" });
                    await writer.flush();
                    return;
                }

                await streamGroupUntilIdle(stream, writer, sessionId, {
                    buffer,
                    attachLive: (cb) => {
                        liveHandler = cb;
                        return rawUnsub;
                    },
                });
            } finally {
                rawUnsub();
            }
        });
    },

    async getMessages({ sessionId }) {
        const [state, messages] = await Promise.all([
            readGroupDoc(sessionId),
            readGroupClientMessages(sessionId),
        ]);
        return {
            messages,
            isStreaming: Boolean(state && state.queue.length > 0),
        };
    },

    async abort({ sessionId }) {
        const { remainingCount } = await abortCurrentGroupTurn(sessionId);
        const messages = await readGroupClientMessages(sessionId);
        return {
            message: "Aborted",
            messages,
            isStreaming: remainingCount > 0,
        };
    },
};
