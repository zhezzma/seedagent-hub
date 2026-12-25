/**
 * index.ts — acp-agents 扩展：在 seedagent 内把 ACP（Agent Client Protocol）agent 当工具调用。
 *
 * 角色：seedagent 是 ACP **client**（编辑器位），被拉起的 Antigravity / Claude Code / Codex 等
 * ACP agent 是协议对端（JSON-RPC over stdio 的子进程）——与 src/mcp 同构，只是协议换成 ACP。
 *
 * 工具面：
 * - `acp_<alias>`（每个启用的 agent 一个）：一轮委托。支持续接会话、附带图片、附加目录、选模型 / 模式；
 *   agent 的工具进度与终端输出经 api.output 流式可见；最终只把 agent 的回答带回本会话；
 * - `acp_<group>`（配置了别名组才有）：同一个 prompt 交给组里的多个 agent——failover 按顺序换人、
 *   race 并行首个成功者胜；
 * - `acp_fanout`：一个 prompt 同时发给多个 agent，各自独立新开会话，全部结果并列返回（交叉验证 / 比较用）；
 * - `acp_status`：各 agent 的安装 / 连接 / 会话 / 在途登录 / 熔断状态；
 * - `acp_login`：登录（终端型：登录进程的输出流回、用户把验证码告诉模型、再调一次交码；其余方式交给 agent）。
 *
 * 显示走子代理链：acp_* 工具的 details 用 SubagentDetails 形状、轨迹侧车与 ext.subagent_trace 推送
 * 与 subagents 扩展同契约——客户端的子代理卡片 / 轨迹抽屉零改造复用（见 trace-writer.ts）。
 *
 * 工具表的来源（config.ts）：内置预设 agy / claude / codex（presets.ts，受管安装位或 PATH / 兜底目录探测到即自动启用）
 * 加配置里的自定义 agent；同别名配置覆盖预设，disabled 关掉。工具表在模块装载时同步构建一次（依赖装载瞬间的 PATH 与兜底目录）——
 * 装了新 agent / 启停预设 / 改组需重启；启动后后台异步刷新系统 PATH 若新发现预设，会自动补登记进运行态连接池（acp_status / acp_login /
 * acp_fanout / 测试连接立即可用，独立 acp_<alias> 工具仍需重启）；超时、闲置回收、权限策略、调试日志与启动参数经 configManager.onChange 热同步。
 */
import { randomUUID } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { Type } from "typebox";
import { defineExtension, type Extension, type ToolExecutionApi, type ToolExecutionResult, type ToolRegistration } from "@earendil-works/pi-durable";
import {
    definePlugin,
    encodeSessionId,
    type AgentTraceDetails,
    type AgentTraceDetailsResult,
    type ExtensionActivation,
    type ExtensionContext,
} from "@seedagent/sdk";
import { getAcpContext, setAcpContext } from "./ctx.js";
import type { AcpPermissionOutcome, AcpRequestPermissionRequest } from "./acp-sdk-runtime.js";
import {
    EXTENSION_NAME,
    findPresetForAlias,
    loadConfig,
    resolveAgents,
    resolveGroups,
    resolveTimeouts,
    sanitizeToolId,
    type ResolvedAcpAgent,
    type ResolvedGroup,
} from "./config.js";
import { refreshSystemPath } from "./shell-env.js";
import { AcpLoginSessions } from "./auth.js";
import { createDebugLog, debugLogPath } from "./debug-log.js";
import { getAcpRuntime, setAcpRuntime } from "./registry-state.js";
import { readCachedAgentOptions, writeCachedAgentOptions } from "./options-cache.js";
import { AcpPromptError, AcpSessionPool, type AcpPromptEvent, type AcpSlotInfo, type PromptOutcome } from "./session-pool.js";
import { readAdapterStatus } from "./installers/adapter-installer.js";
import { createAcpAgentsRoutes } from "./server-routes.js";
import { createAcpAgentsSettingsRoutes } from "./settings-routes.js";
import {
    ACP_TRACE_EVENT,
    createTraceWriter,
    purgeAcpTraceDir,
    safeSubId,
    setLiveAcpTraceStatus,
    sweepOrphanAcpTraceDirs,
    type AcpTraceRuntimeMeta,
    type TraceWriter,
} from "./trace-writer.js";

/** 从 agent 给的选项里按 kind 优先级挑一个（如 allow_once > allow_always）。 */
function selectByKind(request: AcpRequestPermissionRequest, ...kinds: string[]): AcpPermissionOutcome {
    for (const kind of kinds) {
        const option = request.options.find((candidate) => candidate.kind === kind);
        if (option) return { outcome: "selected", optionId: option.optionId };
    }
    return { outcome: "cancelled" };
}

/**
 * 权限策略（每次请求重读配置）。
 * "ask" 的局限：权限请求到达时 acp_* 工具的 execute 正在等待 agent，模型回合
 * 被占用，无法再发起 ask_question（交互工具一回合一次）。故 "ask" 暂同 "reject_once"
 * ——拒绝本次操作让 agent 继续别的路径；用户要放行可改配置为 "allow" 或在
 * agent 自身的权限配置里预授权。这是已知边界，不是遗漏。
 */
async function handlePermission(request: AcpRequestPermissionRequest): Promise<AcpPermissionOutcome> {
    const policy = loadConfig().permission ?? "ask";
    if (policy === "allow") return selectByKind(request, "allow_once", "allow_always");
    return selectByKind(request, "reject_once", "reject_always");
}

/** 调用方的会话身份：归属章解析到根 + 身份编码；它是 agent 会话与轨迹侧车的命名空间。身份缺失回退 conversationId。 */
async function ownerKeyOf(api: ToolExecutionApi, context: Parameters<ToolExecutionApi["details"]>[1]): Promise<string> {
    const ctx = getAcpContext();
    const owner = await ctx.sessions.readAgentId(api, context);
    if (!owner) return String(api.conversationId);
    const scopeId = await ctx.sessions.resolveSessionScopeId(api, api.conversationId, context);
    return encodeSessionId(owner, scopeId);
}

// ─── 运行态共享类型 / 纯工具 ────────────────────────────────────────────────
type AgentDefaults = { model?: string; thoughtLevel?: string; mode?: string };
export type AgentLaunchSpec = { command: string; args: string[]; env?: Record<string, string>; cwd?: string; protocol?: ResolvedAcpAgent["protocol"] };
function sameStringArray(a: readonly string[], b: readonly string[]): boolean {
    return a.length === b.length && a.every((item, idx) => item === b[idx]);
}
/** 键序无关的环境变量比较（避免仅 JSON 键序变化触发无意义的 restartSlot 断开活跃会话）。 */
function sameEnv(a: Record<string, string> | undefined, b: Record<string, string> | undefined): boolean {
    if (a === b) return true;
    const aEntries = a ? Object.entries(a) : [];
    const bEntries = b ? Object.entries(b) : [];
    if (aEntries.length !== bEntries.length) return false;
    return aEntries.every(([key, value]) => b !== undefined && Object.prototype.hasOwnProperty.call(b, key) && b[key] === value);
}
export const sameLaunchSpec = (a: AgentLaunchSpec | undefined, b: AgentLaunchSpec): boolean =>
    !!a &&
    a.command === b.command &&
    a.cwd === b.cwd &&
    a.protocol === b.protocol &&
    sameStringArray(a.args, b.args) &&
    sameEnv(a.env, b.env);

interface AcpInstanceState {
    pool: AcpSessionPool;
    loginSessions: AcpLoginSessions;
    runtimeAgents: Map<string, ResolvedAcpAgent>;
    lateRegisteredAliases: Set<string>;
    cwdByAlias: Map<string, string | undefined>;
    defaultsByAlias: Map<string, AgentDefaults>;
    launchByAlias: Map<string, AgentLaunchSpec>;
    groups: ResolvedGroup[];
    displayNameOf: (alias: string) => string;
}

let activeState: AcpInstanceState | undefined;
function requireState(): AcpInstanceState {
    if (!activeState) throw new Error("[acp-agents] Extension runtime not activated.");
    return activeState;
}

// ─── 参数 ─────────────────────────────────────────────────────────────────
const PromptParamsSchema = Type.Object({
    prompt: Type.String({ description: "发给 agent 的任务描述（自然语言、自包含——agent 看不到本会话的上下文）。" }),
    cwd: Type.Optional(Type.String({ description: "agent 的工作目录绝对路径；省略用配置的 cwd。续接会话时以该会话创建时的目录为准。" })),
    sessionId: Type.Optional(
        Type.String({
            description: "要续接的 agent 会话 id（原样传回上次结果末尾给出的 sessionId），agent 侧上下文连续。省略则新开会话，不带任何历史。",
        }),
    ),
    images: Type.Optional(Type.Array(Type.String(), { description: "随任务附带的本地图片路径（截图 / 设计稿等）；agent 不支持图片时忽略。" })),
    addDirs: Type.Optional(Type.Array(Type.String(), { description: "附加的工作区目录（绝对路径）：允许 agent 读写 cwd 之外的这些目录。只对新开的会话生效。" })),
    model: Type.Optional(Type.String({ description: "本轮使用的模型 id 或显示名（仅当用户明确要求临时换模型时传入；省略则自动沿用用户配置的默认模型或 agent 当前模型；可用值先查 acp_status）。" })),
    thoughtLevel: Type.Optional(Type.String({ description: "本轮使用的思考深度 id 或显示名（如 low / medium / high / xhigh；仅当用户明确要求临时覆盖时传入；省略则沿用配置默认或 agent 当前档位；可用值先查 acp_status）。" })),
    mode: Type.Optional(Type.String({ description: "本轮使用的模式 id 或显示名（如 default / accept-edits / plan，具体以各 agent 实际报告为准，勿猜测；仅当用户明确要求临时切换时传入；省略则沿用配置默认或 agent 当前模式；可用值先查 acp_status）。" })),
});
type PromptParams = { prompt: string; cwd?: string; sessionId?: string; images?: string[]; addDirs?: string[]; model?: string; thoughtLevel?: string; mode?: string };

