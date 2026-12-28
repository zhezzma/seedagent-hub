/**
 * 后台子代理（mode:"background"）——pi-durable 官方 example 23「subagent-background」
 * 对位实现，融合本仓前台模式已有资产（SubagentProfile 身份文档/轨迹侧车/
 * ext.subagent_trace 推送/看门狗）。
 *
 * 三件套（ex23 逐件对位）：
 * - BackgroundAnchor：background 任务、创建即终态——后台子代理会话的生命周期
 *   锚点。child 的 ownership 挂在 anchor 上而非任何一次消息投递上：主会话的
 *   Esc（abort 普通遍历）与 idle 等待在 background 边界处停止，打不到 child；
 *   只有 `abort({ background: true })` 或显式 stop 动作能停它。anchor 终态后
 *   owner 边沿仍在（ConversationRecord.owner 记录），不随消息投递生灭。
 * - BackgroundReporter：background 任务，deliver（投递消息 + driveChildToSettle
 *   驱动子会话到 settle）→ report（答案作为 follow-up input 提交回主会话 +
 *   投递确认/重投循环）两相持久化。requestId 幂等（bg:<taskId> /
 *   bg-report:<taskId>，被撤回重投升位 :re<N>）：crash 后 resume 从 checkpoint
 *   续跑，不重发消息、不重报答案（startup 缺省策略 resume）；主会话中止撤回
 *   队列中的报告不再丢失（机器回执是既成事实，详见 report 相注释）。
 * - BackgroundAgents doc（seed.subagent.background）：name → 注册表 +
 *   工具任务幂等登记（reporters[taskId]，rerun 不重复投递）+ reported[] 答案
 *   去重（多条消息经 steer 汇流到同一答案只报一次，ex23 对位）。
 *
 * 与前台（example 22）的核心差异：工具调用立即返回（spawn/send 只提交 commit，
 * 不等待子会话）；答案回传走 follow-up input（新 run，异步），不经 tool result；
 * 主会话 abort 不级联（background 边界）。
 *
 * 状态面（两仓契约 ext.subagent_state）：推送线（spawn/send/stop/settle 时
 * emitExtensionEvent 瞬态扇出）+ 快照线（sharedExtensionEvents 注册 source，
 * attach/刷新时经 withSessionDocs 只读缝重建——goal 扩展同模式）。
 */
import type { ModelSelectionResult } from "../../shared/model-selection.js";
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import {
    AgentDoc,
    configure,
    defineTask,
    LiveDoc,
    SubmissionSettled,
    type SettledSubmissionRecord,
    type ConversationId,
    type Cursor,
    type Harness,
    type Session,
    type SubmissionRecord,
    type TaskRuntime,
    type ToolExecutionApi,
    type Tx,
} from "@earendil-works/pi-durable";
import { encodeSessionId, type ExtensionEventSource } from "@seedagent/sdk";
import type { BackgroundWorkState, BackgroundWorkStatus } from "../../shared/background-work-state.js";
import { EXTENSION_EVENT_PREFIX, getSubagentContext } from "./ctx.js";
import type { SubagentConfig } from "./subagent-config-loader.js";
import { BackgroundAgents, SubagentProfile, type BackgroundAgentEntry, type BackgroundAgentsState } from "./subagent-docs.js";
import { getSubagentBackgroundDeliveryMode } from "./extension-mounts.js";
import {
    applySubagentProfile,
    applySubagentToolPolicy,
    buildSubagentAgentChange,
    buildSubagentInstructions,
    type ChildRunApi,
    driveChildToSettle,
    getStallTimeoutMs,
    loadNoSubsessionExtensions,
    loadSubagentSkills,
    normalizeSubagentSkillsPolicy,
    prefetchSubagentSkills,
    type ParentSessionModel,
    refreshSubagentInstructions,
    resolveInstalledExtensions,
    resolveSubagentRuntimeConfig,
    type Skill,
    type SubagentTracePushPayload,
} from "./executor.js";
import { createUsageStats } from "./utils.js";
import type { SingleResult } from "./types.js";

// ─── 事件契约（两仓：改名须与 seedcode 同步）──────────────────────────────

/** 后台子代理状态事件名（ext. 前缀 = 两仓扩展事件契约，见 contracts/extension-events.ts）；
 *  客户端 useBackgroundAgents 按同名字面量订阅。 */
export const BACKGROUND_STATE_EVENT = `${EXTENSION_EVENT_PREFIX}subagent_state`;

/** 后台子代理报告事件名（两仓契约）：报告已注入主会话并驱动新 run 时 WS 广播。
 *  面板状态线（subagent_state）之外的消息面通知——客户端 useChatState 按字面量
 *  旁路消费（拉 /messages + isStreaming 附着流），不进扩展事件总线。 */
export const SUBAGENT_REPORT_EVENT = `${EXTENSION_EVENT_PREFIX}subagent_report`;

/** 双面 InputEntry 的 kind：主模型读 user 文本，前端 message-block 槽按 kind 渲染报告卡。 */
export const SUBAGENT_REPORT_KIND = "subagents:report";

/** 后台子代理状态快照条目（事件载荷 / details.agents / status 清单共用形状）。 */
export interface BackgroundAgentStatus {
    /** 后台名（本主会话内唯一寻址键）。 */
    name: string;
    /** 子代理配置 id（展示/取证）。 */
    subagentId: string;
    /** 后台子代理会话 id（字符串化；轨迹查看/stop 的寻址键）。 */
    conversationId: string;
    /** working = 子会话有 run 在跑；idle = 空闲；completed/error/aborted = 最近一次
     *  投递的终态（Reporter settle 时落 doc）。 */
    status: BackgroundWorkStatus;
    /** 最近任务文本（spawn/send 时更新，截断 200；面板展示用）。 */
    task?: string;
    /** 最近活动时刻（ms）。 */
    lastActivityAt?: number;
}

/** 状态快照读取器：工具执行面（ToolExecutionApi）与 Reporter 运行时（TaskRuntime）
 *  都经 DocumentReader 结构性满足；快照线的 Harness 同。 */
type StatusReader = Pick<Session, "snapshot">;

/** agents 表按名查找：hasOwn 防原型链键——name 来自外部（LLM JSON 参数/
 *  HTTP URL param），"__proto__"/"constructor" 等形态下 agents[name] 会命中
 *  Object.prototype 的 truthy 值，后续解引用 NaN 会话 id。 */
function lookupAgent(
    state: { agents: Record<string, BackgroundAgentEntry> } | undefined,
    name: string | undefined,
): BackgroundAgentEntry | undefined {
    if (!state || name === undefined) return undefined;
    return Object.hasOwn(state.agents, name) ? state.agents[name] : undefined;
}

/** 读主会话的后台代理注册表 + 并发 LiveDoc busy 判定 → 状态快照列表。
 *  只读（snapshot 不建草稿），无写入副作用，推送线/快照线/status 动作共用。 */
async function collectBackgroundStatus(
    reader: StatusReader,
    conversationId: ConversationId,
    ctx: Context,
): Promise<BackgroundAgentStatus[]> {
    const state = await reader.snapshot(BackgroundAgents, conversationId, ctx);
    if (!state || !state.agents) return [];
    return Promise.all(
        Object.entries(state.agents).map(async ([name, entry]): Promise<BackgroundAgentStatus> => {
            let status: BackgroundAgentStatus["status"] = "idle";
            try {
                const parsed = Number(entry.conversationId);
                if (Number.isInteger(parsed) && parsed > 0) {
                    const live = await reader.snapshot(LiveDoc, parsed as ConversationId, ctx);
                    if (live?.run !== undefined) status = "working";
                }
            } catch { /* busy 判定失败按 idle 展示，不影响列表 */ }
            if (status !== "working" && entry.lastStatus) status = entry.lastStatus;
            return {
                name,
                subagentId: entry.subagentId,
                conversationId: entry.conversationId,
                status,
                ...(entry.lastTask ? { task: entry.lastTask } : {}),
                ...(entry.lastActivityAt !== undefined ? { lastActivityAt: entry.lastActivityAt } : {}),
            };
        }),
    );
}

