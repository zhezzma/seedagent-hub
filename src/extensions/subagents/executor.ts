/**
 * 子代理执行器（pi-durable 官方前台模式，Task 11c 复活；契约基准 = 迁移前
 * 5613996^ 同路径实现/测试）。
 *
 * 机制映射（durable example 22「subagent-foreground」对位，1.0.0 签名）：
 * - 子代理会话不再是旧 harness 嵌套会话工厂的产物，而是与父会话**同一
 *   registry / 同一存储**的 durable conversation，ownership 显式归属发起调用的
 *   工具任务（`ownership:{kind:"task", taskId}`）——父 run 中止时引擎经 owner
 *   边沿级联中止子会话（abort 级联由 durable ownership 结构保证，另有前台集成
 *   断言，tests/extensions/subagents/foreground.test.ts）；
 * - 工具 `api.commit` 内 `scanConversations({ownerTaskId})` 幂等找子会话（按
 *   seed.subagent.profile.slot 匹配；parallel 同名子代理各有独立子会话），
 *   不存在才 `createConversation`，同事务 `configure()` 写子会话 agent
 *   （模型/思考档位继承链 + instructions 直写身份 + 扩展黑名单剔 subagents
 *   防递归）并落 seed.subagent.profile（子代理身份）；
 * - 提交用 `requestId: "subagent:"+taskId`（由任务 id 派生，同会话 rerun 幂等）；
 *   工具声明 replay:"safe"（index.ts）；
 * - `api.details({conversationId,...})` 报告子会话 id（UI 挂接子会话视图/
 *   轨迹的入口），`api.output` 滚动状态行（旧 onUpdate 流式进度的 durable 对位面）。
 *
 * 语义保留（值面/文案以迁移前实现为基准）：
 * - 无进展看门狗：流式事件面不可得，改为按「子会话条目数推进」轮询探测，
 *   超阈值 abort 子会话（阈值取值见 getStallTimeoutMs）；
 * - 轨迹权威存储 = durable SQLite（SubagentProfile + conversation.entries()）；
 *   只读轨迹 API 直接经 sessionOps 查询 durable SQLite，实时增量经 SSE
 *   ext.subagent_trace 推送，不再维护 v4 jsonl / runs.jsonl 双写侧车；
 * - buildSubagentConfig 继承链（父 agent 默认 → 父 session 当前偏好 → subagent
 *   显式覆盖；workspace 绑定形态规则）逐字恢复；
 * - 恢复续跑（action:"resume"）：中断态子会话经 tx.forkConversation 在最新条目处
 *   fork，fork 归属当前工具任务（abort 级联天然成立），完整承接历史后提交续跑
 *   提示词；fork 的 profile 带 resumedFrom 链；与创建路径共用 driveChildToSettle
 *   驱动核心（看门狗/实时推送/终态判定），见 runResumedAgent。
 */
import type { ModelSelectionResult } from "../../shared/model-selection.js";
import type { Context } from "@earendil-works/chord/context";
import type { AgentState, AgentChange, ConversationHandle, ConversationId, EntryId, EntryRecord, RunFailure, TaskId, ToolExecutionApi, Tx } from "@earendil-works/pi-durable";
import { AgentDoc, CompactionEntry, configure, InboxDoc, LiveDoc, type CompactionStatus, type InboxState, type LiveState } from "@earendil-works/pi-durable";
import type { AssistantMessage, Message, ModelThinkingLevel } from "@earendil-works/pi-ai";
import { isAbsolute } from "node:path";
import { encodeSessionId, type AgentTraceEntryRecord, type AgentTracePushPayload } from "@seedagent/sdk";
import { formatTimestamp } from "../../shared/date-format.js";
import {
    CORE_RUNTIME_EXTENSION_NAMES,
    EXTENSION_EVENT_PREFIX,
    getSubagentContext,
    normalizeAbortedAssistantMessage,
} from "./ctx.js";
import type { SubagentConfig, SubagentSkillsConfig } from "./subagent-config-loader.js";
import { normalizeThinkingLevel } from "./subagent-config-loader.js";
import {
    DEFAULT_STALL_TIMEOUT_MINUTES,
    getSubagentStallTimeoutMinutes,
} from "./extension-mounts.js";
import type { SingleResult, OnUpdateCallback } from "./types.js";
import { addUsageToStats, createUsageStats, toStreamResult } from "./utils.js";
import { BackgroundAgents, SubagentProfile, type SubagentExtensionsPolicy, type SubagentProfileState, type SubagentSkillsPolicy } from "./subagent-docs.js";
import { getSubagentDefaultExtensions } from "./extension-mounts.js";

type AgentConfig = Record<string, any> & {
    id: string;
    name: string;
    defaultProvider?: string;
    defaultModel?: string;
    defaultThinkingLevel?: string;
    workspaceDir?: string;
    disabledTools?: string[];
};

const DEFAULT_AGENT_CONFIG: Omit<AgentConfig, "id" | "createdAt" | "updatedAt"> = {
    name: "Untitled Agent",
    compaction: { enabled: true, reserveTokens: 16384, keepRecentTokens: 20000 },
    disabledTools: [],
    steeringMode: "one-at-a-time",
    followUpMode: "one-at-a-time",
    afterFailedRun: "keep",
    restartLimit: 5,
    modelScope: "session",
    retry: { enabled: true, maxRetries: 3, baseDelayMs: 2000 },
};

interface Skill {
    name: string;
    description: string;
    filePath: string;
    content: string;
    disableModelInvocation?: boolean;
    [key: string]: unknown;
}