/**
 * 工具结果（与 mcp-tools.ts 的 execute 返回同形；details 显式回传终态 SubagentDetails）。
 * 适用范围：正常结算、单轮超时/卡住内部取消、race 锁定胜者后败者标记（pi-durable finalResult 优先采用 result.details）。
 * 注意宿主边界：当 pi-durable 本身对任务打下 durable abort 标记（用户中止会话/工具）时，scheduler `#gated` 会拒绝
 * execute() 的结算提交并抛弃 execute() 返回值，改由 ToolTask.abort → settleFromSlot 以最后一次已提交的 `slot.details`、
 * `isError: true` 与 `diagnostics: [{ severity: "error", code: "aborted", message: "Tool <name> was aborted" }]` 结算；
 * 此时仅轨迹侧车与 ext.subagent_trace 仍由 TraceRun.finish() 落终态。
 */
type PromptToolResult = ToolExecutionResult<never>;
const textResult = (text: string, isError = false, details?: AgentTraceDetails): PromptToolResult =>
    ({ output: [{ type: "text", text }], details: details as never, isError }) as unknown as PromptToolResult;
/** 安全的流式输出：pi-durable 在工具结算/中止后调用 api.output 会同步抛 assertLive，必须兜住防未捕获异常崩进程。 */
function safeOutput(api: ToolExecutionApi, text: string): void {
    try {
        api.output(text);
    } catch {
        /* 工具已结算或已中止 */
    }
}
const TERMINAL_RESULT_STATUSES = new Set(["completed", "error", "aborted"]);
const listOptionIds = (items: { id: string; name: string }[]) => (items.length ? items.map((item) => (item.name && item.name.toLowerCase() !== item.id.toLowerCase() ? `${item.id}（${item.name}）` : item.id)).join("、") : "");

/** 委派工具结果输出上限（覆盖 harness 默认 50KB/2000 行，与 subagents 扩展同源）。 */
const ACP_OUTPUT_LIMITS = { maxBytes: 512 * 1024, maxLines: 20_000, retain: "head" } as const;
/** acp_fanout 成员输出预算：按成员数均分，单成员上限 32K / 下限 8K 字符，防长输出挤掉其它成员。 */
const FANOUT_TOTAL_BUDGET_CHARS = 200_000;
const FANOUT_MAX_MEMBER_CHARS = 32_000;
const FANOUT_MIN_MEMBER_CHARS = 8_000;
const FANOUT_TRUNCATION_MARKER = "\n…（已截断，完整内容见轨迹）";

function truncateFanoutMember(text: string, maxChars: number): string {
    if (text.length <= maxChars) return text;
    return `${text.slice(0, maxChars)}${FANOUT_TRUNCATION_MARKER}`;
}

/** prompt 结果 → 模型可见文本（非正常结束附 stopReason / note，末尾附会话句柄与可选项）。 */
function renderOutcome(label: string, outcome: PromptOutcome, requestedCwd: string, continuationTool?: string): string {
    const header = outcome.cancelled
        ? "（本轮已取消，以下为取消前已产出的内容）\n"
        : outcome.stopReason === "end_turn"
          ? ""
          : `（stopReason: ${outcome.stopReason}）\n`;
    const note = outcome.note ? `（${outcome.note}）\n` : "";
    // 续接的会话绑定在创建时的工作目录；调用方传了别的 cwd 时如实说明，免得它以为生效了
    const cwdNote = outcome.sessionId && outcome.cwd !== requestedCwd ? `\n（本会话的工作目录是 ${outcome.cwd}，未采用传入的 ${requestedCwd}）` : "";
    // 会话句柄：模型据此续接或新开；turn 是续接生效的直接证据
    const handle = outcome.sessionId
        ? continuationTool
            ? `\n\n（agent 会话 ${outcome.sessionId} · 第 ${outcome.turn} 轮。下一轮要延续上下文请改用 ${continuationTool} 并传 sessionId="${outcome.sessionId}"；本 race 组工具不支持 sessionId 续接）`
            : `\n\n（agent 会话 ${outcome.sessionId} · 第 ${outcome.turn} 轮。下一轮要延续上下文请传 sessionId="${outcome.sessionId}"；不传则新开会话）`
        : "";
    const activeParts = [
        outcome.options?.currentModel ? `模型 ${outcome.options.currentModel}` : "",
        outcome.options?.currentThoughtLevel ? `思考深度 ${outcome.options.currentThoughtLevel}` : "",
        outcome.options?.currentModeId ? `模式 ${outcome.options.currentModeId}` : "",
    ].filter(Boolean);
    const activeLine = activeParts.length ? `\n（本次生效：${activeParts.join(" · ")}）` : "";
    const options = outcome.options
        ? `${activeLine}${outcome.options.models.length ? `\n（可选模型：${listOptionIds(outcome.options.models)}；当前 ${outcome.options.currentModel ?? "未知"}）` : ""}${outcome.options.thoughtLevels.length ? `\n（可选思考深度：${listOptionIds(outcome.options.thoughtLevels)}；当前 ${outcome.options.currentThoughtLevel ?? "未知"}）` : ""}${outcome.options.modes.length ? `\n（可选模式：${listOptionIds(outcome.options.modes)}；当前 ${outcome.options.currentModeId ?? "未知"}）` : ""}`
        : "";
    return `${header}${note}${outcome.text.trim() || `（agent「${label}」未返回文本）`}${cwdNote}${handle}${options}`;
}

// ─── 轨迹（子代理同构显示） ───────────────────────────────────────────────
/** details 刷新节流：流式文本每块都推会让事件总线与客户端忙于重绘。 */
const DETAILS_INTERVAL_MS = 250;

/** 工具调用的终态集合（ACP v1/v2）：只有这些状态落 toolResult，部分更新（缺省状态 / pending / in_progress / paused）不提前落结果。 */
const TERMINAL_TOOL_STATUSES = new Set(["completed", "failed", "cancelled"]);

/** 多 agent 并行调用（acp_fanout / race 组）共享的 details 聚合器：各路写自己的槽位，避免并发互相覆盖。 */
class DetailsAggregator {
    private readonly slots = new Map<number, AgentTraceDetailsResult>();
    private readonly slotTexts = new Map<number, string>();
    private winnerSlot: number | undefined;
    private frozen = false;
    private lastSignature = "";
    private lastPublishedAt = 0;

    constructor(
        private readonly ownerKey: string,
        private readonly api: ToolExecutionApi,
        private readonly context: Parameters<ToolExecutionApi["details"]>[1],
    ) {}

    private buildMerged(latestText: string): AgentTraceDetails {
        const results = [...this.slots.entries()].sort(([a], [b]) => a - b).map(([, value]) => value);
        const statusText = this.summarizeStatus(results, latestText);
        return { agentTrace: true, mode: "foreground", action: "spawn", sessionId: this.ownerKey, results, statusText };
    }

    /** 当前聚合快照（供工具返回值在正常结算 / race 锁定胜者 / 内部超时路径显式携带终态 details；宿主 durable abort 时 pi-durable 会改用最后已提交的 slot.details）。 */
    snapshot(): AgentTraceDetails {
        let latest = "";
        if (this.winnerSlot !== undefined) {
            latest = this.slotTexts.get(this.winnerSlot) ?? "";
        } else if (this.slots.size === 1) {
            const [onlySlot] = this.slots.keys();
            latest = this.slotTexts.get(onlySlot) ?? "";
        }
        return this.buildMerged(latest);
    }

    /** 将非终态槽位同步标记为 aborted + endedAt 并冻结聚合器（skipSlot 为胜者槽位，留空则全部标记）。 */
    private markNonTerminalAborted(skipSlot?: number): AgentTraceDetails {
        this.frozen = true;
        if (skipSlot !== undefined) this.winnerSlot = skipSlot;
        const now = Date.now();
        for (const [idx, entry] of this.slots) {
            if (idx === skipSlot) continue;
            if (!TERMINAL_RESULT_STATUSES.has(entry.status ?? "")) {
                this.slots.set(idx, {
                    ...entry,
                    status: "aborted",
                    stopReason: "cancelled",
                    currentTool: undefined,
                    streamingText: undefined,
                    endedAt: entry.endedAt ?? now,
                    lastActivityAt: now,
                });
            }
        }
        const latest = skipSlot !== undefined ? (this.slotTexts.get(skipSlot) ?? "") : this.slots.size === 1 ? (this.slotTexts.get([...this.slots.keys()][0]) ?? "") : "";
        const merged = this.buildMerged(latest);
        this.lastSignature = this.signatureOf(merged);
        this.lastPublishedAt = now;
        return merged;
    }

    /** race 胜出后锁定胜者槽位：同步把未结束败者标为 aborted + endedAt 并冻结写入；onFrozen 在 await details 前触发，立刻中止败者。 */
    async lockWinner(slotIndex: number, onFrozen?: () => void): Promise<AgentTraceDetails> {
        const merged = this.markNonTerminalAborted(slotIndex);
        onFrozen?.();
        try {
            await this.api.details(merged as never, this.context);
        } catch {
            /* 工具已中止或结算，忽略活流回写失败 */
        }
        return merged;
    }