/** 状态推送（双线，两仓契约 ext.subagent_state）：
 *  - 快线：SSE 订阅者（run 进行中流常开）实时收——spawn/send/stop 工具执行期命中；
 *  - 慢线：常驻 WS 广播 ext_event（reply-prediction 同模式）——Reporter settle
 *    恰恰发生在父会话 idle（SSE 已关）时，只靠快线永远丢完成态；客户端
 *    onServerMessage 按幂等双线设计（快线先到时同值重复赋值无害）。
 *  快线失败不影响慢线；均为展示面增强，绝不影响 run 主流程。 */
/** reporters 无界增长防线：登记只服务于 rerun 幂等锚（crash 后立即重查），
 *  远离窗口的老锚早已终态无用。超跟截旧，doc 增长有界（64 同 reported 截断口径）。 */
function pruneReporters(state: BackgroundAgentsState): void {
    const keys = Object.keys(state.reporters);
    if (keys.length <= 64) return;
    for (const key of keys.slice(0, keys.length - 64)) delete state.reporters[key];
}

function backgroundStatePayload(agents: BackgroundAgentStatus[]) {
    const backgroundWork: BackgroundWorkState[] = agents.map(({ conversationId, status }) => ({ conversationId, status }));
    return { agents, backgroundWork };
}

