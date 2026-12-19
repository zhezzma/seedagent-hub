/**
 * GroupTurnTask：一个群回合的 durable 两相任务（deliver → report）。
 *
 * 增强特性：
 * - 串行 = durable waiting 任务链（重启自动续排）；
 * - 即完即投：deliver 相每完成一位成员即回投 `team.bot_message` 并广播 `ext.team_report`
 *   （复用 postedKeys 保证 crash 幂等），不再等全员结束、stop 也不丢已产出回复；
 * - 实时进度：`ext.team_state` 在成员切换时广播在飞成员与进度（向后兼容 `{ busy }`）；
 * - 双执行模式：sequential（串行，后续成员实时可见前一位刚发回复）/ parallel（多成员并行，
 *   child 预建串行 commit，submit+wait 并发，落盘串行队列化）；
 * - 单成员超时保护（默认 5 分钟，可经 `extensions.team-chat.memberTimeoutMs` 配置）；
 * - 全员 `@` 接力收集 + 松绑 `spoken`（禁止自指、同链单人最多 2 次 + `MAX_RELAY_DEPTH` 熔断），
 *   打通「群主派活 → 成员完成 → @群主 汇总验收」闭环；
 * - persistent 成员水位增量：终态推进 `persistentWatermarks`，下回合仅注入新增群消息。
 */
import {
    configure,
    defineTask,
    type ConversationId,
    type TaskId,
    type TaskRuntime,
    type ToolRegistration,
} from "@earendil-works/pi-durable";
import type { Message } from "@earendil-works/pi-ai";
import { type Context } from "@earendil-works/chord/context";

import type { JsonValue } from "@earendil-works/chord/json";
import { encodeSessionId } from "@seedagent/sdk";
import { getTeamChatContext, SEED_MESSAGE_KIND, type SeedAttributedMessageData } from "./ctx.js";
import { TeamGroupDoc } from "./group-doc.js";
import { memberConfigureChange, buildMemberInstructions } from "./member-config.js";
import { buildMemberPrompt, maxTranscriptTs, readTranscriptLines, type TranscriptLine } from "./member-prompt.js";
import { HUB_AGENT_ID } from "./group-space.js";
import { resolveResponders, type RouterDoc } from "./router.js";
import { isPassText } from "./provenance.js";
import { notifyGroupStream } from "./stream-hub.js";
import type { DefaultResponder, GroupExecutionMode, GroupMemberDoc, TeamMessageData, TeamQueueProjectionItem, TeamStateEventData } from "./types.js";

// ─── 两仓契约（事件名必须 ext. 前缀，改名须与 seedcode 同步）──────────────────

/** 群状态事件（busy 投影/在飞进度/回合起止；客户端按字面量订阅）。 */
export const GROUP_STATE_EVENT = "ext.team_state";

/** 群消息事件（回投后广播；客户端幂等拉取 /messages）。 */
export const GROUP_REPORT_EVENT = "ext.team_report";

/** @ 接力深度熔断（链深超此即止，防成环）。 */
export const MAX_RELAY_DEPTH = 3;

/** 同接力链单成员最多发言次数（2=允许「群主派活 → 成员做完 → @群主验收」闭环）。 */
export const MAX_MEMBER_SPEAKS_PER_CHAIN = 2;

/** 单成员默认超时（5 分钟；可通过 extensions.team-chat.memberTimeoutMs 覆盖，0=不超时）。 */
export const DEFAULT_MEMBER_TIMEOUT_MS = 5 * 60_000;

/** 群状态广播（ext.team_state）：支持仅 { busy } 终态或带在飞进度与实时队列投影。 */
export interface LiveGroupTurnProgress {
    taskId?: string;
    activeMemberKeys?: string[];
    activeMemberNames?: string[];
    completedMemberKeys?: string[];
    picks?: string[];
    statusText?: string;
}

const MAX_LIVE_GROUP_PROGRESS = 256;
const liveGroupProgressMap = new Map<string, LiveGroupTurnProgress>();

export function getLiveGroupTurnProgress(sessionId: string): LiveGroupTurnProgress | undefined {
    return liveGroupProgressMap.get(sessionId);
}

function updateLiveGroupTurnProgress(sessionId: string, payload: TeamStateEventData): void {
    if (!payload.busy) {
        liveGroupProgressMap.delete(sessionId);
        return;
    }
    const existing = liveGroupProgressMap.get(sessionId);
    const hasProgress =
        Array.isArray(payload.activeMemberKeys)
        || Array.isArray(payload.activeMemberNames)
        || Array.isArray(payload.completedMemberKeys)
        || Array.isArray(payload.picks)
        || typeof payload.statusText === "string";
    if (!hasProgress) {
        if (existing && payload.headTaskId && existing.taskId && existing.taskId !== payload.headTaskId) {
            liveGroupProgressMap.delete(sessionId);
        }
        return;
    }
    liveGroupProgressMap.delete(sessionId);
    liveGroupProgressMap.set(sessionId, {
        taskId: payload.taskId ?? payload.headTaskId ?? existing?.taskId,
        activeMemberKeys: payload.activeMemberKeys ? [...payload.activeMemberKeys] : existing?.activeMemberKeys,
        activeMemberNames: payload.activeMemberNames ? [...payload.activeMemberNames] : existing?.activeMemberNames,
        completedMemberKeys: payload.completedMemberKeys ? [...payload.completedMemberKeys] : existing?.completedMemberKeys,
        picks: payload.picks ? [...payload.picks] : existing?.picks,
        statusText: payload.statusText ?? existing?.statusText,
    });
    while (liveGroupProgressMap.size > MAX_LIVE_GROUP_PROGRESS) {
        const oldest = liveGroupProgressMap.keys().next().value;
        if (!oldest) break;
        liveGroupProgressMap.delete(oldest);
    }
}

export async function broadcastGroupState(shellConversationId: ConversationId, state: TeamStateEventData): Promise<void> {
    const sessionId = encodeSessionId(HUB_AGENT_ID, shellConversationId);
    let payload: TeamStateEventData = state;
    if (payload.queue === undefined) {
        if (!payload.busy) {
            payload = { ...payload, queueLength: 0, headTaskId: undefined, queue: [] };
        }
    } else if (payload.queueLength === undefined) {
        payload = {
            ...payload,
            queueLength: payload.queue.length,
            headTaskId: payload.headTaskId ?? payload.queue[0]?.taskId,
        };
    }
    const { refreshMessages, ...eventData } = payload;
    const wsRefresh = refreshMessages === true ? "always" : (refreshMessages || undefined);
    updateLiveGroupTurnProgress(sessionId, eventData);
    notifyGroupStream(sessionId, { kind: "state", data: eventData });
    if (!eventData.busy) {
        notifyGroupStream(sessionId, { kind: "done" });
    }
    try {
        getTeamChatContext().events.broadcast({
            sessionId,
            event: GROUP_STATE_EVENT,
            data: eventData,
            ...(wsRefresh ? { refreshMessages: wsRefresh } : {}),
        });
    } catch { /* best effort：重开群会话时 GET /groups/:id queue 投影兑底 */ }
}