    /** 整组被外部中止时把所有未结束槽位统一标为 aborted + endedAt 并冻结聚合器。 */
    async abortAll(onFrozen?: () => void): Promise<AgentTraceDetails> {
        const merged = this.markNonTerminalAborted();
        onFrozen?.();
        try {
            await this.api.details(merged as never, this.context);
        } catch {
            /* 工具已中止或结算，忽略活流回写失败 */
        }
        return merged;
    }

    private signatureOf(merged: AgentTraceDetails): string {
        const slotSig = merged.results
            .map((r) => ("status" in r ? `${r.status ?? ""}:${"currentTool" in r ? (r.currentTool ?? "") : ""}` : ""))
            .join("|");
        return `${slotSig}||${merged.statusText ?? ""}`;
    }

    private summarizeStatus(results: AgentTraceDetailsResult[], latestText: string): string {
        if (this.winnerSlot !== undefined) {
            const winnerText = this.slotTexts.get(this.winnerSlot);
            if (winnerText) return winnerText;
        }
        if (results.length <= 1) return latestText;
        let completed = 0;
        let failed = 0;
        let aborted = 0;
        let running = 0;
        for (const item of results) {
            if (item.status === "completed") completed += 1;
            else if (item.status === "error") failed += 1;
            else if (item.status === "aborted") aborted += 1;
            else running += 1;
        }
        const total = results.length;
        if (running > 0) {
            const done = completed + failed + aborted;
            return done > 0 ? `⏳ ${running}/${total} 运行中 · ${done} 已结束` : `⏳ ${running}/${total} 运行中...`;
        }
        if (failed === total) return `❌ ${failed}/${total} 失败`;
        if (aborted === total) return `⛔ ${aborted}/${total} 已中止`;
        const parts = [`${completed}/${total} 已完成`];
        if (failed > 0) parts.push(`${failed} 失败`);
        if (aborted > 0) parts.push(`${aborted} 已中止`);
        return `✅ ${parts.join(" · ")}`;
    }

    async update(slotIndex: number, snapshot: AgentTraceDetails, force = false): Promise<void> {
        // race 锁定胜者或整组中止后冻结聚合器，不再让败者中止事件污染槽位或刷已结算的 api.details
        if (this.frozen) return;
        const entry = snapshot.results[0];
        if (entry && "exitCode" in entry) this.slots.set(slotIndex, entry);
        if (snapshot.statusText !== undefined) this.slotTexts.set(slotIndex, snapshot.statusText);
        const merged = this.buildMerged(snapshot.statusText ?? "");
        const signature = this.signatureOf(merged);
        const now = Date.now();
        if (!force && (signature === this.lastSignature || now - this.lastPublishedAt < DETAILS_INTERVAL_MS)) return;
        this.lastSignature = signature;
        this.lastPublishedAt = now;
        try {
            await this.api.details(merged as never, this.context);
        } catch {
            /* 活流 details 失败（已中止/已结算）静默忽略；正常结算由工具返回值携带，宿主 durable abort 由 ToolTask.abort 走 slot.details 收尾 */
        }
    }
}

/** 单个终端段在轨迹里保留的最大字符数（64KB 尾部）：防海量终端输出撑爆轨迹与内存。 */
const MAX_TERMINAL_BUFFER_CHARS = 64 * 1024;
/** 单个 terminalId 在单轮定时增量刷出期间的累计上限（不含收尾最后一段，防止超长命令无限追加气泡）。 */
const MAX_TERMINAL_LIVE_FLUSH_CHARS = 128 * 1024;

/** 一次委托的轨迹记录器：池子的事件 → 轨迹消息 / 状态行 / 推送。 */
class TraceRun {
    private readonly writer: TraceWriter;
    private lastDetailsAt = 0;
    private lastStatus = "";
    private sidecarTimer: NodeJS.Timeout | undefined;
    private sidecarDirty = false;
    private emittedAssistantText = false;
    private streamingBuffer = "";
    private pendingTerminal: { terminalId: string; text: string; truncated: boolean } | null = null;
    private readonly terminalLiveFlushedChars = new Map<string, number>();
    private readonly startedToolCalls = new Set<string>();
    private readonly finishedToolCalls = new Set<string>();
    private readonly inFlightTools = new Map<string, string>();

    private readonly subId: string;
    private finalized = false;
    private activeModel?: string;
    private activeThoughtLevel?: string;
    private activeMode?: string;
    private runtimeTouched = false;

    constructor(
        private readonly ownerKey: string,
        private readonly alias: string,
        private readonly displayName: string,
        task: string,
        private readonly api: ToolExecutionApi,
        private readonly context: Parameters<ToolExecutionApi["details"]>[1],
        private readonly aggregator?: { target: DetailsAggregator; slot: number },
    ) {
        this.subId = `acp-${safeSubId(alias)}-${Date.now()}-${randomUUID().slice(0, 8)}`;
        this.writer = createTraceWriter({ ownerKey, subId: this.subId, agent: displayName, task });
        setLiveAcpTraceStatus(this.subId, "initializing", false, undefined, this.ownerKey);
        this.writer.appendUser(task);
        // 启动即写侧车与初始 details：短任务 / 抽屉首开不会 404，fanout / race 卡片立即呈现全部成员
        this.writer.writeSidecar();
        void this.refresh(true);
        // 侧车定时落盘（仅脏时写盘，空闲 tick 零 I/O）：抽屉在工具还没返回时就能从只读接口读到轨迹
        this.sidecarTimer = setInterval(() => {
            this.flushPendingTerminal(false);
            if (!this.sidecarDirty) return;
            this.sidecarDirty = false;
            this.writer.writeSidecar();
        }, 2000);
        this.sidecarTimer.unref?.();
    }

    details(): AgentTraceDetails {
        return this.writer.details();
    }

    private runtimeMetaSnapshot(): AcpTraceRuntimeMeta {
        return {
            model: this.activeModel,
            thoughtLevel: this.activeThoughtLevel,
            mode: this.activeMode,
        };
    }

    private runtimeMetaEventFields(forceIncludeCleared = false): Record<string, string | null> {
        if (forceIncludeCleared && this.runtimeTouched) {
            return {
                model: this.activeModel ?? null,
                thoughtLevel: this.activeThoughtLevel ?? null,
                mode: this.activeMode ?? null,
            };
        }
        return {
            ...(this.activeModel ? { model: this.activeModel } : {}),
            ...(this.activeThoughtLevel ? { thoughtLevel: this.activeThoughtLevel } : {}),
            ...(this.activeMode ? { mode: this.activeMode } : {}),
        };
    }

    private updateRuntimeOptions(patch: AcpTraceRuntimeMeta, publish = true): void {
        const normalize = (value: unknown): string | undefined => {
            if (typeof value !== "string") return undefined;
            const trimmed = value.trim();
            return trimmed ? trimmed : undefined;
        };
        let changed = false;
        const eventDelta: Record<string, string | null> = {};
        if ("model" in patch) {
            const nextModel = normalize(patch.model);
            if (nextModel !== this.activeModel) {
                this.activeModel = nextModel;
                eventDelta.model = nextModel ?? null;
                changed = true;
            }
        }
        if ("thoughtLevel" in patch) {
            const nextThought = normalize(patch.thoughtLevel);
            if (nextThought !== this.activeThoughtLevel) {
                this.activeThoughtLevel = nextThought;
                eventDelta.thoughtLevel = nextThought ?? null;
                changed = true;
            }
        }
        if ("mode" in patch) {
            const nextMode = normalize(patch.mode);
            if (nextMode !== this.activeMode) {
                this.activeMode = nextMode;
                eventDelta.mode = nextMode ?? null;
                changed = true;
            }
        }
        if (!changed) return;
        this.runtimeTouched = true;
        const snapshot = this.runtimeMetaSnapshot();
        this.writer.setStatus(snapshot);
        if (!publish || this.finalized) return;
        const currentStatus = this.writer.details().results[0]?.status;
        if (currentStatus) {
            setLiveAcpTraceStatus(this.subId, currentStatus, false, snapshot, this.ownerKey);
        }
        try {
            getAcpContext().events.emit(this.ownerKey, ACP_TRACE_EVENT, {
                subId: this.subId,
                ...(currentStatus ? { status: currentStatus } : {}),
                ...eventDelta,
            });
        } catch (error) {
            getAcpContext().log.info(`[acp-agents] 轨迹推送失败（忽略）：${error instanceof Error ? error.message : String(error)}`);
        }
        void this.refresh(true);
    }

    private push(overrideMeta?: { status?: string; done?: boolean }) {
        const currentStatus = overrideMeta?.status ?? this.writer.details().results[0]?.status;
        const snapshot = this.runtimeMetaSnapshot();
        if (currentStatus) {
            setLiveAcpTraceStatus(this.subId, currentStatus, Boolean(overrideMeta?.done), snapshot, this.ownerKey);
        }
        const payload = this.writer.flush();
        if (!payload && !overrideMeta?.done) return;
        if (payload) this.sidecarDirty = true;
        const eventMeta = this.runtimeMetaEventFields(Boolean(overrideMeta?.done));
        try {
            const eventData = payload
                ? {
                    ...payload,
                    ...(currentStatus ? { status: currentStatus } : {}),
                    ...(overrideMeta?.done ? { done: true } : {}),
                    ...eventMeta,
                }
                : {
                    subId: this.subId,
                    ...(currentStatus ? { status: currentStatus } : {}),
                    ...(overrideMeta?.done ? { done: true } : {}),
                    ...eventMeta,
                };
            getAcpContext().events.emit(this.ownerKey, ACP_TRACE_EVENT, eventData);
        } catch (error) {
            // 推送是展示面增强：没有订阅者 / 会话已关闭都不影响委托本身
            getAcpContext().log.info(`[acp-agents] 轨迹推送失败（忽略）：${error instanceof Error ? error.message : String(error)}`);
        }
    }

