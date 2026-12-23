/**
 * 群任务历史路由（v7.4.3 从 server-routes.ts 拆出——v7.3 任务侧车与群 CRUD
 * 零共享 helper，是天然 seam；convId 归一（sessionId→number）在此模块单点）：
 * 任务列表（storage 扫描投影）/ 任务详情（成员执行面）/ 成员轨迹（subagents
 * 侧车同契约 {entries,total}——SubagentTraceDrawer 零改直接消费）。
 */
import type { Context, Hono } from "hono";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ConversationId, Cursor, TaskId } from "@earendil-works/pi-durable";
import { encodeSessionId, fail, reply, type AgentTraceDrawerStatus } from "@seedagent/sdk";
import { getTeamChatContext } from "./ctx.js";
import { TeamGroupDoc } from "./group-doc.js";
import { HUB_AGENT_ID, invalidSessionId } from "./group-space.js";
import { parsePositiveConvId } from "./turn-task.js";
import type { TurnInput } from "./types.js";

const ABORT_ERROR_TEXT_RE = /(?:operation|request) (?:was )?aborted|\bAbortError\b|^aborted$/i;
function normalizeAbortedAssistantMessage<T>(msg: T): T {
    if (!msg || typeof msg !== "object") return msg;
    const rec = msg as Record<string, unknown>;
    if (rec.role === "assistant" && rec.stopReason === "error" && typeof rec.errorMessage === "string" && ABORT_ERROR_TEXT_RE.test(rec.errorMessage.trim())) {
        return { ...rec, stopReason: "aborted" } as T;
    }
    return msg;
}

const CTX = BACKGROUND_CONTEXT;

type TaskScanCursor = Cursor;

/** convId 归一单点：裸正整数 convId 串或 sessionId（team-chat-hub-N）均折
 *  正整数数字串；空串/空白/0/非法值返回 undefined（详情/trace 两端点共用，保持同口径）。 */
function normalizeConvId(value: string): string | undefined {
    const trimmed = value.trim();
    if (trimmed === "") return undefined;
    const raw = /^\d+$/.test(trimmed) ? trimmed : /-(\d+)$/.exec(trimmed)?.[1];
    const parsed = parsePositiveConvId(raw);
    return parsed !== undefined ? String(parsed) : undefined;
}

interface ChildSessionState {
    outcome?: { result?: { childSessions?: Record<string, string> } | null };
    checkpoint?: { childIdByKey?: Record<string, number> };
}

/** 按自有键安全取值（防 memberKey 来自 URL path param 命中 Object.prototype）。 */
function ownValue<T>(map: Record<string, T> | undefined, key: string): T | undefined {
    return map && Object.hasOwn(map, key) ? map[key] : undefined;
}

/**
 * 单成员三级子会话解析：活 checkpoint（裸 convId）→ 终态 outcome（sessionId 归一）
 * → 可选 persistentSessions（群 doc 长活会话兜底）；统一返回正整数 convId。
 */
function resolveMemberChildConvId(
    state: ChildSessionState,
    memberKey: string,
    persistentSessions?: Record<string, string>,
): number | undefined {
    const liveRaw = ownValue(state.checkpoint?.childIdByKey, memberKey);
    if (typeof liveRaw === "number" && Number.isSafeInteger(liveRaw) && liveRaw > 0) {
        return liveRaw;
    }
    const terminalRaw = ownValue(state.outcome?.result?.childSessions, memberKey);
    if (typeof terminalRaw === "string") {
        const normalized = normalizeConvId(terminalRaw);
        if (normalized !== undefined) return Number(normalized);
    }
    return parsePositiveConvId(ownValue(persistentSessions, memberKey));
}