/** 正整数 conversationId 解析守卫：拒空串/空白/0/非安全整数，避免 Number("") / Number(" ") 折算为 0。 */
export function parsePositiveConvId(recorded: unknown): number | undefined {
    if (typeof recorded !== "string") return undefined;
    const trimmed = recorded.trim();
    if (trimmed === "" || !/^\d+$/.test(trimmed)) return undefined;
    const n = Number(trimmed);
    return Number.isSafeInteger(n) && n > 0 ? n : undefined;
}

/** 读单成员超时配置（非法值回落默认；0 表示禁用超时）。 */
function readMemberTimeoutMs(): number {
    try {
        const raw = getTeamChatContext().config.get<{ memberTimeoutMs?: unknown }>();
        if (typeof raw?.memberTimeoutMs === "number" && Number.isFinite(raw.memberTimeoutMs) && raw.memberTimeoutMs >= 0) {
            return raw.memberTimeoutMs;
        }
    } catch { /* ignore */ }
    return DEFAULT_MEMBER_TIMEOUT_MS;
}

// ─── 任务 input / checkpoint ─────────────────────────────────────────────

export interface TurnInput {
    /** 壳会话 conversation id（number 形态 ConversationId）。 */
    shellConversationId: number;
    /** 本回合消息发起者显示名。 */
    speakerName: string;
    /** 原始消息文本（含 @；拼 prompt 时 provenance 包裹）。 */
    message: string;
    /** 本回合应答成员 key 列表（router 决出，保序）。 */
    picks: string[];
    /** @ 回环深度（0=人消息直发；1..MAX_RELAY_DEPTH=bot 接力）。 */
    relayDepth: number;
    /** waiting 链前驱任务 id（字符串化 TaskId；群串行的持久语义）。 */
    prevTaskId?: string;
    /** 本接力链此前已完成发言的成员 key 记录（允许同成员出现多次以计数）。 */
    answered: string[];
}

interface MemberResult {
    key: string;
    name: string;
    /** 本回合成员回复文本（空=沉默）。 */
    text: string;
    ok: boolean;
    error?: string;
    /** 本回合驱动过的 persistent 会话 sessionId（abort 显式停用；null/未设=非 persistent）。 */
    drivenPersistentSession?: string | null;
    /** 本回合成员实际读到的群消息最大时间戳（推进 persistentWatermarks 用，不跨越并发/后续成员回复）。 */
    seenWatermarkTs?: number;
}

/** 通用 checkpoint 字段（两相共用）。 */
interface TurnCheckpointBase {
    memberIndex: number;
    results: MemberResult[];
    /** waiting 链已就位标记（防 resume 重进时二次 waiting）。 */
    waitedOn?: string;
    /** 本回合已回投的成员消息键（deliver/report 共享幂等锚，防 crash 重投双气泡）。 */
    postedKeys?: string[];
    /** 正在投递中的 persistent 会话 sessionId（串行单成员路径）。 */
    pendingPersistentSession?: string;
    /** 正在投递中的 persistent 会话集合（并行多成员路径）。 */
    pendingPersistentSessions?: string[];
    /** 本回合已建的 per-turn/persistent 子会话（key→convId；crash resume 复用）。 */
    childIdByKey?: Record<string, number>;
}

type TurnCheckpoint =
    | (TurnCheckpointBase & { phase: "deliver" })
    | (TurnCheckpointBase & { phase: "report" });

interface TurnTerminalResult {
    childSessions: Record<string, string>;
}

function childSessionsOf(cp: TurnCheckpointBase): TurnTerminalResult {
    return {
        childSessions: Object.fromEntries(
            Object.entries(cp.childIdByKey ?? {}).map(([key, id]) => [key, encodeSessionId(HUB_AGENT_ID, String(id))]),
        ),
    };
}

// ─── 成员 persistent 长活锚 ─────────────────────────────────────────────

export const TeamPersistentAnchor = defineTask<null, { phase: "done" }, null>({
    name: "seed.team-chat.anchor",
    version: 1,
    initial: () => ({ phase: "done" }),
    phases: {
        done: async (_anchor, runtime, ctx) => {
            await runtime.commit(() => ({ status: "terminal", outcome: { status: "completed", result: null } }), ctx);
        },
    },
    abort: async (_anchor, runtime, ctx) => {
        await runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), ctx);
    },
});

// ─── GroupTurnTask ──────────────────────────────────────────────────────

type TurnRuntime = TaskRuntime<TurnInput, TurnCheckpoint, TurnTerminalResult | null, object>;