    /** 将累积的终端分块合并成单条有界轨迹消息；force=false（定时刷出）受单终端累计上限约束，保留最新 64KB 尾部待收尾落盘。 */
    private flushPendingTerminal(force: boolean): void {
        const pending = this.pendingTerminal;
        if (!pending) return;
        if (!force) {
            const flushedSoFar = this.terminalLiveFlushedChars.get(pending.terminalId) ?? 0;
            if (flushedSoFar >= MAX_TERMINAL_LIVE_FLUSH_CHARS) return;
        }
        this.pendingTerminal = null;
        const prefix = pending.truncated ? "…（终端输出过长，已截断头部，仅保留末尾）\n" : "";
        if (!force) {
            this.terminalLiveFlushedChars.set(
                pending.terminalId,
                (this.terminalLiveFlushedChars.get(pending.terminalId) ?? 0) + pending.text.length,
            );
        }
        this.writer.appendAssistant([{ type: "text", text: `${prefix}${pending.text}` }]);
        this.push();
    }

    /** 状态变化才刷新 details（流式文本的预览也走这里，按节流间隔合并）；活流失败静默忽略，绝不抛入 finish()。 */
    private async refresh(force = false) {
        const snapshot = this.writer.details();
        if (this.aggregator) {
            await this.aggregator.target.update(this.aggregator.slot, snapshot, force);
            return;
        }
        const statusText = snapshot.statusText ?? "";
        const now = Date.now();
        if (!force && (statusText === this.lastStatus || now - this.lastDetailsAt < DETAILS_INTERVAL_MS)) return;
        this.lastStatus = statusText;
        this.lastDetailsAt = now;
        try {
            // SubagentDetails 是接口类型，TS 不认它满足 JsonValue（无索引签名）；运行时就是纯 JSON——沿 subagents 的同款断言
            await this.api.details(snapshot as never, this.context);
        } catch {
            /* 中止/已结算时 api.details 会抛 AbortError / assertLive，静默忽略；不让活流报错中断 TraceRun.finish() 侧车落盘 */
        }
    }

    /** 池子的事件 → 轨迹。 */
    onEvent = (event: AcpPromptEvent): void => {
        switch (event.kind) {
            case "assistant_delta":
                this.streamingBuffer = (this.streamingBuffer + event.block.text).slice(-512);
                this.writer.setStatus({
                    status: "thinking",
                    streamingText: this.streamingBuffer,
                    ...(this.inFlightTools.size === 0 ? { currentTool: undefined } : {}),
                });
                void this.refresh();
                break;
            case "assistant_message":
                this.flushPendingTerminal(true);
                this.streamingBuffer = "";
                if (event.blocks.some((block) => block.type === "text" && block.text.length > 0)) this.emittedAssistantText = true;
                this.writer.appendAssistant(event.blocks.map((block) => ({ type: block.type, text: block.text })));
                this.push();
                break;
            case "tool_call": {
                const terminal = TERMINAL_TOOL_STATUSES.has(event.status);
                if (!this.startedToolCalls.has(event.toolCallId)) {
                    this.flushPendingTerminal(true);
                    // 首次见到该 toolCallId（含直接以 completed 到达的一次性更新）：先写 toolCall 块，
                    // 这样轨迹抽屉才能把 toolResult 合并回对应工具卡（而不是留下孤立 toolResult）
                    this.startedToolCalls.add(event.toolCallId);
                    this.streamingBuffer = "";
                    const toolArgs: Record<string, unknown> =
                        event.rawInput && typeof event.rawInput === "object" && !Array.isArray(event.rawInput)
                            ? (event.rawInput as Record<string, unknown>)
                            : event.rawInput !== undefined
                              ? { input: event.rawInput }
                              : { title: event.title };
                    this.writer.appendAssistant([{ type: "toolCall", id: event.toolCallId, name: event.title, arguments: toolArgs }]);
                    if (!terminal) {
                        this.inFlightTools.set(event.toolCallId, event.title);
                        this.writer.setStatus({ status: "tool_running", currentTool: event.title });
                    }
                } else if (!terminal && event.title) {
                    this.inFlightTools.set(event.toolCallId, event.title);
                    this.writer.setStatus({ status: "tool_running", currentTool: event.title });
                }
                if (terminal && !this.finishedToolCalls.has(event.toolCallId)) {
                    this.flushPendingTerminal(true);
                    this.finishedToolCalls.add(event.toolCallId);
                    this.inFlightTools.delete(event.toolCallId);
                    // 结束态：结果条目记状态 + agent 给的结构化内容（diff / 文本，markdown 化）；failed 标 isError
                    this.writer.appendToolResult(event.toolCallId, event.title, event.content ?? `状态：${event.status}`, event.status === "failed");
                    const remainingTool = [...this.inFlightTools.values()].at(-1);
                    if (remainingTool) this.writer.setStatus({ status: "tool_running", currentTool: remainingTool });
                    else this.writer.setStatus({ status: "thinking", currentTool: undefined });
                }
                if (!event.isChunk) {
                    void this.refresh(true);
                    this.push();
                }
                break;
            }
            case "terminal": {
                if (!event.data) break;
                if (this.pendingTerminal && this.pendingTerminal.terminalId !== event.terminalId) {
                    this.flushPendingTerminal(true);
                }
                if (!this.pendingTerminal) {
                    this.pendingTerminal = { terminalId: event.terminalId, text: "", truncated: false };
                }
                const combined = this.pendingTerminal.text + event.data;
                if (combined.length > MAX_TERMINAL_BUFFER_CHARS) {
                    this.pendingTerminal.text = combined.slice(-MAX_TERMINAL_BUFFER_CHARS);
                    this.pendingTerminal.truncated = true;
                } else {
                    this.pendingTerminal.text = combined;
                }
                this.streamingBuffer = (this.streamingBuffer + event.data).slice(-512);
                this.writer.setStatus({ streamingText: this.streamingBuffer });
                void this.refresh();
                break;
            }
            case "title":
                this.writer.setStatus({ streamingText: event.title });
                void this.refresh();
                break;
            case "notice":
                this.flushPendingTerminal(true);
                this.writer.appendAssistant([{ type: "text", text: `⚠️ ${event.text}` }]);
                this.push();
                break;
            case "agent_notice": {
                this.flushPendingTerminal(true);
                const label = event.severity === "warning" ? "⚠️" : event.severity === "error" ? "⛔" : "ℹ️";
                this.writer.appendAssistant([{ type: "text", text: `${label} ${event.title}${event.description ? `：${event.description}` : ""}` }]);
                safeOutput(this.api, `${label} ${event.title}\n`);
                this.push();
                break;
            }
            case "compaction": {
                this.flushPendingTerminal(true);
                const summary = event.status === "completed" && event.summary ? `：${event.summary.slice(0, 300)}` : event.error ? `：${event.error}` : "";
                this.writer.appendAssistant([{ type: "text", text: `📦 上下文压缩 ${event.status}${summary}` }]);
                this.push();
                break;
            }
            case "plan": {
                this.flushPendingTerminal(true);
                if (event.removed) {
                    this.writer.appendAssistant([{ type: "text", text: "📋 计划已移除" }]);
                } else if (event.entries.length) {
                    const lines = event.entries
                        .map((entry) => {
                            const typed = (entry ?? {}) as { content?: unknown; status?: unknown };
                            const mark = typed.status === "completed" ? "✅" : typed.status === "in_progress" ? "▶" : typed.status === "cancelled" ? "⛔" : "·";
                            const content = typeof typed.content === "string" ? typed.content : "（条目）";
                            return `${mark} ${content}`;
                        })
                        .join("\n");
                    this.writer.appendAssistant([{ type: "text", text: `📋 计划\n${lines}` }]);
                } else {
                    this.writer.appendAssistant([{ type: "text", text: "📋 计划（空）" }]);
                }
                this.push();
                break;
            }
            case "options":
                this.updateRuntimeOptions({ model: event.model, thoughtLevel: event.thoughtLevel, mode: event.mode });
                break;
            case "mode":
                this.updateRuntimeOptions({ mode: event.modeId });
                break;
            case "usage":
                break;
            default:
                break;
        }
    };

    /** 幂等清理定时器与全局 liveTraceStatusMap，防止异常路径永久泄漏。 */
    dispose(): void {
        if (this.sidecarTimer) {
            clearInterval(this.sidecarTimer);
            this.sidecarTimer = undefined;
        }
        if (!this.finalized) {
            this.finalized = true;
            setLiveAcpTraceStatus(this.subId, "error", true, this.runtimeMetaSnapshot(), this.ownerKey);
        }
    }