function emitBackgroundState(parentSessionId: string, agents: BackgroundAgentStatus[]): void {
    if (!parentSessionId) return;
    const ctx = getSubagentContext();
    const payload = backgroundStatePayload(agents);
    try {
        ctx.events.emit(parentSessionId, BACKGROUND_STATE_EVENT, payload);
    } catch (error) {
        // 推送是展示面增强，绝不影响 run 主流程
        ctx.log.warn(`[subagents] background state push failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    try {
        ctx.events.broadcast({
            sessionId: parentSessionId,
            event: BACKGROUND_STATE_EVENT,
            data: payload,
        });
    } catch {
        /* best effort：慢线失败由 attach 快照线兑底 */
    }
}

/** 轨迹增量推送出口（与 index.ts emitSubagentTrace 同实现；独立定义避免循环依赖）。 */
const emitSubagentTrace = (parentSessionId: string, payload: SubagentTracePushPayload): void => {
    getSubagentContext().events.emit(parentSessionId, `${EXTENSION_EVENT_PREFIX}subagent_trace`, payload);
};

// ─── Anchor：后台子代理生命周期锚点（background 边界，创建即终态）──────────

/** 后台子代理会话的生命周期锚点：background 任务，done 相立即 commit 终态。
 *  child 的 ownership 挂在它名下——任何一次消息投递（Reporter）的生死都不牵连
 *  child；主会话普通 Esc/idle 在此边界停止（spec §5.4）。 */
export const BackgroundAnchor = defineTask<null, { phase: "done" }, null>({
    name: "seed.subagent.bg-anchor",
    version: 1,
    initial: () => ({ phase: "done" }),
    phases: {
        done: async (_anchor, runtime, ctx) => {
            await runtime.commit(
                () => ({ status: "terminal", outcome: { status: "completed", result: null } }),
                ctx,
            );
        },
    },
    abort: async (_anchor, runtime, ctx) => {
        await runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), ctx);
    },
});

// ─── Reporter：一条后台消息的投递与回传（deliver → report 两相）────────────

/** report 相投递确认的短睡间隔（主会话 busy 期报告在队，下一边界自会放置） */
const REPORT_DELIVER_INTERVAL_MS = 5_000;
/** 投递窗口上限（自最近一次锚点起算）：只兑底连续无法推进（会话句柄不可达
 *  等真不可恢复）——queued 排队是健康等待，每周期重锚不烧窗口；被撤回重投
 *  后落队同样重锚（同 music-task 生产回归 GYJClient-21925 的修复）。超窗
 *  warn 日志收尾——子会话已 settle、注册表有记录，丢的只是交付通知 */
const REPORT_DELIVER_WINDOW_MS = 2 * 60_000;
/** 投递尝试上限（含重投）：queued 重锚使窗口对「反复撤回+保忙」模式不再
 *  有界——attempt 触顶走超窗同款 warn 放弃（防无限重投与无限 submissions
 *  记录；16 远超生产观察的 2 次中止） */
const REPORT_DELIVER_MAX_ATTEMPTS = 16;

/** Reporter 任务输入（创建时一次性落盘，resume 后仍可读）。 */
export interface ReporterInput {
    /** 后台名（注册表寻址 + 报告署名）。 */
    name: string;
    /** 投递来源动作（状态行 detailsAction 用；与工具参数面 action 对齐——
     *  不能从 followUp 推导：send 缺省 steer(false) 会误标 spawn）。 */
    action: "spawn" | "send";
    /** 后台子代理会话 id（字符串化）。 */
    conversationId: string;
    /** 子代理配置 id（展示/留痕）。 */
    subagentId: string;
    /** 投递的消息文本（spawn = `Task: ...`；send = 原文）。 */
    message: string;
    /** Optional stable, child-scoped user interaction request id. */
    requestId?: string;
    /** send 语义：true = followUp（排在当前答案后），false = steer（加入当前工作）。
     *  spawn 时子会话空闲，两种等价，统一按 false 传。 */
    followUp: boolean;
    /** 主会话对外 sessionId（事件推送线的锚）。 */
    parentSessionId: string;
    /** 首条任务文本（详情展示，截断 200）。 */
    task: string;
}

/** Reporter 状态机：deliver（投递并驱动到 settle）→ report（回传主会话 +
 *  投递确认）。report 相固定携带投递锚字段：requestId 当前投递幂等键（首投
 *  bg-report:<taskId>，被撤回每重投一次升位 :re<N>）；attempt 升位计数（crash 后
 *  据此重外推同一下一 id，admit 幂等防双投）；lastAttemptAt 投递窗口锚（queued
 *  等待每周期重锚——窗口只兑底连续无法推进，见常量注释）。 */
type ReportCheckpoint = {
    report: string;
    reportBody: string;
    status: "completed" | "error";
    requestId: string;
    attempt: number;
    lastAttemptAt: number;
};
type ReporterState =
    | { phase: "deliver" }
    | { phase: "drive" }
    | ({ phase: "report" } & ReportCheckpoint)
    | ({ phase: "report-settled" } & ReportCheckpoint);

function childRequestId(input: ReporterInput, taskId: unknown): string {
    return input.requestId ?? `bg:${String(taskId)}`;
}
function reportSignalKey(attempt: number): string {
    return `report-settled:${attempt}`;
}
function reportDelivered() {
    return { status: "terminal", outcome: { status: "completed", result: null } } as const;
}
function reportFailed(message: string) {
    return { status: "terminal", outcome: { status: "failed", error: { message } } } as const;
}

/** 后台子代理消息回传格式（两仓契约：客户端按此前缀识别报告气泡，改名须两仓同步）：
 *  `[bg-subagent-report] name=<name> status=<completed|error>\n（本轮输入：<摘要>）\n<答案全文>`。
 *  模型同样可读；客户端渲染为专用报告卡（解析只认首行 name/status，标注行入正文原样展示）。
 *  本轮输入标注：报告 submit 时定格，主会话 busy 期排队晚出队（followUp 语义）时，
 *  主代理据此区分「哪轮输入的产出」——旧轮报告不含其后 send 消息的回答，
 *  避免误判追问未落实而重复派活（窄时序竞态：spawn 轮报告在排队，用户新
 *  追问已 send 并开新轮）。多行消息压成单行截断，防标注行数不定。 */
export function buildReportText(
    name: string,
    status: "completed" | "error",
    body: string,
    inputMessage?: string,
): string {
    const tag = inputMessage !== undefined && inputMessage !== ""
        ? `（本轮输入：${inputMessage.replace(/\s+/g, " ").slice(0, 100)}）\n`
        : "";
    return `[bg-subagent-report] name=${name} status=${status}\n${tag}${body}`;
}

/** TaskRuntime → ChildRunApi 适配器：Reporter 任务面复用 driveChildToSettle。
 *  TaskRuntime.commit 的回调签名是 (tx, current) => NextTaskState（返回状态机
 *  迁移而非任意值），经闭包捕获桥接为工具面的 (tx) => T 形状。 */
function taskRuntimeAsChildRunApi<I, S extends { phase: string }, R>(
    runtime: TaskRuntime<I, S, R, object>,
): ChildRunApi {
    return {
        taskId: runtime.taskId,
        conversationId: runtime.conversationId,
        commit: async <T>(change: (tx: Tx) => T | Promise<T>, context: Context): Promise<T> => {
            let out: { value: T } | undefined;
            await runtime.commit(async (tx) => {
                out = { value: await change(tx) };
                return undefined; // 状态不变（读取型事务）
            }, context);
            if (out === undefined) throw new Error("commit callback did not run");
            return out.value;
        },
        conversation: (id, context) => runtime.conversation(id, context),
        // details/output 是工具执行面专属（UI 进度）；任务面缺省 → driveChildToSettle 跳过
    };
}

/** 一条后台消息的投递与回传任务。 */
async function finishReportSettlement(
    runtime: TaskRuntime<ReporterInput, ReporterState, null, object>,
    checkpoint: ReportCheckpoint,
    receipt: SettledSubmissionRecord,
    ctx: Context,
): Promise<void> {
    // A report is delivered once its transcript entry is placed; the parent model may
    // still fail or abort afterwards. Only a definite withdrawal before placement can retry.
    if (receipt.entry !== undefined) {
        await runtime.commit(() => reportDelivered(), ctx);
        return;
    }
    const nextAttempt = checkpoint.attempt + 1;
    // Waiting in the parent's durable queue is not a failed delivery window. The
    // withdrawal is a definite new observation of a never-placed input.
    const windowAnchor = runtime.now();
    if (receipt.status === "unanswered" && receipt.reason === "aborted"
        && nextAttempt < REPORT_DELIVER_MAX_ATTEMPTS) {
        await runtime.commit(() => ({
            status: "running",
            checkpoint: { ...checkpoint, phase: "report", attempt: nextAttempt,
                requestId: `bg-report:${String(runtime.taskId)}:re${nextAttempt}`, lastAttemptAt: windowAnchor },
        }), ctx);
        return;
    }
    await runtime.commit(() => reportFailed(receipt.status === "unanswered" ? receipt.reason : "Report not placed"), ctx);
}

export const BackgroundReporter = defineTask<ReporterInput, ReporterState, null>({
    name: "seed.subagent.bg-reporter",
    version: 1,
    initial: () => ({ phase: "deliver" }),
    phases: {
        // 投递消息并驱动子会话到 settle（看门狗/轨迹侧车/增量推送与前台共用核心）。
        // crash 后 resume 重进本相：requestId（bg:<taskId>）幂等找回同一 submission，
        // driveChildToSettle 的轮询/收集自然续上。
        deliver: async (reporter, runtime, ctx) => {
            const input = reporter.input;
            const child = await runtime.conversation(Number(input.conversationId) as ConversationId, ctx);
            if (!child) {
                await runtime.commit(() => reportFailed("Subagent conversation is unavailable"), ctx);
                return;
            }
            await runtime.commit(async tx => {
                await child.admit(tx, {
                    type: "input", content: input.message,
                    requestId: childRequestId(input, runtime.taskId),
                    whenBusy: input.followUp ? "followUp" : "steer",
                });
                return { status: "running", checkpoint: { phase: "drive" } };
            }, ctx);
        },
        // Reobtaining the same native submission handle is idempotent and lets the existing
        // progress/stall monitor wait on its actual settlement instead of guessing from a child tip.
        drive: async (reporter, runtime, ctx) => {
            const input = reporter.input;
            const api = taskRuntimeAsChildRunApi(runtime);
            const childId = Number(input.conversationId) as ConversationId;

            const result: SingleResult = {
                agent: input.subagentId,
                task: input.task,
                exitCode: 0,
                messages: [],
                usage: createUsageStats(),
                status: "initializing",
                streamingText: "",
                startedAt: Date.now(),
                lastActivityAt: Date.now(),
            };
            const settledAnswer: { answer?: string; answerText?: string } = {};

            await driveChildToSettle({
                api,
                ctx,
                childId,
                agentId: input.subagentId,
                configId: `bg:${input.subagentId}`,
                task: input.task,
                provider: undefined,
                model: undefined,
                detailsMode: "background",
                detailsAction: input.action,
                effectiveParentSessionId: input.parentSessionId,
                stallTimeoutMs: getStallTimeoutMs(),
                startedAt: Date.now(),
                submissionContent: input.message,
                requestId: childRequestId(input, runtime.taskId),
                whenBusy: input.followUp ? "followUp" : "steer",
                settledAnswer,
                currentResult: result,
                signal: runtime.signal,
                onUpdate: undefined,
                emitTrace: (payload) => emitSubagentTrace(input.parentSessionId, payload),
            });

            // 报告文本：completed/error 才回传；aborted（stop/withdraw）无报告（ex23 语义）
            let report: string | undefined;
            let reportBody: string | undefined;
            let reportStatus: "completed" | "error" | undefined;
            if (result.status === "completed") {
                reportBody = settledAnswer.answerText || "(无输出)";
                report = buildReportText(input.name, "completed", reportBody, input.message);
                reportStatus = "completed";
            } else if (result.status === "error") {
                reportBody = result.errorMessage || "(无输出)";
                report = buildReportText(
                    input.name,
                    "error",
                    reportBody,
                    input.message,
                );
                reportStatus = "error";
            }

            // 一个 commit 决定 report 相 + 注册表更新（lastStatus/reported 去重）：
            // crash 后重进本相也由此重判，不重报。
            await runtime.commit(async (tx) => {
                const state = await tx.doc(BackgroundAgents, runtime.conversationId);
                // lookupAgent（hasOwn 读）："__proto__" 等键下裸索引会命中
                // Object.prototype，被当作在册工人误写 lastActivityAt/lastStatus
                const agent = lookupAgent(state, input.name);
                if (agent) {
                    agent.lastActivityAt = Date.now();
                    if (result.status === "completed" || result.status === "error" || result.status === "aborted") {
                        agent.lastStatus = result.status;
                    }
                }
                const alreadyReported = report !== undefined
                    && settledAnswer.answer !== undefined
                    && agent?.reported.includes(settledAnswer.answer) === true;
                if (alreadyReported) return reportDelivered();
                if (result.status === "aborted") return { status: "terminal", outcome: { status: "aborted" } };
                if (report === undefined || reportBody === undefined || reportStatus === undefined || !agent) {
                    return reportFailed("Background report unavailable");
                }
                if (settledAnswer.answer !== undefined) agent.reported.push(settledAnswer.answer);
                // 无界增长防线：去重窗口只需覆盖在飞 Reporter（同答案多路汇流发生在
                // 同时在飞的轮次间；crash-rerun 立即重查不会遇到 64 条新报）。超限截旧
                if (agent.reported.length > 64) agent.reported.splice(0, agent.reported.length - 64);
                return {
                    status: "running",
                    checkpoint: {
                        phase: "report",
                        report,
                        reportBody,
                        status: reportStatus,
                        requestId: `bg-report:${String(runtime.taskId)}`,
                        attempt: 0,
                        // 未尝试哨兵 0：避免 deliver→report 交界停机 ≥2 分钟后恢复直接超窗跳过首次投递
                        lastAttemptAt: 0,
                    },
                };
            }, ctx);

            // settle 状态推送（best effort；快照线兜底）
            try {
                const agents = await collectBackgroundStatus(runtime, runtime.conversationId, ctx);
                emitBackgroundState(input.parentSessionId, agents);
            } catch { /* 展示面增强，不影响主流程 */ }
        },

        // 回传：报告按扩展设置（默认 steer 立即插入，可选 followUp 排队等待）提交回主会话
        // （requestId 幂等防重启双发）。主会话空闲即驱动新 run（主代理立刻消化报告，业界 auto 语义）；
        // busy 则入队下一边界（steer=postTools / followUp=final）。机器报告是既成事实：用户中止主会话
        // （Esc/停止按钮 → withdrawQueuedInputs）连带撤回队列中的报告不再丢失——本相投递确认循环
        // 检测撤回（unanswered 且无 entry）换新 requestId（:re<N> 升位，旧 id 随
        // 撤回永久作废）重投；entry 非空 = 已进 transcript = 已送达即收尾；
        // 连续 2 分钟无法推进才超窗放弃（queued 排队重锚不烧窗口；warn 日志，
        // 子会话已 settle、注册表有记录）。
        report: async (reporter, runtime, ctx) => {
            const checkpoint = reporter.state.checkpoint;
            const { report, requestId, attempt } = checkpoint;
            const windowAnchor = checkpoint.lastAttemptAt > 0 ? checkpoint.lastAttemptAt : runtime.now();
            let existing: SubmissionRecord | undefined;
            await runtime.commit(async tx => {
                existing = await tx.submissionByRequest(runtime.conversationId, requestId);
                return undefined;
            }, ctx);
            if (existing?.entry !== undefined) {
                await runtime.commit(() => reportDelivered(), ctx);
                return;
            }
            if (existing?.status === "unanswered") {
                await finishReportSettlement(runtime, checkpoint, existing, ctx);
                return;
            }
            if (attempt >= REPORT_DELIVER_MAX_ATTEMPTS || runtime.now() - windowAnchor >= REPORT_DELIVER_WINDOW_MS) {
                await runtime.commit(() => reportFailed("Background report delivery exhausted"), ctx);
                return;
            }
            const main = await runtime.conversation(runtime.conversationId, ctx);
            if (!main) {
                await runtime.commit(() => ({
                    status: "sleeping", until: runtime.now() + REPORT_DELIVER_INTERVAL_MS,
                    checkpoint: { ...checkpoint, lastAttemptAt: windowAnchor },
                }), ctx);
                return;
            }
            const deliveryMode = getSubagentBackgroundDeliveryMode();
            const statusValue: "completed" | "error" = checkpoint.status;
            const inputSummary = reporter.input.message
                ? reporter.input.message.replace(/\s+/g, " ").slice(0, 100)
                : "";
            const entryData: Record<string, unknown> = {
                name: reporter.input.name,
                subagentId: reporter.input.subagentId,
                conversationId: reporter.input.conversationId,
                status: statusValue,
                inputSummary,
                body: checkpoint.reportBody,
                placement: "standalone",
                queuePreview: `[子代理回报] ${reporter.input.name}（${statusValue === "completed" ? "已完成" : "失败"}）`,
            };
            // 唤醒主会话回报轮前确保其在宿主 sessions 缓存中就绪（含 sessionObserver 挂接）：
            // >30 分钟的后台任务完成时主会话可能已被空闲驱逐，避免绕过 sessionObserver 导致
            // notify/memory/deliverables/image-gen 漏收 run_end。
            if (reporter.input.parentSessionId) {
                try {
                    await getSubagentContext().sessions?.ensure?.(reporter.input.parentSessionId);
                } catch { /* best effort */ }
            }
            const draft = {
                type: "input" as const, content: report,
                entry: { kind: SUBAGENT_REPORT_KIND, data: entryData as any },
                whenBusy: deliveryMode, requestId,
                notify: { taskId: runtime.taskId, key: reportSignalKey(attempt) },
            };
            if (existing?.status === "queued") {
                // An earlier deployed reporter already admitted this request without notify.
                // There is no new admission: retrieve the native handle by its exact request id.
                const submission = await main.submit(draft, ctx);
                await finishReportSettlement(runtime, checkpoint, await submission.wait(ctx), ctx);
                return;
            }
            await runtime.commit(async tx => {
                await main.admit(tx, draft);
                return {
                    status: "sleeping",
                    signals: [SubmissionSettled.key(reportSignalKey(attempt))],
                    checkpoint: { ...checkpoint, phase: "report-settled", lastAttemptAt: windowAnchor },
                };
            }, ctx);
            try {
                getSubagentContext().events.broadcast(
                    {
                        sessionId: reporter.input.parentSessionId,
                        event: SUBAGENT_REPORT_EVENT,
                        data: { name: reporter.input.name, status: checkpoint.status },
                        refreshMessages: "when-idle",
                    },
                );
            } catch { /* best effort：刷新页面 attach 快照线兑底 */ }
        },
        "report-settled": async (reporter, runtime, ctx) => {
            const checkpoint = reporter.state.checkpoint;
            const signal = await runtime.readSignal(SubmissionSettled, reportSignalKey(checkpoint.attempt), ctx);
            if (signal?.kind !== "value") {
                await runtime.commit(() => reportFailed("Missing native report settlement"), ctx);
                return;
            }
            const receipt = signal.value;
            if (receipt.conversationId !== runtime.conversationId || receipt.requestId !== checkpoint.requestId) {
                await runtime.commit(() => reportFailed("Report received an unrelated settlement"), ctx);
                return;
            }
            await finishReportSettlement(runtime, checkpoint, receipt, ctx);
        },
    },
    abort: async (reporter, runtime, ctx) => {
        await runtime.commit(async tx => {
            if (reporter.state.checkpoint.phase === "deliver" || reporter.state.checkpoint.phase === "drive") {
                const agent = lookupAgent(await tx.doc(BackgroundAgents, runtime.conversationId), reporter.input.name);
                if (agent?.conversationId === reporter.input.conversationId) {
                    agent.lastStatus = "aborted";
                    agent.lastActivityAt = Date.now();
                }
            }
            return { status: "terminal", outcome: { status: "aborted" } };
        }, ctx);
    },
});

/** Does this conversation still have a report that can be placed after the current run?
 * Scan native live tasks: the bounded reporters index is a rerun anchor, not a queue
 * (UI sends also create Reporter tasks directly). Never join these tasks: report
 * settlement may itself depend on the parent reaching its next input boundary.
 */
export async function hasPendingBackgroundReport(api: ToolExecutionApi, ctx: Context): Promise<boolean> {
    return api.commit(async tx => {
        for (const status of ["pending", "running", "sleeping", "waiting"] as const) {
            let cursor: Cursor | undefined;
            do {
                const page = await tx.scanTasks({
                    conversationId: api.conversationId, kind: BackgroundReporter.definition.name,
                    status, abortRequested: false, background: true,
                }, 64, cursor);
                for (const task of page.items) {
                    const checkpoint = task.state.checkpoint as ReporterState;
                    const input = task.input as unknown as ReporterInput;
                    if (checkpoint.phase === "deliver" || checkpoint.phase === "drive") {
                        const agent = lookupAgent(await tx.doc(BackgroundAgents, api.conversationId), input.name);
                        if (!agent) continue;
                        const childId = Number(input.conversationId) as ConversationId;
                        if (checkpoint.phase === "deliver") {
                            if (await tx.conversation(childId)) return true;
                            continue;
                        }
                        const receipt = await tx.submissionByRequest(childId, childRequestId(input, task.id));
                        if (receipt?.status === "unanswered" && receipt.reason === "aborted") continue;
                        if (receipt?.type === "input" && receipt.status === "done" && agent.reported.includes(String(receipt.answer))) continue;
                        return true;
                    }
                    const receipt = await tx.submissionByRequest(api.conversationId, checkpoint.requestId);
                    if (receipt?.entry !== undefined) continue; // already visible, even if this run has not settled
                    if (receipt?.status === "unanswered") {
                        if (receipt.reason === "aborted" && checkpoint.attempt + 1 < REPORT_DELIVER_MAX_ATTEMPTS) return true;
                        continue;
                    }
                    if (checkpoint.phase === "report-settled") {
                        if (receipt?.status === "queued") return true;
                        continue;
                    }
                    // Mirror Reporter's delivery budget. An unattempted first report has no window anchor.
                    if (checkpoint.attempt < REPORT_DELIVER_MAX_ATTEMPTS &&
                        (checkpoint.lastAttemptAt === 0 || api.now() - checkpoint.lastAttemptAt < REPORT_DELIVER_WINDOW_MS)) return true;
                }
                cursor = page.next;
            } while (cursor !== undefined);
        }
        return false;
    }, ctx);
}

// ─── 工具动作面（index.ts execute 的 background 分支转调）──────────────────

type BackgroundTraceResult = {
    selectedModelRef?: string;
    agent: string;
    subagentSessionId: string;
    task?: string;
    status?: BackgroundAgentStatus["status"];
    bgName?: string;
    lastActivityAt?: number;
};

/** 后台动作结果（工具 output 文本 + details.agents 快照）。 */
export interface BackgroundActionResult {
    text: string;
    isError?: boolean;
    /** 状态快照（details.agents + 前端面板种子）。 */
    agents?: BackgroundAgentStatus[];
    /** 工具卡轨迹入口（details.results 种子）：spawn/send/stop 指向的后台子会话；
     *  status 清单带上全部工人。前台 ToolInvocation 卡按 results[].subagentSessionId
     *  判定可开抽屉（canViewTrace），后台卡同链路——点击工具卡直接打开该子会话的轨迹抽屉。
     *  status 动作额外携带工人现态（客户端卡片状态图标/抽屉 tab 徽标消费；
     *  与面板合成 result 同形状）。 */
    traceResults?: BackgroundTraceResult[];
}

function toBgTraceResult(item: {
    name: string;
    subagentId: string;
    conversationId: string;
    task?: string;
    status?: BackgroundAgentStatus["status"];
    lastActivityAt?: number;
}): BackgroundTraceResult {
    return {
        agent: item.subagentId,
        subagentSessionId: item.conversationId,
        task: item.task,
        status: item.status,
        bgName: item.name,
        ...(item.lastActivityAt !== undefined ? { lastActivityAt: item.lastActivityAt } : {}),
    };
}

/** 收集后台状态快照、覆写目标工人的即时状态（消除登记/中止竞态）并双线推送。 */
export async function collectAndEmitStatus(
    reader: StatusReader,
    conversationId: ConversationId,
    ctx: Context,
    parentSessionId: string,
    overrideName: string,
    overrideStatus: BackgroundAgentStatus["status"],
): Promise<{ agents: BackgroundAgentStatus[]; target: BackgroundAgentStatus | undefined }> {
    const agents = (await collectBackgroundStatus(reader, conversationId, ctx))
        .map((a) => (a.name === overrideName ? { ...a, status: overrideStatus } : a));
    emitBackgroundState(parentSessionId, agents);
    return { agents, target: agents.find((a) => a.name === overrideName) };
}

/** 后台动作执行（spawn/send/stop/status）。
 *  前三个只提交 commit（立即返回，不等待子会话）；status 只读。 */
/** Cancel native reporter tasks that have not yet admitted their child input.
 * Admission and the deliver -> drive checkpoint share a native commit. Marking
 * the reporter closes the late-admission window; the following child abort
 * catches inputs that won the race. No host agent lease is held during joins. */
async function cancelPendingDeliveries(harness: Harness, parentId: ConversationId, childId: ConversationId, ctx: Context): Promise<void> {
    const ids = await harness.commit(async tx => {
        const ids = [];
        let cursor: Cursor | undefined;
        do {
            const page = await tx.scanTasks({ conversationId: parentId, kind: BackgroundReporter.definition.name }, 64, cursor);
            for (const task of page.items) {
                if (task.state.status === "terminal" || task.state.status === "completing") continue;
                const checkpoint = "checkpoint" in task.state ? task.state.checkpoint as ReporterState | undefined : undefined;
                if ((task.input as unknown as ReporterInput).conversationId === String(childId)
                    && (!checkpoint || checkpoint.phase === "deliver")) ids.push(task.id);
            }
            cursor = page.next;
        } while (cursor !== undefined);
        return ids;
    }, ctx);
    await Promise.all(ids.map(async id => {
        await harness.abortTask(id, ctx);
        await harness.waitForTask(id, ctx);
    }));
}

export async function runBackgroundAction(
    api: ToolExecutionApi,
    ctx: Context,
    opts: {
        parentAgentId: string;
        parentSession: ParentSessionModel | undefined;
        subagents: SubagentConfig[];
        action: "spawn" | "send" | "stop" | "status";
        modelOverride?: ModelSelectionResult;
        /** spawn：已解析的子代理配置 id（预设或动态 ephemeral）。 */
        agentId?: string;
        name?: string;
        message?: string;
        /** send：true = followUp（排当前答案后）；缺省 steer。 */
        followUp?: boolean;
        parentSessionId: string;
    },
): Promise<BackgroundActionResult> {
    const { action, parentAgentId, parentSession, parentSessionId } = opts;
    const name = opts.name?.trim();

    // ── status：只读清单（无 name = 全部）──
    if (action === "status") {
        // 精确查询：带 name 只看该工人（用户问某个工人状态时模型应带 name，
        // 不再整墙刷全会话历史工人）；不存在时报现有名单（同 stop 语义）
        if (name) {
            const state = await api.snapshot(BackgroundAgents, api.conversationId, ctx);
            const entry = lookupAgent(state, name);
            if (!entry) {
                const names = Object.keys(state?.agents ?? {}).join(", ") || "none";
                return { text: `没有名为 "${name}" 的后台子代理。现有：${names}`, isError: true };
            }
            const agents = await collectBackgroundStatus(api, api.conversationId, ctx);
            const one = agents.find((a) => a.name === name) ?? {
                // 防御：注册表有但状态收集缺失（busy 判定异常等）——按条目静态信息兜底
                name, subagentId: entry.subagentId, conversationId: entry.conversationId,
                status: entry.lastStatus ?? "idle",
                ...(entry.lastTask ? { task: entry.lastTask } : {}),
                ...(entry.lastActivityAt !== undefined ? { lastActivityAt: entry.lastActivityAt } : {}),
            };
            const label = one.status === "working" ? "运行中" : one.status === "idle" ? "空闲" : one.status;
            const task = one.task ? `，任务=${one.task}` : "";
            return {
                text: `- ${one.name}（agent="${one.subagentId}"）：${label}${task}`,
                agents,
                traceResults: [toBgTraceResult(one)],
            };
        }
        const agents = await collectBackgroundStatus(api, api.conversationId, ctx);
        if (agents.length === 0) return { text: "当前主会话没有后台子代理。", agents };
        const lines = agents.map((a) => {
            const label = a.status === "working" ? "运行中" : a.status === "idle" ? "空闲" : a.status;
            const task = a.task ? `，任务=${a.task}` : "";
            return `- ${a.name}（agent="${a.subagentId}"）：${label}${task}`;
        });
        // traceResults：status 清单也带全部工人的轨迹入口（details.results 种子）——
        // 客户端工具卡 canViewTrace 依赖 results[].subagentSessionId，漏填即无入口；
        // bgName/lastActivityAt 随行：行展示 bg-N 名 + 客户端运行中置顶排序
        return {
            text: ["后台子代理（可用 send 追加消息 / stop 停止；带 name 只查一个）：", ...lines].join("\n"),
            agents,
            traceResults: agents.map(toBgTraceResult),
        };
    }

    // spawn 的 name 可选（缺省自动 bg-N）；send/stop 的 name 必填
    if (!name && action !== "spawn") {
        return { text: `${action} 需要提供 name。`, isError: true };
    }

    // ── stop：中止该后台子代理的当前工作（会话保留，仍可 send）──
    if (action === "stop" && name) {
        const state = await api.snapshot(BackgroundAgents, api.conversationId, ctx);
        const agent = lookupAgent(state, name);
        if (!agent) {
            const names = Object.keys(state?.agents ?? {}).join(", ") || "none";
            return { text: `没有名为 "${name}" 的后台子代理。现有：${names}`, isError: true };
        }
        const childId = Number(agent.conversationId) as ConversationId;
        const handle = await api.conversation(childId, ctx);
        if (!handle) return { text: `后台子代理 "${name}" 的会话句柄获取失败。`, isError: true };
        const harness = await getSubagentContext().sessions.withSessionDocs(parentSessionId, async harness => harness);
        if (!harness) return { text: "Parent session is unavailable", isError: true };
        await cancelPendingDeliveries(harness, api.conversationId, childId, ctx);
        await handle.abort(ctx);
        // 状态推送（Reporter settle 时还会再推一次带终态的快照）
        try {
            // 停止即 aborted（与 send 登记即 working 同构）：abort 后 collect 有竞态
            //（LiveDoc 清理中→working；已清而 lastStatus 旧值→completed），覆写目标
            // 工人终态——否则卡片对、状态条错（emit 与返回体同一份快照）。
            // 注：对空闲工人同样标 aborted 是既有产品语义（停止操作反馈），由
            // background.test.ts「生命周期」用例锁定；idle 停止的终态漂移（下次
            // attach 快照回落旧终态）为已知权衡，不在此处收口
            const { agents, target } = await collectAndEmitStatus(api, api.conversationId, ctx, parentSessionId, name, "aborted");
            return {
                text: `已停止 "${name}" 的当前工作（会话保留，仍可继续 send 消息）。`,
                agents,
                // status 显式 aborted：刚中止，不取收集值（此时 lastStatus 可能还是上一次
                // 的终态如 completed，卡片会误显示已完成）；bgName 随行（卡片 bg-N 徽标）
                traceResults: [toBgTraceResult({
                    name, subagentId: agent.subagentId, conversationId: agent.conversationId,
                    task: agent.lastTask, status: "aborted", lastActivityAt: target?.lastActivityAt,
                })],
            };
        } catch {
            return { text: `已停止 "${name}" 的当前工作（会话保留，仍可继续 send 消息）。` };
        }
    }

    // ── spawn / send：需要一个 message ──
    const message = opts.message;
    if (!message || message.trim() === "") {
        return { text: `${action} 需要提供 message。`, isError: true };
    }

    // ── spawn：name 可选（任务优先语义）──
    // 缺省 = 自动命名 bg-1/bg-2/…（会话内递增，跳过冲突编号）：每次 spawn 一个新工人
    // 新任务，重复执行同一 prompt 不报错（对齐前台「调用即任务」直觉）。
    // 显式传 name 且已存在 = 幂等复用：消息投给那个工人（有记忆，沿用其原配置，
    // spawn 携带的 agent 配置被忽略——文案明示）；想全新实例请换 name 或不传。

    // ── send：现有后台子代理追加消息（幂等锚：reporters[taskId] 已登记则不重复投递）──
    if (action === "send" && name) {
        const followUp = opts.followUp === true;
        // send 边界技能快照事务外预取（conversationId 从事务外 BackgroundAgents
        // snapshot 取；agents 表仅在停/建工人时变更，同会话内串行无并发漂移）。
        // 幂等锚（already）/工人不存在分支用不上预取结果，自然浪费一次读
        const sendSkills = await (async (): Promise<readonly Skill[]> => {
            const snap = await api.snapshot(BackgroundAgents, api.conversationId, ctx);
            const agentSnap = lookupAgent(snap, name);
            if (!agentSnap) return [];
            return prefetchSubagentSkills(api, Number(agentSnap.conversationId) as ConversationId, ctx);
        })();
        const installedExtensions = resolveInstalledExtensions(api);
        const excludedExtensions = await loadNoSubsessionExtensions();
        const sent = await api.commit(async (tx) => {
            const state = await tx.doc(BackgroundAgents, api.conversationId);
            if (state.reporters[String(api.taskId)] !== undefined) {
                return { kind: "already" as const };
            }
            const agent = lookupAgent(state, name);
            if (!agent) {
                const names = Object.keys(state.agents).join(", ") || "none";
                return { kind: "missing" as const, names };
            }
            agent.lastTask = message.slice(0, 200);
            agent.lastActivityAt = Date.now();
            // send 边界刷新 instructions 与 extensions.remove（按最新目录重算）
            await refreshSubagentInstructions(tx, Number(agent.conversationId) as ConversationId, sendSkills, {
                installedExtensions,
                excludedExtensions,
                ctx,
            });
            const input: ReporterInput = {
                name,
                action: "send",
                conversationId: agent.conversationId,
                subagentId: agent.subagentId,
                message,
                followUp,
                parentSessionId,
                task: message.slice(0, 200),
            };
            const reporterId = await tx.createTask(BackgroundReporter, input, {
                ownership: { kind: "conversation" },
                background: true,
            });
            state.reporters[String(api.taskId)] = String(reporterId);
            pruneReporters(state);
            return { kind: "sent" as const, subagentId: agent.subagentId, conversationId: agent.conversationId };
        }, ctx);
        if (sent.kind === "already") {
            // 崩溃重放幂等分支也带轨迹入口/bg 名（工具卡在此返回上有眼睛可开）；
            // 收集失败降级纯文案（同其余分支，重放恢复路径绝不能抛）
            try {
                const agents = await collectBackgroundStatus(api, api.conversationId, ctx);
                const again = agents.find((a) => a.name === name);
                return {
                    text: `消息已投递给 "${name}"（本次调用此前已登记，未重复投递）。`,
                    agents,
                    ...(again ? { traceResults: [toBgTraceResult(again)] } : {}),
                };
            } catch {
                return { text: `消息已投递给 "${name}"（本次调用此前已登记，未重复投递）。` };
            }
        }
        if (sent.kind === "missing") {
            return { text: `没有名为 "${name}" 的后台子代理。现有：${sent.names}`, isError: true };
        }
        try {
            // 登记即 working：collect 的 LiveDoc 判定有调度竞态（reporter 任务已建而
            // 子会话 run 未开），此刻推 idle/旧终态会让面板卡「空闲」整个工作期
            //（下一帧要到 settle）——工具返回时推送的快照把目标工人标 working；
            // 快线在主 run SSE 内必达，settle 时再推真实终态
            const { agents, target } = await collectAndEmitStatus(api, api.conversationId, ctx, parentSessionId, name, "working");
            return {
                text: `已发送给 "${name}"（${followUp ? "排在当前回答之后" : "将在其下一步生效"}；完成后自动回传）。`,
                agents,
                // 现态/bgName 随行：投递即 working（卡片行与状态条同源不漂移）
                traceResults: [toBgTraceResult({
                    name, subagentId: sent.subagentId, conversationId: sent.conversationId,
                    task: message.slice(0, 200), status: target?.status, lastActivityAt: target?.lastActivityAt,
                })],
            };
        } catch {
            return { text: `已发送给 "${name}"（完成后自动回传）。` };
        }
    }

    // ── spawn：anchor + child + profile/configure + Reporter 一个原子 commit ──
    // "__proto__" 是保留键：state.agents["__proto__"]= 走原型 setter（条目丢失
    // +污染原型），入口拒绝（写侧唯一危险键；读侧 lookupAgent 已 hasOwn 兜底）
    if (name === "__proto__") {
        return { text: `Invalid worker name "${name}"：保留键，请换一个名字。`, isError: true };
    }
    const subagent = opts.subagents.find((a) => a.id === opts.agentId);
    if (!subagent) {
        const available = opts.subagents.map((a) => `"${a.id}"`).join(", ") || "none";
        return { text: `Unknown subagent: "${opts.agentId}". Available: ${available}.`, isError: true };
    }

    const { config, resolvedLevel } = resolveSubagentRuntimeConfig(
        parentAgentId, subagent, parentSession, opts.modelOverride,
    );
    const installedExtensions = resolveInstalledExtensions(api);
    const excludedExtensions = await loadNoSubsessionExtensions();
    // 子代理可见技能快照：事务外取好传入（同前台创建点；rerun 幂等/复用分支不重写，
    // 复用分支走 refreshSubagentInstructions 刷新）
    const subagentSkills = await loadSubagentSkills(parentAgentId, normalizeSubagentSkillsPolicy(subagent.skills));
    // 复用分支（显式 name 已在册）的刷新技能快照同款事务外预取：无 name 直接短路跳过 snapshot
    const reuseSkills = await (async (): Promise<readonly Skill[]> => {
        if (!name) return [];
        const snap = await api.snapshot(BackgroundAgents, api.conversationId, ctx);
        const agentSnap = lookupAgent(snap, name);
        if (!agentSnap) return [];
        return prefetchSubagentSkills(api, Number(agentSnap.conversationId) as ConversationId, ctx);
    })();

    const spawned = await api.commit(async (tx) => {
        const state = await tx.doc(BackgroundAgents, api.conversationId);
        // rerun 幂等锚（replay:"safe" 下 crash 后 rerun 整个 execute）
        if (state.reporters[String(api.taskId)] !== undefined) return { kind: "already" as const };
        // 复用分支：显式 name 且已存在 → 消息投给既有工人（有记忆；本次携带的
        // agent 配置忽略）。报告回传后子会话状态自然推进，与 send 同语义
        const existing = lookupAgent(state, name);
        if (existing !== undefined && name !== undefined) {
            // 复用边界刷新 instructions 与 extensions.remove（按最新目录重算）
            await refreshSubagentInstructions(tx, Number(existing.conversationId) as ConversationId, reuseSkills, {
                installedExtensions,
                excludedExtensions,
                ctx,
            });
            const reuseInput: ReporterInput = {
                name,
                action: "send",
                conversationId: existing.conversationId,
                subagentId: existing.subagentId,
                message,
                followUp: true,
                parentSessionId,
                task: message.slice(0, 200),
            };
            const reuseReporterId = await tx.createTask(BackgroundReporter, reuseInput, {
                ownership: { kind: "conversation" },
                background: true,
            });
            state.reporters[String(api.taskId)] = String(reuseReporterId);
            pruneReporters(state);
            existing.lastTask = message.slice(0, 200);
            existing.lastActivityAt = Date.now();
            // subagentId：复用语义是沿用工人原配置，行展示/轨迹署名须是原配置 id，
            // 不是本次调用携带的（文案明示被忽略的那个）
            return { kind: "reused" as const, conversationId: existing.conversationId, subagentId: existing.subagentId };
        }
        if (opts.modelOverride?.ok === false) return { kind: "invalid" as const, message: opts.modelOverride.message };
        // 自动命名：bg-1/bg-2/…会话内递增；跳过与现存/历史名字冲突的编号
        // （以 state.agents 的键为权威来源，显式起过的名字占住编号不回收）
        let effectiveName = name;
        if (effectiveName === undefined) {
            let seq = Object.keys(state.agents).reduce((max, key) => {
                const m = /^bg-(\d+)$/.exec(key);
                return m ? Math.max(max, Number(m[1])) : max;
            }, 0) + 1;
            while (Object.hasOwn(state.agents, `bg-${seq}`)) seq += 1;
            effectiveName = `bg-${seq}`;
        }
        // anchor：background 任务创建即终态——child 生命周期锚（ex23 对位）
        const anchor = await tx.createTask(BackgroundAnchor, null, {
            ownership: { kind: "conversation" },
            background: true,
        });
        // child：ownership 挂 anchor（不挂工具任务/Reporter——消息投递的生死不牵连 child）
        const child = await tx.createConversation({ ownership: { kind: "task", taskId: anchor } });
        const profile = await tx.doc(SubagentProfile, child.id);
        applySubagentProfile(profile, {
            parentSessionId,
            parentConversationId: String(api.conversationId),
            parentAgentId,
            slot: `bg:${String(anchor)}`,
            subagent,
        });
        const change = buildSubagentAgentChange({
            subagent,
            installedExtensions,
            config,
            resolvedLevel,
            excludedExtensions,
        });
        // instructions 直写（同前台创建点）：conversationCreated 钩子已盖
        // ownerSessionId，运行时段恒在场故总是提交 configure
        const childAgent = await tx.doc(AgentDoc, child.id);
        applySubagentToolPolicy(childAgent, subagent);
        const instructions = buildSubagentInstructions({
            systemPrompt: subagent.systemPrompt,
            skills: subagentSkills,
            sessionId: encodeSessionId(parentAgentId, child.id),
            model: change.model ?? childAgent.model,
        });
        await configure(tx, child.id, { ...change, instructions });
        state.agents[effectiveName] = {
            conversationId: String(child.id),
            subagentId: subagent.id,
            name: subagent.name,
            createdAt: Date.now(),
            reported: [],
            lastTask: message.slice(0, 200),
            lastActivityAt: Date.now(),
        };
        // Reporter：立即投递首条消息（background：主会话 Esc/idle 不受牵连）
        const input: ReporterInput = {
            name: effectiveName,
            action: "spawn",
            conversationId: String(child.id),
            subagentId: subagent.id,
            message: `Task: ${message}`,
            followUp: false,
            parentSessionId,
            task: message.slice(0, 200),
        };
        const reporterId = await tx.createTask(BackgroundReporter, input, {
            ownership: { kind: "conversation" },
            background: true,
        });
        state.reporters[String(api.taskId)] = String(reporterId);
        pruneReporters(state);
        const selected = childAgent.model;
        return { kind: "created" as const, conversationId: String(child.id), name: effectiveName,
            selectedModelRef: selected && `${selected.provider}/${selected.modelId}` };
    }, ctx);

    if (spawned.kind === "invalid") return { text: spawned.message, isError: true };
    if (spawned.kind === "already") {
        // 崩溃重放幂等分支：name 未知（缺省自动命名场景），带 agents 供客户端
        // 面板刷新；无定位键不造 traceResults 行（bg 名在重放帧里不可靠）；
        // 收集失败降级纯文案（重放恢复路径绝不能抛）
        try {
            const agents = await collectBackgroundStatus(api, api.conversationId, ctx);
            return {
                text: `消息已投递（本次调用此前已登记，未重复投递）。`,
                agents,
            };
        } catch {
            return { text: `消息已投递（本次调用此前已登记，未重复投递）。` };
        }
    }
    if (spawned.kind === "reused") {
        const reuseHint = `追加消息：{"action":"send","name":"${name}"…}；停止：{"action":"stop","name":"${name}"}`;
        try {
            // 登记即 working（同 send 成功分支：collect 的 LiveDoc 判定有调度竞态）
            const { agents, target } = await collectAndEmitStatus(api, api.conversationId, ctx, parentSessionId, name as string, "working");
            return {
                text: `后台子代理 "${name}" 已存在，消息已投递给它（它有之前的记忆，沿用其原配置；本次携带的 agent 配置被忽略）。${reuseHint}`,
                agents,
                // agent = 工人原配置 id（复用语义：本次携带的配置被忽略）；现态/bgName 随行同 send
                traceResults: [toBgTraceResult({
                    name: name as string, subagentId: spawned.subagentId, conversationId: spawned.conversationId,
                    task: message.slice(0, 200), status: target?.status, lastActivityAt: target?.lastActivityAt,
                })],
            };
        } catch {
            return { text: `后台子代理 "${name}" 已存在，消息已投递给它（它有之前的记忆，沿用其原配置）。${reuseHint}` };
        }
    }
    // 任务优先命名：自动 bg-N 或显式 name（返回文案里告知，报告署名同此）
    const effectiveName = spawned.kind === "created" ? spawned.name : name;
    // 子会话 id 随 running details 报告（UI 挂接子会话视图/轨迹的入口）
    try {
        await api.details({ conversationId: spawned.conversationId, subagent: subagent.id, task: message.slice(0, 200) } as never, ctx);
    } catch { /* best effort */ }
    const usageHint =
        `查看状态：{"mode":"background","action":"status"}；追加消息：{"action":"send","name":"${effectiveName}","message":"..."}；` +
        `停止：{"action":"stop","name":"${effectiveName}"}`;
    try {
        // 登记即 working（同 send 成功分支：collect 的 LiveDoc 判定有调度竞态）
        const { agents, target } = await collectAndEmitStatus(api, api.conversationId, ctx, parentSessionId, effectiveName as string, "working");
        return {
            text: `已在后台启动任务 ${effectiveName}（agent="${subagent.id}"）：「${message.slice(0, 200)}」。完成后自动回传报告；期间可继续其他工作。${usageHint}`,
            agents,
            // 现态/bgName 随行：启动即 working（卡片行与状态条同源不漂移）
            traceResults: [{
                ...toBgTraceResult({
                    name: effectiveName as string, subagentId: subagent.id, conversationId: spawned.conversationId,
                    task: message.slice(0, 200), status: target?.status, lastActivityAt: target?.lastActivityAt,
                }),
                selectedModelRef: spawned.selectedModelRef,
            }],
        };
    } catch {
        return {
            text: `已在后台启动任务 ${effectiveName}（agent="${subagent.id}"）：「${message.slice(0, 200)}」。完成后自动回传报告；期间可继续其他工作。${usageHint}`,
        };
    }
}

// ─── HTTP 控制面（扩展路由 server-routes.ts 调用；goal 控制路由同模式）────

/** 只读列出主会话的后台子代理状态（GET /sessions/:id/background 面板兑底）。
 *  走 withDockedBranchDocs 只读缝（零激活）：doc 落在工具调用时的活跃分支，
 *  停靠分支解析与快照线同口径。 */
export async function listBackgroundAgents(sessionId: string): Promise<BackgroundAgentStatus[] | undefined> {
    return getSubagentContext().sessions.withDockedBranchDocs(sessionId, async (harness, conversationId) =>
        collectBackgroundStatus(harness, conversationId, BACKGROUND_CONTEXT),
    );
}

/** Stop current managed child work, retaining its conversation for future sends.
 * Resolve identity under the host lease, then abort/join native tasks outside it. */
export async function stopBackgroundAgent(
    sessionId: string,
    name: string,
): Promise<{ ok: true; agents: BackgroundAgentStatus[] } | { ok: false; message: string }> {
    const result = await getSubagentContext().sessions.withDockedBranchDocs(
        sessionId,
        async (harness, conversationId) => {
            const state = await harness.snapshot(BackgroundAgents, conversationId, BACKGROUND_CONTEXT);
            const agent = lookupAgent(state, name);
            if (!agent) {
                const names = Object.keys(state?.agents ?? {}).join(", ") || "none";
                return { ok: false as const, message: `没有名为 "${name}" 的后台子代理。现有：${names}` };
            }
            const childId = Number(agent.conversationId) as ConversationId;
            const handle = await harness.conversation(childId, BACKGROUND_CONTEXT);
            if (!handle) return { ok: false as const, message: `后台子代理 "${name}" 的会话句柄获取失败。` };
            return { ok: true as const, harness, conversationId, childId, handle };
        },
    );
    if (!result) return { ok: false, message: "会话不存在或已删除" };
    if (!result.ok) return result;
    await cancelPendingDeliveries(result.harness, result.conversationId, result.childId, BACKGROUND_CONTEXT);
    await result.handle.abort(BACKGROUND_CONTEXT);
    const agents = (await collectBackgroundStatus(result.harness, result.conversationId, BACKGROUND_CONTEXT))
        .map(a => a.name === name ? { ...a, status: "aborted" as const } : a);
    emitBackgroundState(sessionId, agents);
    return { ok: true, agents };
}

// ─── attach 快照线（面板初始状态；goal 扩展同模式）────────────────────────

/** 后台子代理 UI 状态 source：attach/刷新时经 withSessionDocs 只读缝重建全量
 *  快照（BackgroundAgents doc + LiveDoc busy 判定）。 */
export const subagentEventSource: ExtensionEventSource = {
    ownerExtensionId: "subagents",
    events: [BACKGROUND_STATE_EVENT, SUBAGENT_REPORT_EVENT, `${EXTENSION_EVENT_PREFIX}subagent_trace`],
    snapshot: async (_agentId: string, sessionId: string) => {
        if (!sessionId) return undefined;
        try {
            const agents = await getSubagentContext().sessions.withDockedBranchDocs(
                sessionId,
                async (harness, conversationId) => {
                    return collectBackgroundStatus(harness, conversationId, BACKGROUND_CONTEXT);
                },
            );
            if (!agents) return undefined;
            return [{ event: BACKGROUND_STATE_EVENT, data: backgroundStatePayload(agents) }];
        } catch (error) {
            getSubagentContext().log.warn(
                `[subagents] background snapshot 失败: ${error instanceof Error ? error.message : String(error)}`,
            );
            return undefined;
        }
    },
};