export const GroupTurnTask = defineTask<TurnInput, TurnCheckpoint, TurnTerminalResult | null>({
    name: "seed.team-chat.turn",
    version: 1,
    initial: () => ({ phase: "deliver", memberIndex: 0, results: [] }),
    phases: {
        deliver: async (reporter, runtime, ctx) => {
            const input = reporter.input;
            let cp: TurnCheckpoint & { phase: "deliver" } = {
                ...reporter.state.checkpoint,
                results: [...reporter.state.checkpoint.results],
                ...(reporter.state.checkpoint.postedKeys ? { postedKeys: [...reporter.state.checkpoint.postedKeys] } : {}),
                ...(reporter.state.checkpoint.pendingPersistentSessions
                    ? { pendingPersistentSessions: [...reporter.state.checkpoint.pendingPersistentSessions] }
                    : {}),
            };

            // 1) waiting 链就位：前驱非终态即 park
            if (input.prevTaskId !== undefined && cp.waitedOn !== input.prevTaskId) {
                const checkpoint = { ...cp, waitedOn: input.prevTaskId };
                await runtime.commit(
                    () => ({
                        status: "waiting",
                        on: [Number(input.prevTaskId) as TaskId],
                        policy: "allSettled" as const,
                        checkpoint,
                    }),
                    ctx,
                );
                return;
            }

            // 1.5) 壳存活检查：解散后残活任务直接收尾
            try {
                const shellSessionId = encodeSessionId(HUB_AGENT_ID, input.shellConversationId);
                const info = (await getTeamChatContext().sessions.info(shellSessionId)) as { deleted?: boolean } | undefined;
                if (!info || info.deleted) {
                    await finalizeFailedTurn(runtime, ctx, input, "群已解散，回合终止", cp);
                    return;
                }
            } catch { /* 读失败不阻断 */ }

            // 2) 读群 doc
            let doc: GroupStateView;
            try {
                doc = await readGroupState(runtime, ctx, input);
            } catch (error) {
                if (ctx.abortSignal?.aborted) return;
                const message = error instanceof Error ? error.message : String(error);
                getTeamChatContext().log.error(`[team-chat] deliver aborted (doc unreadable): ${message}`, HUB_AGENT_ID);
                await finalizeFailedTurn(runtime, ctx, input, `群状态不可读，回合终止：${message}`, cp);
                return;
            }

            // 2.2) 队列断链自动桥接（P0-3）：若队列中间任务被单独取消，本任务被提前唤醒但
            //      前方仍有未完成任务（myIdx > 0），重新 waiting 在当前直接前驱上，守住串行不变式
            const myQueueIdx = doc.queueTaskIds.indexOf(String(runtime.taskId));
            if (myQueueIdx > 0) {
                const aheadTaskId = doc.queueTaskIds[myQueueIdx - 1]!;
                const checkpoint = { ...cp, waitedOn: aheadTaskId };
                await runtime.commit(
                    () => ({
                        status: "waiting",
                        on: [Number(aheadTaskId) as TaskId],
                        policy: "allSettled" as const,
                        checkpoint,
                    }),
                    ctx,
                );
                return;
            }

            // 2.5) 成员投递主流程（串行或并行；用 cpBox 引用持有最新 checkpoint，确保
            //      任意 commit 抛错进外层 catch 时 finalizeFailedTurn 拿到完整 childIdByKey）
            const cpBox = { current: cp };
            try {
                const transcriptLines = await readTranscriptLines(input.shellConversationId as ConversationId);
                const membersByKey = new Map(doc.members.map((m) => [m.key, m] as const));
                const completedKeys = new Set(cpBox.current.results.map((r) => r.key));
                const posted = new Set(cpBox.current.postedKeys ?? []);
                // P1-1 crash 窗口幂等补齐：若上次崩在「postCustomEntry 已落盘、commitCheckpoint 未提交」之间，
                // 从壳会话已存在的本 taskId 条目预加载 posted，彻底避免重投双气泡
                const taskIdStr = String(runtime.taskId);
                for (const line of transcriptLines) {
                    if (line.taskId === taskIdStr && line.memberKey) {
                        posted.add(`${taskIdStr}:${line.memberKey}`);
                    }
                }
                const remainingPicks = input.picks.filter((key) => !completedKeys.has(key));

                if (doc.executionMode === "parallel" && remainingPicks.length > 1) {
                    await deliverParallel(
                        input, doc, remainingPicks, membersByKey, transcriptLines, completedKeys, posted, runtime, ctx, cpBox,
                    );
                } else {
                    await deliverSequential(
                        input, doc, membersByKey, transcriptLines, completedKeys, posted, runtime, ctx, cpBox,
                    );
                }

                // 若任务已被中止/关闭，直接退出交由 abort handler 或重启 resume 接管
                if (ctx.abortSignal?.aborted) return;

                // 4) 全员完成 → report 相
                await runtime.commit(() => ({ status: "running", checkpoint: { ...cpBox.current, phase: "report" } }), ctx);
            } catch (error) {
                if (ctx.abortSignal?.aborted) return;
                const message = error instanceof Error ? error.message : String(error);
                getTeamChatContext().log.error(`[team-chat] deliver faulted (caught): ${message}`, HUB_AGENT_ID);
                await finalizeFailedTurn(runtime, ctx, input, `回合投递异常终止：${message}`, cpBox.current);
            }
        },

        report: async (reporter, runtime, ctx) => {
            const input = reporter.input;
            const cp = { ...reporter.state.checkpoint };
            const results = cp.results ?? [];
            const posted = new Set(cp.postedKeys ?? []);
            try {
                // P1-1 crash 窗口兜底：从壳会话预加载本 taskId 已回投的成员键
                try {
                    const taskIdStr = String(runtime.taskId);
                    const existingLines = await readTranscriptLines(input.shellConversationId as ConversationId);
                    for (const line of existingLines) {
                        if (line.taskId === taskIdStr && line.memberKey) {
                            posted.add(`${taskIdStr}:${line.memberKey}`);
                        }
                    }
                } catch { /* best effort */ }

                // 1) 回投兜底（deliver 已即完即投；此处仅补投 crash 窗口漏投或单测直进 report 相的条目）
                const commitPosted = () => runtime.commit(
                    () => ({ status: "running", checkpoint: { ...cp, postedKeys: [...posted] } }),
                    ctx,
                );
                const spokeResults: Array<{ key: string; name: string; text: string }> = [];
                for (const result of results) {
                    const postOutcome = await postMemberResultIfNeeded(input, runtime, result, posted);
                    if (postOutcome.postedNow) {
                        await commitPosted();
                    }
                    if (result.ok && !isPassText(result.text)) {
                        spokeResults.push({ key: result.key, name: result.name, text: result.text });
                    }
                }

                // 2) @ 回环：扫描本回合全部非沉默成员的回复（不再吞掉前面成员的 @）
                const relay = input.relayDepth < MAX_RELAY_DEPTH && spokeResults.length > 0
                    ? await resolveRelay(runtime, ctx, input, spokeResults)
                    : null;

                // 3) 终态：摘 queue + 按成员实际读到的水位推进 persistentWatermarks + 原子建接力任务
                let busyAfter = false;
                let queueAfter: TeamQueueProjectionItem[] = [];
                await runtime.commit(async (tx) => {
                    const gdoc = await tx.doc(TeamGroupDoc, input.shellConversationId as ConversationId);
                    const remain = gdoc.queue.filter((q) => q.taskId !== String(runtime.taskId));
                    gdoc.queue = remain;

                    // 推进本回合成功参与的 persistent 成员水位：
                    // - 使用成员实际看过的 transcript 最大 ts（seenWatermarkTs），不跨越同回合其他成员/用户新消息（P0-2）；
                    // - 仅当 gdoc.persistentSessions[key] 仍指向本回合驱动的会话时更新，避免覆盖刚 /reset 的新会话（P1-5）。
                    const watermarks = { ...(gdoc.persistentWatermarks ?? {}) };
                    let watermarkChanged = false;
                    const persistentKeys = new Set(
                        (gdoc.members ?? []).filter((m) => m.persistent).map((m) => m.key),
                    );
                    for (const r of results) {
                        if (!r.ok || !persistentKeys.has(r.key) || !r.seenWatermarkTs || r.seenWatermarkTs <= 0) continue;
                        const currentConvId = gdoc.persistentSessions?.[r.key];
                        const drivenConvId = r.drivenPersistentSession
                            ? /-(\d+)$/.exec(r.drivenPersistentSession)?.[1]
                            : undefined;
                        if (!currentConvId || (drivenConvId && currentConvId !== drivenConvId)) continue;
                        const prev = watermarks[r.key] ?? 0;
                        if (r.seenWatermarkTs > prev) {
                            watermarks[r.key] = r.seenWatermarkTs;
                            watermarkChanged = true;
                        }
                    }
                    if (watermarkChanged) {
                        gdoc.persistentWatermarks = watermarks;
                    }

                    if (relay) {
                        const prevTaskId = remain.length > 0 ? remain[remain.length - 1]!.taskId : undefined;
                        const relayInput = { ...relay.nextInput, ...(prevTaskId !== undefined ? { prevTaskId } : {}) };
                        const nextTaskId = await tx.createTask(GroupTurnTask, relayInput, {
                            ownership: { kind: "conversation" },
                            background: true,
                            conversationId: input.shellConversationId as ConversationId,
                        });
                        gdoc.queue.push({
                            taskId: String(nextTaskId),
                            message: relayInput.message,
                            picks: relayInput.picks,
                            enqueuedAt: Date.now(),
                        });
                    }
                    busyAfter = gdoc.queue.length > 0;
                    queueAfter = gdoc.queue.map((q) => ({
                        taskId: q.taskId,
                        message: q.message,
                        picks: [...q.picks],
                        enqueuedAt: q.enqueuedAt,
                    }));
                    return { status: "terminal", outcome: { status: "completed", result: childSessionsOf(cp) } };
                }, ctx);
                await broadcastGroupState(input.shellConversationId as ConversationId, {
                    busy: busyAfter,
                    queueLength: queueAfter.length,
                    headTaskId: queueAfter[0]?.taskId,
                    queue: queueAfter,
                });

                // 4) 群回合收尾通知（铃铛开关对群会话生效）
                if (!busyAfter && spokeResults.length > 0) {
                    void sendGroupTurnNotify(input.shellConversationId as ConversationId).catch((error) => {
                        getTeamChatContext().log.warn(
                            `[team-chat] group turn notify failed: ${error instanceof Error ? error.message : String(error)}`,
                            HUB_AGENT_ID,
                        );
                    });
                }
            } catch (error) {
                if (ctx.abortSignal?.aborted) return;
                const message = error instanceof Error ? error.message : String(error);
                getTeamChatContext().log.error(`[team-chat] report faulted (caught): ${message}`, HUB_AGENT_ID);
                await finalizeFailedTurn(runtime, ctx, input, `回合回报异常终止：${message}`, cp);
            }
        },
    },

    abort: async (reporter, runtime, ctx) => {
        const input = reporter.input;
        const cp = reporter.state.checkpoint;
        let busyAfter = false;
        let wasHeadOrEmpty = true;
        let queueAfter: TeamQueueProjectionItem[] = [];
        try {
            await runtime.commit(async (tx) => {
                const gdoc = await tx.doc(TeamGroupDoc, input.shellConversationId as ConversationId);
                const myId = String(runtime.taskId);
                wasHeadOrEmpty = gdoc.queue.length === 0 || gdoc.queue[0]?.taskId === myId;
                gdoc.queue = gdoc.queue.filter((q) => q.taskId !== myId);
                busyAfter = gdoc.queue.length > 0;
                queueAfter = gdoc.queue.map((q) => ({
                    taskId: q.taskId,
                    message: q.message,
                    picks: [...q.picks],
                    enqueuedAt: q.enqueuedAt,
                }));
                return { status: "terminal", outcome: { status: "aborted" as const, result: childSessionsOf(cp) } };
            }, ctx);
        } catch (error) {
            getTeamChatContext().log.error(`[team-chat] abort commit failed（harness 重试兑底）: ${error instanceof Error ? error.message : String(error)}`, HUB_AGENT_ID);
            return;
        }
        const abortTargets = collectAbortTargetSessions(cp);
        for (const sessionId of abortTargets) {
            try {
                await getTeamChatContext().sessions.abort(sessionId);
            } catch { /* best effort */ }
        }
        // 取消的是队首运行中任务（或队列已空）：先落盘「回合已中止」再广播终态，
        // 确保 SSE done 触发客户端重拉 /messages 时中止对账行已可见。
        // 若仅取消排队中的后续任务（队首仍在运行），只更新队列投影而不擦除在飞进度帧或插中止行（P0-3）
        if (wasHeadOrEmpty || !busyAfter) {
            try {
                const sysPayload: SeedAttributedMessageData = {
                    role: "system",
                    content: "回合已中止",
                    ts: Date.now(),
                    meta: { aborted: true },
                };
                await getTeamChatContext().sessions.postCustomEntry(
                    HUB_AGENT_ID,
                    input.shellConversationId as ConversationId,
                    SEED_MESSAGE_KIND,
                    sysPayload as unknown as JsonValue,
                );
            } catch { /* best effort */ }
            await broadcastGroupState(input.shellConversationId as ConversationId, {
                busy: busyAfter,
                queueLength: queueAfter.length,
                headTaskId: queueAfter[0]?.taskId,
                queue: queueAfter,
            });
        } else {
            await broadcastGroupState(input.shellConversationId as ConversationId, {
                busy: true,
                queueLength: queueAfter.length,
                headTaskId: queueAfter[0]?.taskId,
                queue: queueAfter,
            });
        }
    },
});