    /** 收尾：刷出缓冲中的终端输出、给残留的未结束工具调用补写终态 toolResult、写终态，最后一次 details + 侧车落盘。 */
    async finish(outcome: { text: string; cancelled: boolean; stopReason?: string; error?: string; model?: string; thoughtLevel?: string; mode?: string; note?: string }): Promise<AgentTraceDetails> {
        if (this.finalized) return this.writer.details();
        this.finalized = true;
        if (this.sidecarTimer) {
            clearInterval(this.sidecarTimer);
            this.sidecarTimer = undefined;
        }
        try {
            const optPatch: AcpTraceRuntimeMeta = {};
            if ("model" in outcome) optPatch.model = outcome.model;
            if ("thoughtLevel" in outcome) optPatch.thoughtLevel = outcome.thoughtLevel;
            if ("mode" in outcome) optPatch.mode = outcome.mode;
            this.updateRuntimeOptions(optPatch, false);
            const meta = this.runtimeMetaSnapshot();
            this.flushPendingTerminal(true);
            if (this.inFlightTools.size > 0) {
                const isToolError = !outcome.cancelled && Boolean(outcome.error || outcome.stopReason === "error");
                const fallbackResult = outcome.cancelled
                    ? "已中止"
                    : outcome.error
                      ? `错误：${outcome.error}`
                      : "未完成（回合已结束）";
                for (const [toolCallId, title] of this.inFlightTools) {
                    if (this.finishedToolCalls.has(toolCallId)) continue;
                    this.finishedToolCalls.add(toolCallId);
                    this.writer.appendToolResult(toolCallId, title, fallbackResult, isToolError);
                }
                this.inFlightTools.clear();
            }
            if (outcome.error || outcome.stopReason === "error") {
                const errorMessage = outcome.error || "agent 以 error 停止";
                this.writer.setStatus({
                    status: "error",
                    errorMessage,
                    stopReason: outcome.stopReason ?? "error",
                    exitCode: 1,
                    currentTool: undefined,
                    streamingText: undefined,
                    ...meta,
                });
                this.writer.appendAssistant([{ type: "text", text: `错误：${errorMessage}` }]);
            } else if (outcome.cancelled) {
                this.writer.setStatus({
                    status: "aborted",
                    stopReason: "cancelled",
                    currentTool: undefined,
                    streamingText: undefined,
                    ...meta,
                });
                if (!this.emittedAssistantText) {
                    const fallback = outcome.text || (outcome.note ? `（${outcome.note}）` : "（本轮已取消）");
                    this.writer.appendAssistant([{ type: "text", text: fallback }]);
                }
            } else {
                this.writer.setStatus({
                    status: "completed",
                    stopReason: outcome.stopReason ?? "end_turn",
                    currentTool: undefined,
                    streamingText: undefined,
                    ...meta,
                });
                if (!this.emittedAssistantText) {
                    this.writer.appendAssistant([{ type: "text", text: outcome.text || "（无文本输出）" }]);
                }
            }
            // 先落盘再推送终态事件，确保客户端即使走 HTTP 补拉也立即可见最新轨迹并收尾
            this.sidecarDirty = false;
            this.writer.writeSidecar();
            const finalStatus = this.writer.details().results[0]?.status ?? "completed";
            this.push({ status: finalStatus, done: true });
            await this.refresh(true);
            return this.writer.details();
        } catch (err) {
            setLiveAcpTraceStatus(this.subId, "error", true, this.runtimeMetaSnapshot(), this.ownerKey);
            throw err;
        }
    }
}

// ─── 工具 ─────────────────────────────────────────────────────────────────
/** 单张附带图片的最大体积（20MB）：防误传超大文件同步读图 OOM 或撑爆 stdio JSON-RPC 帧。 */
export const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
/** 单次调用多张附带图片的原始字节总量上限（20MB）：防多张单张合法的大图叠加读入内存 OOM 或撑爆 stdio 帧。 */
export const MAX_TOTAL_IMAGE_BYTES = 20 * 1024 * 1024;

/** 读本地图片为 ACP 内容块；任何无效/超限/不可读路径记录明细原因，由调用方显式报错而非静默丢弃。 */
export async function imageBlocks(
    paths_: string[] | undefined,
    deps: { stat?: typeof stat; readFile?: typeof readFile } = {},
): Promise<{ blocks: { data: string; mimeType: string }[]; skipped: Array<{ path: string; reason: string }> }> {
    const statFn = deps.stat ?? stat;
    const readFileFn = deps.readFile ?? readFile;
    const blocks: { data: string; mimeType: string }[] = [];
    const skipped: Array<{ path: string; reason: string }> = [];
    const accepted: Array<{ filePath: string; mimeType: string }> = [];
    const maxMb = Math.round(MAX_IMAGE_BYTES / (1024 * 1024));
    const maxTotalMb = Math.round(MAX_TOTAL_IMAGE_BYTES / (1024 * 1024));
    let totalBytes = 0;

    // 先完成全量 MIME / stat / 单图与多图总原始字节上限校验，再执行 readFile；
    // 超限图片绝不先读进内存，且任意图片失败时整批不读盘。
    for (const filePath of paths_ ?? []) {
        const mimeType = getAcpContext().host.media.imageMimeFromPath(filePath);
        if (!mimeType) {
            const reason = "不支持的图片扩展名（仅支持 png/jpg/jpeg/gif/webp/bmp/ico）";
            getAcpContext().log.info(`[acp-agents] 拒绝不认识的图片类型：${filePath}`);
            skipped.push({ path: filePath, reason });
            continue;
        }
        try {
            const fileStat = await statFn(filePath);
            if (!fileStat.isFile()) {
                const reason = "路径不是普通文件";
                getAcpContext().log.info(`[acp-agents] 拒绝非普通文件图片路径：${filePath}`);
                skipped.push({ path: filePath, reason });
                continue;
            }
            if (fileStat.size > MAX_IMAGE_BYTES) {
                const reason = `超过 ${maxMb}MB 大小限制（${fileStat.size} 字节）`;
                getAcpContext().log.info(`[acp-agents] 拒绝超过 ${maxMb}MB 的图片（${fileStat.size} 字节）：${filePath}`);
                skipped.push({ path: filePath, reason });
                continue;
            }
            if (totalBytes + fileStat.size > MAX_TOTAL_IMAGE_BYTES) {
                const reason = `累计图片总大小超过 ${maxTotalMb}MB 上限（当前累计 ${totalBytes} + 本图 ${fileStat.size} = ${totalBytes + fileStat.size} 字节）`;
                getAcpContext().log.info(`[acp-agents] 拒绝导致总大小超过 ${maxTotalMb}MB 的图片（累计 ${totalBytes} + ${fileStat.size} 字节）：${filePath}`);
                skipped.push({ path: filePath, reason });
                continue;
            }
            totalBytes += fileStat.size;
            accepted.push({ filePath, mimeType });
        } catch (error) {
            const reason = error instanceof Error ? error.message : String(error);
            getAcpContext().log.info(`[acp-agents] 读不到图片：${filePath}：${reason}`);
            skipped.push({ path: filePath, reason });
        }
    }

    if (skipped.length > 0) {
        return { blocks, skipped };
    }

    for (const { filePath, mimeType } of accepted) {
        try {
            blocks.push({ data: (await readFileFn(filePath)).toString("base64"), mimeType });
        } catch (error) {
            const reason = error instanceof Error ? error.message : String(error);
            getAcpContext().log.info(`[acp-agents] 读不到图片：${filePath}：${reason}`);
            skipped.push({ path: filePath, reason });
        }
    }
    return { blocks, skipped };
}

function formatSkippedImagesError(skipped: Array<{ path: string; reason: string }>): string {
    const lines = skipped.map((item) => `- ${item.path}：${item.reason}`);
    return `无法加载以下附带图片（已中止本次调用，避免 agent 在未看到图片的情况下继续执行）：\n${lines.join("\n")}`;
}

function buildDefaultOptionHint(alias: string, params: PromptParams, defaults: AgentDefaults | undefined, message: string): string {
    if (!defaults) return "";
    const mentionsModel = message.includes("模型");
    const mentionsThought = message.includes("思考深度");
    const mentionsMode = message.includes("模式");
    const specific = mentionsModel || mentionsThought || mentionsMode;
    const sources: string[] = [];
    if (!params.model && defaults.model && (!specific || mentionsModel)) sources.push(`model="${defaults.model}"`);
    if (!params.thoughtLevel && defaults.thoughtLevel && (!specific || mentionsThought)) sources.push(`thoughtLevel="${defaults.thoughtLevel}"`);
    if (!params.mode && defaults.mode && (!specific || mentionsMode)) sources.push(`mode="${defaults.mode}"`);
    if (!sources.length) return "";
    return `\n（提示：该选项来自助手「${alias}」的默认配置：${sources.join("、")}。可在「ACP Agents」扩展设置页中修改/清空默认值，或本轮显式传参覆盖。）`;
}

