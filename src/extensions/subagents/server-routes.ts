/**
 * Subagents 子代理 HTTP 路由（扩展路由机制挂载）：轨迹只读端点 + 运行配置读
 * 写端点。
 *
 * 挂载点：/api/extensions/subagents/sessions/:sessionId/subagents...
 * 注册入口见本目录 routes.ts（由 src/agent/extension/extension-facets.ts 扫描发现）。
 *
 * 数据源：
 * - 轨迹/后台端点：经 sessionOps.withSessionDocs 只读直查 durable SQLite
 *   （SubagentProfile + conversation.entries() + LiveDoc）与 BackgroundAgents 文档，
 *   零激活，不碰 session 生命周期。
 * - 运行配置端点（GET/PUT /sessions/:id/subagents/:subId/config）：
 *   child-config.ts——子代理 pi.agent 文档的模型/思考档读写（主人唯一入口）。
 */
import { Hono, type Context } from "hono";
import { BACKGROUND_CONTEXT, type Context as ChordContext } from "@earendil-works/chord/context";
import { InboxDoc, LiveDoc, type ConversationId, type Cursor, type EntryRecord, type RunFailure } from "@earendil-works/pi-durable";
import { fail, reply } from "@seedagent/sdk";
import { getSubagentContext, isAgentConfigNotFoundError } from "./ctx.js";
import {
    deriveSubagentTraceStatus,
    extractTraceEntries,
    getLiveSubagentTraceStatus,
    isBackgroundTraceBusy,
    activeBackgroundTraceStatus,
    mapWithConcurrency,
    statusFromRunFailure,
} from "./executor.js";
import { SubagentProfile } from "./subagent-docs.js";
import { listBackgroundAgents, stopBackgroundAgent } from "./background.js";
import { getSubagentConfig, putSubagentConfig } from "./child-config.js";
import { readInteraction, sendInteraction } from "./interaction.js";

const CTX: ChordContext = BACKGROUND_CONTEXT;
const LIST_SNAPSHOT_CONCURRENCY = 16;

/** 翻页收集子会话条目（fork-aware），按时间正序返回（entries() 为 newest-first）。 */
async function readConversationEntries(conversation: {
    entries(
        query: Record<string, never>,
        limit: number,
        cursor: Cursor | undefined,
        ctx: ChordContext,
    ): Promise<{ items: readonly EntryRecord[]; next?: Cursor }>;
}): Promise<EntryRecord[]> {
    const records: EntryRecord[] = [];
    let cursor: Cursor | undefined;
    for (;;) {
        const page = await conversation.entries({}, 100, cursor, CTX);
        records.push(...page.items);
        cursor = page.next;
        if (cursor === undefined) break;
    }
    records.reverse();
    return records;
}

/** 从内存实时态 / LiveDoc 派生轻量运行元数据，避免列表端点翻页全读消息体。 */
function deriveLightweightListStatus(
    liveStatus: ReturnType<typeof getLiveSubagentTraceStatus>,
    live: { run?: unknown; runFailure?: Pick<RunFailure, "reason"> } | undefined,
): { running: boolean; status?: string } {
    if (liveStatus) {
        return { running: !liveStatus.done, status: liveStatus.status };
    }
    if (live?.run !== undefined) {
        return { running: true, status: "running" };
    }
    const failureStatus = statusFromRunFailure(live?.runFailure);
    return failureStatus !== undefined ? { running: false, status: failureStatus } : { running: false };
}

export interface SubagentListItem {
    subagentSessionId: string;
    file: string;
    subagentId: string;
    name: string;
    slot: string;
    running: boolean;
    status?: string;
    parentConversationId?: string;
    resumedFrom?: string;
}