// ─── 投递编排（串行 / 并行） ────────────────────────────────────────────

/** 若该成员结果尚未回投则立即落盘并广播 ext.team_report（幂等）。 */
async function postMemberResultIfNeeded(
    input: TurnInput,
    runtime: TurnRuntime,
    result: MemberResult,
    posted: Set<string>,
): Promise<{ postedNow: boolean; ts?: number }> {
    const postedKey = `${String(runtime.taskId)}:${result.key}`;
    if (posted.has(postedKey)) return { postedNow: false };
    if (!result.ok) {
        const ts = Date.now();
        await postBotMessage(input, runtime, {
            speaker: result.name,
            memberKey: result.key,
            text: `（${result.name} 本回合失败：${result.error ?? "未知错误"}）`,
            ts,
        });
        posted.add(postedKey);
        return { postedNow: true, ts };
    }
    if (!isPassText(result.text)) {
        const ts = Date.now();
        await postBotMessage(input, runtime, {
            speaker: result.name,
            memberKey: result.key,
            text: result.text,
            ts,
        });
        posted.add(postedKey);
        return { postedNow: true, ts };
    }
    return { postedNow: false };
}

/** 串行投递：逐成员执行 → 即完即投 → 同回合后续成员实时可见前一位刚发的回复。 */
async function deliverSequential(
    input: TurnInput,
    doc: GroupStateView,
    membersByKey: Map<string, GroupMemberDoc>,
    transcriptLines: TranscriptLine[],
    completedKeys: Set<string>,
    posted: Set<string>,
    runtime: TurnRuntime,
    ctx: Context,
    cpBox: { current: TurnCheckpoint & { phase: "deliver" } },
): Promise<void> {
    const briefCache = new Map<string, string>();
    while (cpBox.current.memberIndex < input.picks.length) {
        if (ctx.abortSignal?.aborted) return;
        const key = input.picks[cpBox.current.memberIndex]!;
        if (completedKeys.has(key)) {
            cpBox.current.memberIndex += 1;
            continue;
        }
        const member = membersByKey.get(key);
        if (member === undefined) {
            const missingResult: MemberResult = { key, name: key, text: "", ok: false, error: "成员已不存在" };
            await postMemberResultIfNeeded(input, runtime, missingResult, posted);
            cpBox.current.results.push(missingResult);
            completedKeys.add(key);
            cpBox.current.postedKeys = [...posted];
            cpBox.current.memberIndex += 1;
            cpBox.current = await commitCheckpoint(runtime, ctx, cpBox.current);
            continue;
        }

        await broadcastGroupState(input.shellConversationId as ConversationId, {
            busy: true,
            taskId: String(runtime.taskId),
            activeMemberKeys: [member.key],
            activeMemberNames: [member.name],
            completedMemberKeys: [...completedKeys],
            picks: input.picks,
        });

        if (member.persistent) {
            const recorded = parsePositiveConvId(doc.persistentSessions[member.key]);
            if (recorded !== undefined) {
                cpBox.current.pendingPersistentSession = encodeSessionId(HUB_AGENT_ID, String(recorded));
                cpBox.current = await commitCheckpoint(runtime, ctx, cpBox.current);
            }
        }

        // 记录本成员在构建 prompt 时实际看到的群消息最大时间戳（P0-2）
        const seenWatermarkTs = maxTranscriptTs(transcriptLines);
        let result: MemberResult & { childId?: number };
        try {
            const sinceTs = member.persistent ? doc.persistentWatermarks[member.key] : undefined;
            const promptText = await buildMemberPrompt(input, doc, member, transcriptLines, { sinceTs, briefCache });
            const prepared = await prepareMemberSession(input, doc, member, runtime, ctx, cpBox.current);
            cpBox.current = prepared.cp;
            result = await executePreparedMember(input, member, prepared, promptText, runtime, ctx, seenWatermarkTs);
        } catch (error) {
            if (ctx.abortSignal?.aborted) return;
            const message = error instanceof Error ? error.message : String(error);
            getTeamChatContext().log.warn(`[team-chat] member deliver failed: ${message}`, HUB_AGENT_ID);
            result = { key, name: member.name, text: "", ok: false, error: message };
        }
        if (ctx.abortSignal?.aborted) return;
        cpBox.current.pendingPersistentSession = undefined;

        const postOutcome = await postMemberResultIfNeeded(input, runtime, result, posted);
        if (postOutcome.postedNow && result.ok && !isPassText(result.text)) {
            transcriptLines.push({
                speaker: result.name,
                text: result.text,
                ts: postOutcome.ts,
                memberKey: result.key,
                taskId: String(runtime.taskId),
            });
        }

        cpBox.current.results.push(result);
        completedKeys.add(key);
        if (result.childId !== undefined) {
            cpBox.current.childIdByKey = { ...(cpBox.current.childIdByKey ?? {}), [key]: result.childId };
        }
        if (posted.size > 0) {
            cpBox.current.postedKeys = [...posted];
        }
        cpBox.current.memberIndex += 1;
        cpBox.current = await commitCheckpoint(runtime, ctx, cpBox.current);
    }
}