/** 执行一次委托并把过程写进轨迹；返回模型可见文本。abortSignalOverride 用于 race 单独取消败者，保持原始 Chord Context 实例完整。 */
async function runTraced(
    api: ToolExecutionApi,
    context: Parameters<ToolExecutionApi["details"]>[1],
    alias: string,
    displayName: string,
    params: PromptParams,
    cwd: string,
    sessionId: string | undefined,
    aggregator?: { target: DetailsAggregator; slot: number },
    abortSignalOverride?: AbortSignal,
    preloadedImages?: { data: string; mimeType: string }[],
    continuationTool?: string,
): Promise<{ text: string; isError: boolean; cancelled: boolean; failureKind?: AcpPromptError["kind"]; details?: AgentTraceDetails }> {
    let loadedImages = preloadedImages;
    if (loadedImages === undefined && params.images?.length) {
        const imgResult = await imageBlocks(params.images);
        if (imgResult.skipped.length > 0) {
            return { text: formatSkippedImagesError(imgResult.skipped), isError: true, cancelled: false };
        }
        loadedImages = imgResult.blocks;
    }
    const ownerKey = await ownerKeyOf(api, context);
    const trace = new TraceRun(ownerKey, alias, displayName, params.prompt, api, context, aggregator);
    // 三层优先级：单次显式传参 > 用户为该助手配置的默认值（仅新开会话自动应用；续接会话省略时保持原会话当前选项） > agent 自身默认
    const { pool, defaultsByAlias } = requireState();
    const defaults = sessionId ? undefined : defaultsByAlias.get(alias);
    const effectiveModel = params.model ?? defaults?.model;
    const effectiveThoughtLevel = params.thoughtLevel ?? defaults?.thoughtLevel;
    const effectiveMode = params.mode ?? defaults?.mode;
    try {
        const outcome = await pool.prompt(alias, {
            prompt: params.prompt,
            images: loadedImages ?? [],
            cwd,
            addDirs: params.addDirs,
            ownerKey,
            sessionId,
            model: effectiveModel,
            thoughtLevel: effectiveThoughtLevel,
            mode: effectiveMode,
            // context.abortSignal 可缺省：没有信号 = 永不取消
            abortSignal: abortSignalOverride ?? context.abortSignal ?? new AbortController().signal,
            onEvent: (event) => {
                trace.onEvent(event);
                // 工具进度与提示流到工具输出（最终文本不在这里重复：它就是结果本身；增量内容块不刷重复行）
                if (event.kind === "tool_call" && !event.isChunk) {
                    const icon = event.status === "failed" ? "❌" : event.status === "cancelled" ? "⛔" : TERMINAL_TOOL_STATUSES.has(event.status) ? "✅" : "🔧";
                    safeOutput(api, `[${alias}] ${icon} ${event.title}\n`);
                } else if (event.kind === "notice") safeOutput(api, `[${alias}] ⚠️ ${event.text}\n`);
            },
        });
        const finalDetails = await trace.finish({
            text: outcome.text,
            cancelled: outcome.cancelled,
            stopReason: outcome.stopReason,
            ...(outcome.options
                ? {
                      model: outcome.options.currentModel,
                      thoughtLevel: outcome.options.currentThoughtLevel,
                      mode: outcome.options.currentModeId,
                  }
                : {}),
            note: outcome.note,
        });
        // 有意取舍：promptTimeoutMs / stallTimeoutMs 与用户中止在 session-pool.ts 均走 session/cancel 保留已产出正文（cancelled=true + note），
        // 工具层保留 isError: false 让模型读取部分结果与 outcome.note；race 组在下方已按 result.cancelled 淘汰该成员不让其胜出。
        return { text: renderOutcome(alias, outcome, cwd, continuationTool), isError: outcome.stopReason === "error", cancelled: outcome.cancelled, details: finalDetails };
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const defaultHint =
            error instanceof AcpPromptError && error.kind === "unknown-option"
                ? buildDefaultOptionHint(alias, params, defaults, message)
                : "";
        const finalDetails = await trace.finish({ text: "", cancelled: false, error: message });
        return {
            text: `ACP agent「${alias}」调用失败：${message}${defaultHint}`,
            isError: true,
            cancelled: false,
            ...(error instanceof AcpPromptError ? { failureKind: error.kind } : {}),
            details: finalDetails,
        };
    } finally {
        trace.dispose();
    }
}

/** 构建单个 alias 的委托工具。 */
function buildPromptTool(alias: string, agent: ResolvedAcpAgent): ToolRegistration {
    const sanitized = sanitizeToolId(alias);
    // 内置预设带展示名（模型据「Antigravity」「Claude Code」这类名字判断该派给谁）；自定义命令只有别名
    const label = agent.displayName ? `「${alias}」（${agent.displayName}）` : `「${alias}」`;
    const displayName = agent.displayName ?? alias;
    return {
        name: `acp_${sanitized}`,
        deferred: true,
        description: `把任务委托给 ACP agent${label}。适合重活（大范围搜索、批量改动、独立子任务）：只把最终回答带回本会话，不占上下文。每次调用默认新开 agent 会话（不带历史、互不排队）；把上次结果末尾的 sessionId 传回可续接（上下文连续，适合「先分析、再让它照着改」）。agent 需要登录时按返回的指引调用 acp_login。`,
        parameters: PromptParamsSchema,
        outputLimits: ACP_OUTPUT_LIMITS,
        async execute(args: PromptParams, api: ToolExecutionApi, context) {
            const { cwdByAlias } = requireState();
            const cwd = args.cwd ?? (cwdByAlias.has(alias) ? cwdByAlias.get(alias) : agent.cwd);
            if (!cwd) return textResult(`ACP agent「${alias}」未配置 cwd，请在配置或参数中提供工作目录。`, true);
            const result = await runTraced(api, context, alias, displayName, args, cwd, args.sessionId);
            return textResult(result.text, result.isError, result.details);
        },
    };
}

/** 别名组工具：failover 按顺序换人（前一个连接 / 握手失败才换）；race 并行、首个成功者胜。 */
function buildGroupTool(group: ResolvedGroup, state: AcpInstanceState): ToolRegistration {
    const members = group.agents.map((alias) => ({
        alias,
        displayName: state.displayNameOf(alias),
        toolName: `acp_${sanitizeToolId(alias)}`,
    }));
    const strategy =
        group.strategy === "race"
            ? "并行发给全部成员，取首个成功的结果（不支持传 sessionId 续接；要续接胜出者的会话请改用对应的单个 acp_<alias> 工具）"
            : "按顺序尝试成员，前一个连不上才换下一个";
    return {
        name: `acp_${sanitizeToolId(group.name)}`,
        deferred: true,
        description: `把任务委托给 ACP agent 组「${group.name}」（${members.map((member) => member.displayName).join("、")}）：${strategy}。参数与单个 agent 的委托工具相同。`,
        parameters: PromptParamsSchema,
        outputLimits: ACP_OUTPUT_LIMITS,
        async execute(args: PromptParams, api: ToolExecutionApi, context) {
            const { cwdByAlias } = state;
            const defaultCwd = args.cwd ?? members.map((m) => cwdByAlias.get(m.alias)).find(Boolean);
            if (!defaultCwd) return textResult(`agent 组「${group.name}」没有可用的 cwd，请在参数中提供工作目录。`, true);
            if (group.strategy === "race" && args.sessionId) {
                return textResult(
                    `agent 组「${group.name}」（race 策略）不支持传 sessionId 续接会话，请直接调用对应成员的单个工具（${members.map((m) => m.toolName).join(" / ")}）并传入该 sessionId。`,
                    true,
                );
            }
            // 统一预加载图片：任意无效路径提前明确报错，且避免 race/failover 对同一批图片重复读盘
            let preloadedImages: { data: string; mimeType: string }[] | undefined;
            if (args.images?.length) {
                const imgResult = await imageBlocks(args.images);
                if (imgResult.skipped.length > 0) {
                    return textResult(formatSkippedImagesError(imgResult.skipped), true);
                }
                preloadedImages = imgResult.blocks;
            }
            if (group.strategy === "race") {
                // 预中止短路：调用方已取消时直接收口，绝不并发拉起全部成员
                if (context.abortSignal?.aborted) {
                    return textResult(`agent 组「${group.name}」已被中止。`, true);
                }
                // 并发发起；首个非错误且非取消/超时/卡住的成功者胜出，其余成员立刻中止且不阻塞返回
                const controller = new AbortController();
                const abortParent = () => controller.abort();
                context.abortSignal?.addEventListener("abort", abortParent, { once: true });
                const ownerKey = await ownerKeyOf(api, context);
                if (context.abortSignal?.aborted) {
                    context.abortSignal.removeEventListener("abort", abortParent);
                    return textResult(`agent 组「${group.name}」已被中止。`, true);
                }
                // 聚合器与各成员保持原始 Chord Context 完整（不解构破坏私有字段/原型方法），通过独立 abortSignalOverride 控制败者取消
                const aggregator = new DetailsAggregator(ownerKey, api, context);
                const races = members.map((member, slot) => {
                    const memberCwd = args.cwd ?? cwdByAlias.get(member.alias) ?? defaultCwd;
                    const run = runTraced(
                        api,
                        context,
                        member.alias,
                        member.displayName,
                        args,
                        memberCwd,
                        undefined,
                        { target: aggregator, slot },
                        controller.signal,
                        preloadedImages,
                        member.toolName,
                    ).then((result) => {
                        if (result.isError || result.cancelled) throw `${member.alias}：${result.text}`;
                        return { ...result, alias: member.alias, slot };
                    });
                    // 胜出后败者在后台收尾，挂空 catch 防止未捕获拒绝
                    run.catch(() => undefined);
                    return run;
                });
                try {
                    const winner = await Promise.any(races);
                    if (context.abortSignal?.aborted) {
                        const abortedDetails = await aggregator.abortAll(abortParent);
                        return textResult(`agent 组「${group.name}」已被中止。`, true, abortedDetails);
                    }
                    const finalDetails = await aggregator.lockWinner(winner.slot, abortParent);
                    return textResult(`（由 ${winner.alias} 应答）\n${winner.text}`, false, finalDetails);
                } catch (error) {
                    if (context.abortSignal?.aborted) {
                        const abortedDetails = await aggregator.abortAll(abortParent);
                        return textResult(`agent 组「${group.name}」已被中止。`, true, abortedDetails);
                    }
                    const reasons = error instanceof AggregateError ? error.errors.map((item) => String(item)).join("\n") : String(error);
                    return textResult(`agent 组「${group.name}」全部成员都失败了：\n${reasons}`, true, aggregator.snapshot());
                } finally {
                    context.abortSignal?.removeEventListener("abort", abortParent);
                }
            }
            const unavailableReasons: string[] = [];
            let lastDetails: AgentTraceDetails | undefined;
            for (const member of members) {
                if (context.abortSignal?.aborted) {
                    return textResult(`agent 组「${group.name}」已被中止。`, true, lastDetails);
                }
                const memberCwd = args.cwd ?? cwdByAlias.get(member.alias) ?? defaultCwd;
                const result = await runTraced(api, context, member.alias, member.displayName, args, memberCwd, args.sessionId, undefined, undefined, preloadedImages);
                lastDetails = result.details;
                // 只有「这个成员用不了」（连不上 / 要登录 / 熔断）才换人；任务本身的失败（agent 报错、被取消、
                // 续接的会话不存在）换人重跑没有意义——另一个成员同样没有那个会话
                const unavailable = result.failureKind !== undefined && result.failureKind !== "unknown-session" && result.failureKind !== "unknown-option";
                if (!unavailable) return textResult(`（由 ${member.alias} 应答）\n${result.text}`, result.isError, result.details);
                unavailableReasons.push(`${member.alias}：${result.text}`);
                safeOutput(api, `[acp-agents] ${member.alias} 不可用，换 ${members[members.indexOf(member) + 1]?.alias ?? "（没有更多成员）"}\n`);
            }
            return textResult(
                unavailableReasons.length
                    ? `agent 组「${group.name}」没有可用成员：\n${unavailableReasons.join("\n")}`
                    : `agent 组「${group.name}」没有可用成员。`,
                true,
                lastDetails,
            );
        },
    };
}