/** 在 app 上挂任务历史三端点（createTeamChatRoutes 调用）。 */
export function mountTaskHistoryRoutes(app: Hono): void {
    // ── 任务历史（v7.3 群管理任务 tab）：storage 扫描投影，含在飞/终态全量 ──
    //
    // GET /groups/:id/tasks?cursor=&limit=   任务列表（新→旧分页；queue 位置标注）
    // GET /groups/:id/tasks/:taskId          任务详情（成员执行面：子会话映射）
    // GET /groups/:id/tasks/:taskId/trace/:memberKey?offset=N
    //                                           成员执行轨迹（subagents 侧车同契约：
    //                                           {entries:[{kind:"entry",type:"message",message}],total}，
    //                                           SubagentTraceDrawer 零改直接消费）
    app.get("/groups/:sessionId/tasks", async (c: Context) => {
        try {
            const sessionId = c.req.param("sessionId") ?? "";
            if (invalidSessionId(sessionId)) return fail(c, `群不存在: ${sessionId}`, 404);
            const limit = Math.min(Math.max(parseInt(c.req.query("limit") || "50", 10) || 50, 1), 200);
            const cursorParam = c.req.query("cursor");
            let cursor: Record<string, unknown> | undefined;
            if (cursorParam) {
                try {
                    const parsed = JSON.parse(cursorParam) as Record<string, unknown>;
                    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) cursor = parsed;
                } catch { /* 非法 cursor 视为首页 */ }
            }
            const result = await getTeamChatContext().sessions.withSessionDocs(sessionId, async (harness, conversationId) => {
                // 存在性门用 snapshot（缺 doc→undefined 零写入）：tx.doc 对缺失
                // doc 是「建 created 草稿+document.create 写」——GET 会凭空落一份
                // 幽灵群 doc（评审 I-1）；会话不存在则抛 Conversation not exist→500
                const gdoc = await harness.snapshot(TeamGroupDoc, conversationId as ConversationId, CTX);
                if (!gdoc) return undefined;
                // 纯扫描 commit（空写 discard，不产 WAL）——scanTasks 只在 Tx/Storage 面
                return await harness.commit(async (tx) => {
                    const queueOrder = new Map((gdoc.queue ?? []).map((q, i) => [q.taskId, i] as const));
                    const page = await tx.scanTasks(
                        { conversationId: conversationId as ConversationId, kind: "seed.team-chat.turn", order: "descending" },
                        limit,
                        cursor as TaskScanCursor | undefined,
                    );
                    const tasks = page.items.map((record) => {
                        const input = (record.input ?? {}) as unknown as TurnInput;
                        const taskId = String(record.id);
                        const queuePosition = queueOrder.get(taskId);
                        const state = record.state as { status: string; outcome?: { status: string; error?: { message?: string } } };
                        return {
                            taskId,
                            message: input.message,
                            speakerName: input.speakerName,
                            picks: input.picks,
                            relayDepth: input.relayDepth,
                            status: state.status,
                            outcome: state.outcome?.status,
                            error: state.outcome?.error?.message,
                            startedAt: record.startedAt,
                            endedAt: record.endedAt,
                            // 活任务（排队/在飞）才有；undefined=非队列面（终态/在飞队首）
                            queuePosition: queuePosition === undefined ? undefined : queuePosition + 1,
                        };
                    });
                    return { tasks, nextCursor: page.next };
                }, CTX);
            });
            if (!result) return fail(c, `群不存在: ${sessionId}`, 404);
            return reply(c, result);
        } catch (error) {
            return fail(c, error instanceof Error ? error.message : String(error), 500);
        }
    });

    app.get("/groups/:sessionId/tasks/:taskId", async (c: Context) => {
        try {
            const sessionId = c.req.param("sessionId") ?? "";
            const taskId = c.req.param("taskId") ?? "";
            if (invalidSessionId(sessionId) || !/^\d+$/.test(taskId)) return fail(c, "任务不存在", 404);
            const result = await getTeamChatContext().sessions.withSessionDocs(sessionId, async (harness, conversationId) => {
                // 存在性门用 snapshot（同列表端点；tx.doc 缺失即建幽灵 doc，评审 I-1）
                const gdoc = await harness.snapshot(TeamGroupDoc, conversationId as ConversationId, CTX);
                if (!gdoc) return undefined;
                const record = await harness.getTask(Number(taskId) as TaskId, CTX);
                if (!record || record.conversationId !== conversationId || record.kind !== "seed.team-chat.turn") {
                    return null;
                }
                const input = ((record.input ?? {}) as unknown as TurnInput);
                const state = record.state as {
                    status: string;
                    outcome?: { status: string; result?: { childSessions?: Record<string, string> } | null; error?: { message?: string } };
                    checkpoint?: { childIdByKey?: Record<string, number> };
                };
                const membersByKey = new Map((gdoc.members ?? []).map((m) => [m.key, m] as const));
                const members = (input.picks ?? []).map((key) => {
                    const convId = resolveMemberChildConvId(state, key, gdoc.persistentSessions);
                    return {
                        key,
                        name: membersByKey.get(key)?.name ?? key,
                        persistent: membersByKey.get(key)?.persistent ?? false,
                        // 抽屉可寻址的子会话 sessionId（无=不可看轨迹：建会前失败等）
                        childSession: convId === undefined ? undefined : encodeSessionId(HUB_AGENT_ID, String(convId)),
                    };
                });
                    return {
                        taskId,
                        message: input.message,
                        speakerName: input.speakerName,
                        picks: input.picks ?? [],
                        relayDepth: input.relayDepth,
                        status: state.status,
                        outcome: state.outcome?.status,
                        error: state.outcome?.error?.message,
                        startedAt: record.startedAt,
                        endedAt: record.endedAt,
                        members,
                    };
            });
            if (result === undefined) return fail(c, `群不存在: ${sessionId}`, 404);
            if (result === null) return fail(c, "任务不存在", 404);
            return reply(c, result);
        } catch (error) {
            return fail(c, error instanceof Error ? error.message : String(error), 500);
        }
    });

    // 成员执行轨迹：子会话 entries → subagents 侧车同形状（extractTraceEntries
    // 同规则：非空 model 记录摊平为消息条目）。offset/total 按消息条计数，与
    // subagents 只读轨迹路由同游标语义（抽屉 applyTraceDelta 三态判定兼容）。
    // 运行中任务轨迹自然增长——抽屉 8s 对账定时器增量拉平，无需推送线
    app.get("/groups/:sessionId/tasks/:taskId/trace/:memberKey", async (c: Context) => {
        try {
            const sessionId = c.req.param("sessionId") ?? "";
            const taskId = c.req.param("taskId") ?? "";
            const memberKey = c.req.param("memberKey") ?? "";
            if (invalidSessionId(sessionId) || !/^\d+$/.test(taskId) || !memberKey) return fail(c, "任务不存在", 404);
            const offset = Math.max(0, parseInt(c.req.query("offset") || "0", 10) || 0);
            const result = await getTeamChatContext().sessions.withSessionDocs(sessionId, async (harness, conversationId) => {
                const record = await harness.getTask(Number(taskId) as TaskId, CTX);
                if (!record || record.conversationId !== conversationId || record.kind !== "seed.team-chat.turn") return null;
                const state = record.state as {
                    status: string;
                    outcome?: { status?: string; result?: { childSessions?: Record<string, string> } | null };
                    checkpoint?: { childIdByKey?: Record<string, number> };
                };
                // 子会话解析：活 checkpoint → 终态 outcome → 懒读群 doc persistent 登记。
                let childConvId = resolveMemberChildConvId(state, memberKey);
                if (childConvId === undefined) {
                    const gdoc = await harness.snapshot(TeamGroupDoc, conversationId as never, CTX);
                    childConvId = resolveMemberChildConvId(state, memberKey, gdoc?.persistentSessions);
                }
                if (childConvId === undefined) {
                    return { notFound: "成员无执行轨迹（未建子会话）" };
                }
                // 读子会话 entries（readBranchEntries 同缝：免锁分支读，agentId=hub）
                const entries = await getTeamChatContext().sessions.branchEntries(HUB_AGENT_ID, childConvId as never);
                if (!entries) return { notFound: "子会话不可读（已随群解散清理）" };
                // 摄平：只保留含 model 消息的记录（subagents extractTraceEntries 同构；
                // EntryRecord.model 本就是 readonly Message[]），同步归一 abort stopReason
                const flattened = entries
                    .filter((entry) => (entry.model ?? []).length > 0)
                    .flatMap((entry) => entry.model ?? [])
                    .map((message) => ({
                        kind: "entry" as const,
                        type: "message" as const,
                        message: normalizeAbortedAssistantMessage(message),
                    }));
                const normalizedStatus: AgentTraceDrawerStatus = (() => {
                    if (state.status === "terminal") {
                        const outcome = state.outcome?.status;
                        if (outcome === "completed" || outcome === "aborted" || outcome === "error" || outcome === "interrupted") {
                            return outcome;
                        }
                        // failed / orphaned / faulted 等底层异常终态统一归一为 error
                        return outcome ? "error" : "completed";
                    }
                    if (state.status === "waiting" || state.status === "pending" || state.status === "sleeping") {
                        return "pending";
                    }
                    return "running";
                })();
                const done = state.status === "terminal";
                return {
                    entries: flattened.slice(offset),
                    total: flattened.length,
                    status: normalizedStatus,
                    done,
                };
            });
            if (result === undefined) return fail(c, `群不存在: ${sessionId}`, 404);
            if (result === null) return fail(c, "任务不存在", 404);
            if (result.notFound !== undefined) return fail(c, result.notFound, 404);
            return reply(c, { sessionId, taskId, memberKey, ...result });
        } catch (error) {
            return fail(c, error instanceof Error ? error.message : String(error), 500);
        }
    });

}