/** 并行投递：先串行预建全部成员子会话（零并发 commit 竞争），再并发 submit+wait，谁先完谁先投。 */
async function deliverParallel(
    input: TurnInput,
    doc: GroupStateView,
    remainingPicks: string[],
    membersByKey: Map<string, GroupMemberDoc>,
    transcriptLines: TranscriptLine[],
    completedKeys: Set<string>,
    posted: Set<string>,
    runtime: TurnRuntime,
    ctx: Context,
    cpBox: { current: TurnCheckpoint & { phase: "deliver" } },
): Promise<void> {
    interface PreparedJob {
        member: GroupMemberDoc;
        promptText: string;
        prepared: PreparedMemberSession;
        seenWatermarkTs?: number;
    }
    const jobs: PreparedJob[] = [];
    const activePersistent: string[] = [];
    const briefCache = new Map<string, string>();
    // 并行成员共享同一份启动前 transcript 快照，各自水位止于此（不跨越并行同伴的回复，P0-2）
    const sharedSeenWatermarkTs = maxTranscriptTs(transcriptLines);

    for (const key of remainingPicks) {
        if (ctx.abortSignal?.aborted) return;
        const member = membersByKey.get(key);
        if (member === undefined) {
            const missingResult: MemberResult = { key, name: key, text: "", ok: false, error: "成员已不存在" };
            await postMemberResultIfNeeded(input, runtime, missingResult, posted);
            cpBox.current.results.push(missingResult);
            completedKeys.add(key);
            cpBox.current.postedKeys = [...posted];
            continue;
        }
        try {
            const sinceTs = member.persistent ? doc.persistentWatermarks[member.key] : undefined;
            const promptText = await buildMemberPrompt(input, doc, member, transcriptLines, { sinceTs, briefCache });
            const prepared = await prepareMemberSession(input, doc, member, runtime, ctx, cpBox.current);
            cpBox.current = prepared.cp;
            if (prepared.childId !== undefined) {
                cpBox.current.childIdByKey = { ...(cpBox.current.childIdByKey ?? {}), [key]: prepared.childId };
            }
            if (prepared.drivenPersistent) {
                activePersistent.push(prepared.drivenPersistent);
            }
            jobs.push({ member, promptText, prepared, seenWatermarkTs: sharedSeenWatermarkTs });
        } catch (error) {
            if (ctx.abortSignal?.aborted) return;
            const message = error instanceof Error ? error.message : String(error);
            getTeamChatContext().log.warn(`[team-chat] parallel prepare failed (${key}): ${message}`, HUB_AGENT_ID);
            const failed: MemberResult = { key, name: member.name, text: "", ok: false, error: message };
            await postMemberResultIfNeeded(input, runtime, failed, posted);
            cpBox.current.results.push(failed);
            completedKeys.add(key);
            cpBox.current.postedKeys = [...posted];
        }
    }

    if (ctx.abortSignal?.aborted) return;
    // 清理单成员预建残留的 pendingPersistentSession，统一改由 pendingPersistentSessions 管理（P2-1）
    cpBox.current.pendingPersistentSession = undefined;
    if (activePersistent.length > 0) {
        cpBox.current.pendingPersistentSessions = activePersistent;
    }
    cpBox.current = await commitCheckpoint(runtime, ctx, cpBox.current);

    if (jobs.length === 0) {
        cpBox.current.memberIndex = input.picks.length;
        cpBox.current.pendingPersistentSessions = undefined;
        cpBox.current = await commitCheckpoint(runtime, ctx, cpBox.current);
        return;
    }

    const activeSet = new Set(jobs.map((j) => j.member.key));
    const broadcastProgress = () => {
        const activeKeys = jobs.filter((j) => activeSet.has(j.member.key)).map((j) => j.member.key);
        const activeNames = jobs.filter((j) => activeSet.has(j.member.key)).map((j) => j.member.name);
        return broadcastGroupState(input.shellConversationId as ConversationId, {
            busy: true,
            taskId: String(runtime.taskId),
            activeMemberKeys: activeKeys,
            activeMemberNames: activeNames,
            completedMemberKeys: [...completedKeys],
            picks: input.picks,
        });
    };
    await broadcastProgress();

    // 并发 submit + wait；串行链保护 post + commitCheckpoint；
    // 任一 commit 失败即置位 failed 并中止其余在飞子会话，用 allSettled 收敛防终态后幽灵写入（P0-4）
    let failed = false;
    let firstError: unknown;
    let commitChain: Promise<void> = Promise.resolve();
    const abortRemainingJobs = async () => {
        for (const j of jobs) {
            if (!activeSet.has(j.member.key)) continue;
            try {
                await getTeamChatContext().sessions.abort(encodeSessionId(HUB_AGENT_ID, String(j.prepared.childId)));
            } catch { /* best effort */ }
        }
    };
    const enqueueCommit = (work: () => Promise<void>): Promise<void> => {
        const next = commitChain.then(async () => {
            if (failed || ctx.abortSignal?.aborted) return;
            try {
                await work();
            } catch (err) {
                failed = true;
                firstError ??= err;
                await abortRemainingJobs();
            }
        });
        commitChain = next;
        return next;
    };

    await Promise.allSettled(
        jobs.map(async ({ member, promptText, prepared, seenWatermarkTs }) => {
            let result: MemberResult & { childId?: number };
            try {
                result = await executePreparedMember(input, member, prepared, promptText, runtime, ctx, seenWatermarkTs);
            } catch (error) {
                if (failed || ctx.abortSignal?.aborted) return;
                const message = error instanceof Error ? error.message : String(error);
                getTeamChatContext().log.warn(`[team-chat] parallel member deliver failed (${member.key}): ${message}`, HUB_AGENT_ID);
                result = {
                    key: member.key,
                    name: member.name,
                    text: "",
                    ok: false,
                    error: message,
                    drivenPersistentSession: prepared.drivenPersistent,
                    childId: prepared.childId,
                };
            }
            if (failed || ctx.abortSignal?.aborted) return;
            await enqueueCommit(async () => {
                await postMemberResultIfNeeded(input, runtime, result, posted);
                activeSet.delete(member.key);
                completedKeys.add(member.key);
                cpBox.current.results.push(result);
                if (result.childId !== undefined) {
                    cpBox.current.childIdByKey = { ...(cpBox.current.childIdByKey ?? {}), [member.key]: result.childId };
                }
                if (posted.size > 0) {
                    cpBox.current.postedKeys = [...posted];
                }
                cpBox.current.pendingPersistentSessions = jobs
                    .filter((j) => activeSet.has(j.member.key) && j.prepared.drivenPersistent)
                    .map((j) => j.prepared.drivenPersistent!);
                cpBox.current = await commitCheckpoint(runtime, ctx, cpBox.current);
                if (activeSet.size > 0) {
                    await broadcastProgress();
                }
            });
        }),
    );

    if (failed) throw firstError;
    if (ctx.abortSignal?.aborted) return;
    const byKey = new Map(cpBox.current.results.map((r) => [r.key, r] as const));
    cpBox.current.results = input.picks.map((k) => byKey.get(k)).filter((r): r is MemberResult => r !== undefined);
    cpBox.current.memberIndex = input.picks.length;
    cpBox.current.pendingPersistentSession = undefined;
    cpBox.current.pendingPersistentSessions = undefined;
    cpBox.current = await commitCheckpoint(runtime, ctx, cpBox.current);
}