/** 图片参数 → ACP 内容块的工具面说明共用；fanout / login / status 的参数各自定义。 */
const FanoutParamsSchema = Type.Object({
    prompt: Type.String({ description: "同时发给各 agent 的任务描述（自包含）。" }),
    agents: Type.Array(Type.String(), { description: "要使用的 agent 别名列表（见 acp_status 的 agents）。" }),
    cwd: Type.Optional(
        Type.String({
            description: "共同工作目录的绝对路径；省略时各成员使用各自配置的 cwd（未配置 cwd 的成员会沿用列表中首个已配置 cwd 成员的目录），跨项目对比时建议显式传入。",
        }),
    ),
});
type FanoutParams = { prompt: string; agents: string[]; cwd?: string };

const LoginParamsSchema = Type.Object({
    alias: Type.String({ description: "要登录的 agent 别名。" }),
    logout: Type.Optional(Type.Boolean({ description: "登出该 agent（仅 v2 协议支持）。" })),
    method: Type.Optional(Type.String({ description: "登录方式的 id 或名称（见 acp_status 的 authMethods 或上次返回的可选方式）；省略时优先终端型登录。" })),
    code: Type.Optional(Type.String({ description: "上一步返回「等待验证码」时，把用户拿到的验证码 / 授权码填在这里再调一次。" })),
    cancel: Type.Optional(Type.Boolean({ description: "取消进行中的登录。" })),
});
type LoginParams = { alias: string; method?: string; code?: string; cancel?: boolean; logout?: boolean };

/** 单个 agent 的状态行（acp_status）。 */
function describeAgent(alias: string, agent: ResolvedAcpAgent, slot: AcpSlotInfo | undefined): string {
    const preset = findPresetForAlias(alias, loadConfig());
    const install = preset ? readAdapterStatus(preset) : undefined;
    const parts = [
        `别名 ${alias}${agent.displayName ? `（${agent.displayName}）` : ""}`,
        install ? `安装：${install.installed ? (install.managed ? `受管 ${install.version ?? ""}`.trim() : `PATH ${install.path ?? ""}`) : "未安装"}（${preset?.install ?? "自定义命令"}）` : `命令：${agent.command}`,
        `连接：${slot?.state ?? "disconnected"}${slot?.protocol ? ` · ACP ${slot.protocol}` : ""}${slot?.agentInfo?.name ? ` · ${slot.agentInfo.name} ${slot.agentInfo.version ?? ""}`.trimEnd() : ""}`,
        `会话：${slot?.sessions ?? 0}（进行中 ${slot?.busySessions ?? 0}）`,
    ];
    if (slot?.promptCapabilities) {
        const caps = [slot.promptCapabilities.image ? "图片" : "", slot.promptCapabilities.audio ? "音频" : ""].filter(Boolean);
        parts.push(`输入能力：${caps.length ? caps.join("、") : "仅文本"}`);
    }
    const { defaultsByAlias, lateRegisteredAliases } = requireState();
    const defaults = defaultsByAlias.get(alias);
    const defaultParts = [
        defaults?.model ? `模型 ${defaults.model}` : "",
        defaults?.thoughtLevel ? `思考深度 ${defaults.thoughtLevel}` : "",
        defaults?.mode ? `模式 ${defaults.mode}` : "",
    ].filter(Boolean);
    if (defaultParts.length) parts.push(`默认配置：${defaultParts.join(" · ")}`);
    const cached = readCachedAgentOptions(alias);
    if (cached) {
        if (cached.models.length) parts.push(`可选模型：${listOptionIds(cached.models)}${cached.currentModel ? `（最近使用 ${cached.currentModel}）` : ""}`);
        if (cached.thoughtLevels.length) parts.push(`可选思考深度：${listOptionIds(cached.thoughtLevels)}${cached.currentThoughtLevel ? `（最近使用 ${cached.currentThoughtLevel}）` : ""}`);
        if (cached.modes.length) parts.push(`可选模式：${listOptionIds(cached.modes)}${cached.currentModeId ? `（最近使用 ${cached.currentModeId}）` : ""}`);
    } else {
        parts.push("可选模型：尚未探测（首次调用或点击设置页「测试连接」后自动缓存）");
    }
    if (lateRegisteredAliases.has(alias)) {
        parts.push(`注：系统 PATH 刷新后补登记（可用于 acp_fanout / acp_login；独立工具 acp_${sanitizeToolId(alias)} 需重启生效）`);
    }
    if (slot?.breakerOpenUntil) parts.push(`熔断中，至 ${new Date(slot.breakerOpenUntil).toLocaleTimeString()}`);
    if (slot?.lastError) parts.push(`最近错误：${slot.lastError.message}`);
    if (slot?.authMethods.length) parts.push(`登录方式：${slot.authMethods.map((method) => `${method.id}（${method.name ?? method.type}）`).join("、")}`);
    return parts.join("｜");
}

function buildExtension(state: AcpInstanceState, initialAgents: Array<{ alias: string; config: ResolvedAcpAgent }>): Extension {
    const { pool, loginSessions, runtimeAgents, groups, cwdByAlias, displayNameOf } = state;
    return defineExtension({
    name: EXTENSION_NAME,
    tools: [
        ...initialAgents.map(({ alias, config: agent }) => buildPromptTool(alias, agent)),
        ...groups.map((group) => buildGroupTool(group, state)),
        {
            name: "acp_status",
            deferred: true,
            description: "查看可用的 ACP agent：别名、安装情况、默认配置、已探测到的可选模型 / 思考深度 / 模式、连接 / 会话 / 熔断状态与登录方式。需要临时指定模型或派任务前不确定可用选项时先查它。",
            parameters: Type.Object({}),
            async execute() {
                const slots = new Map(pool.listSlots().map((slot) => [slot.alias, slot]));
                const lines = [...runtimeAgents.entries()]
                    .sort(([a], [b]) => a.localeCompare(b))
                    .map(([alias, agent]) => describeAgent(alias, agent, slots.get(alias)));
                for (const group of groups) lines.push(`组 ${group.name}（${group.strategy}）：${group.agents.join("、")}`);
                for (const pending of loginSessions.pendingLogins()) lines.push(`登录进行中：${pending.alias}（${pending.methodId}）`);
                if (!lines.length) return textResult("没有可用的 ACP agent：内置的 agy / claude / codex 都未安装，也没有配置自定义 agent。可在扩展设置里安装，或参考 https://agentclientprotocol.com 添加。", true);
                return textResult(lines.join("\n"));
            },
        },
        {
            name: "acp_fanout",
            deferred: true,
            description: "把同一个任务同时发给多个 ACP agent（各自新开会话、互不影响），全部结果并列返回。适合交叉验证、比较不同 agent 的方案；只想要一个答案时用单个 agent 的委托工具。",
            parameters: FanoutParamsSchema,
            outputLimits: ACP_OUTPUT_LIMITS,
            async execute(args: FanoutParams, api: ToolExecutionApi, context) {
                const unknown = args.agents.filter((alias) => !pool.has(alias));
                if (unknown.length) return textResult(`未启用的 agent：${unknown.join("、")}。可用别名见 acp_status。`, true);
                if (!args.agents.length) return textResult("至少指定一个 agent 别名。", true);
                const fallbackCwd = args.cwd ?? args.agents.map((a) => cwdByAlias.get(a)).find(Boolean);
                if (!fallbackCwd) return textResult("请提供工作目录 cwd。", true);
                const ownerKey = await ownerKeyOf(api, context);
                const aggregator = new DetailsAggregator(ownerKey, api, context);
                const runs = args.agents.map((alias, slot) => {
                    const memberCwd = args.cwd ?? cwdByAlias.get(alias) ?? fallbackCwd;
                    return runTraced(api, context, alias, displayNameOf(alias), { prompt: args.prompt }, memberCwd, undefined, { target: aggregator, slot }).then((result) => ({ alias, ...result }));
                });
                const settled = await Promise.allSettled(runs);
                const perMemberBudget = Math.min(
                    FANOUT_MAX_MEMBER_CHARS,
                    Math.max(FANOUT_MIN_MEMBER_CHARS, Math.floor(FANOUT_TOTAL_BUDGET_CHARS / args.agents.length)),
                );
                const blocks = settled.map((item, index) =>
                    item.status === "fulfilled"
                        ? `## ${item.value.alias}${item.value.isError ? "（失败）" : ""}\n${truncateFanoutMember(item.value.text, perMemberBudget)}`
                        : `## ${args.agents[index]}（失败）\n${truncateFanoutMember(item.reason instanceof Error ? item.reason.message : String(item.reason), perMemberBudget)}`,
                );
                return textResult(blocks.join("\n\n"), settled.every((item) => item.status === "rejected" || item.value.isError), aggregator.snapshot());
            },
        },
        {
            name: "acp_login",
            deferred: true,
            description: "登录 ACP agent（调用返回「需要登录」时使用）。终端型登录会把登录进程的提示（网址 / 等待验证码）返回给你：把网址和步骤原样告诉用户，用户给出验证码后再带 code 调用一次完成登录。",
            parameters: LoginParamsSchema,
            async execute(args: LoginParams, api: ToolExecutionApi, context) {
                if (args.cancel) return textResult((await loginSessions.cancel(args.alias)) ? `已取消 ${args.alias} 的登录。` : `${args.alias} 没有进行中的登录。`);
                if (context?.abortSignal?.aborted) return textResult(`${args.alias} 登录已中止。`, true);
                if (args.logout) {
                    const message = await loginSessions.logout(args.alias);
                    return textResult(message, message.startsWith("登出失败"));
                }
                const preset = findPresetForAlias(args.alias, loadConfig());
                // 结算守卫：终端型登录返回 waiting-for-code 后子进程仍在运行，后续行绝不能再往已结算的 api.output 写（会抛 assertLive 崩进程）
                let settled = false;
                const onAbort = () => {
                    void loginSessions.cancel(args.alias).catch(() => {});
                };
                context?.abortSignal?.addEventListener("abort", onAbort, { once: true });
                try {
                    if (args.code) {
                        const result = await loginSessions.submitCode(args.alias, args.code);
                        if (context?.abortSignal?.aborted && result.status !== "ok") {
                            return textResult(`${args.alias} 登录已中止。`, true);
                        }
                        return textResult(
                            result.status === "ok"
                                ? `${args.alias} 登录成功，现在可以正常委托任务了。`
                                : `${args.alias} 登录未完成：${result.status === "failed" ? result.message : "仍在等待，请继续提示用户完成。"}`,
                            result.status === "failed",
                        );
                    }
                    const result = await loginSessions.start(args.alias, {
                        method: args.method,
                        fallbackCommand: preset?.login,
                        onOutput: (line) => {
                            if (!settled) safeOutput(api, `${line}\n`);
                        },
                    });
                    if (result.status === "ok") return textResult(`${args.alias} 登录成功，现在可以正常委托任务了。`);
                    if (result.status === "waiting-for-code") {
                        return textResult(
                            `${args.alias} 的登录已启动，正在等待用户完成。请把下面的提示原样转述给用户（通常是打开网址授权、或粘贴验证码）；用户给出验证码后，带 code 再次调用 acp_login。\n\n${result.prompt || "（登录进程尚未输出提示，稍候可再次调用不带参数的 acp_status 查看，或让用户直接在终端完成登录）"}`,
                        );
                    }
                    return textResult(`${args.alias} 登录失败：${result.message}`, true);
                } finally {
                    settled = true;
                    context?.abortSignal?.removeEventListener("abort", onAbort);
                }
            },
        },
    ],
    });
}