export function createSubagentTraceRoutes(): Hono {
    const app = new Hono();

    /**
     * GET /sessions/:sessionId/subagents — List subagent sessions for a parent session
     *
     * 只读扫描 durable SQLite 中归属于 sessionId 的 SubagentProfile 子会话（零激活）。
     * 仅读取 SubagentProfile 与 LiveDoc 轻量元数据，不翻页读取子会话全量消息条目，
     * 避免大库持锁读放大；具体消息轨迹按需由 GET /sessions/:sessionId/subagents/:subId 读取。
     */
    app.get("/sessions/:sessionId/subagents", async (c: Context) => {
        try {
            const sessionId = c.req.param("sessionId")!;
            const files = await getSubagentContext().sessions.withSessionDocs(sessionId, async (harness, rootId) => {
                const parentMeta = await getSubagentContext().sessions.readMeta(harness, rootId, CTX);
                if (!parentMeta) return null;

                const ids: ConversationId[] = [];
                let cursor: Cursor | undefined;
                for (;;) {
                    const page = await harness.commit((tx) => tx.scanConversations({}, 100, cursor), CTX);
                    // 所有子代理（前台/resume fork/后台工人）创建时均挂 task ownership；无 owner 的为主会话/分支，直接剪枝
                    for (const record of page.items) {
                        if (!record.owner) continue;
                        ids.push(record.id);
                    }
                    cursor = page.next;
                    if (cursor === undefined) break;
                }

                const out = (
                    await mapWithConcurrency(ids, LIST_SNAPSHOT_CONCURRENCY, async (id): Promise<SubagentListItem | null> => {
                        const profile = await harness.snapshot(SubagentProfile, id, CTX);
                        if (!profile || !profile.subagentId || profile.parentSessionId !== sessionId) return null;
                        const subId = String(id);
                        const liveStatus = getLiveSubagentTraceStatus(sessionId, subId);
                        const background = profile.slot.startsWith("bg:");
                        // Read inbox before LiveDoc: a queued input promoted between
                        // reads is visible in at least one sample.
                        const inbox = background ? await harness.snapshot(InboxDoc, id, CTX) : undefined;
                        const live = background || !liveStatus ? await harness.snapshot(LiveDoc, id, CTX) : undefined;
                        const { running, status } = background
                            ? isBackgroundTraceBusy(live, inbox)
                                ? { running: true, status: activeBackgroundTraceStatus(liveStatus?.done ? undefined : liveStatus?.status) }
                                : { running: false, status: statusFromRunFailure(live?.runFailure) ?? (liveStatus?.done ? liveStatus.status : undefined) }
                            : deriveLightweightListStatus(liveStatus, live);
                        return {
                            subagentSessionId: subId,
                            file: `durable:${subId}`,
                            subagentId: profile.subagentId,
                            name: profile.name,
                            slot: profile.slot,
                            running,
                            ...(status !== undefined ? { status } : {}),
                            ...(profile.parentConversationId !== undefined ? { parentConversationId: profile.parentConversationId } : {}),
                            ...(profile.resumedFrom !== undefined ? { resumedFrom: profile.resumedFrom } : {}),
                        };
                    })
                ).filter((item): item is SubagentListItem => item !== null);
                out.sort((a, b) => Number(a.subagentSessionId) - Number(b.subagentSessionId));
                return out;
            });
            if (files === undefined || files === null) return fail(c, "No subagent sessions for this session", 404);
            return reply(c, { sessionId, subagents: files });
        } catch (err: unknown) {
            if (isAgentConfigNotFoundError(err)) {
                return fail(c, "No subagent sessions for this session", 404);
            }
            return fail(c, err instanceof Error ? err.message : String(err), 500);
        }
    });

    /**
     * GET /sessions/:sessionId/subagents/:subId?offset=N — Read subagent trace (incremental)
     *
     * 直读 durable SQLite 子会话条目（经 SubagentProfile 校验 parentSessionId 归属），
     * 按与实时 SSE 推送（ext.subagent_trace）同源的 `{ kind: "entry", type: "message", message }`
     * 投影后返回 offset 之后的部分。offset/total 均按消息 entry 计数。
     */
    app.get("/sessions/:sessionId/subagents/:subId", async (c: Context) => {
        try {
            const sessionId = c.req.param("sessionId")!;
            const subId = c.req.param("subId")!;
            const parsedId = Number(subId);
            if (!Number.isSafeInteger(parsedId) || parsedId <= 0 || String(parsedId) !== subId) {
                return fail(c, "Subagent trace not found", 404);
            }
            const childId = parsedId as ConversationId;

            const loaded = await getSubagentContext().sessions.withSessionDocs(sessionId, async (harness) => {
                const profile = await harness.snapshot(SubagentProfile, childId, CTX);
                if (!profile || !profile.subagentId || profile.parentSessionId !== sessionId) return null;
                const conv = await harness.conversation(childId, CTX);
                if (!conv) return null;
                const records = await readConversationEntries(conv);
                const allEntries = extractTraceEntries(records);

                const liveStatus = getLiveSubagentTraceStatus(sessionId, subId);
                let statusMeta: { status: string; done: boolean; turns: number };
                if (profile.slot.startsWith("bg:")) {
                    const inbox = await harness.snapshot(InboxDoc, childId, CTX);
                    const live = await harness.snapshot(LiveDoc, childId, CTX);
                    const busy = isBackgroundTraceBusy(live, inbox);
                    statusMeta = deriveSubagentTraceStatus(records, busy, live?.runFailure);
                    if (busy) statusMeta.status = activeBackgroundTraceStatus(liveStatus?.done ? undefined : liveStatus?.status);
                } else if (liveStatus) {
                    statusMeta = { status: liveStatus.status, done: liveStatus.done, turns: liveStatus.turns };
                } else {
                    const live = await harness.snapshot(LiveDoc, childId, CTX);
                    statusMeta = deriveSubagentTraceStatus(records, live?.run !== undefined, live?.runFailure);
                }
                return { allEntries, statusMeta };
            });
            if (loaded === undefined) return fail(c, "No subagent sessions for this session", 404);
            if (loaded === null) return fail(c, "Subagent trace not found", 404);

            const offset = Math.max(0, parseInt(c.req.query("offset") || "0", 10) || 0);
            const total = loaded.allEntries.length;
            const entries = offset >= total ? [] : loaded.allEntries.slice(offset);
            return reply(c, {
                sessionId,
                subagentSessionId: subId,
                file: `durable:${subId}`,
                total,
                entries,
                ...loaded.statusMeta,
            });
        } catch (err: unknown) {
            if (isAgentConfigNotFoundError(err)) {
                return fail(c, "No subagent sessions for this session", 404);
            }
            return fail(c, err instanceof Error ? err.message : String(err), 500);
        }
    });

    /**
     * GET /sessions/:sessionId/background — List background subagents
     *
     * 面板兑底/调试面：只读列出主会话的后台子代理状态（与 ext.subagent_state
     * 事件载荷同形状）。正常到达线是推送线（SSE）+ attach 快照线，本路由仅供
     * 面板主动刷新/无流期间核对。零激活（withDockedBranchDocs 只读缝）。
     */
    app.get("/sessions/:sessionId/background", async (c: Context) => {
        try {
            const sessionId = c.req.param("sessionId")!;
            const agents = await listBackgroundAgents(sessionId);
            // undefined = 会话 id 非法（decodeSessionId 失败）：与轨迹端点/stop 端点
            // 同语义返 404；会话存在但无工人是合法空态（[] → 200）
            if (agents === undefined) return fail(c, "Session not found", 404);
            return reply(c, { sessionId, agents });
        } catch (err: unknown) {
            return fail(c, err instanceof Error ? err.message : String(err), 500);
        }
    });

    /**
     * POST /sessions/:sessionId/background/:name/stop — Stop a background subagent's current work
     *
     * 面板停止按钮入口（与工具 stop 动作同语义：子会话当前工作中止、会话保留
     * 仍可 send；busy 期可用——停止是 busy 期的正当操作，goal stop 同模式）。
     * 响应带回停止后的状态清单（idle 无流时 emit 推送 no-op，它是客户端
     * 到达新状态的唯一通道；busy 流开时推送线已到，此处幂等）。
     */
    app.post("/sessions/:sessionId/background/:name/stop", async (c: Context) => {
        try {
            const sessionId = c.req.param("sessionId")!;
            const name = c.req.param("name")!;
            const result = await stopBackgroundAgent(sessionId, name);
            if (!result.ok) return fail(c, result.message, 404);
            return reply(c, { ok: true, agents: result.agents });
        } catch (err: unknown) {
            return fail(c, err instanceof Error ? err.message : String(err), 500);
        }
    });

    /**
     * GET /sessions/:sessionId/subagents/:subId/config — Read a subagent's runtime config
     *
     * 主人读子代理运行配置（模型/思考档 + 按当前模型算出的可选档位）。与轨迹
     * 路由同形寻址（parentSessionId + subId，多一段 /config 不冲突）；归属校验
     * （profile.parentSessionId 匹配）在后端 child-config 内。错误码：404 会话/
     * 子代理不存在或不归属、500 模型注册表不可用。
     */
    app.get("/sessions/:sessionId/subagents/:subId/config", async (c: Context) => {
        try {
            const sessionId = c.req.param("sessionId")!;
            const subId = c.req.param("subId")!;
            const result = await getSubagentConfig(sessionId, subId);
            if (!result.ok) return fail(c, result.error, result.status);
            return reply(c, result.config);
        } catch (err: unknown) {
            return fail(c, err instanceof Error ? err.message : String(err), 500);
        }
    });

    /**
     * PUT /sessions/:sessionId/subagents/:subId/config — Write a subagent's runtime config
     *
     * 主人改子代理模型/思考档的唯一写入口（body: { provider, model, thinkingLevel }，
     * 至少一组；provider/model 成对）。生效边界：下一次模型请求（运行中改正是
     * 本功能的用途，不检查 busy）。错误码：400 请求体非法或档位不支持、404 会话/
     * 子代理/模型不存在、500 模型注册表不可用。非法 JSON 请求体 400 且不触达
     * 配置层。
     */
    app.put("/sessions/:sessionId/subagents/:subId/config", async (c: Context) => {
        try {
            const sessionId = c.req.param("sessionId")!;
            const subId = c.req.param("subId")!;
            let body: unknown;
            try {
                body = await c.req.json();
            } catch {
                return fail(c, "Invalid request body", 400);
            }
            const result = await putSubagentConfig(sessionId, subId, body);
            if (!result.ok) return fail(c, result.error, result.status);
            return reply(c, result.config);
        } catch (err: unknown) {
            return fail(c, err instanceof Error ? err.message : String(err), 500);
        }
    });

    app.get("/sessions/:sessionId/subagents/:subId/interaction", async (c: Context) => {
        try {
            const result = await readInteraction(c.req.param("sessionId")!, c.req.param("subId")!, c.req.query("requestId"));
            return result.ok ? reply(c, result.view) : fail(c, result.error, result.status);
        } catch (error) {
            if (isAgentConfigNotFoundError(error)) return fail(c, "Subagent interaction not found", 404);
            return fail(c, String(error), 500);
        }
    });
    app.post("/sessions/:sessionId/subagents/:subId/interaction", async (c: Context) => {
        let input: Parameters<typeof sendInteraction>[2];
        try { input = await c.req.json(); } catch { return fail(c, "Invalid interaction request", 400); }
        try {
            const result = await sendInteraction(c.req.param("sessionId")!, c.req.param("subId")!, input);
            return result.ok ? reply(c, result.view, result.view.status === "accepted" ? 202 : 200) : fail(c, result.error, result.status);
        } catch (error) {
            if (isAgentConfigNotFoundError(error)) return fail(c, "Subagent interaction not found", 404);
            return fail(c, String(error), 500);
        }
    });

    return app;
}