/** 收集当前回合所有在飞子会话（persistent 与临时 childIdByKey），供 abort 与 finalizeFailedTurn 共用。 */
function collectAbortTargetSessions(cp?: TurnCheckpointBase): Set<string> {
    const abortTargets = new Set<string>(
        [...(cp?.results ?? [])].map((r) => r.drivenPersistentSession).filter((s): s is string => Boolean(s)),
    );
    if (cp?.pendingPersistentSession) abortTargets.add(cp.pendingPersistentSession);
    for (const s of cp?.pendingPersistentSessions ?? []) {
        if (s) abortTargets.add(s);
    }
    for (const childKey of Object.values(cp?.childIdByKey ?? {})) {
        abortTargets.add(encodeSessionId(HUB_AGENT_ID, String(childKey)));
    }
    return abortTargets;
}

/** 相级失败收尾：终态+queue 摘除+停在飞子会话+失败行回投。 */
async function finalizeFailedTurn(
    runtime: TurnRuntime,
    ctx: Context,
    input: TurnInput,
    errorText: string,
    cp?: TurnCheckpointBase,
): Promise<void> {
    let busyAfter = false;
    let queueAfter: TeamQueueProjectionItem[] = [];
    try {
        await runtime.commit(async (tx) => {
            const gdoc = await tx.doc(TeamGroupDoc, input.shellConversationId as ConversationId);
            gdoc.queue = gdoc.queue.filter((q) => q.taskId !== String(runtime.taskId));
            busyAfter = gdoc.queue.length > 0;
            queueAfter = gdoc.queue.map((q) => ({
                taskId: q.taskId,
                message: q.message,
                picks: [...q.picks],
                enqueuedAt: q.enqueuedAt,
            }));
            return { status: "terminal", outcome: { status: "completed" as const, result: cp ? childSessionsOf(cp) : null } };
        }, ctx);
    } catch (error) {
        getTeamChatContext().log.error(`[team-chat] finalizeFailedTurn commit failed（harness 重试兜底）: ${error instanceof Error ? error.message : String(error)}`);
        return;
    }
    const abortTargets = collectAbortTargetSessions(cp);
    for (const sessionId of abortTargets) {
        try {
            await getTeamChatContext().sessions.abort(sessionId);
        } catch { /* best effort */ }
    }
    try {
        const sysPayload: SeedAttributedMessageData = {
            role: "system",
            content: errorText,
            ts: Date.now(),
            meta: { aborted: true },
        };
        await getTeamChatContext().sessions.postCustomEntry(
            HUB_AGENT_ID,
            input.shellConversationId as ConversationId,
            SEED_MESSAGE_KIND,
            sysPayload as unknown as JsonValue,
        );
    } catch { /* best effort */ }
    await broadcastGroupState(input.shellConversationId as ConversationId, {
        busy: busyAfter,
        queueLength: queueAfter.length,
        headTaskId: queueAfter[0]?.taskId,
        queue: queueAfter,
    });
}

// ─── helpers ─────────────────────────────────────────────────────────────

async function sendGroupTurnNotify(shellConversationId: ConversationId): Promise<void> {
    const ctx = getTeamChatContext();
    const sessionId = encodeSessionId(HUB_AGENT_ID, shellConversationId);
    if (!(await ctx.events.shouldAutoNotify(sessionId, HUB_AGENT_ID))) return;
    const info = (await ctx.sessions.info(sessionId)) as { name?: string } | undefined;
    const label = info?.name?.trim();
    const sessionLabel = label ? (label.length > 12 ? `${label.slice(0, 12)}…` : label) : undefined;
    await ctx.events.dispatchNotification(
        {
            title: `${sessionLabel ?? "群聊"} 回复完成`,
            message: `任务: ${sessionLabel ?? "未命名会话"}`,
            type: "info",
            sessionId,
        },
        HUB_AGENT_ID,
    );
}

interface GroupStateView {
    members: GroupMemberDoc[];
    bulletin: string;
    defaultResponder: DefaultResponder;
    executionMode: GroupExecutionMode;
    defaultProvider?: string;
    defaultModel?: string;
    defaultThinkingLevel?: string;
    persistentSessions: Record<string, string>;
    persistentWatermarks: Record<string, number>;
    queueTaskIds: string[];
}