function escapeXml(str: string): string {
    return str
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;")
        .replace(/'/g, "&apos;");
}

function renderSystemSection(system: string | undefined): string | undefined {
    const trimmed = (system ?? "").trim();
    return trimmed ? trimmed : undefined;
}

function formatSkillsForPrompt(skills: Skill[]): string {
    const visibleSkills = skills.filter((s) => !s.disableModelInvocation);
    if (visibleSkills.length === 0) return "";
    const lines = [
        "\n\nThe following skills provide specialized instructions for specific tasks.",
        "Use the read tool to load a skill's file when the task matches its description.",
        "When a skill file references a relative path, resolve it against the skill directory (parent of SKILL.md / dirname of the path) and use that absolute path in tool commands.",
        "",
        "<available_skills>",
    ];
    for (const skill of visibleSkills) {
        lines.push("  <skill>");
        lines.push(`    <name>${escapeXml(skill.name)}</name>`);
        lines.push(`    <description>${escapeXml(skill.description)}</description>`);
        lines.push(`    <location>${escapeXml(skill.filePath)}</location>`);
        lines.push("  </skill>");
    }
    lines.push("</available_skills>");
    return lines.join("\n");
}

function renderModelSection(model: { provider?: string; modelId?: string } | undefined): string | undefined {
    return getSubagentContext().models.renderModelSection(model);
}

async function encodeSessionIdFromConversationId(
    api: { snapshot: (doc: any, ctx: Context) => Promise<any>; [key: string]: any },
    conversationId: ConversationId,
    ctx: Context,
    explicitAgentId?: string,
): Promise<string | undefined> {
    const hostCtx = getSubagentContext();
    const owner = explicitAgentId || (await hostCtx.sessions.readAgentId(api as never, ctx));
    if (!owner) return undefined;
    const scopeId = await hostCtx.sessions.resolveSessionScopeId(api as never, conversationId, ctx);
    return encodeSessionId(owner, scopeId);
}

async function loadNoSubsessionExtensions(): Promise<ReadonlySet<string>> {
    return new Set(getSubagentContext().host.contracts.getNoSubsessionExtensionIds());
}

/** 子代理会话 id 前缀（区分标准智能体；本扩展的命名约定，原先误居核心契约
 *  src/types.ts，现随架构边界收正迁回扩展侧——核心层不感知子代理概念）。 */
export const SUBAGENT_PREFIX = "__subagent__";

/** 子代理消息累积上限（仅保留最近 N 条，避免多轮对话内存爆炸；迁移前同值）。 */
const MAX_SUBAGENT_MESSAGES = 50;

/**
 * 子代理「无进展」超时（ms）。取值优先级：设置表单显式配置（分钟）>
 * env SUBAGENT_STALL_TIMEOUT_MS（测试缝）> 默认 10 分钟；env >0 采用，
 * <=0 禁用。迁移前动机（provider 流卡死拖死整批，生产 24min 事故）在 durable
 * 下同样成立：子会话生成若因 provider 流挂死而永不 settle，submit.wait 永不
 * 返回——看门狗按子会话条目和阻塞压缩的进度探测，命中即主动 abort 子会话。
 */
export function getStallTimeoutMs(): number {
    // 设置表单显式配置（分钟）最高优先；undefined = 未配置，交由 env/默认兑底。
    const settingMinutes = getSubagentStallTimeoutMinutes();
    if (settingMinutes !== undefined) return Math.round(settingMinutes * 60 * 1000);
    const rawStr = process.env.SUBAGENT_STALL_TIMEOUT_MS;
    // 未设置或空串：用默认，避免 Number("")===0 被误当成「显式禁用」。
    if (rawStr === undefined || rawStr.trim() === "") return DEFAULT_STALL_TIMEOUT_MINUTES * 60 * 1000;
    const raw = Number(rawStr);
    // 非法值（NaN/Infinity）：用默认，不静默禁用。
    if (!Number.isFinite(raw)) return DEFAULT_STALL_TIMEOUT_MINUTES * 60 * 1000;
    // 显式 <=0：禁用（返回 0，调用方据此不启动看门狗）。
    return raw > 0 ? raw : 0;
}

/** 看门狗轮询间隔（ms）；env SUBAGENT_STALL_POLL_MS 可覆盖（测试缝，缺省 10s）。 */
export function getStallPollMs(): number {
    const raw = Number(process.env.SUBAGENT_STALL_POLL_MS);
    return Number.isFinite(raw) && raw > 0 ? raw : 10_000;
}

/** 轨迹增量推送事件名（ext.subagent_trace，两仓契约——与 seedcode
 *  SubagentTraceDrawer 订阅面同值，改名须两仓同步）。 */
export const SUBAGENT_TRACE_EVENT = `${EXTENSION_EVENT_PREFIX}subagent_trace`;

/** 推送载荷条目：与只读轨迹路由直读 SQLite 投影的记录同形。 */
export type SubagentTraceEntryRecord = AgentTraceEntryRecord;

/** 推送载荷：offset/total 语义与只读轨迹路由严格同源（客户端单一游标同时消费
 *  HTTP 初始载入与推送增量两路）。baseOffset = 本批 entries 的起始游标，客户端
 *  按三态处理：无新（traceOffset ≥ total）/ 重叠续接（baseOffset ≤ traceOffset
 *  < total，切 slice）/ 缺口（traceOffset < baseOffset，回退一次性 GET 拉平）。 */
export type SubagentTracePushPayload = AgentTracePushPayload;

export interface LiveSubagentTraceStatus {
    status: string;
    done: boolean;
    turns: number;
    updatedAt: number;
}

const LIVE_TRACE_STATUS_TTL_MS = 30 * 60 * 1000;
const MAX_LIVE_TRACE_STATUS_ENTRIES = 256;
const liveSubagentTraceStatus = new Map<string, LiveSubagentTraceStatus>();

function liveTraceKey(sessionId: string, subId: string): string {
    return `${sessionId}:${subId}`;
}

function pruneLiveSubagentTraceStatus(now = Date.now()): void {
    for (const [k, v] of liveSubagentTraceStatus) {
        if (now - v.updatedAt > LIVE_TRACE_STATUS_TTL_MS) {
            liveSubagentTraceStatus.delete(k);
        }
    }
    while (liveSubagentTraceStatus.size > MAX_LIVE_TRACE_STATUS_ENTRIES) {
        const oldest = liveSubagentTraceStatus.keys().next().value;
        if (!oldest) break;
        liveSubagentTraceStatus.delete(oldest);
    }
}

export function setLiveSubagentTraceStatus(
    sessionId: string,
    subId: string,
    info: Omit<LiveSubagentTraceStatus, "updatedAt">,
): void {
    if (!sessionId || !subId) return;
    const now = Date.now();
    const key = liveTraceKey(sessionId, subId);
    liveSubagentTraceStatus.delete(key);
    liveSubagentTraceStatus.set(key, { ...info, updatedAt: now });
    pruneLiveSubagentTraceStatus(now);
}

export function getLiveSubagentTraceStatus(sessionId: string, subId: string): LiveSubagentTraceStatus | undefined {
    if (!sessionId || !subId) return undefined;
    pruneLiveSubagentTraceStatus();
    return liveSubagentTraceStatus.get(liveTraceKey(sessionId, subId));
}

/** 轨迹同源提取：非空 model 记录摊平为消息条目（只读轨迹路由与 buildTraceDelta 共用，
 *  保证 HTTP 响应与实时 SSE 推送载荷逐字段一致）。 */
export function extractTraceEntries(records: readonly EntryRecord[]): SubagentTraceEntryRecord[] {
    return records
        .filter((record) => (record.model ?? []).length > 0)
        .flatMap((record) => record.model as readonly Message[])
        .map((message) => ({
            kind: "entry" as const,
            type: "message" as const,
            message: normalizeAbortedAssistantMessage(message),
        }));
}

/** 纯函数：已发计数之上的增量载荷（无新条目返回 null——不空转扇出）。 */
export function buildTraceDelta(records: readonly EntryRecord[], emittedCount: number): Omit<SubagentTracePushPayload, "subId"> | null {
    const entries = extractTraceEntries(records);
    const total = entries.length;
    if (total <= emittedCount) return null;
    return { total, baseOffset: emittedCount, entries: entries.slice(emittedCount) };
}

const SNAPSHOT_CONCURRENCY = 16;

/** 有界并发批量映射：保持输入顺序，同时避免 N+1 串行等待或无界 Promise.all 压垮存储。 */
export async function mapWithConcurrency<T, R>(
    items: readonly T[],
    concurrency: number,
    fn: (item: T) => Promise<R>,
): Promise<R[]> {
    if (items.length === 0) return [];
    const results = new Array<R>(items.length);
    const safeConcurrency = Number.isFinite(concurrency) ? Math.max(1, Math.floor(concurrency)) : 1;
    const workerCount = Math.min(safeConcurrency, items.length);
    let nextIdx = 0;
    let aborted = false;
    await Promise.all(
        Array.from({ length: workerCount }, async () => {
            while (!aborted && nextIdx < items.length) {
                const idx = nextIdx++;
                try {
                    results[idx] = await fn(items[idx]!);
                } catch (err) {
                    aborted = true;
                    throw err;
                }
            }
        }),
    );
    return results;
}

/** 将 LiveDoc.runFailure 映射为统一的子代理终态（deriveSubagentTraceStatus / deriveLightweightListStatus / listResumableSubagents 共用）。 */
export function statusFromRunFailure(
    runFailure: Pick<RunFailure, "reason"> | undefined,
): "aborted" | "interrupted" | "error" | undefined {
    switch (runFailure?.reason) {
        case "aborted":
            return "aborted";
        case "interrupted":
            return "interrupted";
        case "model_error":
        case "no_model":
        case "faulted":
        case "orphaned":
        case "restart_limit":
        case "turn_limit":
            return "error";
        default:
            return undefined;
    }
}

/** 从条目摘要 + LiveDoc 状态派生统一子代理状态与详情（deriveSubagentTraceStatus / listResumableSubagents 共用）。 */
function deriveStatusFromSummary(
    summary: ReturnType<typeof summarizeChildEntries>,
    isRunning: boolean,
    runFailure?: Pick<RunFailure, "reason">,
): { status: ResumableSubagentStatus; detail: string; emptyOutput?: boolean } {
    if (isRunning) {
        return { status: "running", detail: "运行中（暂不可恢复）" };
    }
    const failureStatus = statusFromRunFailure(runFailure);
    if (failureStatus === "aborted") {
        return { status: "aborted", detail: "已中止" };
    }
    if (failureStatus === "interrupted") {
        return { status: "interrupted", detail: "未产出回复即中断" };
    }
    if (failureStatus === "error") {
        const errDetail = summary.lastAssistant?.stopReason === "error"
            ? (summary.lastAssistant.errorMessage ?? "未知错误")
            : (runFailure?.reason ?? "未知错误");
        return { status: "error", detail: errDetail };
    }
    if (summary.hasPendingUserInput) {
        return { status: "interrupted", detail: "未产出回复即中断" };
    }
    const last = summary.lastAssistant;
    const stop = last?.stopReason;
    if (stop === "error") {
        return { status: "error", detail: last?.errorMessage ?? "未知错误" };
    }
    if (stop === "aborted") {
        return { status: "aborted", detail: "已中止" };
    }
    if (last === undefined || (stop === "toolUse" && hasToolCallBlock(last))) {
        return { status: "interrupted", detail: stop === "toolUse" ? "工具调用后中断" : "未产出回复即中断" };
    }
    if (!summary.hasOutput) {
        return { status: "completed", detail: "已完成（无输出）", emptyOutput: true };
    }
    return {
        status: "completed",
        detail: stop === "length" ? "已完成（输出达到长度上限）" : "已完成",
    };
}

/** A reusable background child remains active while native work or queued input exists. */
export function isBackgroundTraceBusy(live: Pick<LiveState, "run"> | undefined, inbox: InboxState | undefined): boolean {
    return live?.run !== undefined || inbox?.items.some(item => item.mode !== "write") === true;
}

/** A busy trace must never publish a terminal label, even from an older reporter. */
export function activeBackgroundTraceStatus(status?: string) {
    return status === "initializing" || status === "thinking" || status === "tool_running"
        || status === "running" || status === "working" || status === "pending" ? status : "running";
}


/** 从 durable 条目与 LiveDoc 运行态派生子代理轨迹元信息（离线/重启兜底，替代原 runs.jsonl）。 */
export function deriveSubagentTraceStatus(
    records: readonly EntryRecord[],
    isRunning: boolean,
    runFailure?: Pick<RunFailure, "reason">,
): { status: string; done: boolean; turns: number } {
    const summary = summarizeChildEntries(records);
    const { status } = deriveStatusFromSummary(summary, isRunning, runFailure);
    return { status, done: status !== "running", turns: summary.turns };
}

/** 读父 agent 配置（读不到/损坏返回 undefined，不抛——对位旧 agentManager.get 的可选链语义）。 */
function loadParentConfig(parentAgentId: string): AgentConfig | undefined {
    try {
        return getSubagentContext().agents.load(parentAgentId) as AgentConfig;
    } catch {
        return undefined;
    }
}

/**
 * 构建一个临时的 AgentConfig 供子代理使用（继承链逐字恢复迁移前实现）：
 * 父 agent 默认配置 → 父 session 当前偏好 → subagent 显式覆盖。
 * durable 前台模式下消费面收敛为 defaultProvider/defaultModel/defaultThinkingLevel
 * （经 configure 写入子会话 agent 文档）与展示/取证字段；workspace/cwd 由子会话
 * 复制父会话 agent 文档天然继承。
 */
/** 父会话模型透传形状（结构对位 SessionSummary 的 provider/model/thinkingLevel）。 */
export type ParentSessionModel = { provider?: string; model?: string; thinkingLevel?: string };

/** 单次读父配置 + 单次 normalizeThinkingLevel 同时产出子代理 AgentConfig 与显式 resolvedLevel
 *  （消除单次 spawn 重复读父配置 3 次及重复打 thinkingLevel 告警）。 */
export function resolveSubagentRuntimeConfig(
    parentAgentId: string,
    subagent: SubagentConfig,
    parentSession?: ParentSessionModel,
    override?: ModelSelectionResult,
): { config: AgentConfig; resolvedLevel: string | undefined } {
    const parentConfig = loadParentConfig(parentAgentId);
    const wd = parentConfig?.workspaceDir;
    const workspaceDir = typeof wd === "string" && isAbsolute(wd) ? wd : getSubagentContext().paths.agentWorkspaceDir(parentAgentId);

    const now = formatTimestamp();

    // 构建一个临时的、轻量的配置
    const config: AgentConfig = {
        ...DEFAULT_AGENT_CONFIG,
        id: `${parentAgentId}${SUBAGENT_PREFIX}${subagent.id}`,
        name: subagent.name,
        description: subagent.description,
        createdAt: now,
        updatedAt: now,
        defaultProvider: parentConfig?.defaultProvider,
        defaultModel: parentConfig?.defaultModel,
        // defaultThinkingLevel 留给 spread 兜底（DEFAULT_AGENT_CONFIG）；下面按
        // parentAgent → parentSession → subagent 顺序按需覆盖，避免 explicit undefined 覆盖默认。
        // 使用父 agent 的 workspace 作为工作目录（仅认绝对绑定路径，相对形态回退默认 workspace）
        workspaceDir,
    };

    // 继承父 agent 的默认思考程度（如存在）
    if (parentConfig?.defaultThinkingLevel) {
        config.defaultThinkingLevel = parentConfig.defaultThinkingLevel;
    }

    // 继承父 session 当前 provider/model/thinkingLevel（如果存在）
    if (parentSession?.provider) {
        config.defaultProvider = parentSession.provider;
    }
    if (parentSession?.model) {
        config.defaultModel = parentSession.model;
    }
    // parentSession.thinkingLevel 来源为用户 /thinking 命令等，不保证是合法枚举。
    // 宽松校验过滤：非法值 warn 后降级 undefined，让上一步的 parentAgent 默认值起作用。
    const sessionLevel = normalizeThinkingLevel(parentSession?.thinkingLevel, subagent.id);
    if (sessionLevel) {
        config.defaultThinkingLevel = sessionLevel as AgentConfig["defaultThinkingLevel"];
    }

    // 覆盖 provider（如果 subagent 指定了）
    if (subagent.provider) {
        config.defaultProvider = subagent.provider;
    }

    // 覆盖模型（如果 subagent 指定了）
    if (subagent.model) {
        config.defaultModel = subagent.model;
    }
    if (override?.ok) {
        config.defaultProvider = override.provider;
        config.defaultModel = override.model;
    }

    // 覆盖思考程度（如果 subagent 指定了）
    const subagentLevel = normalizeThinkingLevel(subagent.thinkingLevel, subagent.id);
    if (subagentLevel) {
        config.defaultThinkingLevel = subagentLevel as AgentConfig["defaultThinkingLevel"];
    }

    // 工具继承：disabledTools 差异在新世界由子会话 agent 的 tools remove 承担
    // （executor 主流程：去 subagent 防递归 + custom 模式减 disabledTools），
    // 配置字段原样携带（展示/取证；options.bash.shellPath 已上收全局配置，
    // 子代理随进程级 GlobalConfig 自然继承）。
    config.disabledTools = subagent.tools && subagent.tools.type === "custom"
        ? subagent.tools.disabledTools || []
        : parentConfig?.disabledTools || [];

    const resolvedLevel = subagentLevel ?? sessionLevel ?? parentConfig?.defaultThinkingLevel;
    return { config, resolvedLevel };
}

export function buildSubagentConfig(parentAgentId: string, subagent: SubagentConfig, parentSession?: ParentSessionModel): AgentConfig {
    return resolveSubagentRuntimeConfig(parentAgentId, subagent, parentSession).config;
}

// ─── 子会话 run 共享核心（创建/恢复两路径共用）───────────────────

/** driveChildToSettle 的执行环境窄接口：前台工具执行面（ToolExecutionApi）
 *  与后台 Reporter 任务运行时（TaskRuntime 经 taskRuntimeAsChildRunApi 适配）
 *  都满足——看门狗/轨迹侧车/消息收集两路共用同一核心。 */
export interface ChildRunApi {
    /** 任务 id（requestId 幂等键派生源）。 */
    readonly taskId: TaskId;
    /** 所属会话 id（后台路径 = Reporter 任务自身的主会话）。 */
    readonly conversationId: ConversationId;
    /** 事务提交（工具面与任务面同构：任意返回值）。 */
    commit<T>(change: (tx: Tx) => T | Promise<T>, context: Context): Promise<T>;
    /** invocation 绑定的会话句柄。 */
    conversation(id: ConversationId, context: Context): Promise<ConversationHandle | undefined>;
    /** 工具执行面才有（UI 进度详情）；任务面缺省时跳过。 */
    details?(value: never, context: Context): Promise<void>;
    /** 工具执行面才有（滚动状态行）；任务面缺省时跳过。 */
    output?(chunk: string | Uint8Array): void;
}

type BlockingCompactionProgress = Pick<CompactionStatus, "taskId" | "attempt"> & { retryAt?: number };

/** Probe one entry and, for watchdog ticks, the native task that blocks generation without appending entries. */
async function probeChildProgress(
    api: ChildRunApi, ctx: Context, childId: ConversationId, watchCompaction: boolean,
): Promise<{ latestEntryId: string | null; compaction?: BlockingCompactionProgress } | undefined> {
    try {
        return await api.commit(async (tx) => {
            const page = await tx.scanEntries({ conversationId: childId }, 1);
            const latest = page.items[0];
            const blocking = watchCompaction
                ? (await tx.doc(LiveDoc, childId)).compactions?.find(task => task.blocking)
                : undefined;
            return {
                latestEntryId: latest !== undefined ? String(latest.id) : null,
                compaction: blocking && { taskId: blocking.taskId, attempt: blocking.attempt, retryAt: blocking.retry?.at },
            };
        }, ctx);
    } catch {
        return undefined;
    }
}

/** 全量收集子会话条目，按时间正序返回（scanEntries 为 newest-first；
 *  消息收集的 errorMessage 覆盖语义依赖轮次时序，轨迹侧车同样需正序）。 */
async function collectChildEntries(api: ChildRunApi, ctx: Context, childId: ConversationId): Promise<EntryRecord[]> {
    const records = await api.commit(async (tx) => {
        const out: EntryRecord[] = [];
        let cursor: Parameters<typeof tx.scanEntries>[2] = undefined;
        for (;;) {
            const page = await tx.scanEntries({ conversationId: childId }, 100, cursor);
            out.push(...page.items);
            cursor = page.next;
            if (cursor === undefined) break;
        }
        return out;
    }, ctx);
    return [...records].reverse();
}

/** 按旧锚点早停增量收集子会话新增条目（时间正序）：
 *  利用 scanEntries newest-first 特性，扫到上一轮已知最新条目 ID 即停止翻页，
 *  仅反转增量段返回，将看门狗轮询读取量从 O(N²) 降至 O(Δ)；
 *  若遍历完仍未命中旧锚点（如压缩/回滚），返回 matched: false 供调用方回退全量自愈。 */
export async function collectChildEntriesSince(
    api: ChildRunApi,
    ctx: Context,
    childId: ConversationId,
    stopAtEntryId: string,
): Promise<{ matched: boolean; added: EntryRecord[] }> {
    const result = await api.commit(async (tx) => {
        const addedDesc: EntryRecord[] = [];
        let cursor: Parameters<typeof tx.scanEntries>[2] = undefined;
        for (;;) {
            const page = await tx.scanEntries({ conversationId: childId }, 100, cursor);
            for (const item of page.items) {
                if (String(item.id) === stopAtEntryId) {
                    return { matched: true, addedDesc };
                }
                addedDesc.push(item);
            }
            cursor = page.next;
            if (cursor === undefined) {
                return { matched: false, addedDesc };
            }
        }
    }, ctx);
    return { matched: result.matched, added: result.addedDesc.reverse() };
}

/** 深拷贝脱离 chord 文档草稿/overlay 代理（代理在其所属提交 settle 后不可读，
 *  详见 runResumedAgent 内注释；undefined 原样透传）。 */
function structuredCloneJSON<T>(value: T): T {
    return value === undefined ? value : (JSON.parse(JSON.stringify(value)) as T);
}

/** 流式扫描当前分支（api.conversationId）的 fork-aware 历史条目，提取本分支可见的前台子代理 sessionId。
 *  `tx.scanEntries({ conversationId })` 沿分叉链回溯祖先条目，天然包含从父分支继承到分叉点的历史 +
 *  本分支新增条目，且不含其他兄弟分支条目；逐页提取后即弃，不缓存整条主对话大条目。
 *  显式跳过 `details.mode === "background"`，避免祖先/兄弟后台工人在分叉后泄漏进前台清单；
 *  同时兼容早期中止（`emitUpdate` 尚未落 `results`）时仅带 `details.conversationId` 的条目。 */
async function collectBranchSubagentIds(
    api: ToolExecutionApi,
    ctx: Context,
): Promise<Set<string>> {
    const visible = new Set<string>();
    await api.commit(async (tx) => {
        let cursor: Parameters<typeof tx.scanEntries>[2] = undefined;
        for (;;) {
            const page = await tx.scanEntries({ conversationId: api.conversationId }, 100, cursor);
            for (const record of page.items) {
                for (const message of record.model ?? []) {
                    const msg = message as Record<string, unknown>;
                    if (msg.role !== "toolResult" || msg.toolName !== "subagent") continue;
                    const details = msg.details as {
                        mode?: unknown;
                        conversationId?: unknown;
                        results?: Array<{ subagentSessionId?: unknown; resumedFrom?: unknown }>;
                    } | undefined;
                    if (!details || details.mode === "background") continue;
                    if (typeof details.conversationId === "string" && details.conversationId !== "") {
                        visible.add(details.conversationId);
                    }
                    if (Array.isArray(details.results)) {
                        for (const item of details.results) {
                            if (typeof item?.subagentSessionId === "string" && item.subagentSessionId !== "") {
                                visible.add(item.subagentSessionId);
                            }
                            if (typeof item?.resumedFrom === "string" && item.resumedFrom !== "") {
                                visible.add(item.resumedFrom);
                            }
                        }
                    }
                }
            }
            cursor = page.next;
            if (cursor === undefined) break;
        }
    }, ctx);
    return visible;
}

/** 提取一条 user 消息里的纯文本（去 "Task: " 前缀）。 */
function extractUserMessageText(msg: Message): string {
    const content = typeof msg.content === "string"
        ? [{ type: "text", text: msg.content }]
        : (Array.isArray(msg.content) ? msg.content : []);
    return content
        .filter((block) => block.type === "text")
        .map((block) => (block as { text: string }).text)
        .join("")
        .replace(/^Task:\s*/, "")
        .trim();
}

/** 判断一条 assistant 消息是否包含真实的 toolCall 块（与 pi-durable generation.js 口径一致：
 *  stopReason === "toolUse" 但 0 个 toolCall 块在引擎层视为正常 answer 而非工具轮中断）。 */
function hasToolCallBlock(msg: AssistantMessage | undefined): boolean {
    return msg !== undefined
        && Array.isArray(msg.content)
        && msg.content.some((block) => block.type === "toolCall");
}

/** 子会话条目（正序）的轻量投影：首条 user 任务文本、末条 user 文本、是否有悬空未回复的 user 输入、
 *  assistant 轮数、末条 assistant 及末条 assistant 是否有非空文本产出。 */
export function summarizeChildEntries(records: readonly EntryRecord[]): {
    taskText: string;
    lastUserText: string;
    hasPendingUserInput: boolean;
    turns: number;
    lastAssistant: AssistantMessage | undefined;
    lastActivityAt: number | undefined;
    hasOutput: boolean;
} {
    let taskText = "";
    let lastUserText = "";
    let hasPendingUserInput = false;
    let turns = 0;
    let lastAssistant: AssistantMessage | undefined;
    let lastActivityAt: number | undefined;
    for (const record of records) {
        // Pi sends the summary as a user message; it isn't a new submission owed an answer.
        if (record.kind === CompactionEntry.kind) continue;
        for (const message of record.model ?? []) {
            const msg = message as Message;
            if (typeof msg.timestamp === "number") lastActivityAt = msg.timestamp;
            if (msg.role === "user") {
                hasPendingUserInput = true;
                const text = extractUserMessageText(msg);
                if (taskText === "") taskText = text;
                if (text !== "") lastUserText = text;
            } else if (msg.role === "assistant") {
                hasPendingUserInput = false;
                turns++;
                lastAssistant = msg as AssistantMessage;
            }
        }
    }
    // 仅看末条 assistant 自身是否有非空 text 块：避免多轮/续跑 fork 末条仅含 thinking 或空数组时
    // 误退回到旧轮文本（漏报无输出），也避免多 text 块首块为空时误判无输出。
    const hasOutput = lastAssistant !== undefined
        && Array.isArray(lastAssistant.content)
        && lastAssistant.content.some(
            (block) => block.type === "text" && typeof block.text === "string" && block.text.trim() !== "",
        );
    return { taskText, lastUserText, hasPendingUserInput, turns, lastAssistant, lastActivityAt, hasOutput };
}

/** 判定非运行中子会话是否处于中断态（供 listResumableSubagents / buildResumePrompt / runResumedAgent 共用）。 */
function isSummaryInterrupted(summary: ReturnType<typeof summarizeChildEntries>): boolean {
    if (summary.hasPendingUserInput) return true;
    const last = summary.lastAssistant;
    if (last === undefined) return true;
    const stop = last.stopReason;
    if (stop === "error" || stop === "aborted") return true;
    if (stop === "toolUse" && hasToolCallBlock(last)) return true;
    return false;
}

/** 判定子会话是否为后台工人：注册表在册（含测试合成夹具）或 slot 以 "bg:" 开头（跨分叉仍可靠）。 */
function isBackgroundWorkerProfile(
    profile: SubagentProfileState,
    idStr: string,
    bgRegistered: ReadonlySet<string>,
): boolean {
    return bgRegistered.has(idStr) || profile.slot.startsWith("bg:");
}

/** 状态行推送（原 runSingleAgent emitUpdate 上提）：onUpdate 回调（index 层组装
 *  details）；无回调时经 api.output 滚动可见。终态首次推送时刻即结束时间。 */
function pushStatusLine(
    result: SingleResult,
    onUpdate: OnUpdateCallback | undefined,
    detailsMode: "foreground" | "background",
    detailsAction: "spawn" | "send" | "resume",
    api?: ChildRunApi,
): void {
    result.lastActivityAt = Date.now();
    const s = result.status;
    if (result.endedAt === undefined && (s === "completed" || s === "error" || s === "aborted")) {
        result.endedAt = Date.now();
    }
    if (onUpdate) {
        onUpdate({
            output: [{ type: "text", text: statusLineOf(result) }],
            details: {
                agentTrace: true,
                mode: detailsMode,
                action: detailsAction,
                results: [toStreamResult(result)],
                statusText: statusLineOf(result),
            },
        });
    } else if (api?.output) {
        try { api.output(`${statusLineOf(result)}\n`); } catch { /* invocation 已结束属预期 */ }
    }
}

/** 前台运行依赖（durable 工具执行面；由工具 execute 闭包注入）。 */
export interface SubagentRunDeps {
    modelOverride?: ModelSelectionResult;
    /** 发起调用的工具任务的执行 API（commit/scan/conversation/details/output）。 */
    api: ToolExecutionApi;
    /** 工具调用上下文（abort 级联信号 + 操作上下文）。 */
    context: Context;
    /** 幂等槽位：一次工具调用内每个任务项唯一（rerun 找回子会话的匹配键）。 */
    slot: string;
    /** 轨迹增量推送出口（index.ts 装配层注入：sessionOps.emitExtensionEvent 到父会话流）。
     *  缺省（直跑单测）不推送——推送是展示面增强，绝不影响 run 主流程。 */
    emitTrace?: (payload: SubagentTracePushPayload) => void;
}

/** 恢复/清单路径的运行依赖：不消费幂等 slot（slot 仅创建路径按槽位找回使用），
 *  调用面直接传 { api, context } 即可。 */
export interface SubagentQueryDeps {
    api: ToolExecutionApi;
    context: Context;
    /** 轨迹增量推送出口（index.ts 装配层注入：sessionOps.emitExtensionEvent 到父会话流）。
     *  缺省（直跑单测）不推送——推送是展示面增强，绝不影响 run 主流程。 */
    emitTrace?: (payload: SubagentTracePushPayload) => void;
}

/** driveChildToSettle 的入参（创建/恢复两路径的差异全部收敛在此）。 */
interface ChildRunCoreParams {
    /** 执行环境（前台 = 工具 API；后台 = Reporter 任务运行时适配）。 */
    api: ChildRunApi;
    ctx: Context;
    childId: ConversationId;
    /** 子代理配置 id（展示/日志键）。 */
    agentId: string;
    configId: string;
    /** 任务文本（详情/记录用；恢复路径为源任务文本）。 */
    task: string;
    provider: string | undefined;
    model: string | undefined;
    detailsMode: "foreground" | "background";
    detailsAction: "spawn" | "send" | "resume";
    effectiveParentSessionId: string;
    stallTimeoutMs: number;
    startedAt: number;
    /** 提交给子会话的提示词（创建 = `Task: ...`；恢复 = 续跑提示词）。 */
    submissionContent: string;
    /** requestId 幂等键（缺省 `subagent:${taskId}` 保持前台语义；后台 Reporter
     *  传 `bg:${taskId}` 防撞）。 */
    requestId?: string;
    /** busy 投递策略（缺省 followUp 保持前台语义；后台 send 默认 steer）。 */
    whenBusy?: "steer" | "followUp";
    /** 可选出参盒：settle 为 done 时回写答案 entry id（字符串化），后台
     *  Reporter 用它做 reported[] 去重（ex23 对位）。 */
    settledAnswer?: { answer?: string; answerText?: string };
    signal: AbortSignal | undefined;
    onUpdate: OnUpdateCallback | undefined;
    currentResult: SingleResult;
    /** 恢复路径置 true：收集/统计按继承边界切片，fork 继承历史的 usage/turns/消息
     *  不再计入本结果（已在原失败调用的工具结果里计入过）。 */
    excludeInheritedEntries?: boolean;
    /** 轨迹增量推送出口（继承自 SubagentQueryDeps.emitTrace）。 */
    emitTrace?: (payload: SubagentTracePushPayload) => void;
}

/**
 * 子会话 run 驱动核心（创建/恢复共用）：details 报告 → 句柄 +
 * 看门狗/实时推送/心跳轮询 → 提交并等待 settle → 收集消息/usage → 终态判定。
 * 永不抛出：所有失败折叠进 currentResult 终态（abort 级联由 durable
 * ownership 结构保证；无进展看门狗与终态判定语义同迁移前实现）。
 */
export async function driveChildToSettle(p: ChildRunCoreParams): Promise<void> {
    const { api, ctx, childId, currentResult } = p;
    const emitUpdate = () => pushStatusLine(currentResult, p.onUpdate, p.detailsMode, p.detailsAction, api);

    // ── 无进展看门狗状态（见 getStallTimeoutMs 注释）──
    // settle 后仍在飞的轮询迭代标志：防其 applyLiveProgress/心跳把终态覆盖回
    // thinking/tool_running（clearInterval 只拦未来 tick，拦不住已在途的 async 迭代）
    let settledDone = false;
    let lastActivityAt = Date.now();
    let lastActivityKind = "init";
    let blockingCompaction: BlockingCompactionProgress | undefined;
    let stalledOut = false;
    let stallTimer: ReturnType<typeof setInterval> | null = null;
    // 轨迹增量推送游标：声明于 try 外，finally 中的终态推送（done:true）同样可读
    let traceEmittedCount = 0;
    // Trace spans the complete reusable background conversation; a reporter's
    // result/usage only spans its own native submission.
    let backgroundTraceTurns = p.detailsMode === "background"
        ? getLiveSubagentTraceStatus(p.effectiveParentSessionId, String(childId))?.turns ?? 0 : 0;
    const traceTurns = () => p.detailsMode === "background" ? backgroundTraceTurns : currentResult.usage.turns;
    const activeTraceStatus = () => p.detailsMode === "background"
        ? activeBackgroundTraceStatus(currentResult.status) : currentResult.status || "thinking";
    const markActivity = (kind: string) => {
        lastActivityAt = Date.now();
        lastActivityKind = kind;
    };

    let wasAborted = false;
    const onAbort = () => {
        wasAborted = true;
        currentResult.status = "aborted";
        emitUpdate();
    };
    if (p.signal) {
        if (p.signal.aborted) onAbort();
        else p.signal.addEventListener("abort", onAbort, { once: true });
    }

    try {
        // 子会话 id 随 running details 报告（UI 挂接子会话视图/轨迹的入口；官方 example 22
        // 对位；后台 Reporter 面无 details 接口，跳过——状态走 ext.subagent_state 推送线）。
        // 同步带上完整的 SubagentDetails 结构（agentTrace/results/statusText），避免在
        // emitUpdate 到达前短暂把前端卡片覆盖成无行态。
        currentResult.subagentSessionId = String(childId);
        if (api.details) {
            try {
                await api.details({
                    agentTrace: true,
                    mode: p.detailsMode,
                    action: p.detailsAction,
                    sessionId: p.effectiveParentSessionId,
                    conversationId: String(childId),
                    subagent: p.agentId,
                    task: p.task.slice(0, 200),
                    results: [toStreamResult(currentResult)],
                    statusText: statusLineOf(currentResult),
                } as never, ctx);
            } catch { /* best effort */ }
        }
        emitUpdate();

        getSubagentContext().log.info(
            `[subagent ${p.agentId}] run started (parent=${p.effectiveParentSessionId}, conv=${String(childId)}, model=${p.provider}/${p.model}, stallTimeoutMs=${p.stallTimeoutMs}, taskChars=${p.task.length})`,
            p.configId,
        );

        // 取子会话 invocation 绑定句柄并提交任务（requestId 由任务 id 派生，rerun 幂等）
        const childHandle = await api.conversation(childId, ctx);
        if (!childHandle) throw new Error(`子会话句柄获取失败: ${String(childId)}`);

        markActivity("child_ready");
        setLiveSubagentTraceStatus(p.effectiveParentSessionId, String(childId), {
            status: activeTraceStatus(),
            done: false,
            turns: traceTurns(),
        });
        // 恢复路径的增量统计界：fork 继承历史的 usage/turns 已在原失败调用的工具
        // 结果里计入（aggregateResultUsage → pi.usage.tools），再次计入会双重累计；
        // 仅在 excludeInheritedEntries 时于 submit 前一次性收集继承条目数与基线 id；
        // 常规路径直接 O(1) 探测最新 1 条 entry id 作为看门狗基线。
        // progressTracker 维护看门狗增量状态：后续有进展时只对 inc.added 做 O(Δ)
        // 增量进度推进与轨迹提取，避免每轮重扫全量条目（O(M²)）；未命中旧锚点时回退全量自愈。
        const progressTracker = createLiveProgressTracker();
        let baselineLatestEntryId: string | null | undefined;
        let inheritedEntryCount = 0;
        let accumulatedAnchorId: string | null | undefined;
        if (p.excludeInheritedEntries) {
            try {
                const inherited = await collectChildEntries(api, ctx, childId);
                inheritedEntryCount = inherited.length;
                progressTracker.ingest(inherited);
                traceEmittedCount = extractTraceEntries(inherited).length;
                baselineLatestEntryId = inherited.length > 0 ? String(inherited[inherited.length - 1]!.id) : null;
                accumulatedAnchorId = baselineLatestEntryId;
            } catch {
                inheritedEntryCount = 0;
                traceEmittedCount = 0;
                baselineLatestEntryId = undefined;
                accumulatedAnchorId = undefined;
            }
        } else {
            baselineLatestEntryId = (await probeChildProgress(api, ctx, childId, false))?.latestEntryId;
            // 空会话已知基线为空，后续首次推进即自动建立缓存锚点；非空已有会话在首次进展时全量建基线
            accumulatedAnchorId = baselineLatestEntryId === null ? null : undefined;
        }
        const pushTraceEntries = (addedEntries: SubagentTraceEntryRecord[]): void => {
            if (!p.emitTrace || addedEntries.length === 0) return;
            try {
                const baseOffset = traceEmittedCount;
                const total = baseOffset + addedEntries.length;
                traceEmittedCount = total;
                p.emitTrace({
                    subId: String(childId),
                    total,
                    baseOffset,
                    entries: addedEntries,
                    status: activeTraceStatus(),
                    done: false,
                    turns: traceTurns(),
                });
            } catch (error) {
                getSubagentContext().log.warn(`[subagents] trace push failed (child=${String(childId)}): ${error instanceof Error ? error.message : String(error)}`);
            }
        };
        const pushTraceDelta = (records: readonly EntryRecord[]): void => {
            if (!p.emitTrace) return;
            try {
                const delta = buildTraceDelta(records, traceEmittedCount);
                if (!delta) return;
                traceEmittedCount = delta.total;
                p.emitTrace({
                    subId: String(childId),
                    ...delta,
                    status: activeTraceStatus(),
                    done: false,
                    turns: traceTurns(),
                });
            } catch (error) {
                // 推送失败只告警：轨迹是辅助展示面，绝不影响 run 主流程
                getSubagentContext().log.warn(`[subagents] trace push failed (child=${String(childId)}): ${error instanceof Error ? error.message : String(error)}`);
            }
        };
        const syncLiveStatus = () => {
            if (p.detailsMode === "background") backgroundTraceTurns = currentResult.usage.turns;
            setLiveSubagentTraceStatus(p.effectiveParentSessionId, String(childId), {
                status: activeTraceStatus(),
                done: false,
                turns: traceTurns(),
            });
        };
        const applyFullProgressAndTrace = (full: readonly EntryRecord[]) => {
            accumulatedAnchorId = full.length > 0 ? String(full[full.length - 1]!.id) : null;
            if (accumulatedAnchorId !== null) baselineLatestEntryId = accumulatedAnchorId;
            if (settledDone) return;
            progressTracker.reset();
            if (currentResult.status !== "aborted") {
                progressTracker.advance(currentResult, full);
                syncLiveStatus();
            } else {
                progressTracker.ingest(full);
            }
            if (!settledDone) pushTraceDelta(full);
        };

        // 轮询定时器：看门狗（stallTimeoutMs>0 时）+ 实时 SSE 轨迹推送（emitTrace
        // 存在时）+ 前端心跳共器。durable 前台模式无逐消息流式事件：不加心跳的话
        // emitUpdate 只在状态切换时触发，前端计时/状态会冻在启动时刻。
        const needPollTimer = p.stallTimeoutMs > 0 || p.emitTrace !== undefined;
        if (needPollTimer) {
            let polling = false;
            stallTimer = setInterval(() => {
                // polling 重入守卫防慢读取时多轮 tick 并行交错；settledDone 拦截
                // settle 后的在途 tick
                if (polling || settledDone) return;
                polling = true;
                void (async () => {
                    try {
                        const progress = await probeChildProgress(api, ctx, childId, p.stallTimeoutMs > 0);
                        if (settledDone) return;
                        if (progress) {
                            const next = progress.compaction;
                            if (next?.taskId !== blockingCompaction?.taskId || next?.attempt !== blockingCompaction?.attempt
                                || next?.retryAt !== blockingCompaction?.retryAt) {
                                markActivity(next ? "compaction_progress" : "compaction_finished");
                            }
                            blockingCompaction = next;
                        }
                        const latestEntryId = progress?.latestEntryId;
                        if (latestEntryId !== undefined && latestEntryId !== null && latestEntryId !== baselineLatestEntryId) {
                            baselineLatestEntryId = latestEntryId;
                            markActivity("entries_progress");
                            // 有新条目：按旧锚点增量拉取并仅对 inc.added 做 O(Δ) 进度推进与轨迹增量提取（best effort）
                            try {
                                if (typeof accumulatedAnchorId === "string") {
                                    const inc = await collectChildEntriesSince(api, ctx, childId, accumulatedAnchorId);
                                    if (inc.matched) {
                                        if (inc.added.length > 0) {
                                            accumulatedAnchorId = String(inc.added[inc.added.length - 1]!.id);
                                            baselineLatestEntryId = accumulatedAnchorId;
                                            if (settledDone) return;
                                            if (currentResult.status !== "aborted") {
                                                progressTracker.advance(currentResult, inc.added);
                                                syncLiveStatus();
                                            } else {
                                                progressTracker.ingest(inc.added);
                                            }
                                            if (!settledDone) pushTraceEntries(extractTraceEntries(inc.added));
                                        }
                                    } else {
                                        // 压缩/回滚导致旧锚点不可见：安全回退一次全量自愈
                                        applyFullProgressAndTrace(await collectChildEntries(api, ctx, childId));
                                    }
                                } else {
                                    applyFullProgressAndTrace(await collectChildEntries(api, ctx, childId));
                                }
                            } catch { /* best effort */ }
                        }
                        // 心跳：每轮推送一次状态行（仅刷新展示面 lastActivityAt，不动
                        // 看门狗的 lastActivityAt 判定基准；settle 后的在途迭代不再推）
                        if (!settledDone && currentResult.status !== "aborted") emitUpdate();
                        if (p.stallTimeoutMs <= 0) return;
                        // settle 已完结（含在途 tick 迟到恢复）：run 终态以 settle 路径为准，
                        // 迟到 tick 不得用恢复前读取的旧 idle 时钟误判 stall
                        if (settledDone) return;
                        // Don't count scheduled compaction backoff as silence. Each attempt still has
                        // the normal stall budget, so a hung summarizer cannot disable the watchdog.
                        const idleMs = Date.now() - Math.max(lastActivityAt, blockingCompaction?.retryAt ?? 0);
                        if (idleMs <= p.stallTimeoutMs) return;
                        stalledOut = true;
                        if (stallTimer) { clearInterval(stallTimer); stallTimer = null; }
                        getSubagentContext().log.error(
                            `[subagent ${p.agentId}] stalled: no progress for ${idleMs}ms, aborting (conv=${String(childId)}, lastActivity=${lastActivityKind}, turns=${currentResult.usage.turns}, status=${currentResult.status})`,
                            p.configId,
                        );
                        try {
                            await childHandle.abort(ctx);
                        } catch (error) {
                            getSubagentContext().log.error(`[subagent ${p.agentId}] abort after stall failed: ${error instanceof Error ? error.message : String(error)}`, p.configId);
                        }
                    } finally {
                        polling = false;
                    }
                })().catch(() => { /* 看门狗探测失败不致命 */ });
            }, getStallPollMs());
            stallTimer.unref?.();
        }

        // 提交任务并等待 settle（抛错路径的定时器清理由外层 try/finally 兑底，回归测试锁此不变量）；
        // requestId/whenBusy 参数化：前台缺省（subagent:<taskId> + followUp）保持原语义，
        // 后台 Reporter 传 bg:<taskId> + steer
        const submission = await childHandle.submit(
            {
                type: "input",
                content: p.submissionContent,
                requestId: p.requestId ?? `subagent:${String(api.taskId)}`,
                ...(p.whenBusy ? { whenBusy: p.whenBusy } : {}),
            },
            ctx,
        );
        const settled = await submission.wait(ctx);
        settledDone = true;
        markActivity("settled");
        if (stallTimer) { clearInterval(stallTimer); stallTimer = null; }
        // 可选出参盒：答案 entry id 回写（后台 Reporter 的 reported[] 去重键）
        if (p.settledAnswer && settled.status === "done") {
            const answer = (settled as { answer?: EntryId }).answer;
            if (answer !== undefined) p.settledAnswer.answer = String(answer);
        }

        // 从子会话条目收集消息/usage（含 settle 前的全部轮次；截断保留最近 N 条）
        const records = await collectChildEntries(api, ctx, childId);
        // 恢复路径按继承边界切片：仅统计/返回续跑新增的消息与 usage（条目追加型，
        // 正序前 inheritedEntryCount 条即继承历史）；创建路径 inheritedEntryCount=0 全量。
        let scopedRecords = inheritedEntryCount > 0 ? records.slice(inheritedEntryCount) : records;
        if (p.detailsMode === "background") {
            backgroundTraceTurns = summarizeChildEntries(records).turns;
            // Another accepted send may have settled or started since this receipt. Never
            // attribute the child's whole transcript or a newer reply to this submission.
            const first = settled.entry;
            const last = settled.status === "done" ? settled.answer : first;
            scopedRecords = first !== undefined && last !== undefined
                ? records.filter(entry => entry.id >= first && entry.id <= last)
                : [];
            if (p.settledAnswer && settled.status === "done" && settled.answer !== undefined) {
                const answerEntry = scopedRecords.find(entry => entry.id === settled.answer);
                p.settledAnswer.answerText = (answerEntry?.model ?? [])
                    .filter((message): message is AssistantMessage => message.role === "assistant")
                    .flatMap(message => message.content.filter(block => block.type === "text").map(block => block.text))
                    .join("\n");
            }
        }
        // 运行中 applyLiveProgress 已按条目数预填过 turns（绝对值）；本循环是增量累加，
        // 先归零再计，否则轮询命中过即双重计数（终态以本循环为权威）
        currentResult.usage.turns = 0;
        for (const record of scopedRecords) {
            for (const message of record.model ?? []) {
                const msg = message as Message;
                currentResult.messages.push(msg);
                if (msg.role === "assistant") {
                    currentResult.usage.turns++;
                    if (msg.usage) addUsageToStats(currentResult.usage, msg.usage);
                    // 运行模型取末条 assistant：中途换模型后如实反映，不破模板初值兑底（无 assistant 时保留）
                    if (msg.model) currentResult.model = msg.model;
                    currentResult.actualModelRef = msg.provider && msg.model ? `${msg.provider}/${msg.model}` : undefined;
                    if (msg.stopReason) currentResult.stopReason = msg.stopReason;
                    if (msg.stopReason === "error" && msg.errorMessage) {
                        currentResult.errorMessage = msg.errorMessage;
                    } else if (msg.stopReason && msg.stopReason !== "error") {
                        currentResult.errorMessage = undefined;
                    }
                }
            }
        }
        if (currentResult.messages.length > MAX_SUBAGENT_MESSAGES) {
            currentResult.messages = currentResult.messages.slice(-MAX_SUBAGENT_MESSAGES);
        }
        currentResult.streamingText = "";

        // 末批增量推送（定时器 tick 之间的尾部条目由此补齐）
        pushTraceDelta(records);

        // 终态判定（迁移前语义优先级：用户主动 abort > 看门狗卡死 > 通用错误）。
        // 看门狗自己 abort 子会话也会得到 unanswered(aborted)——只有 signal 侧证实的
        // 用户 abort 才归 aborted；stalledOut 优先归 error（命脉：卡死必须可辨识）。
        const engineAborted = settled.status === "unanswered" && (settled as { reason?: string }).reason === "aborted";
        if (p.signal?.aborted === true || (engineAborted && !stalledOut)) {
            currentResult.exitCode = 1;
            currentResult.stopReason = "aborted";
            currentResult.status = "aborted";
            currentResult.errorMessage = currentResult.errorMessage || "Subagent was aborted";
            emitUpdate();
            return;
        }

        if (stalledOut) {
            currentResult.exitCode = 1;
            currentResult.stopReason = "error";
            currentResult.status = "error";
            currentResult.errorMessage =
                currentResult.errorMessage
                || `子代理长时间无响应（超过 ${p.stallTimeoutMs}ms 未产生任何模型或工具进展），已中止。`;
            emitUpdate();
            return;
        }

        if (settled.status !== "done") {
            currentResult.exitCode = 1;
            currentResult.stopReason = "error";
            currentResult.status = "error";
            const detail = typeof settled.detail === "string" ? settled.detail.trim() : "";
            const fallback = `子代理任务未完成（${settled.status}${settled.reason ? `: ${settled.reason}` : ""}）`;
            currentResult.errorMessage = currentResult.errorMessage || (detail ? `${fallback}：${detail}` : fallback);
            emitUpdate();
            return;
        }

        if (p.detailsMode !== "background" && currentResult.stopReason === "error") {
            currentResult.exitCode = 1;
            currentResult.status = "error";
        } else {
            currentResult.status = "completed";
        }
        emitUpdate();
    } catch (err) {
        if (currentResult.exitCode === 0) currentResult.exitCode = 1;
        if (!currentResult.errorMessage) {
            currentResult.errorMessage = err instanceof Error ? err.message : String(err);
        }
        if (stalledOut && p.signal?.aborted !== true) {
            currentResult.errorMessage = `子代理长时间无响应（超过 ${p.stallTimeoutMs}ms 未产生任何模型或工具进展），已中止。`;
            currentResult.stopReason = "error";
            currentResult.status = "error";
        } else if (currentResult.status !== "aborted") {
            currentResult.status = "error";
        }
        emitUpdate();
    } finally {
        settledDone = true;
        if (stallTimer) { clearInterval(stallTimer); stallTimer = null; }
        if (p.signal) p.signal.removeEventListener("abort", onAbort);

        let traceDone = true;
        let publishTrace = true;
        if (p.detailsMode === "background") {
            try {
                traceDone = !await api.commit(async tx => isBackgroundTraceBusy(
                    await tx.doc(LiveDoc, childId), await tx.doc(InboxDoc, childId),
                ), ctx);
            } catch {
                // A marked/closed reporter cannot prove its child is idle.
                // The durable GET path remains the authority in this case.
                publishTrace = false;
            }
        }
        if (publishTrace) {
            const terminalStatus = traceDone ? currentResult.status || "completed" : "running";
            const terminalTurns = traceTurns();
            setLiveSubagentTraceStatus(p.effectiveParentSessionId, String(childId), {
                status: terminalStatus,
                done: traceDone,
                turns: terminalTurns,
            });
            try {
                p.emitTrace?.({
                    subId: String(childId),
                    total: traceEmittedCount,
                    baseOffset: traceEmittedCount,
                    entries: [],
                    status: terminalStatus,
                    done: traceDone,
                    turns: terminalTurns,
                });
            } catch (error) {
                getSubagentContext().log.warn(`[subagents] terminal trace push failed (child=${String(childId)}): ${error instanceof Error ? error.message : String(error)}`);
            }
        }

        // 释放大对象引用，帮助 GC 尽早回收
        currentResult.streamingText = undefined;
        currentResult.currentToolArgs = undefined;
    }
}

// ─── 恢复续跑（action:"resume"）：fork 源子会话承接完整历史，新会话归属当前工具任务 ──

/** 前台子代理清单条目的真实运行状态。 */
export type ResumableSubagentStatus =
    | "running"
    | "completed"
    | "error"
    | "aborted"
    | "interrupted";

/** 当前分支子代理候选项（action:"resume" 清单面）。 */
export interface ResumableSubagentInfo {
    /** 子会话 id（字符串化；resume 的 session 参数值）。 */
    conversationId: string;
    /** 子代理配置 id（profile.subagentId）。 */
    agentId: string;
    /** 子代理展示名。 */
    name: string;
    /** 首条 user 任务文本（去 "Task: " 前缀）截断。 */
    taskExcerpt: string;
    /** 若为续跑/追问产生且最近一条 user 消息与首条任务不同，提供最近追问摘要，便于区分续跑链。 */
    lastInputExcerpt?: string;
    /** 当前真实状态：运行中 / 已完成 / 错误 / 中止 / 中途中断（未产出回复或停在 toolUse）。 */
    status: ResumableSubagentStatus;
    /** 状态说明（错误原文 / 中止说明 / 无输出提示 / 正常完成）。 */
    detail: string;
    turns: number;
    lastActivityAt: number | undefined;
    /** 本会话自身的续跑链来源（空串 = 首跑）。 */
    resumedFrom: string;
    /** 已完成但最终文本为空（假完成 / 未汇报）。 */
    emptyOutput?: boolean;
    /** 若已被后续子会话 fork 续跑，列出其后继子会话 id（保留源可见，标明血缘）。 */
    resumedBy?: string[];
}

/**
 * 列出当前主会话分支下所有运行过的前台子代理（action:"resume" 清单面）：
 * - 按当前分支精准收集（当前分支历史条目中出现过的 ∪ 在当前分支创建的），自动排除其他兄弟分支；
 * - 排除后台注册表在册的工人（后台工人走 mode:"background", action:"send"）；
 * - 不再过滤已完成 / 中途中断（无回复或停在 toolUse）/ 曾被 fork 过的源，全部如实
 *   展示状态与血缘，由主会话自主决定向哪一个发消息继续。
 */
export async function listResumableSubagents(
    deps: SubagentQueryDeps,
    parentAgentId: string,
    parentSessionId: string | undefined,
    preloadedBgRegistered?: ReadonlySet<string>,
): Promise<ResumableSubagentInfo[]> {
    const api = deps.api;
    const ctx = deps.context;
    // 与 runSingleAgent/runResumedAgent 同源的主会话锚（参数缺省 = 内存模式现场铸）
    const effectiveParentSessionId = parentSessionId && parentSessionId !== ""
        ? parentSessionId
        : (await encodeSessionIdFromConversationId(api, api.conversationId, ctx, parentAgentId)) ?? "";
    const currentBranchId = String(api.conversationId);

    // 当前分支历史里可见的子会话 id（fork-aware：自动覆盖祖先分支历史、排除兄弟分支与后台模式）
    const branchVisibleSubIds = await collectBranchSubagentIds(api, ctx);

    // ① 全量会话 id（一次只读事务）；② 逐会话 snapshot 读 profile（不建草稿——
    // tx.doc 对缺失文档会建空草稿，全量扫描下不可接受）
    const conversationIds: ConversationId[] = [];
    await api.commit(async (tx) => {
        let cursor: Parameters<typeof tx.scanConversations>[2] = undefined;
        for (;;) {
            const page = await tx.scanConversations({}, 100, cursor);
            // 所有子代理（前台/resume fork/后台工人）创建时均挂 task ownership；无 owner 的为主会话/分支，直接剪枝
            for (const record of page.items) {
                if (!record.owner) continue;
                conversationIds.push(record.id);
            }
            cursor = page.next;
            if (cursor === undefined) break;
        }
    }, ctx);

    // 后台工人不列入（注册表在册 ∪ slot 以 "bg:" 开头，跨主会话分叉后仍可靠拦截）：
    // resume 会 fork 前台副本，而后台工人续跑的正确入口是 send（有记忆）
    const bgRegistered: ReadonlySet<string> = preloadedBgRegistered ?? new Set(
        Object.values((await api.snapshot(BackgroundAgents, api.conversationId, ctx))?.agents ?? {})
            .map((entry) => entry.conversationId),
    );
    const owned = (
        await mapWithConcurrency(conversationIds, SNAPSHOT_CONCURRENCY, async (id) => {
            const profile = await api.snapshot(SubagentProfile, id, ctx);
            if (!profile || !profile.subagentId) return null;
            if (profile.parentSessionId !== effectiveParentSessionId) return null;
            const idStr = String(id);
            if (isBackgroundWorkerProfile(profile, idStr, bgRegistered)) return null;
            // 当前分支归属过滤：本分支历史可见 ∪ 本分支创建
            const inCurrentBranch = branchVisibleSubIds.has(idStr)
                || profile.parentConversationId === currentBranchId;
            return inCurrentBranch ? { id, profile } : null;
        })
    ).filter((item): item is { id: ConversationId; profile: SubagentProfileState } => item !== null);

    const out = (
        await mapWithConcurrency(owned, SNAPSHOT_CONCURRENCY, async ({ id, profile }): Promise<ResumableSubagentInfo | null> => {
            const idStr = String(id);
            const [live, records] = await Promise.all([
                api.snapshot(LiveDoc, id, ctx),
                collectChildEntries(api, ctx, id),
            ]);
            if (records.length === 0 && live?.run === undefined) return null;
            const summary = summarizeChildEntries(records);

            const { status, detail, emptyOutput } = deriveStatusFromSummary(summary, live?.run !== undefined, live?.runFailure);

            const taskExcerpt = (summary.taskText || "(未知任务)").slice(0, 120);
            const lastInputExcerpt = (profile.resumedFrom && summary.lastUserText && summary.lastUserText !== summary.taskText)
                ? summary.lastUserText.slice(0, 80)
                : undefined;

            return {
                conversationId: idStr,
                agentId: profile.subagentId,
                name: profile.name,
                taskExcerpt,
                ...(lastInputExcerpt ? { lastInputExcerpt } : {}),
                status,
                detail,
                turns: summary.turns,
                lastActivityAt: summary.lastActivityAt,
                resumedFrom: profile.resumedFrom ?? "",
                ...(emptyOutput ? { emptyOutput: true } : {}),
            };
        })
    ).filter((item): item is ResumableSubagentInfo => item !== null);
    // 基于有序 out 同步构建 resumedByMap，消除异步回调完成时序导致的 resumedBy 非确定性排序；
    // 仅对保留在当前分支清单里的条目回填 resumedBy，不产生悬空/跨分支后继引用
    const resumedByMap = new Map<string, string[]>();
    for (const item of out) {
        if (item.resumedFrom) {
            const list = resumedByMap.get(item.resumedFrom) ?? [];
            list.push(item.conversationId);
            resumedByMap.set(item.resumedFrom, list);
        }
    }
    for (const item of out) {
        const children = resumedByMap.get(item.conversationId);
        if (children && children.length > 0) item.resumedBy = children;
    }
    // 运行中置顶（避免刚启动 0 条目 lastActivityAt=undefined 时沉底被截断），其余按最近活动倒序
    out.sort((a, b) => {
        const aRun = a.status === "running" ? 1 : 0;
        const bRun = b.status === "running" ? 1 : 0;
        if (aRun !== bRun) return bRun - aRun;
        return ((b.lastActivityAt ?? 0) - (a.lastActivityAt ?? 0)) || (Number(b.conversationId) - Number(a.conversationId));
    });
    return out;
}

/** 续跑/追问提示词：按源子会话状态分流——中断态沿用续跑语义；length 截断无自定消息时紧接续写；
 *  已完成态直接透传主会话消息（无消息则催办检查汇报）。 */
function buildResumePrompt(
    summary: ReturnType<typeof summarizeChildEntries>,
    instruction: string | undefined,
): string {
    const trimmed = instruction?.trim() ?? "";
    const last = summary.lastAssistant;
    const stop = last?.stopReason;

    if (isSummaryInterrupted(summary)) {
        const reason = summary.hasPendingUserInput
            ? "上次执行尚未产出回复即中断"
            : stop === "aborted"
                ? "上次执行被中止"
                : stop === "error"
                    ? `上次执行因错误中断（${last?.errorMessage ?? "未知错误"}）`
                    : (stop === "toolUse" && hasToolCallBlock(last))
                        ? "上次执行在工具调用后中断"
                        : "上次执行尚未产出回复即中断";
        const base = `你之前的执行已中断：${reason}。请从中断处继续完成原任务，不要重复已完成的步骤；如原任务已完成则直接汇报结果。`;
        return trimmed !== "" ? `${base}\n补充指令：${trimmed}` : base;
    }

    if (trimmed !== "") {
        return trimmed;
    }
    if (stop === "length") {
        return "你上次的输出因达到长度上限被截断，请紧接上文继续输出剩余内容，不要重复已输出部分。";
    }
    return "请检查原任务是否已完整完成并给出完整汇报；如有遗漏或未完成部分，请继续完成并汇报结果。";
}

/** 并发守卫（尽力而为）：查找源会话在当前分支名下「仍在运行」的恢复 fork（排除本工具任务自身
 *  拥有的 fork，避免 replay:"safe" 崩溃重放误拦自己）。仅对中断态源启用——已完成源支持并行多路追问。 */
async function findRunningResumeFork(
    deps: SubagentQueryDeps,
    sourceConversationId: string,
    currentBranchId: string,
): Promise<ConversationId | undefined> {
    const api = deps.api;
    const ctx = deps.context;
    const ids: ConversationId[] = [];
    await api.commit(async (tx) => {
        let cursor: Parameters<typeof tx.scanConversations>[2] = undefined;
        for (;;) {
            const page = await tx.scanConversations({}, 100, cursor);
            // 所有子代理（含 resume fork）创建时均挂 task ownership；无 owner 的为主会话/分支，直接剪枝避免扫全库
            for (const record of page.items) {
                if (!record.owner) continue;
                if (record.owner.taskId === api.taskId) continue;
                ids.push(record.id);
            }
            cursor = page.next;
            if (cursor === undefined) break;
        }
    }, ctx);
    for (let i = 0; i < ids.length; i += SNAPSHOT_CONCURRENCY) {
        const batch = ids.slice(i, i + SNAPSHOT_CONCURRENCY);
        const hits = await Promise.all(
            batch.map(async (id): Promise<ConversationId | undefined> => {
                const profile = await api.snapshot(SubagentProfile, id, ctx);
                if (profile?.resumedFrom !== sourceConversationId) return undefined;
                if (profile.parentConversationId !== currentBranchId) return undefined;
                const live = await api.snapshot(LiveDoc, id, ctx);
                return live?.run !== undefined ? id : undefined;
            }),
        );
        const hit = hits.find((id) => id !== undefined);
        if (hit !== undefined) return hit;
    }
    return undefined;
}

/**
 * 恢复续跑一个中断的子代理（action:"resume" 执行面）。
 *
 * 机制：源子会话在最新可见条目处 fork（tx.forkConversation，完整复制历史），
 * fork 的 ownership 归当前工具任务（abort 级联/看门狗/结果收集与创建路径共用
 * driveChildToSettle），同事务写 fork 的 seed.subagent.profile（含 resumedFrom
 * 链）。fork 的 pi.agent 随引擎 asOf 副本继承源子会话（模型/思考档位/工具集；
 * 防递归的 tools remove 已随源在场），但 asOf 副本只复制到源会话最后一条消息
 * 时刻（forks.js 的 asOf 策略）——中断后主人 PUT 的配置改动进不了副本，故
 * 提交内再把源子会话**当前**的整份 pi.agent 覆盖进 fork，随后
 * refreshSubagentInstructions 重写 instructions（顺序不能反，整份覆盖会把
 * 新 instructions 盖掉）。fork 获得全新 provider session id（官方语义：fork
 * 不复制 provider 身份），提示缓存重开。
 */
export async function runResumedAgent(
    parentAgentId: string,
    sourceConversationId: string,
    instruction: string | undefined,
    signal: AbortSignal | undefined,
    onUpdate: OnUpdateCallback | undefined,
    parentSessionId: string | undefined,
    deps?: SubagentQueryDeps,
): Promise<SingleResult> {
    if (!deps) {
        return {
            agent: sourceConversationId,
            task: "",
            exitCode: 1,
            messages: [],
            usage: createUsageStats(),
            errorMessage: "子代理仅支持 durable 前台模式执行（官方 example 22 对位，Task 11c）。",
            status: "error",
        };
    }

    const api = deps.api;
    const ctx = deps.context;
    const now = Date.now();
    const effectiveParentSessionId = parentSessionId && parentSessionId !== ""
        ? parentSessionId
        : (await encodeSessionIdFromConversationId(api, api.conversationId, ctx, parentAgentId)) ?? "";
    // ConversationId 是正安全整数型 id（Id<"conversation"> = number & brand）：
    // 严格校验规范十进制安全整数（防 "1e21" 越界 / "05" 非规范键破坏 resumedFrom 链）
    const trimmedSourceId = sourceConversationId.trim();
    const parsedSourceId = Number(trimmedSourceId);
    if (!Number.isSafeInteger(parsedSourceId) || parsedSourceId <= 0 || String(parsedSourceId) !== trimmedSourceId) {
        return {
            agent: sourceConversationId,
            task: "",
            exitCode: 1,
            messages: [],
            usage: createUsageStats(),
            errorMessage: `要恢复的子会话 id 非法：${sourceConversationId}。可用 {"action":"resume"} 列出可恢复候选。`,
            status: "error",
            resumedFrom: sourceConversationId,
        };
    }
    const sourceCid = parsedSourceId as ConversationId;
    const canonicalSourceId = String(sourceCid);

    const currentResult: SingleResult = {
        agent: "",
        task: "",
        exitCode: 0,
        messages: [],
        usage: createUsageStats(),
        status: "initializing",
        startedAt: now,
        lastActivityAt: now,
        resumedFrom: canonicalSourceId,
    };

    // 源校验/fork 事务期间的状态行可见性（同 runSingleAgent 对位）
    pushStatusLine(currentResult, onUpdate, "foreground", "resume", api);

    try {
        // ── 源校验（只读 snapshot，不建草稿）：存在、归属本主会话、非后台工人、非 busy、有历史条目 ──
        // snapshot 返回已物化的脱离值（chord tracker.value），跨提交可读；需要深拷贝
        // 脱离生命周期的只有 tx.doc 草稿代理（见 fork 事务内 structuredCloneJSON）。
        const srcProfileSnap = await api.snapshot(SubagentProfile, sourceCid, ctx);
        if (!srcProfileSnap || !srcProfileSnap.subagentId) {
            throw new Error(`找不到要恢复的子会话 ${canonicalSourceId}（或它不是本系统的子代理会话）。可用 {"action":"resume"} 列出可恢复候选。`);
        }
        // 拒绝路径的取证/文案也带代理名（M-4）：存在性确认后立即回填
        const srcProfile: SubagentProfileState = srcProfileSnap;
        currentResult.agent = srcProfile.subagentId;
        const live = await api.snapshot(LiveDoc, sourceCid, ctx);
        if (live?.run !== undefined) {
            throw new Error("源子会话仍在运行中，不能恢复。");
        }
        // 跨主会话隔离（设计约束）：只认当前主会话名下的子代理，防止用可枚举的
        // 会话 id 把其他会话的子代理连历史 fork 进本会话读取
        if (srcProfile.parentSessionId !== effectiveParentSessionId) {
            throw new Error(`子会话 ${canonicalSourceId} 不属于当前主会话，禁止跨主会话恢复。可用 {"action":"resume"} 列出本会话可恢复候选。`);
        }
        // 后台工人拦截（注册表在册 ∪ slot 以 "bg:" 开头，跨主会话分叉后仍可靠拦截）：
        // resume 会 fork 出注册表外的副本，后续 send 仍投旧 child——成果不进工人
        // 记忆、双轨并行。工人续跑的正确入口是 send（有记忆）
        const resumeBgState = await api.snapshot(BackgroundAgents, api.conversationId, ctx);
        const resumeBgRegistered = new Set(
            Object.values(resumeBgState?.agents ?? {}).map((entry) => entry.conversationId),
        );
        if (isBackgroundWorkerProfile(srcProfile, canonicalSourceId, resumeBgRegistered)) {
            throw new Error(`子会话 ${canonicalSourceId} 是后台工人会话，resume 会 fork 出注册表外的双轨副本。请用 {"mode":"background","action":"send","name":"工人名"} 续跑（有记忆）。`);
        }
        const sourceEntries = await collectChildEntries(api, ctx, sourceCid);
        if (sourceEntries.length === 0) {
            throw new Error(`子会话 ${canonicalSourceId} 没有任何历史条目，无法恢复。`);
        }
        const summary = summarizeChildEntries(sourceEntries);
        // 并发守卫（仅针对中断态源的同分支续跑，避免重复恢复同一中断；已完成源允许并行多路追问）
        if (isSummaryInterrupted(summary)) {
            const runningFork = await findRunningResumeFork(deps, canonicalSourceId, String(api.conversationId));
            if (runningFork !== undefined) {
                throw new Error(`源子会话已有一个进行中的恢复（fork ${String(runningFork)}），请等待其完成后再试。`);
            }
        }
        const latestEntry = sourceEntries[sourceEntries.length - 1];
        currentResult.task = summary.taskText || "(未知任务)";
        currentResult.status = "thinking";

        // ── fork + 身份落位（同事务；含 rerun 幂等找回：本工具任务名下
        // resumedFrom 指向源会话的 fork 直接复用，replay:"safe" 对位）──
        // 技能快照与最新扩展目录均在事务外预取，避免在 durable commit 内混 IO
        const forkSkills = await loadSubagentSkills(srcProfile.parentAgentId, srcProfile.skills);
        const installedExtensions = resolveInstalledExtensions(api);
        const excludedExtensions = await loadNoSubsessionExtensions();
        const forked = await api.commit(async (tx) => {
            let found: ConversationId | undefined;
            let scanCursor: Parameters<typeof tx.scanConversations>[2] = undefined;
            while (found === undefined) {
                const page = await tx.scanConversations({ ownerTaskId: api.taskId }, 50, scanCursor);
                for (const record of page.items) {
                    const profile = await tx.doc(SubagentProfile, record.id);
                    if (profile.resumedFrom === canonicalSourceId) {
                        found = record.id;
                        break;
                    }
                }
                scanCursor = page.next;
                if (scanCursor === undefined) break;
            }
            if (found !== undefined) {
                // rerun 找回已建 fork：不写任何文档，配置保持 fork 创建时定格的值
                //（fork 是独立会话，源子会话其后的改动不追；与 send/复用边界不动
                // 配置同一条规则）
                const agentState = await tx.doc(AgentDoc, found);
                // 草稿代理的嵌套值（model）在提交 settle 后不可读，出事务前深拷贝脱离
                return { forkId: found, model: structuredCloneJSON(agentState?.model) };
            }
            const fork = await tx.forkConversation(sourceCid, latestEntry!.id, {
                ownership: { kind: "task", taskId: api.taskId },
            });
            const profile = await tx.doc(SubagentProfile, fork.id);
            profile.parentSessionId = srcProfile.parentSessionId;
            profile.parentConversationId = String(api.conversationId);
            profile.parentAgentId = srcProfile.parentAgentId;
            profile.subagentId = srcProfile.subagentId;
            profile.slot = `resume:${String(api.taskId)}`;
            profile.name = srcProfile.name;
            profile.systemPrompt = srcProfile.systemPrompt;
            profile.skills = srcProfile.skills;
            if (srcProfile.extensionsPolicy !== undefined) {
                profile.extensionsPolicy = srcProfile.extensionsPolicy;
            }
            profile.resumedFrom = canonicalSourceId;
            // 源子会话当前 pi.agent 整份复制进 fork：fork 自带的 asOf 副本只到源
            // 会话最后一条消息时刻，中断后主人 PUT 的改动不在其中；resume 的语义
            // 是「同一个子代理接着干」，配置应与源子会话当前完全一致。fork 副本
            // 非空文档，须先删全部键再赋入（引擎 createAgent 对空的 task-owned 新
            // 会话是直接 Object.assign，agent.js）；深拷贝脱离源草稿代理（tx.doc
            // 草稿在提交 settle 后不可读），源文档只读不改。
            const sourceAgentState = structuredCloneJSON(await tx.doc(AgentDoc, sourceCid));
            const forkAgentState = await tx.doc(AgentDoc, fork.id);
            // Object.keys() 返回 string[]，而草稿类型无 string 索引签名——
            // 收窄到 keyof 才能合法 delete（键集不变，语义等价）
            for (const key of Object.keys(forkAgentState) as Array<keyof typeof forkAgentState>) {
                delete forkAgentState[key];
            }
            Object.assign(forkAgentState, sourceAgentState);
            // instructions 与 extensions.remove 均在 resume 边界按最新目录刷新；
            // 必须在整份复制之后，否则复制会把刚写的值盖掉
            await refreshSubagentInstructions(tx, fork.id, forkSkills, { installedExtensions, excludedExtensions, ctx });
            // 草稿代理的嵌套值（model）在提交 settle 后不可读，出事务前深拷贝脱离
            return { forkId: fork.id, model: structuredCloneJSON(forkAgentState.model), created: true };
        }, ctx);

        if (forked.created && forked.model) currentResult.selectedModelRef = `${forked.model.provider}/${forked.model.modelId}`;
        await driveChildToSettle({
            api,
            ctx,
            childId: forked.forkId,
            agentId: srcProfile.subagentId,
            configId: `${parentAgentId}${SUBAGENT_PREFIX}${srcProfile.subagentId}`,
            task: currentResult.task,
            provider: forked.model?.provider,
            model: forked.model?.modelId,
            detailsMode: "foreground",
            detailsAction: "resume",
            effectiveParentSessionId,
            stallTimeoutMs: getStallTimeoutMs(),
            startedAt: now,
            submissionContent: buildResumePrompt(summary, instruction),
            signal,
            onUpdate,
            currentResult,
            emitTrace: deps?.emitTrace,
            excludeInheritedEntries: true,
        });
        return currentResult;
    } catch (err) {
        // 源校验/fork 事务阶段失败（core 未接管的唯一错误区间）
        if (currentResult.exitCode === 0) currentResult.exitCode = 1;
        if (!currentResult.errorMessage) {
            currentResult.errorMessage = err instanceof Error ? err.message : String(err);
        }
        if (signal?.aborted === true) {
            // 校验/fork 期间用户中止：优先归 aborted
            currentResult.stopReason = "aborted";
            currentResult.status = "aborted";
        } else if (currentResult.status !== "aborted") {
            currentResult.status = "error";
        }
        pushStatusLine(currentResult, onUpdate, "foreground", "resume", api);
        currentResult.streamingText = undefined;
        currentResult.currentToolArgs = undefined;
        return currentResult;
    }
}

// ─── 子会话创建共用段（前台 runSingleAgent / 后台 spawnBackgroundAgent 共用）───

/** 思考档位继承链（subagent → 父会话当前 → 父 agent 默认；不走 DEFAULT 兎底，
 *  未定档时子会话保持复制的父会话档位）。 */
export function resolveSubagentThinkingLevel(
    parentAgentId: string,
    parentSession: ParentSessionModel | undefined,
    subagent: SubagentConfig,
): string | undefined {
    const sessionLevel = normalizeThinkingLevel(parentSession?.thinkingLevel, subagent.id);
    const subagentLevel = normalizeThinkingLevel(subagent.thinkingLevel, subagent.id);
    return subagentLevel ?? sessionLevel ?? loadParentConfig(parentAgentId)?.defaultThinkingLevel;
}

/** 已安装扩展快照：以 `ctx.agents.getExtensionCatalogGlobal()` 为权威扩展全集，
 *  并与 `api.registry.installed()` 合并保留运行时引用（确保动态装卸与旧测试替身均一致）。 */
export function resolveInstalledExtensions(api?: { registry?: { installed?: () => unknown } }): Array<{ name: string }> {
    const byName = new Map<string, { name: string }>();
    if (typeof api?.registry?.installed === "function") {
        for (const ext of api.registry.installed() as Array<{ name: string }>) {
            if (ext?.name) byName.set(ext.name, ext);
        }
    }
    try {
        for (const meta of getSubagentContext().agents.getExtensionCatalogGlobal()) {
            if (meta?.id && !byName.has(meta.id)) {
                byName.set(meta.id, { name: meta.id });
            }
        }
    } catch {
        // Fallback cleanly to registry snapshot if catalog unavailable
    }
    return [...byName.values()];
}

export function computeSubagentRemovedExtensions(
    policy: SubagentExtensionsPolicy,
    installedExtensions: readonly { name: string }[],
    excludedExtensions?: ReadonlySet<string>,
): Array<{ name: string }> {
    const whitelistSource = policy.mode === "config"
        ? getSubagentDefaultExtensions()
        : policy.allowed;
    const keepExtensions = new Set([...CORE_RUNTIME_EXTENSION_NAMES, ...(whitelistSource ?? [])]);
    return installedExtensions.filter(
        (e) => !keepExtensions.has(e.name) || e.name === SELF_EXTENSION_ID || Boolean(excludedExtensions?.has(e.name)),
    );
}

// ─── 子代理身份提示词（instructions 直写，2026-11 重构）──────────────────
// 三段组合逻辑逐字迁自 index.ts 的 subagentPreamble section（该 section 已随
// 本重构删除）：创建子会话/送消息边界算好文本，经 AgentChange.instructions
// 存入会话 AgentDoc——不依赖 subagents 扩展在场，扩展卸载/剥离也带不走。

/** 技能策略过滤（迁自 index.ts，行为不变）。 */
export function filterSubagentSkills(policy: SubagentSkillsPolicy, parentSkills: Skill[]): Skill[] {
    if (policy.type === "none") return [];
    if (policy.type === "custom") {
        const disabled = new Set(policy.disabledSkills ?? []);
        return parentSkills.filter((skill) => !disabled.has(skill.name));
    }
    return parentSkills;
}

/** 父 agent 技能快照 → 按策略过滤后的子代理可见技能；快照读取失败降级空
 *  索引不抛（旧 section try/catch 容错语义的函数化）。 */
export async function loadSubagentSkills(parentAgentId: string, policy: SubagentSkillsPolicy): Promise<Skill[]> {
    try {
        return filterSubagentSkills(policy, await getSubagentContext().agents.getSkills(parentAgentId));
    } catch (error) {
        getSubagentContext().log.warn(`子代理技能快照不可得，降级空索引: ${error instanceof Error ? error.message : String(error)}`);
        return [];
    }
}

/** 配置策略 → 文档策略归一（custom.disabledSkills 可选 → 必填；缺省 inherit），
 *  与 applySubagentProfile 写 profile.skills 的归一同语义。 */
export function normalizeSubagentSkillsPolicy(cfg?: SubagentSkillsConfig): SubagentSkillsPolicy {
    return cfg?.type === "custom"
        ? { type: "custom", disabledSkills: [...(cfg.disabledSkills ?? [])] }
        : cfg?.type === "none" ? { type: "none" } : { type: "inherit" };
}

/** send/复用/resume 边界刷新子会话 instructions，并按持久化 `profile.extensionsPolicy`
 *  与最新 `ctx.agents.getExtensionCatalogGlobal()` 重算 `AgentDoc.extensions.remove`。 */
export async function refreshSubagentInstructions(
    tx: Tx,
    childId: ConversationId,
    prefetchedSkills: readonly Skill[],
    extOpts?: { installedExtensions?: readonly { name: string }[]; excludedExtensions?: ReadonlySet<string>; ctx?: Context },
): Promise<void> {
    const profile = await tx.doc(SubagentProfile, childId);
    if (!profile.subagentId) return;
    const ctx = getSubagentContext();
    const meta = extOpts?.ctx ? await ctx.sessions.readMeta(tx as never, childId, extOpts.ctx) : undefined;
    const agentDoc = await tx.doc(AgentDoc, childId);
    const ownerSessionId = typeof meta?.ownerSessionId === "string" ? meta.ownerSessionId : "";
    const extensionsPatch = profile.extensionsPolicy && extOpts?.installedExtensions
        ? {
            extensions: {
                remove: computeSubagentRemovedExtensions(
                    profile.extensionsPolicy,
                    extOpts.installedExtensions,
                    extOpts.excludedExtensions,
                ),
            },
        }
        : {};
    await configure(tx, childId, {
        instructions: buildSubagentInstructions({
            systemPrompt: profile.systemPrompt,
            skills: prefetchedSkills,
            sessionId: encodeSessionId(profile.parentAgentId, ownerSessionId || String(childId)),
            model: agentDoc.model,
        }),
        ...extensionsPatch,
    });
}

/** 事务外预取：refreshSubagentInstructions 所需技能快照。profile 的
 *  parentAgentId/skills 在会话存续期不可变（spawn 时定格），事务外 snapshot 与
 *  事务内 draft 一致；非子代理会话（或已删）返回空集——对应事务内 refresh 的
 *  跳过分支。 */
export async function prefetchSubagentSkills(api: ToolExecutionApi, childId: ConversationId, ctx: Context): Promise<Skill[]> {
    const profile = await api.snapshot(SubagentProfile, childId, ctx);
    if (!profile || !profile.subagentId) return [];
    return loadSubagentSkills(profile.parentAgentId, profile.skills);
}

/** 子代理 instructions 拼接：SYSTEM（trim 空 → 省略）+ 技能索引（过滤后
 *  空集 → 省略）+ 运行时段（恒在场，故返回值永非空）+ 可选模型段（pi v1.9.1/v1.10.0
 *  同步，model 完整时附 `## 模型` 段）。段间 `\n\n` 连接。 */
export function buildSubagentInstructions(opts: {
    systemPrompt: string;
    skills: readonly Skill[];
    sessionId: string;
    model?: { provider?: string; modelId?: string };
}): string {
    return [
        renderSystemSection(opts.systemPrompt),
        formatSkillsForPrompt([...opts.skills]).trim() || undefined,
        getSubagentContext().agents.renderRuntime(opts.sessionId),
        renderModelSection(opts.model),
    ]
        .filter((part) => part !== undefined)
        .join("\n\n");
}

const SELF_EXTENSION_ID = "subagents";

export { loadNoSubsessionExtensions };
export type { Skill };

/** 子会话 agent 差异变更：模型/思考档位（buildSubagentConfig 继承链解析）+
 *  扩展集裁剪（白名单 ∩ `no-subsession` 黑名单）。
 *  前台工具事务与后台 spawn 事务共用；instructions 由调用点在 commit 内补
 *  child id 后合入（见 buildSubagentInstructions）。 */
export function buildSubagentAgentChange(opts: {
    subagent: SubagentConfig;
    installedExtensions: readonly { name: string }[];
    config: AgentConfig;
    resolvedLevel?: string;
    excludedExtensions?: ReadonlySet<string>;
}): AgentChange {
    const { subagent, installedExtensions, config, resolvedLevel, excludedExtensions } = opts;
    // 扩展集裁剪（白名单语义 + 恒剔 no-subsession 黑名单）：子会话保留官方四件（coding-tools，
    // 子代理的 read/write/edit/bash 依赖）+ 自研工具聚合（custom-tools，同名后装
    // 覆盖官方四件的父子一致性），其余按主人白名单挂载，带有 no-subsession 标签及自身恒剔。
    // ⚠ extensions 必须用对象形式 {remove}（相对本 invocation 的 phase 快照增量
    // 移除——前提是 Host 未设 settings.extensions，本仓确实未映射，框架默认基线
    // 即 registry 快照）：数组形式是「明确全列」——会固化配置时刻的安装集名单。
    const policy: SubagentExtensionsPolicy = subagent.extensionsMode === "config"
        ? { mode: "config" }
        : { mode: "custom", allowed: [...(subagent.extensions ?? [])] };
    const removeExtensions = computeSubagentRemovedExtensions(policy, installedExtensions, excludedExtensions);
    return {
        ...(config.defaultProvider && config.defaultModel
            ? { model: { provider: config.defaultProvider, modelId: config.defaultModel } }
            : {}),
        ...(resolvedLevel ? { thinkingLevel: resolvedLevel as ModelThinkingLevel } : {}),
        ...(removeExtensions.length > 0 ? { extensions: { remove: removeExtensions } } : {}),
    };
}

/** 按名称持久化禁用工具，保留 createConversation 已继承的限制。
 * 未注册或 deferred 的工具未来出现时也受同一过滤器约束；不依赖当前模型工具表。 */
export function applySubagentToolPolicy(child: Pick<AgentState, "tools">, subagent: SubagentConfig): void {
    const denied = new Set(subagent.tools?.type === "custom" ? subagent.tools.disabledTools ?? [] : []);
    if (denied.size === 0) return;
    const inherited = child.tools;
    child.tools = Array.isArray(inherited)
        ? inherited.filter(name => !denied.has(name))
        : { remove: [...new Set([...(inherited?.remove ?? []), ...denied])] };
}

/** 子会话 profile 身份写入（前台工具事务与后台 spawn 事务共用；逐字上提）。 */
export function applySubagentProfile(
    profile: SubagentProfileState,
    identity: {
        parentSessionId: string;
        parentConversationId?: string;
        parentAgentId: string;
        slot: string;
        subagent: SubagentConfig;
    },
): void {
    const { subagent } = identity;
    profile.parentSessionId = identity.parentSessionId;
    if (identity.parentConversationId !== undefined) {
        profile.parentConversationId = identity.parentConversationId;
    }
    profile.parentAgentId = identity.parentAgentId;
    profile.subagentId = subagent.id;
    profile.slot = identity.slot;
    profile.name = subagent.name;
    profile.systemPrompt = subagent.systemPrompt || "";
    profile.skills = subagent.skills && subagent.skills.type !== "inherit"
        ? (subagent.skills.type === "none"
            ? { type: "none" }
            : { type: "custom", disabledSkills: [...(subagent.skills.disabledSkills ?? [])] })
        : { type: "inherit" };
    profile.extensionsPolicy = subagent.extensionsMode === "config"
        ? { mode: "config" }
        : { mode: "custom", allowed: [...(subagent.extensions ?? [])] };
}

/**
 * 在进程内运行单个子代理任务（durable 官方前台模式）。
 *
 * api.commit 内幂等找/建子会话（ownership=本工具任务）→ 同事务 configure 子会话
 * （模型/思考档位/tools remove 防递归）→ requestId 派生提交任务 → 等待 settle →
 * 从子会话条目收集消息/usage → 返回 SingleResult。abort 级联：父工具任务中止由
 * durable ownership 结构级联到子会话（signal 兜底路径保留迁移前语义）。
 */
export async function runSingleAgent(
    parentAgentId: string,
    parentSession: ParentSessionModel | undefined,
    subagents: SubagentConfig[],
    agentId: string,
    task: string,
    step: number | undefined,
    signal: AbortSignal | undefined,
    onUpdate: OnUpdateCallback | undefined,
    parentSessionId: string | undefined,
    deps?: SubagentRunDeps,
): Promise<SingleResult> {
    // 非 durable 装配面（旧探测/管理面误调）无前台运行依赖：明确「不可用」而非崩进程
    if (!deps) {
        return {
            agent: agentId,
            task,
            exitCode: 1,
            messages: [],
            usage: createUsageStats(),
            errorMessage: "子代理仅支持 durable 前台模式执行（官方 example 22 对位，Task 11c）。",
            step,
            status: "error",
        };
    }

    const subagent = subagents.find((a) => a.id === agentId);
    if (!subagent) {
        const available = subagents.map((a) => `"${a.id}"`).join(", ") || "none";
        return {
            agent: agentId,
            task,
            exitCode: 1,
            messages: [],
            usage: createUsageStats(),
            errorMessage: `Unknown subagent: "${agentId}". Available: ${available}.`,
            step,
            status: "error",
        };
    }

    const api = deps.api;
    const ctx = deps.context;
    const now = Date.now();
    // 会话身份（归属章解析到根，须在 api.commit 事务外——事务内再 snapshot 会
    // 死锁）。参数 parentSessionId（index.ts 已经 helper 铸好）优先；缺失才现场铸。
    const effectiveParentSessionId = parentSessionId
        ?? (await encodeSessionIdFromConversationId(api, api.conversationId, ctx, parentAgentId))
        ?? "";

    const currentResult: SingleResult = {
        agent: agentId,
        task,
        exitCode: 0,
        messages: [],
        usage: createUsageStats(),
        model: subagent.model,
        step,
        status: "initializing",
        streamingText: "",
        startedAt: now,
        lastActivityAt: now,
    };

    const stallTimeoutMs = getStallTimeoutMs();

    // 创建事务期间的状态行可见性（对位旧实现：core 接管前的 initializing 首推）
    pushStatusLine(currentResult, onUpdate, "foreground", "spawn", api);

    try {
        // 1. 幂等找/建子会话 + 同事务配置（官方前台模式核心事务；单次读父配置 + 单次 normalizeThinkingLevel）
        const { config, resolvedLevel } = resolveSubagentRuntimeConfig(
            parentAgentId, subagent, parentSession, deps.modelOverride,
        );
        currentResult.status = "thinking";

        const installedExtensions = resolveInstalledExtensions(api);
        const excludedExtensions = await loadNoSubsessionExtensions();
        // 子代理可见技能快照（策略过滤 + 容错降级）：事务外取好传入，避免 commit 内混 IO。
        // 创建时定格（rerun/复用分支不重写；send/复用/resume 边界刷新见 refreshSubagentInstructions）。
        const subagentSkills = await loadSubagentSkills(parentAgentId, normalizeSubagentSkillsPolicy(subagent.skills));

        const creation = await api.commit(async (tx) => {
            // 幂等找：本工具任务名下、profile.slot 匹配的子会话（replay/rerun 复用）。
            // scan 命中的必是本扩展创建的子会话（profile 文档已在场，无新建副作用）；
            // 单次调用任务项上限 8（MAX_PARALLEL_TASKS），50 条/页绰绰有余，仍带翻页兜底。
            let found: ConversationId | undefined;
            let scanCursor: Parameters<typeof tx.scanConversations>[2] = undefined;
            while (found === undefined) {
                const page = await tx.scanConversations({ ownerTaskId: api.taskId }, 50, scanCursor);
                for (const record of page.items) {
                    const profile = await tx.doc(SubagentProfile, record.id);
                    if (profile.slot === deps.slot) {
                        found = record.id;
                        break;
                    }
                }
                scanCursor = page.next;
                if (scanCursor === undefined) break;
            }
            if (found !== undefined) return { childId: found, replay: true };
            if (deps.modelOverride?.ok === false) return { error: deps.modelOverride.message };

            // 建：ownership 归属本工具任务（abort 级联的 owner 边沿）+ 身份/配置同事务落位。
            // createConversation 内建 createAgent：task-owned 子会话复制父会话 agent
            // （模型/思考档位/cwd/extensions/tools），configure 在其上做差异覆盖。
            const child = await tx.createConversation({ ownership: { kind: "task", taskId: api.taskId } });
            const profile = await tx.doc(SubagentProfile, child.id);
            applySubagentProfile(profile, {
                parentSessionId: effectiveParentSessionId,
                parentConversationId: String(api.conversationId),
                parentAgentId,
                slot: deps.slot,
                subagent,
            });
            const change = buildSubagentAgentChange({ subagent, installedExtensions, config, resolvedLevel, excludedExtensions });
            // instructions 直写：运行时段永不空故恒提交；conversationCreated 钩子
            // （seedConversationSetup）已先于本 configure 盖 ownerSessionId，编码安全。
            const childAgent = await tx.doc(AgentDoc, child.id);
            applySubagentToolPolicy(childAgent, subagent);
            const instructions = buildSubagentInstructions({
                systemPrompt: subagent.systemPrompt,
                skills: subagentSkills,
                sessionId: encodeSessionId(parentAgentId, child.id),
                model: change.model ?? childAgent.model,
            });
            await configure(tx, child.id, { ...change, instructions });
            const selected = childAgent.model;
            return { childId: child.id, selectedModelRef: selected && `${selected.provider}/${selected.modelId}` };
        }, ctx);

        if (creation.childId === undefined) throw new Error(creation.error);
        const { childId } = creation;
        currentResult.selectedModelRef = creation.selectedModelRef;
        // 子会话 run 驱动核心：details 报告/看门狗轮询/提交等待/收集/终态判定
        await driveChildToSettle({
            api,
            ctx,
            childId,
            agentId,
            configId: config.id,
            task,
            provider: config.defaultProvider,
            model: config.defaultModel,
            detailsMode: "foreground",
            detailsAction: "spawn",
            effectiveParentSessionId,
            stallTimeoutMs,
            startedAt: now,
            submissionContent: `Task: ${task}`,
            signal,
            onUpdate,
            currentResult,
            emitTrace: deps?.emitTrace,
        });
        return currentResult;
    } catch (err) {
        // 创建阶段（core 之前）失败：core 未接管的唯一错误区间
        if (currentResult.exitCode === 0) currentResult.exitCode = 1;
        if (!currentResult.errorMessage) {
            currentResult.errorMessage = err instanceof Error ? err.message : String(err);
        }
        if (signal?.aborted === true) {
            // 创建期间用户中止：优先归 aborted（旧实现监听器先行的同义对位）
            currentResult.stopReason = "aborted";
            currentResult.status = "aborted";
        } else if (currentResult.status !== "aborted") {
            currentResult.status = "error";
        }
        pushStatusLine(currentResult, onUpdate, "foreground", "spawn", api);
        currentResult.streamingText = undefined;
        currentResult.currentToolArgs = undefined;
        return currentResult;
    }
}

/** 增量实时进度追踪器（O(Δ)）：仅消费新增条目推进 turns / currentTool / streamingText，
 *  避免看门狗每轮重扫全量历史；applyLiveProgress 复用同一逻辑保证单测与运行时 100% 等价。 */
function createLiveProgressTracker() {
    let turns = 0;
    let lastAssistant: AssistantMessage | undefined;
    let completedToolIds = new Set<string>();
    let toolResultsAfterCount = 0;

    const reset = () => {
        turns = 0;
        lastAssistant = undefined;
        completedToolIds = new Set<string>();
        toolResultsAfterCount = 0;
    };

    const ingest = (records: readonly EntryRecord[]) => {
        for (const record of records) {
            for (const message of record.model ?? []) {
                const msg = message as Message;
                if (msg.role === "assistant") {
                    turns++;
                    lastAssistant = msg as AssistantMessage;
                    completedToolIds = new Set<string>();
                    toolResultsAfterCount = 0;
                } else if (msg.role === "toolResult" && lastAssistant !== undefined) {
                    toolResultsAfterCount++;
                    if (typeof msg.toolCallId === "string" && msg.toolCallId.length > 0) {
                        completedToolIds.add(msg.toolCallId);
                    }
                }
            }
        }
    };

    const advance = (result: SingleResult, records: readonly EntryRecord[]) => {
        ingest(records);
        result.usage.turns = turns;
        if (lastAssistant === undefined) return;
        const content = Array.isArray(lastAssistant.content) ? lastAssistant.content : [];
        if (lastAssistant.stopReason === "toolUse") {
            const calls = content.filter((block) => block.type === "toolCall") as Array<{ id?: string; name?: string }>;
            const callsWithIds = calls.filter((c) => typeof c.id === "string" && c.id.length > 0);
            const pendingCalls = callsWithIds.length > 0
                ? calls.filter((c) => !c.id || !completedToolIds.has(c.id))
                : (toolResultsAfterCount >= Math.max(1, calls.length) ? [] : calls);

            if (pendingCalls.length > 0) {
                result.status = "tool_running";
                result.currentTool = pendingCalls[pendingCalls.length - 1].name ?? "unknown";
                result.streamingText = "";
            } else {
                result.status = "thinking";
                result.currentTool = undefined;
                result.streamingText = "";
            }
        } else {
            result.status = "thinking";
            result.currentTool = undefined;
            const text = content
                .filter((block) => block.type === "text")
                .map((block) => (block as { text: string }).text)
                .join("");
            // 只留尾部预览（statusLine 取 120 字符，流式推送瘦身约束，防止长残稿进每条心跳）
            result.streamingText = text.slice(-400);
        }
    };

    return { reset, ingest, advance };
}

/** 从子会话条目（时间正序）提取实时进度进 currentResult：turns 计数、
 *  当前工具名、末条 assistant 文本预览与 thinking/tool_running 状态切换。
 *  durable 前台模式无逐消息流式事件，轮询到新条目时这里是展示面的唯一增量
 *  来源（终态仍由 settle 后的全量收集覆盖，此处仅作展示估算）。 */
export function applyLiveProgress(result: SingleResult, records: readonly EntryRecord[]): void {
    createLiveProgressTracker().advance(result, records);
}

/** 状态行（迁移前 _doEmitUpdate 的状态文案面）。 */
function statusLineOf(result: SingleResult): string {
    switch (result.status) {
        case "initializing":
            return `⏳ [${result.agent}] 正在初始化...`;
        case "thinking": {
            const preview = (result.streamingText || "").slice(-120);
            const turnInfo = result.usage.turns > 0 ? ` (Turn ${result.usage.turns + 1})` : "";
            return `🧠 [${result.agent}]${turnInfo} 正在思考...\n${preview ? `> ${preview}` : ""}`;
        }
        case "tool_running":
            return `🔧 [${result.agent}] 正在执行工具: ${result.currentTool || "unknown"}`;
        case "completed":
            return `✅ [${result.agent}] 已完成`;
        case "error":
            return `❌ [${result.agent}] 出错: ${result.errorMessage || "unknown"}`;
        case "aborted":
            return `⛔ [${result.agent}] 已中止`;
        default:
            return `⏳ [${result.agent}] 运行中...`;
    }
}