export const activate = definePlugin((ctx: ExtensionContext): ExtensionActivation => {
    setAcpContext(ctx);

    const initialConfig = loadConfig();
    const resolved = resolveAgents(initialConfig);
    const groups = resolveGroups(initialConfig, resolved);
    const runtimeAgents = new Map<string, ResolvedAcpAgent>(resolved.agents.map(({ alias, config: agent }) => [alias, agent]));
    const lateRegisteredAliases = new Set<string>();
    const displayNameOf = (alias: string) => runtimeAgents.get(alias)?.displayName ?? alias;
    let debugLogEnabled = initialConfig.debugLog === true;
    const cwdByAlias = new Map<string, string | undefined>(resolved.agents.map(({ alias, config: agent }) => [alias, agent.cwd]));
    const defaultsByAlias = new Map<string, AgentDefaults>(
        resolved.agents.map(({ alias, config: agent }) => [alias, { model: agent.model, thoughtLevel: agent.thoughtLevel, mode: agent.mode }]),
    );
    const launchByAlias = new Map<string, AgentLaunchSpec>(
        resolved.agents.map(({ alias, config: agent }) => [alias, { command: agent.command, args: agent.args, env: agent.env, cwd: agent.cwd, protocol: agent.protocol }]),
    );
    const debugLogs = new Map<string, ReturnType<typeof createDebugLog>>();
    const debugLogFor = (alias: string) => {
        if (!debugLogEnabled) return undefined;
        let log = debugLogs.get(alias);
        if (!log) {
            log = createDebugLog(debugLogPath(alias));
            debugLogs.set(alias, log);
        }
        return log;
    };

    const initialTimeouts = resolveTimeouts(initialConfig);
    let loginSessions!: AcpLoginSessions;
    const pool = new AcpSessionPool({
        idleTimeoutMs: initialTimeouts.idleTimeoutMs,
        promptTimeoutMs: initialTimeouts.promptTimeoutMs,
        stallTimeoutMs: initialTimeouts.stallTimeoutMs,
        handshakeTimeoutMs: initialTimeouts.handshakeTimeoutMs,
        onPermission: handlePermission,
        onFrame: (alias, dir, payload) => debugLogFor(alias)?.frame(dir, payload),
        isFrameObserved: () => debugLogEnabled,
        onStderrLine: (alias, line) => loginSessions?.notifyStderr(alias, line),
        onOptions: (alias, options) => {
            writeCachedAgentOptions(alias, options);
        },
        capabilities: () => ({ fs: true, terminal: true, allowedDirs: () => [] }),
    });
    loginSessions = new AcpLoginSessions(pool);

    const state: AcpInstanceState = {
        pool,
        loginSessions,
        runtimeAgents,
        lateRegisteredAliases,
        cwdByAlias,
        defaultsByAlias,
        launchByAlias,
        groups,
        displayNameOf,
    };
    activeState = state;
    setAcpRuntime({ pool: () => Promise.resolve(pool), poolSync: () => pool, loginSessions: () => Promise.resolve(loginSessions) });

    for (const { alias, config: agent } of resolved.agents) {
        pool.register(alias, { command: agent.command, args: agent.args, env: agent.env, cwd: agent.cwd, protocol: agent.protocol });
    }

    function syncRuntimeConfig(options: { registerNew?: boolean } = {}): void {
        const next = loadConfig();
        debugLogEnabled = next.debugLog === true;
        pool.updateConfig(resolveTimeouts(next));
        const nextResolved = resolveAgents(next, { log: () => {} });
        for (const { alias, config: agent } of nextResolved.agents) {
            const launch: AgentLaunchSpec = { command: agent.command, args: agent.args, env: agent.env, cwd: agent.cwd, protocol: agent.protocol };
            if (!pool.has(alias)) {
                if (!options.registerNew) continue;
                runtimeAgents.set(alias, agent);
                lateRegisteredAliases.add(alias);
                cwdByAlias.set(alias, agent.cwd);
                defaultsByAlias.set(alias, { model: agent.model, thoughtLevel: agent.thoughtLevel, mode: agent.mode });
                launchByAlias.set(alias, launch);
                pool.register(alias, launch);
                ctx.log.info(
                    `[acp-agents] 系统 PATH 刷新后新发现 agent「${alias}」，已补登记进运行态连接池（acp_status / acp_login / acp_fanout / 测试连接立即可用；独立工具 acp_${sanitizeToolId(alias)} 需重启生效）`,
                );
                continue;
            }
            runtimeAgents.set(alias, agent);
            cwdByAlias.set(alias, agent.cwd);
            defaultsByAlias.set(alias, { model: agent.model, thoughtLevel: agent.thoughtLevel, mode: agent.mode });
            if (!sameLaunchSpec(launchByAlias.get(alias), launch)) {
                launchByAlias.set(alias, launch);
                pool.register(alias, launch);
                void pool.restartSlot(alias).catch(() => {});
            }
        }
    }

    const disposeConfigChange = ctx.config.onChange(() => {
        if (getAcpRuntime()?.poolSync?.() !== pool) return;
        try {
            syncRuntimeConfig();
        } catch (error) {
            ctx.log.warn(`[acp-agents] 配置热同步失败（忽略）：${error instanceof Error ? error.message : String(error)}`);
        }
    });

    void refreshSystemPath()
        .then((changed) => {
            if (changed && getAcpRuntime()?.poolSync?.() === pool) syncRuntimeConfig({ registerNew: true });
        })
        .catch(() => {});

    const exitHandler = () => {
        loginSessions.killAllSync();
        pool.killAllSync();
    };
    process.once("exit", exitHandler);

    const stopRuntime = async () => {
        process.off("exit", exitHandler);
        disposeConfigChange();
        await Promise.all([
            loginSessions.cancelAll().catch(() => undefined),
            pool.closeAll().catch(() => undefined),
        ]);
    };

    ctx.onDispose(() => {
        process.off("exit", exitHandler);
        disposeConfigChange();
        if (activeState === state) activeState = undefined;
    });

    return {
        extension: buildExtension(state, resolved.agents),
        hooks: {
            "session.purge": async ({ sessionId }) => {
                await purgeAcpTraceDir(sessionId);
            },
        },
        contributions: {
            eventNames: [ACP_TRACE_EVENT],
        },
        server: {
            extractPathAgents: false,
            mountRoutes: (app, basePath) => {
                app.route(basePath, createAcpAgentsRoutes());
                app.route(basePath, createAcpAgentsSettingsRoutes());
            },
            onStart: async () => {
                void sweepOrphanAcpTraceDirs();
            },
            onStop: stopRuntime,
        },
    };
});

export { loadConfig, resolveAgents };