/** 读群 doc（读取型事务闭包捕获）。 */
async function readGroupState(runtime: TurnRuntime, ctx: Context, input: TurnInput): Promise<GroupStateView> {
    let view: GroupStateView | undefined;
    await runtime.commit(async (tx) => {
        const gdoc = await tx.doc(TeamGroupDoc, input.shellConversationId as ConversationId);
        view = JSON.parse(JSON.stringify({
            members: gdoc.members,
            bulletin: gdoc.bulletin ?? "",
            defaultResponder: gdoc.defaultResponder ?? { kind: "mentions" },
            executionMode: gdoc.executionMode === "parallel" ? "parallel" : "sequential",
            ...(gdoc.defaultProvider ? { defaultProvider: gdoc.defaultProvider } : {}),
            ...(gdoc.defaultModel ? { defaultModel: gdoc.defaultModel } : {}),
            ...(gdoc.defaultThinkingLevel ? { defaultThinkingLevel: gdoc.defaultThinkingLevel } : {}),
            persistentSessions: gdoc.persistentSessions ?? {},
            persistentWatermarks: gdoc.persistentWatermarks ?? {},
            queueTaskIds: (gdoc.queue ?? []).map((q) => q.taskId),
        })) as GroupStateView;
        return undefined;
    }, ctx);
    if (view === undefined) {
        throw new Error(`[team-chat] group doc missing: ${HUB_AGENT_ID}`);
    }
    return view;
}

async function commitCheckpoint<T extends TurnCheckpoint>(runtime: TurnRuntime, ctx: Context, cp: T): Promise<T> {
    await runtime.commit(() => ({ status: "running", checkpoint: cp }), ctx);
    return cp;
}

interface PreparedMemberSession {
    childId: number;
    drivenPersistent: string | null;
    cp: TurnCheckpoint & { phase: "deliver" };
}

/** 准备成员子会话（建会话/复用会话 + configure + checkpoint 登记）。 */
async function prepareMemberSession(
    input: TurnInput,
    doc: GroupStateView,
    member: GroupMemberDoc,
    runtime: TurnRuntime,
    ctx: Context,
    cp: TurnCheckpoint & { phase: "deliver" },
): Promise<PreparedMemberSession> {
    let childId: number | undefined;
    let drivenPersistent: string | null = null;
    let nextCp = cp;
    let installedExtensions: ReadonlyArray<{ name: string }> = [];
    let registryTools: ReadonlyArray<{ tool: ToolRegistration }> = [];
    try {
        installedExtensions = runtime.registry.installed();
        registryTools = runtime.registry.tools();
    } catch {
        getTeamChatContext().log.warn("[team-chat] registry unavailable: no-subsession extension filtering skipped", HUB_AGENT_ID);
    }
    const excludedExtensions = new Set(getTeamChatContext().host.contracts.getNoSubsessionExtensionIds());
    const instructions = await buildMemberInstructions(member);
    const hasDocPair = Boolean(doc.defaultProvider && doc.defaultModel);
    const groupDefaults = {
        provider: hasDocPair ? doc.defaultProvider : undefined,
        model: hasDocPair ? doc.defaultModel : undefined,
        thinkingLevel: doc.defaultThinkingLevel || undefined,
    };

    if (member.persistent) {
        const recorded = parsePositiveConvId(doc.persistentSessions[member.key]);
        if (recorded !== undefined) {
            childId = recorded;
            drivenPersistent = encodeSessionId(HUB_AGENT_ID, String(recorded));
            const authoritativeChange = memberConfigureChange(
                member, installedExtensions, registryTools, groupDefaults, instructions, { authoritative: true, excludedExtensions },
            );
            await runtime.commit(async (tx) => {
                await configure(tx, childId as ConversationId, authoritativeChange);
                return undefined;
            }, ctx);
        } else {
            const change = memberConfigureChange(
                member, installedExtensions, registryTools, groupDefaults, instructions, { excludedExtensions },
            );
            await runtime.commit(async (tx) => {
                const anchor = await tx.createTask(TeamPersistentAnchor, null, {
                    ownership: { kind: "conversation" },
                    background: true,
                    conversationId: input.shellConversationId as ConversationId,
                });
                const child = await tx.createConversation({ ownership: { kind: "task", taskId: anchor } });
                await configure(tx, child.id, change);
                const gdoc = await tx.doc(TeamGroupDoc, input.shellConversationId as ConversationId);
                gdoc.persistentSessions[member.key] = String(child.id);
                childId = Number(child.id);
                nextCp = {
                    ...nextCp,
                    pendingPersistentSession: encodeSessionId(HUB_AGENT_ID, String(child.id)),
                };
                return { status: "running", checkpoint: nextCp };
            }, ctx);
            drivenPersistent = encodeSessionId(HUB_AGENT_ID, String(childId));
            doc.persistentSessions[member.key] = String(childId);
        }
    } else {
        const reused = nextCp.childIdByKey?.[member.key];
        if (typeof reused === "number" && Number.isSafeInteger(reused) && reused > 0) {
            childId = reused;
        } else {
            const change = memberConfigureChange(
                member, installedExtensions, registryTools, groupDefaults, instructions, { excludedExtensions },
            );
            await runtime.commit(async (tx) => {
                const child = await tx.createConversation({ ownership: { kind: "task", taskId: runtime.taskId } });
                await configure(tx, child.id, change);
                childId = Number(child.id);
                nextCp = {
                    ...nextCp,
                    childIdByKey: { ...(nextCp.childIdByKey ?? {}), [member.key]: Number(child.id) },
                };
                return { status: "running", checkpoint: nextCp };
            }, ctx);
        }
    }

    return { childId: childId!, drivenPersistent, cp: nextCp };
}

/** 向已准备好的成员子会话提交 prompt 并等待完成（带单成员超时保护，防 UnhandledPromiseRejection）。 */
async function executePreparedMember(
    input: TurnInput,
    member: GroupMemberDoc,
    prepared: PreparedMemberSession,
    promptText: string,
    runtime: TurnRuntime,
    ctx: Context,
    seenWatermarkTs?: number,
): Promise<MemberResult & { childId?: number }> {
    const { childId, drivenPersistent } = prepared;
    const handle = await runtime.conversation(childId as ConversationId, ctx);
    if (!handle) throw new Error(`[team-chat] inline child conversation missing: ${member.key}`);
    const submission = await handle.submit(
        {
            type: "input",
            content: promptText,
            requestId: `team:${String(runtime.taskId)}:${member.key}`,
        },
        ctx,
    );

    const timeoutMs = readMemberTimeoutMs();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let timedOut = false;
    let settled: Awaited<ReturnType<typeof submission.wait>>;
    try {
        if (timeoutMs > 0) {
            const waitPromise = submission.wait(ctx);
            // P0-1：预先挂静默 catch，防止超时后 abort 子会话导致迟到的 waitPromise rejection 变成进程级未捕获异常
            void waitPromise.catch(() => {});
            const timeoutPromise = new Promise<never>((_resolve, reject) => {
                timer = setTimeout(() => {
                    timedOut = true;
                    reject(new Error(`成员响应超时（${Math.round(timeoutMs / 1000)}s）`));
                }, timeoutMs);
            });
            settled = await Promise.race([waitPromise, timeoutPromise]);
        } else {
            settled = await submission.wait(ctx);
        }
    } catch (error) {
        if (timedOut) {
            try {
                await getTeamChatContext().sessions.abort(encodeSessionId(HUB_AGENT_ID, String(childId)));
            } catch { /* best effort */ }
            return {
                key: member.key,
                name: member.name,
                text: "",
                ok: false,
                error: error instanceof Error ? error.message : String(error),
                drivenPersistentSession: drivenPersistent,
                childId,
            };
        }
        throw error;
    } finally {
        if (timer !== undefined) clearTimeout(timer);
    }

    const text = await extractTurnText(childId as ConversationId);
    const errorText = settled.status === "done"
        ? undefined
        : [settled.reason, typeof settled.detail === "string" ? settled.detail : undefined]
            .filter((part): part is string => part !== undefined)
            .join("：");
    return {
        key: member.key,
        name: member.name,
        text,
        ok: settled.status === "done",
        error: errorText,
        drivenPersistentSession: drivenPersistent,
        childId,
        ...(seenWatermarkTs !== undefined ? { seenWatermarkTs } : {}),
    };
}

/** 成员 child 本回合文本提取。 */
async function extractTurnText(childConversationId: ConversationId): Promise<string> {
    const entries = (await getTeamChatContext().sessions.branchEntries(HUB_AGENT_ID, childConversationId)) ?? [];
    const messages = entries
        .map((record) => record.model?.[0])
        .filter((m): m is Message => m !== undefined && m.role !== "system");
    return assistantTextOfCurrentTurn(messages);
}

function assistantTextOfCurrentTurn(messages: Message[]): string {
    let start = -1;
    for (let index = messages.length - 1; index >= 0; index -= 1) {
        if (messages[index]?.role === "user") { start = index; break; }
    }
    const turn = start >= 0 ? messages.slice(start) : messages;
    return turn
        .filter((m) => m.role === "assistant")
        .map((m) => messageTextOf(m))
        .filter((t) => t !== "")
        .join("\n");
}

function messageTextOf(message: Message): string {
    const content = message.content;
    if (typeof content === "string") return content;
    if (!Array.isArray(content)) return "";
    return content
        .map((part) => (part.type === "text" ? part.text : ""))
        .join("");
}

/** 回投壳会话（标准 seed.message 协议）+ 通知流中枢 + WS 广播。 */
async function postBotMessage(
    input: TurnInput,
    runtime: TurnRuntime,
    data: TeamMessageData,
): Promise<void> {
    const taskId = String(runtime.taskId);
    const seedMsg: SeedAttributedMessageData = {
        role: data.speaker === null ? "system" : "assistant",
        content: data.text,
        ...(data.speaker !== null
            ? { sender: { key: data.memberKey ?? data.speaker, name: data.speaker } }
            : {}),
        ts: data.ts,
        meta: {
            ...(data.memberKey ? { memberKey: data.memberKey } : {}),
            taskId,
            ...(data.aborted ? { aborted: true } : {}),
        },
    };
    await getTeamChatContext().sessions.postCustomEntry(
        HUB_AGENT_ID,
        input.shellConversationId as ConversationId,
        SEED_MESSAGE_KIND,
        seedMsg as unknown as JsonValue,
    );
    const sessionId = encodeSessionId(HUB_AGENT_ID, input.shellConversationId);
    notifyGroupStream(sessionId, { kind: "message", data: seedMsg as unknown as Record<string, unknown> });
    try {
        getTeamChatContext().events.broadcast({
            sessionId,
            event: GROUP_REPORT_EVENT,
            data: { ...data, taskId },
            refreshMessages: "always",
        });
    } catch { /* best effort */ }
}

/** @ 回环解析：扫描本回合全部非沉默成员回复，合并所有有效 @ 接力目标（去重保序）。
 *  - 禁止自指（excludeKeys = 本回合 picks）；
 *  - 同链单人发言上限 MAX_MEMBER_SPEAKS_PER_CHAIN（2）：允许「群主派活 → 成员完成 → @群主验收」闭环；
 *  - MAX_RELAY_DEPTH 熔断兜底，永不成环。 */
async function resolveRelay(
    runtime: TurnRuntime,
    ctx: Context,
    input: TurnInput,
    spokeResults: readonly { key: string; name: string; text: string }[],
): Promise<{ picks: string[]; nextInput: TurnInput } | null> {
    let doc: (RouterDoc & { executionMode: GroupExecutionMode }) | undefined;
    await runtime.commit(async (tx) => {
        const gdoc = await tx.doc(TeamGroupDoc, input.shellConversationId as ConversationId);
        doc = JSON.parse(JSON.stringify({
            members: gdoc.members,
            defaultResponder: gdoc.defaultResponder ?? { kind: "mentions" },
            executionMode: gdoc.executionMode === "parallel" ? "parallel" : "sequential",
        })) as RouterDoc & { executionMode: GroupExecutionMode };
        return undefined;
    }, ctx);
    if (doc === undefined) return null;

    // 仅统计实际非沉默发言成员（不把 (pass)/失败成员计入发言次数，P1-3）
    const spokenHistory = [...input.answered, ...spokeResults.map((s) => s.key)];
    const nextPicks: string[] = [];
    const triggers: Array<{ key: string; name: string; text: string }> = [];

    for (const speaker of spokeResults) {
        // 并行模式排除同回合全体 picks 防互踢；串行模式仅排除发言者自身（允许后者看完前者回复后 @前者 追问补充）
        const excludeKeys = doc.executionMode === "parallel" ? input.picks : [speaker.key];
        const resolution = resolveResponders(speaker.text, doc, input.relayDepth + 1, spokenHistory, {
            excludeKeys,
            maxSpokenCount: MAX_MEMBER_SPEAKS_PER_CHAIN,
        });
        if (resolution.kind !== "dispatch") continue;
        let added = false;
        for (const pick of resolution.picks) {
            if (!nextPicks.includes(pick)) {
                nextPicks.push(pick);
                added = true;
            }
        }
        if (added) {
            triggers.push(speaker);
        }
    }

    if (nextPicks.length === 0 || triggers.length === 0) return null;

    const speakerName = triggers.length === 1
        ? triggers[0]!.name
        : triggers.map((t) => t.name).join("、");
    const message = triggers.length === 1
        ? triggers[0]!.text
        : triggers.map((t) => `[${t.name}] ${t.text}`).join("\n\n");

    return {
        picks: nextPicks,
        nextInput: {
            shellConversationId: input.shellConversationId,
            speakerName,
            message,
            picks: nextPicks,
            relayDepth: input.relayDepth + 1,
            answered: spokenHistory,
        },
    };
}
