/**
 * session-pool.ts — ACP agent 进程/会话池。
 *
 * 一个 alias = 一个子进程 = 一个 ACP 连接（initialize 一次）。ACP session 按
 * **任务线**划分，不按 seedagent 会话划分：
 * - 调用不带 sessionId → 新开 session（agent 侧无历史）；各 session 互不排队；
 * - 调用带 sessionId（上次结果的 sessionId）→ 续接，agent 侧上下文连续；同一
 *   session 同时只跑一轮，后来的排在前一轮之后（ACP v1 没定义「回合进行中再发
 *   prompt」怎么处理，各 agent 自行其是——客户端串行化求确定性）；
 * - session 闲置超过 idleTimeoutMs 即回收（每次调用时顺带清扫）：先 session/close
 *   让 agent 释放该会话的历史与资源，再丢弃本地句柄。
 *
 * prompt 执行：session/prompt 发出后读 session/update 直到 stop：
 * - agent_message_chunk / agent_message：聚合为最终文本（按 messageId：分块追加、
 *   整条替换，见 applyText）；同时把每条 assistant 消息在**完成时**（下一条开始 /
 *   整条到达 / 回合结束）作为一个事件交出去——轨迹是只追加的日志，落盘的内容必须是终稿；
 * - tool_call / tool_call_update、标题、用量、模式、计划：都转成事件给调用方（进度显示）；
 * - 取消：abortSignal 触发 session/cancel，prompt 随后以 cancelled 落幕。
 *
 * 稳定性（对齐 pi-acp-agents / Zed 的做法）：
 * - **卡住检测**：一轮里超过 stallTimeoutMs 没有任何更新 → 取消、等宽限、本地落幕并重启 agent
 *   （卡住的 agent 不可信，留着会拖垮后续调用）；
 * - **崩溃自愈**：agent 进程意外退出 → 在途调用报「连接已断开」，槽立即作废，下次调用重新拉起；
 * - **熔断**：连续 N 次连接失败就暂停 cooldown（半开：到点放行一次），不让每个调用都白等一次握手超时；
 * - **单轮时限**：到点取消，结果里用 note 说明为什么被截断。
 */
import { isAbsolute } from "node:path";
import type { AcpActiveSession, AcpActiveSessionMessage, AcpAgentInfo, AcpAuthMethod, AcpContentBlock, AcpPromptCapabilities, AcpProtocol, AcpSessionUpdate, AcpStopReason } from "./acp-sdk-runtime.js";
import {
    AcpLoadError,
    connectAcpAgent,
    isAuthRequiredError,
    killChildProcessSync,
    settledWithin,
    type AcpClientOptions,
    type AcpConnection,
    type AcpLoadErrorKind,
    type KillSyncOptions,
    type PermissionHandler,
} from "./acp-client.js";
import { createClientCapabilities, type ClientCapabilities, type TerminalEvent } from "./client-capabilities.js";
import type { AcpFrameDir } from "./debug-log.js";
import {
    DEFAULT_HANDSHAKE_TIMEOUT_MS,
    DEFAULT_IDLE_TIMEOUT_MS,
    DEFAULT_PROMPT_TIMEOUT_MS,
    DEFAULT_STALL_TIMEOUT_MS,
} from "./config.js";
import { getAcpContext } from "./ctx.js";

/** 取消宽限：agent 收到 session/cancel 后多久不落幕就本地结束（毫秒）。 */
const CANCEL_GRACE_MS = 5000;
/** session/close 的等待上限：它是 agent 的可选能力，回收不该卡住后续调用。 */
const CLOSE_TIMEOUT_MS = 3000;
/** 关闭底层连接的有界等待上限：防止异常连接或挂死进程把清扫器 / 重启 / 退出永久卡死。 */
const CONNECTION_CLOSE_TIMEOUT_MS = 10_000;
/** 熔断缺省：连续 3 次连接失败暂停 60 秒。 */
const DEFAULT_BREAKER = { threshold: 3, cooldownMs: 60 * 1000 } as const;
/** drainStaleV2Updates 单次最多排空条数（防异常对端或忽略 AbortSignal 的桩造成死循环）。 */
const MAX_DRAIN_UPDATES = 1000;
/** 单会话记录的 planId 上限（长会话防 Set 无限增长）。 */
const MAX_KNOWN_PLAN_IDS = 200;

/** assistant 消息的一块内容（轨迹与显示用；工具调用走 tool_call 事件）。 */
export interface AcpTextBlock {
    type: "text" | "thinking";
    text: string;
}

/** 一轮 prompt 期间交给调用方的事件：显示与轨迹都从这里取，调用方不必再碰协议帧。 */
export type AcpPromptEvent =
    /** 一条 assistant 消息的增量（流式预览用）。 */
    | { kind: "assistant_delta"; messageId: string; block: AcpTextBlock }
    /** 一条 assistant 消息的终稿（下一条开始 / 整条到达 / 回合结束时交出，只交一次）。 */
    | { kind: "assistant_message"; messageId: string; blocks: AcpTextBlock[] }
    | { kind: "tool_call"; toolCallId: string; title: string; status: string; toolKind?: string; rawInput?: unknown; /** 完成时的结构化结果（diff / 文本，markdown 化）。 */ content?: string; /** true 表示来自 v2 tool_call_content_chunk 增量块（不重复刷工具输出行）。 */ isChunk?: boolean }
    | { kind: "terminal"; terminalId: string; data: string }
    | { kind: "title"; title: string }
    /** 池子自己的提示（卡住、即将重启等），显示层当状态行用。 */
    | { kind: "notice"; text: string }
    | { kind: "mode"; modeId: string }
    | { kind: "options"; model?: string; thoughtLevel?: string; mode?: string }
    | { kind: "usage"; used: number; size: number | null }
    | { kind: "plan"; entries: unknown[]; /** true 表示来自 plan_removed（与空 entries 区分）。 */ removed?: boolean }
    /** agent 的提示（notice 更新）：info / warning / error。 */
    | { kind: "agent_notice"; severity: string; title: string; description?: string }
    /** 上下文压缩的进度与摘要（v1 声明了 compaction 能力 agent 才发）。 */
    | { kind: "compaction"; status: string; summary?: string; error?: string };

/** 单个下拉配置项（id 是协议值，name 是面向用户的显示名）。 */
export interface AcpOptionChoice {
    id: string;
    name: string;
}

/** agent 在 session/new 里报告的可选项（两版字段名差异与旧版 v1 models 兜底已抹平）。 */
export interface AcpSessionOptions {
    /** category = model 的下拉项（或旧版 v1 models.availableModels）。 */
    models: AcpOptionChoice[];
    currentModel?: string;
    /** category = thought_level 的下拉项（思考深度，如 low / medium / high / xhigh）。 */
    thoughtLevels: AcpOptionChoice[];
    currentThoughtLevel?: string;
    modes: AcpOptionChoice[];
    currentModeId?: string;
    /** 模型 / 思考深度 / 模式对应的配置项 id（设置时要用；v1 的选项项叫 id、v2 叫 configId，这里存的是原值）。 */
    modelConfigId?: string;
    thoughtLevelConfigId?: string;
    modeConfigId?: string;
    /** true 表示模型列表来自旧版 v1 `models.availableModels`（非 `configOptions`），切换走 `session/set_model`。 */
    legacyModels?: boolean;
}

export interface PromptInput {
    prompt: string;
    /** 附带的图片（base64 + mimeType），排在文本块之后。 */
    images?: { data: string; mimeType: string }[];
    cwd: string;
    /** 附加工作区目录（扩大 session 的文件系统范围；只对新开的 session 生效）。 */
    addDirs?: string[];
    /** seedagent 会话身份：session 的命名空间——别的会话续接不到本会话的 session。 */
    ownerKey: string;
    /** 续接的 ACP session（上次结果的 sessionId）；省略则新开。 */
    sessionId?: string;
    abortSignal: AbortSignal;
    onEvent?: (event: AcpPromptEvent) => void;
    /** 单轮时限（毫秒）；缺省用池子的 promptTimeoutMs。 */
    timeoutMs?: number;
    /** 本轮使用的模型 / 思考深度 / 模式：填选项的 id 或显示名（不分大小写）；不填沿用 agent 当前值。 */
    model?: string;
    thoughtLevel?: string;
    mode?: string;
}

export interface PromptOutcome {
    text: string;
    stopReason: AcpStopReason;
    cancelled: boolean;
    /** 本轮所在的 ACP session——续接下一轮时原样传回 sessionId；未执行（调用前已取消）为空串。 */
    sessionId: string;
    /** 本轮是该 session 的第几轮（续接是否生效的直接证据）。 */
    turn: number;
    /** 本轮实际生效的工作目录（续接的 session 沿用创建时的目录）。 */
    cwd: string;
    /** agent 报告的可选模型 / 模式（没报告则缺省）。 */
    options?: AcpSessionOptions;
    /** agent 给这轮对话起的标题。 */
    title?: string;
    /** 非正常收场的说明（超时 / 卡住 / 取消）：读者是模型，要能据此决定怎么继续。 */
    note?: string;
}

/** 调用失败的分类：调用方据此决定提示登录、稍后重试还是换 agent。 */
export type AcpPromptErrorKind = AcpLoadErrorKind | "connection-closed" | "unknown-session" | "unknown-option" | "circuit-open";

/** prompt 调用的失败：message 面向模型（含怎么自救），kind 供程序分支。 */
export class AcpPromptError extends Error {
    constructor(
        message: string,
        readonly kind: AcpPromptErrorKind,
        readonly alias: string,
        readonly loadError?: AcpLoadError,
    ) {
        super(message);
        this.name = "AcpPromptError";
    }
}

/** 槽的运行态快照（状态工具与设置卡共用）。 */
export interface AcpSlotInfo {
    alias: string;
    state: "disconnected" | "connecting" | "ready";
    protocol?: AcpProtocol;
    agentInfo?: AcpAgentInfo;
    authMethods: AcpAuthMethod[];
    /** agent 的输入能力（图片 / 音频；未声明 = 不支持）。仅 ready 态。 */
    promptCapabilities?: AcpPromptCapabilities;
    pid?: number;
    /** 池内会话数（含闲置未回收的）。 */
    sessions: number;
    /** 正在跑一轮的会话数。 */
    busySessions: number;
    /** 熔断打开到什么时候（epoch 毫秒）。 */
    breakerOpenUntil?: number;
    lastError?: { kind: AcpPromptErrorKind; message: string; at: number };
}

/** v1 client 能力（fs / terminal）的按 alias 配置：声明了能力就要给出允许目录。 */
export interface AcpCapabilitySetup {
    fs: boolean;
    terminal: boolean;
    /** 允许读写的根目录（会话 cwd + 附加目录）；按请求携带的 sessionId 隔离（无匹配时回退兜底）。 */
    allowedDirs: (sessionId?: string) => string[];
    onTerminalEvent?: (event: TerminalEvent) => void;
}

export interface AcpPoolOptions {
    /** agent 会话闲置回收（毫秒）；0 表示不回收。 */
    idleTimeoutMs?: number;
    /** 单轮总时限（毫秒）；0 表示不限。 */
    promptTimeoutMs?: number;
    /** 一轮里多久没有任何更新算卡住（毫秒）；0 表示不检测。 */
    stallTimeoutMs?: number;
    handshakeTimeoutMs?: number;
    /** 权限策略回调；缺省拒绝一切。 */
    onPermission?: PermissionHandler;
    /** 帧钩子（调试日志），按 alias 区分。 */
    onFrame?: (alias: string, dir: AcpFrameDir, payload: unknown) => void;
    /** 发送侧帧观测开关（透传至 AcpClientOptions.isFrameObserved；缺省始终观测）。 */
    isFrameObserved?: () => boolean;
    /** agent 的 stderr 逐行回调（登录流程用），按 alias 区分。 */
    onStderrLine?: (alias: string, line: string) => void;
    /** 按 alias 给出 v1 能力配置；返回 undefined 或缺省 = 不声明任何能力。 */
    capabilities?: (alias: string) => AcpCapabilitySetup | undefined;
    /** 后台定期清扫闲置会话与空槽的间隔（毫秒）；省略时按 idleTimeoutMs 自动推导（10s–60s），0 表示仅在调用时被动清扫。 */
    sweepIntervalMs?: number;
    /** 熔断参数。 */
    circuitBreaker?: { threshold: number; cooldownMs: number };
    /** 槽状态变化（状态卡 / 日志）。 */
    onSlotChange?: (info: AcpSlotInfo) => void;
    /** 会话选项发现或更新（首次 session/new、set_config_option 或 config_option_update），供缓存持久化。 */
    onOptions?: (alias: string, options: AcpSessionOptions) => void;
}

interface PooledSession {
    session: AcpActiveSession;
    ownerKey: string;
    cwd: string;
    turns: number;
    lastUsed: number;
    /** 有在途的一轮：清扫跳过（关掉会打断它）。 */
    busy: boolean;
    /** 当前生效的模型 / 模式与可选项（set 之后同步更新）。 */
    options: AcpSessionOptions;
    /** 本会话给 fs / terminal 能力开放的目录（cwd + 附加目录）；回收时据此收回。 */
    accessDirs: string[];
    /** 本会话已知的 planId（跨轮维护：Turn 1 建的 plan 在 Turn 2 收到 plan_removed 时可正常清除）。 */
    knownPlanIds: Set<string>;
    /** 在途一轮的事件出口：agent 经 terminal 能力跑的命令的输出据此流回那一轮（见 onTerminalEvent）。 */
    activeEvents?: (event: AcpPromptEvent) => void;
}

/** 一个 alias 的运行态：子进程连接 + 该 alias 下的全部 ACP session。 */
interface AgentSlot {
    connection: AcpConnection;
    /** v1 fs / terminal 能力的处理器（声明了才有）；允许目录按会话隔离维护。 */
    capabilities?: ClientCapabilities;
    /** key = sessionKey(ownerKey, sessionId)。 */
    sessions: Map<string, PooledSession>;
    /** 在途 prompt 的串行化链（按 session，不按 ownerKey——不同任务线不排队）。 */
    chains: Map<string, Promise<unknown>>;
    /** 最近活跃时间（建连 / 复用 / 会话开始与结束时刷新），供后台清扫回收闲置空槽。 */
    lastActivityAt: number;
    /** 在途槽级操作计数（openSession / probeConnectionOptions / logout / request）：非零时清扫器不得回收空槽。 */
    inFlightOps: number;
}

interface Breaker {
    failures: number;
    openUntil: number;
    /** 熔断期满后的试探连接（半开）：这一次失败就重新熔断，不重新累积。 */
    probing: boolean;
}

/** session 在池内的键：会话身份 + sessionId（同一 sessionId 只在创建它的会话内可续接）。 */
function sessionKey(ownerKey: string, sessionId: string): string {
    return `${ownerKey}\u0000${sessionId}`;
}

/** 竞争 promise 与 AbortSignal；触发中止时立刻返回 { aborted: true } 且清理监听。 */
async function raceAbort<T>(
    promise: Promise<T>,
    signal: AbortSignal,
): Promise<{ aborted: true } | { aborted: false; value: T }> {
    if (signal.aborted) return { aborted: true };
    let onAbort: (() => void) | undefined;
    const abortPromise = new Promise<{ aborted: true }>((resolve) => {
        onAbort = () => resolve({ aborted: true });
        signal.addEventListener("abort", onAbort, { once: true });
    });
    try {
        return await Promise.race([
            promise.then((value) => ({ aborted: false as const, value })),
            abortPromise,
        ]);
    } finally {
        if (onAbort) signal.removeEventListener("abort", onAbort);
    }
}

/** 竞争 promise、AbortSignal 与时限；中止或超时立刻返回并清理监听/定时器，同时抑制晚到拒绝。 */
async function raceAbortAndTimeout<T>(
    promise: Promise<T>,
    signal: AbortSignal,
    timeoutMs: number,
): Promise<{ kind: "ok"; value: T } | { kind: "aborted" } | { kind: "timeout" }> {
    promise.catch(() => undefined);
    if (signal.aborted) return { kind: "aborted" };
    let timer: NodeJS.Timeout | undefined;
    let onAbort: (() => void) | undefined;
    const abortPromise = new Promise<{ kind: "aborted" }>((resolve) => {
        onAbort = () => resolve({ kind: "aborted" });
        signal.addEventListener("abort", onAbort, { once: true });
    });
    const timeoutPromise = new Promise<{ kind: "timeout" }>((resolve) => {
        timer = setTimeout(() => resolve({ kind: "timeout" }), timeoutMs);
        timer.unref?.();
    });
    try {
        return await Promise.race([
            promise.then((value) => ({ kind: "ok" as const, value })),
            abortPromise,
            timeoutPromise,
        ]);
    } finally {
        if (timer) clearTimeout(timer);
        if (onAbort) signal.removeEventListener("abort", onAbort);
    }
}

function extractPlanId(update: AcpSessionUpdate): string {
    if (typeof update.planId === "string") return update.planId;
    const plan = update.plan as Record<string, unknown> | undefined;
    return typeof plan?.planId === "string" ? plan.planId : "";
}

function recordPlanId(knownPlanIds: Set<string>, planId: string): void {
    if (knownPlanIds.has(planId)) return;
    if (knownPlanIds.size >= MAX_KNOWN_PLAN_IDS) {
        const oldest = knownPlanIds.values().next().value;
        if (oldest !== undefined) knownPlanIds.delete(oldest);
    }
    knownPlanIds.add(planId);
}
/** 给 promise 加时限：超时即拒绝（用于不该拖住主流程的收尾动作）。 */
function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} ${ms}ms 内未应答`)), ms);
        timer.unref?.();
    });
    return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/** 续接不到会话时的提示——读者是模型，要能据此自救。 */
function unknownSessionMessage(sessionId: string, idleTimeoutMs: number): string {
    const retention = idleTimeoutMs <= 0 ? "" : `闲置超过 ${humanizeMs(idleTimeoutMs)}会被回收，且`;
    return `agent 会话「${sessionId}」不存在或已回收（${retention}只能在创建它的会话内续接）。请不带 sessionId 重试，并在任务描述里补足所需上下文。`;
}

function humanizeMs(ms: number): string {
    return ms % 60_000 === 0 ? `${ms / 60_000} 分钟` : `${Math.ceil(ms / 1000)} 秒`;
}

/**
 * 更新里的内容块列表：分块带单个内容块，整条消息带块数组。
 * 没有 content → undefined：整条消息不带内容时不能把已收到的分块替换成空。
 */
/**
 * tool_call 的结构化内容 → markdown（给轨迹的工具卡）。变体（两版同构）：
 * - diff：v1 是 { path, oldText?, newText } 的整段替换；v2 是 { changes, patch? }——patch 优先（git 补丁用 diff 代码块）；
 * - content：{ content: ContentBlock }（两版 schema 都是单个 ContentBlock，也兼容数组）——只取文本块（图片等无法在纯文本轨迹里展示）；
 * - terminal / session：引用 id。
 */
function toolContentMarkdown(protocol: AcpProtocol, contents: unknown[]): string | undefined {
    const parts: string[] = [];
    for (const item of contents) {
        const record = (item ?? {}) as Record<string, unknown>;
        switch (record.type) {
            case "diff": {
                // v1 的路径在顶层；v2 在 changes[].path（DiffPathChange / move、copy 的 DiffPathPairChange 均有 path）
                const changePath = Array.isArray(record.changes) ? (record.changes.find((change) => typeof (change ?? {}).path === "string") as { path?: string } | undefined)?.path : undefined;
                const path = typeof record.path === "string" ? record.path : (typeof changePath === "string" ? changePath : "（未知路径）");
                if (protocol === "v2") {
                    const patch = record.patch as { format?: string; text?: string } | null | undefined;
                    if (patch && typeof patch.text === "string" && patch.text.trim()) {
                        parts.push(`**${path}**\n\`\`\`${patch.format === "git_patch" || patch.format === "git" ? "diff" : ""}\n${patch.text.trim()}\n\`\`\``);
                    } else {
                        parts.push(`**${path}**（diff 无法预览）`);
                    }
                } else {
                    const oldLines = typeof record.oldText === "string" ? record.oldText.split("\n").map((line) => `- ${line}`) : [];
                    const newLines = typeof record.newText === "string" ? record.newText.split("\n").map((line) => `+ ${line}`) : [];
                    const lines = [...oldLines, ...newLines].join("\n");
                    parts.push(`**${path}**\n\`\`\`diff\n${lines}\n\`\`\``);
                }
                break;
            }
            case "content": {
                const blocks = blocksOf(record.content) ?? [];
                const text = blocks
                    .map((block) => {
                        const typed = (block ?? {}) as { type?: string; text?: unknown };
                        return typed.type === "text" && typeof typed.text === "string" ? typed.text : "";
                    })
                    .join("")
                    .trim();
                if (text) parts.push(text);
                break;
            }
            case "terminal": {
                parts.push(`终端输出见 ${typeof record.terminalId === "string" ? record.terminalId : "?"}`);
                break;
            }
            case "session": {
                parts.push(`引用会话 ${typeof record.sessionId === "string" ? record.sessionId : "?"}`);
                break;
            }
            default:
                parts.push(`（不支持的工具内容类型：${String(record.type ?? "?")}）`);
                break;
        }
    }
    const joined = parts.join("\n\n");
    return joined || undefined;
}

function blocksOf(content: unknown): unknown[] | undefined {
    if (content === undefined || content === null) return undefined;
    return Array.isArray(content) ? content : [content];
}

/** 内容块 → 文本块：只认 text（.text）与 thinking（.thinking），其余内容块形状不保证、不进轨迹。 */
function toTextBlocks(blocks: unknown[]): AcpTextBlock[] {
    const result: AcpTextBlock[] = [];
    for (const block of blocks) {
        const candidate = block as { type?: string; text?: unknown; thinking?: unknown } | null | undefined;
        if (candidate?.type === "text" && typeof candidate.text === "string") result.push({ type: "text", text: candidate.text });
        else if (candidate?.type === "thinking" && typeof candidate.thinking === "string") result.push({ type: "thinking", text: candidate.thinking });
    }
    return result;
}

/** 思考流内容块 → thinking 块：ACP v1/v2 的 agent_thought_chunk / agent_thought 携带标准 ContentBlock（type:"text"），同时防御性兼容 type:"thinking"。 */
function toThoughtBlocks(blocks: unknown[]): AcpTextBlock[] {
    const result: AcpTextBlock[] = [];
    for (const block of blocks) {
        const candidate = block as { type?: string; text?: unknown; thinking?: unknown } | null | undefined;
        if (candidate?.type === "text" && typeof candidate.text === "string") result.push({ type: "thinking", text: candidate.text });
        else if (candidate?.type === "thinking" && typeof candidate.thinking === "string") result.push({ type: "thinking", text: candidate.thinking });
    }
    return result;
}

/** 一条 assistant 消息的聚合态：blocks 存全文（供 textNow），pending 存尚未落轨迹的新增块（支持交错消息不丢段、整条 upsert 不重复）。 */
interface MessageDraft {
    blocks: AcpTextBlock[];
    pending: AcpTextBlock[];
    lastEmitted: AcpTextBlock[];
    everFlushed: boolean;
    append(blocks: AcpTextBlock[]): void;
    replace(blocks: AcpTextBlock[]): void;
    takePending(): AcpTextBlock[];
}

function appendMerged(target: AcpTextBlock[], blocks: AcpTextBlock[]): void {
    for (const block of blocks) {
        const last = target.at(-1);
        if (last && last.type === block.type) last.text += block.text;
        else target.push({ ...block });
    }
}

function createDraft(): MessageDraft {
    return {
        blocks: [],
        pending: [],
        lastEmitted: [],
        everFlushed: false,
        append(blocks) {
            appendMerged(this.blocks, blocks);
            appendMerged(this.pending, blocks);
        },
        replace(blocks) {
            // 先合并相邻同类块（避免多块 text 拆分导致 post-flush 去重失效而重复输出）
            const copy: AcpTextBlock[] = [];
            appendMerged(copy, blocks);
            this.blocks = copy;
            if (!copy.length) {
                // 清空（v2 content: null / []）：同时重置 lastEmitted/everFlushed，防止后续同号重写被旧前缀误截断
                this.pending = [];
                this.lastEmitted = [];
                this.everFlushed = false;
                return;
            }
            if (!this.everFlushed) {
                this.pending = copy.map((block) => ({ ...block }));
                return;
            }
            // 已交出过部分内容后再收到同号整条替换（如 v2 upsert 补全尾部，含单块与多块场景）：只交未发出的增量，避免轨迹重复
            if (this.lastEmitted.length > 0 && copy.length >= this.lastEmitted.length) {
                const lastIdx = this.lastEmitted.length - 1;
                let prefixMatched = true;
                for (let i = 0; i < lastIdx; i++) {
                    if (copy[i].type !== this.lastEmitted[i].type || copy[i].text !== this.lastEmitted[i].text) {
                        prefixMatched = false;
                        break;
                    }
                }
                if (prefixMatched && copy[lastIdx].type === this.lastEmitted[lastIdx].type && copy[lastIdx].text.startsWith(this.lastEmitted[lastIdx].text)) {
                    const delta: AcpTextBlock[] = [];
                    const suffix = copy[lastIdx].text.slice(this.lastEmitted[lastIdx].text.length);
                    if (suffix) delta.push({ type: copy[lastIdx].type, text: suffix });
                    for (let i = lastIdx + 1; i < copy.length; i++) delta.push({ ...copy[i] });
                    this.pending = delta;
                    return;
                }
            }
            this.pending = copy.map((block) => ({ ...block }));
        },
        takePending() {
            if (!this.pending.length) return [];
            const out = this.pending.map((block) => ({ ...block }));
            this.pending = [];
            this.everFlushed = true;
            this.lastEmitted = this.blocks.map((block) => ({ ...block }));
            return out;
        },
    };
}

/** 从 session/new 应答里读可选项（优先标准 configOptions，v1 叫 id、v2 叫 configId；无 configOptions 模型项时兜底旧版 v1 models.availableModels）。 */
export function readSessionOptions(raw: unknown): AcpSessionOptions {
    const response = (raw ?? {}) as {
        models?: { currentModelId?: string; availableModels?: { modelId?: string; id?: string; name?: string }[] } | null;
        modes?: { currentModeId?: string; availableModes?: { id?: string; name?: string }[] } | null;
        configOptions?: unknown;
    };
    const optionItems: { key: string; name: string; category?: string | null; type?: string; currentValue?: unknown; options?: unknown }[] = [];
    if (Array.isArray(response.configOptions)) {
        for (const item of response.configOptions) {
            const record = (item ?? {}) as Record<string, unknown>;
            const key = record.configId ?? record.id;
            if (typeof key !== "string") continue;
            optionItems.push({
                key,
                name: typeof record.name === "string" ? record.name : key,
                category: typeof record.category === "string" ? record.category : undefined,
                type: typeof record.type === "string" ? record.type : undefined,
                currentValue: record.currentValue,
                options: record.options,
            });
        }
    }
    const selectValues = (item: (typeof optionItems)[number]): AcpOptionChoice[] => {
        if (!Array.isArray(item.options)) return [];
        const extract = (option: unknown): AcpOptionChoice[] => {
            const record = (option ?? {}) as { value?: unknown; name?: unknown; options?: unknown };
            // 协议支持平铺（Ungrouped）与分组（Grouped：{ group, name, options: [...] }）两种形态（对齐 Zed config_options.rs）
            if (Array.isArray(record.options)) return record.options.flatMap(extract);
            return typeof record.value === "string" ? [{ id: record.value, name: typeof record.name === "string" ? record.name : record.value }] : [];
        };
        return item.options.flatMap(extract);
    };
    const modes = response.modes?.availableModes?.flatMap((mode) => (typeof mode?.id === "string" ? [{ id: mode.id, name: mode.name ?? mode.id }] : [])) ?? [];
    const modeItem = optionItems.find((item) => item.category === "mode" && item.type === "select");
    const modelItem = optionItems.find((item) => item.category === "model" && item.type === "select");
    const thoughtItem =
        optionItems.find((item) => item.category === "thought_level" && item.type === "select") ??
        optionItems.find((item) => item.key === "thought_level" && item.type === "select");

    const configModels = modelItem ? selectValues(modelItem) : [];
    const configModes = modeItem ? selectValues(modeItem) : [];
    const useConfigModes = Boolean(modeItem && configModes.length > 0);
    const legacyModelsList =
        response.models?.availableModels?.flatMap((item) => {
            const id = typeof item?.modelId === "string" ? item.modelId : typeof item?.id === "string" ? item.id : undefined;
            return id ? [{ id, name: typeof item?.name === "string" && item.name ? item.name : id }] : [];
        }) ?? [];
    const useLegacyModels = !modelItem && legacyModelsList.length > 0;

    return {
        models: useLegacyModels ? legacyModelsList : configModels,
        currentModel: useLegacyModels
            ? typeof response.models?.currentModelId === "string"
                ? response.models.currentModelId
                : undefined
            : modelItem && typeof modelItem.currentValue === "string"
              ? modelItem.currentValue
              : undefined,
        thoughtLevels: thoughtItem ? selectValues(thoughtItem) : [],
        currentThoughtLevel: thoughtItem && typeof thoughtItem.currentValue === "string" ? thoughtItem.currentValue : undefined,
        // 标准 configOptions(category=mode) 优先，兼容同时报 modes 与 configOptions 的 v2/双栈 agent；无 modeItem 时兜底独立 modes
        modes: useConfigModes ? configModes : modes,
        currentModeId: useConfigModes
            ? typeof modeItem!.currentValue === "string"
                ? modeItem!.currentValue
                : response.modes?.currentModeId
            : (response.modes?.currentModeId ?? (modeItem && typeof modeItem.currentValue === "string" ? modeItem.currentValue : undefined)),
        modelConfigId: useLegacyModels ? undefined : modelItem?.key,
        thoughtLevelConfigId: thoughtItem?.key,
        modeConfigId: modeItem?.key,
        ...(useLegacyModels ? { legacyModels: true } : {}),
    };
}

/** 合并最新一帧完整 configOptions 到已有会话选项（set_config_option 应答 / config_option_update 通知共用）。 */
export function mergeSessionOptions(prev: AcpSessionOptions, rawConfigOptions: unknown): AcpSessionOptions {
    if (!Array.isArray(rawConfigOptions)) return prev;
    const refreshed = readSessionOptions({ configOptions: rawConfigOptions });
    return {
        models: refreshed.modelConfigId
            ? refreshed.models
            : prev.legacyModels
              ? prev.models
              : refreshed.models.length
                ? refreshed.models
                : prev.models,
        currentModel: refreshed.modelConfigId
            ? refreshed.currentModel
            : prev.legacyModels
              ? prev.currentModel
              : (refreshed.currentModel ?? prev.currentModel),
        // configOptions 是完整清单：新清单里已消失的 thought_level 不得从 prev 残留继承
        thoughtLevels: refreshed.thoughtLevels,
        currentThoughtLevel: refreshed.currentThoughtLevel,
        // 若 prev.modes 来自独立 v1 modes 字段（无 modeConfigId），configOptions 不含它时保留 prev；若原本来自 configOptions 则按新清单刷新
        modes: refreshed.modeConfigId ? refreshed.modes : prev.modeConfigId ? [] : prev.modes,
        currentModeId: refreshed.modeConfigId ? refreshed.currentModeId : prev.modeConfigId ? undefined : prev.currentModeId,
        modelConfigId: refreshed.modelConfigId ?? (prev.legacyModels ? undefined : prev.modelConfigId),
        thoughtLevelConfigId: refreshed.thoughtLevelConfigId,
        modeConfigId: refreshed.modeConfigId,
        ...(refreshed.modelConfigId ? {} : prev.legacyModels ? { legacyModels: true } : {}),
    };
}

/**
 * 轻量探测一条已握手连接的会话可选项：建一次临时 session/new 读 configOptions / models / modes，
 * 随后立刻关闭并释放，绝不泄漏会话。若对端要求先登录（-32000）则标记 authRequired=true 而不抛错。
 */
export async function probeConnectionOptions(
    connection: Pick<AcpConnection, "context">,
    cwd: string,
    timeoutMs = 15_000,
): Promise<{ options?: AcpSessionOptions; authRequired?: boolean }> {
    const closeTemp = async (temp: AcpActiveSession) => {
        try {
            await withTimeout(
                connection.context.request("session/close", { sessionId: temp.sessionId }),
                CLOSE_TIMEOUT_MS,
                `session/close ${temp.sessionId}`,
            );
        } catch {
            /* session/close 是可选能力，不支持或超时按已关闭处理 */
        } finally {
            temp.dispose();
        }
    };
    let timer: NodeJS.Timeout | undefined;
    let session: AcpActiveSession | undefined;
    try {
        const startPromise = connection.context.buildSession(cwd).start();
        const raced = await Promise.race([
            startPromise.then((started) => ({ kind: "ok" as const, session: started })),
            new Promise<{ kind: "timeout" }>((resolve) => {
                timer = setTimeout(() => resolve({ kind: "timeout" }), timeoutMs);
            }),
        ]);
        clearTimeout(timer);
        if (raced.kind === "timeout") {
            void startPromise.then((lateSession) => closeTemp(lateSession)).catch(() => {});
            return {};
        }
        session = raced.session;
        return { options: readSessionOptions(session.newSessionResponse) };
    } catch (error) {
        clearTimeout(timer);
        const code = (error as { code?: unknown } | null)?.code;
        if (code === -32000) return { authRequired: true };
        return {};
    } finally {
        clearTimeout(timer);
        if (session) await closeTemp(session);
    }
}

/** 在选项表里按 id 或显示名找一项（不分大小写）。 */
function findOption(options: { id: string; name: string }[], wanted: string | undefined): { id: string; name: string } | undefined {
    if (!wanted) return undefined;
    const needle = wanted.trim().toLowerCase();
    return options.find((item) => item.id.toLowerCase() === needle) ?? options.find((item) => item.name.toLowerCase() === needle);
}

export class AcpSessionPool {
    private readonly slots = new Map<string, AgentSlot>();
    private readonly optionsByAlias = new Map<string, AcpClientOptions>();
    /** 建槽中的 promise：并发首连共用同一个，否则每个调用各拉一个子进程。 */
    private readonly connecting = new Map<string, Promise<AgentSlot>>();
    /** 建槽中的取消控制器：closeAll / restartSlot 立即中止在途握手并阻止 v2→v1 回退。 */
    private readonly connectingAborts = new Map<string, AbortController>();
    /** 握手期在途子进程的同步强杀回调集合：保证 process.once("exit") 触发 killAllSync 时不漏杀仍在握手中的子进程。 */
    private readonly connectingKillSyncs = new Set<(options?: KillSyncOptions) => void>();
    private readonly breakers = new Map<string, Breaker>();
    private readonly lastErrors = new Map<string, AcpSlotInfo["lastError"]>();
    /** 每次 closeAll 递增：用于拦截正在建槽中（connecting）的连接在 closeAll 之后落槽泄漏子进程。 */
    private closeGeneration = 0;
    /** 每个 alias 的重启代际（restartSlot 时递增）：用于拦截在途 connectSlot 在重启后晚到落槽并覆盖新配置。 */
    private readonly slotGenerations = new Map<string, number>();
    private idleTimeoutMs: number;
    private promptTimeoutMs: number;
    private stallTimeoutMs: number;
    private handshakeTimeoutMs: number;
    private sweepTimer: NodeJS.Timeout | undefined;
    private sweeping = false;
    private readonly breaker: { threshold: number; cooldownMs: number };

    constructor(private readonly options: AcpPoolOptions = {}) {
        this.idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
        this.promptTimeoutMs = options.promptTimeoutMs ?? DEFAULT_PROMPT_TIMEOUT_MS;
        this.stallTimeoutMs = options.stallTimeoutMs ?? DEFAULT_STALL_TIMEOUT_MS;
        this.handshakeTimeoutMs = options.handshakeTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS;
        this.breaker = { ...DEFAULT_BREAKER, ...options.circuitBreaker };
    }

    /** 热更新超时参数并重新调度后台闲置清扫器（保存设置后无需重启即可生效）。 */
    updateConfig(next: { idleTimeoutMs?: number; promptTimeoutMs?: number; stallTimeoutMs?: number; handshakeTimeoutMs?: number }): void {
        if (next.idleTimeoutMs !== undefined) this.idleTimeoutMs = next.idleTimeoutMs;
        if (next.promptTimeoutMs !== undefined) this.promptTimeoutMs = next.promptTimeoutMs;
        if (next.stallTimeoutMs !== undefined) this.stallTimeoutMs = next.stallTimeoutMs;
        if (next.handshakeTimeoutMs !== undefined) this.handshakeTimeoutMs = next.handshakeTimeoutMs;
        this.rescheduleSweepTimer();
    }

    private resolveSweepIntervalMs(): number {
        if (this.idleTimeoutMs <= 0) return 0;
        if (this.options.sweepIntervalMs !== undefined) return Math.max(0, this.options.sweepIntervalMs);
        return Math.min(Math.max(Math.floor(this.idleTimeoutMs / 4), 10_000), 60_000);
    }

    private stopSweepTimer(): void {
        if (!this.sweepTimer) return;
        clearInterval(this.sweepTimer);
        this.sweepTimer = undefined;
    }

    private ensureSweepTimer(): void {
        if (this.sweepTimer || this.slots.size === 0) return;
        const intervalMs = this.resolveSweepIntervalMs();
        if (intervalMs <= 0) return;
        this.sweepTimer = setInterval(() => {
            void this.sweepAllIdle();
        }, intervalMs);
        this.sweepTimer.unref?.();
    }

    private rescheduleSweepTimer(): void {
        this.stopSweepTimer();
        this.ensureSweepTimer();
    }

    /** 有界关闭底层连接：超时或同步/异步抛错均降级记日志，防止清扫器 sweeping 永久卡死。 */
    private async closeConnectionBounded(alias: string, connection: AcpConnection, timeoutMs = CONNECTION_CLOSE_TIMEOUT_MS): Promise<void> {
        try {
            await withTimeout(
                Promise.resolve().then(() => connection.close()),
                timeoutMs,
                `connection.close ${alias}`,
            );
        } catch (error) {
            getAcpContext().log.warn(`[acp-agents] ${alias} 关闭连接未按时完成（忽略）：${error instanceof Error ? error.message : String(error)}`);
        }
    }

    /** 主动清扫全部槽中的过期会话，并回收已无任何会话且闲置超时的空槽子进程。 */
    private async sweepAllIdle(): Promise<void> {
        if (this.sweeping) return;
        if (this.idleTimeoutMs <= 0 || this.slots.size === 0) {
            if (this.slots.size === 0) this.stopSweepTimer();
            return;
        }
        this.sweeping = true;
        try {
            const entries = [...this.slots.entries()];
            for (const [alias, slot] of entries) {
                if (this.slots.get(alias) !== slot) continue;
                await this.sweepIdle(alias, slot);
                if (this.slots.get(alias) !== slot || this.idleTimeoutMs <= 0) continue;
                if (
                    slot.sessions.size === 0 &&
                    slot.chains.size === 0 &&
                    slot.inFlightOps === 0 &&
                    Date.now() - slot.lastActivityAt > this.idleTimeoutMs
                ) {
                    // 先从 slots 摘除再关闭，确保 exited 回调视为本端正常回收、不记入 lastErrors
                    this.slots.delete(alias);
                    slot.capabilities?.dispose();
                    await this.closeConnectionBounded(alias, slot.connection);
                    getAcpContext().log.info(`[acp-agents] ${alias} 闲置超过 ${humanizeMs(this.idleTimeoutMs)}，已回收子进程`);
                    this.notifySlot(alias);
                }
            }
        } finally {
            this.sweeping = false;
            if (this.slots.size === 0) this.stopSweepTimer();
        }
    }

    /** 登记一个 alias 的启动参数（重复登记覆盖）。 */
    register(alias: string, options: AcpClientOptions): void {
        this.optionsByAlias.set(alias, options);
    }

    /** alias 是否已登记。 */
    has(alias: string): boolean {
        return this.optionsByAlias.has(alias);
    }

    /** 已登记的 alias（登记顺序）。 */
    aliases(): string[] {
        return [...this.optionsByAlias.keys()];
    }

    /** 全部槽的运行态快照（含登记了但还没连过的）。 */
    listSlots(): AcpSlotInfo[] {
        return this.aliases().map((alias) => {
            const slot = this.slots.get(alias);
            const openUntil = this.breakers.get(alias)?.openUntil ?? 0;
            const base = {
                alias,
                authMethods: [] as AcpAuthMethod[],
                ...(openUntil > Date.now() ? { breakerOpenUntil: openUntil } : {}),
                lastError: this.lastErrors.get(alias),
            };
            if (!slot) return { ...base, state: this.connecting.has(alias) ? ("connecting" as const) : ("disconnected" as const), sessions: 0, busySessions: 0 };
            const sessions = [...slot.sessions.values()];
            return {
                ...base,
                state: "ready" as const,
                protocol: slot.connection.protocol,
                agentInfo: slot.connection.agentInfo,
                authMethods: slot.connection.authMethods,
                promptCapabilities: slot.connection.promptCapabilities,
                pid: slot.connection.pid,
                sessions: sessions.length,
                busySessions: sessions.filter((pooled) => pooled.busy).length,
            };
        });
    }

    /** 已登记的 alias 启动配置（只读；供 auth.ts 回退命令复用 cwd/env）。 */
    launchOptions(alias: string): AcpClientOptions | undefined {
        return this.optionsByAlias.get(alias);
    }

    /** 包裹在途槽级操作（openSession / probe / logout / request），防止空槽在长操作期间被后台清扫器误杀。 */
    private async withSlotOp<T>(slot: AgentSlot, fn: () => Promise<T>): Promise<T> {
        slot.inFlightOps += 1;
        slot.lastActivityAt = Date.now();
        try {
            return await fn();
        } finally {
            slot.inFlightOps = Math.max(0, slot.inFlightOps - 1);
            slot.lastActivityAt = Date.now();
        }
    }

    /** 同步兜底强杀全部在册 agent 子进程（含握手期在途子进程）与终端（供 Node process.once("exit") 调用，不依赖异步 Promise）。 */
    killAllSync(options: KillSyncOptions = {}): void {
        this.closeGeneration += 1;
        // 先同步强杀握手期在途子进程（透传 options 供平台/测试桩注入），再 abort 控制器阻止后续重试或 v2→v1 回退
        const inFlightKills = [...this.connectingKillSyncs];
        this.connectingKillSyncs.clear();
        for (const killInFlight of inFlightKills) {
            try {
                killInFlight(options);
            } catch {
                /* 进程可能已退出 */
            }
        }
        for (const controller of this.connectingAborts.values()) controller.abort();
        this.connectingAborts.clear();
        this.connecting.clear();
        this.stopSweepTimer();
        const entries = [...this.slots.entries()];
        this.slots.clear();
        for (const [, slot] of entries) {
            for (const pooled of slot.sessions.values()) {
                try {
                    pooled.session.dispose();
                } catch {
                    /* ignore */
                }
            }
            try {
                if (slot.capabilities?.killAllSync) slot.capabilities.killAllSync();
                else slot.capabilities?.dispose();
            } catch {
                /* ignore */
            }
            try {
                if (slot.connection.killSync) {
                    slot.connection.killSync(options);
                } else if (typeof slot.connection.pid === "number" && slot.connection.pid > 0) {
                    const pid = slot.connection.pid;
                    killChildProcessSync(
                        {
                            pid,
                            kill: (signal) => {
                                process.kill(pid, signal);
                                return true;
                            },
                        },
                        { ...options, detachedPosixGroup: true },
                    );
                }
            } catch {
                /* 进程可能已退出 */
            }
        }
    }

    /** 关闭全部 agent 子进程（进程退出/扩展停用时调用；子进程一死，agent 侧会话随之消失）。 */
    async closeAll(): Promise<void> {
        this.closeGeneration += 1;
        const affected = new Set<string>([...this.slots.keys(), ...this.connecting.keys()]);
        for (const controller of this.connectingAborts.values()) controller.abort();
        this.connectingAborts.clear();
        this.connecting.clear();
        this.stopSweepTimer();
        const closing: Promise<unknown>[] = [];
        for (const [alias, slot] of this.slots) {
            this.slots.delete(alias);
            for (const pooled of slot.sessions.values()) pooled.session.dispose();
            slot.capabilities?.dispose();
            closing.push(this.closeConnectionBounded(alias, slot.connection));
        }
        await Promise.all(closing);
        for (const alias of affected) this.notifySlot(alias);
    }

    /** 手动重置指定 alias 的熔断器与最近错误记录（让后续调用或连通性测试立刻放行）。 */
    resetBreaker(alias: string): void {
        const existing = this.breakers.get(alias);
        if (existing) {
            existing.failures = 0;
            existing.openUntil = 0;
            existing.probing = false;
        }
        const hadBreaker = this.breakers.delete(alias);
        const hadError = this.lastErrors.delete(alias);
        if (hadBreaker || hadError) this.notifySlot(alias);
    }

    /** 测试与指定 alias 的连接：重置熔断后按需拉起并完成 ACP initialize 握手；probeOptions=true 时顺带探测模型/思考深度/模式清单。 */
    async testConnection(
        alias: string,
        opts?: { probeOptions?: boolean; cwd?: string },
    ): Promise<{
        protocol: AcpProtocol;
        agentInfo: AcpAgentInfo;
        authMethods: AcpAuthMethod[];
        promptCapabilities: AcpPromptCapabilities;
        options?: AcpSessionOptions;
        authRequired?: boolean;
    }> {
        if (!this.optionsByAlias.has(alias)) throw new AcpPromptError(`agent「${alias}」未登记`, "other", alias);
        this.resetBreaker(alias);
        const slot = await this.slotFor(alias);
        let probe: { options?: AcpSessionOptions; authRequired?: boolean } | undefined;
        if (opts?.probeOptions) {
            const probeCwd = opts.cwd || this.optionsByAlias.get(alias)?.cwd || process.cwd();
            const probeTimeoutMs = this.handshakeTimeoutMs > 0 ? Math.min(this.handshakeTimeoutMs, 15_000) : 15_000;
            probe = await this.withSlotOp(slot, () => probeConnectionOptions(slot.connection, probeCwd, probeTimeoutMs));
            if (probe.options) this.notifyOptions(alias, probe.options);
        }
        return {
            protocol: slot.connection.protocol,
            agentInfo: slot.connection.agentInfo,
            authMethods: slot.connection.authMethods,
            promptCapabilities: slot.connection.promptCapabilities,
            ...(probe?.options ? { options: probe.options } : {}),
            ...(probe?.authRequired !== undefined ? { authRequired: probe.authRequired } : {}),
        };
    }

    /** 登出（仅 v2：v1 协议没有 auth/logout）。成功后 agent 侧凭据失效；连接保持。 */
    async logout(alias: string): Promise<void> {
        const slot = await this.slotFor(alias);
        if (slot.connection.protocol !== "v2") throw new AcpPromptError(`agent「${alias}」走的是 ACP v1，协议没有登出方法；请在 agent 自己的配置里退出。`, "other", alias);
        await this.withSlotOp(slot, () => slot.connection.context.request("auth/logout", {}));
    }

    /** 向该 agent 发一个请求（登录的 authenticate / auth/login 等；方法名必须是该协议版本里存在的）。 */
    async request(alias: string, method: string, params: unknown): Promise<unknown> {
        const slot = await this.slotFor(alias);
        return this.withSlotOp(slot, () => slot.connection.context.request(method, params));
    }

    /**
     * 登录用：重置熔断后连上 agent（必要时拉起）并给出协议版本、登录方式与启动配置。
     * agent 需要登录时 initialize 通常仍能完成（Antigravity 如此），所以拿登录方式不要求已登录。
     */
    async loginHandle(alias: string): Promise<{ protocol: AcpProtocol; authMethods: AcpAuthMethod[]; launch: AcpClientOptions }> {
        if (!this.optionsByAlias.has(alias)) throw new AcpPromptError(`agent「${alias}」未登记`, "other", alias);
        this.resetBreaker(alias);
        const slot = await this.slotFor(alias);
        return { protocol: slot.connection.protocol, authMethods: slot.connection.authMethods, launch: this.optionsByAlias.get(alias)! };
    }

    private slotGenerationOf(alias: string): number {
        return this.slotGenerations.get(alias) ?? 0;
    }

    /** 取或建该 alias 的槽（子进程连接）；并发首连共用同一个建槽 promise；熔断在这里判。 */
    private async slotFor(alias: string): Promise<AgentSlot> {
        if (!this.optionsByAlias.has(alias)) throw new AcpPromptError(`agent「${alias}」未登记`, "other", alias);
        const existing = this.slots.get(alias);
        if (existing) {
            existing.lastActivityAt = Date.now();
            return existing;
        }
        const pending = this.connecting.get(alias);
        if (pending) return pending;
        const breaker = this.breakers.get(alias) ?? { failures: 0, openUntil: 0, probing: false };
        if (breaker.openUntil > Date.now()) {
            // 熔断打开：不再拉子进程（拉了也是再等一次握手超时），直接告诉调用方稍后再来
            const lastError = this.lastErrors.get(alias)?.message ?? "";
            throw new AcpPromptError(
                `agent「${alias}」连续 ${this.breaker.threshold} 次连接失败，已暂停到 ${humanizeMs(breaker.openUntil - Date.now())}后${lastError ? `（最近一次：${lastError}）` : ""}。请稍后重试，或先用 acp_status 查看状态。`,
                "circuit-open",
                alias,
            );
        }
        const created = this.connectSlot(alias);
        this.connecting.set(alias, created);
        this.notifySlot(alias);
        try {
            return await created;
        } finally {
            if (this.connecting.get(alias) === created) {
                this.connecting.delete(alias);
                if (!this.slots.has(alias)) this.notifySlot(alias);
            }
        }
    }

    private async connectSlot(alias: string): Promise<AgentSlot> {
        const closeGen = this.closeGeneration;
        const slotGen = this.slotGenerationOf(alias);
        const connectAbort = new AbortController();
        this.connectingAborts.set(alias, connectAbort);
        const breaker = this.breakers.get(alias) ?? { failures: 0, openUntil: 0, probing: false };
        this.breakers.set(alias, breaker);
        // 冷却期满后的第一次连接是「半开」试探：它失败就立刻重新熔断
        breaker.probing = breaker.openUntil > 0;
        breaker.openUntil = 0;
        const registered = this.optionsByAlias.get(alias)!;
        const setup = this.options.capabilities?.(alias);
        const wanted = setup && (setup.fs || setup.terminal) ? setup : undefined;
        // 槽对象先建（连接成功后补上 connection）：终端事件的回调要按 sessionId 在槽内找在途的那一轮
        const slot: AgentSlot = {
            connection: undefined as unknown as AcpConnection,
            sessions: new Map(),
            chains: new Map(),
            lastActivityAt: Date.now(),
            inFlightOps: 0,
        };
        // fs / terminal 的处理器：v1 声明了能力就必须挂（见 client-capabilities.ts）；v2 的方法表里没有它们，不能挂。
        // 允许目录按 sessionId 隔离（fail-closed：带了 sessionId 但未命中任何活跃会话返回空集，不放大到全槽并集）；
        // 省略 sessionId 时退回 setup 给的目录（有的 agent 在 session/new 之前就会读文件）。
        // 终端输出按发起它的会话路由回在途的那一轮
        const findSessionById = (sessionId: string): PooledSession | undefined => {
            for (const item of slot.sessions.values()) {
                if (item.session.sessionId === sessionId) return item;
            }
            return undefined;
        };
        const capabilities = wanted
            ? createClientCapabilities({
                  allowedDirs: (sessionId?: string) => {
                      if (sessionId) {
                          const pooled = findSessionById(sessionId);
                          return pooled ? [...pooled.accessDirs] : [];
                      }
                      return wanted.allowedDirs(sessionId);
                  },
                  onTerminalEvent: (event) => {
                      const pooled = event.sessionId ? findSessionById(event.sessionId) : undefined;
                      // 退出是收尾信号、不是输出：只把输出流给那一轮；两种事件都照常通知 setup 的回调
                      if (pooled?.activeEvents && event.type === "output") pooled.activeEvents({ kind: "terminal", terminalId: event.terminalId, data: event.data });
                      wanted.onTerminalEvent?.(event);
                  },
              })
            : undefined;
        let activeInFlightKillSync: ((options?: KillSyncOptions) => void) | undefined;
        const clearInFlightKillSync = () => {
            if (activeInFlightKillSync) {
                this.connectingKillSyncs.delete(activeInFlightKillSync);
                activeInFlightKillSync = undefined;
            }
        };
        try {
            const connection = await connectAcpAgent({
                ...registered,
                handshakeTimeoutMs: registered.handshakeTimeoutMs ?? this.handshakeTimeoutMs,
                onPermission: this.options.onPermission,
                onFrame: this.options.onFrame ? (dir, payload) => this.options.onFrame?.(alias, dir, payload) : registered.onFrame,
                isFrameObserved: this.options.isFrameObserved ?? registered.isFrameObserved,
                onStderrLine: (line) => this.options.onStderrLine?.(alias, line),
                capabilities: wanted ? { fs: wanted.fs, terminal: wanted.terminal, authTerminal: registered.capabilities?.authTerminal } : registered.capabilities,
                extendV1App: capabilities ? (app) => capabilities.register(app) : undefined,
                signal: connectAbort.signal,
                onInFlightKillSync: (fn) => {
                    clearInFlightKillSync();
                    if (fn) {
                        activeInFlightKillSync = fn;
                        this.connectingKillSyncs.add(fn);
                    }
                },
            })
                .catch((error: unknown) => {
                    clearInFlightKillSync();
                    capabilities?.dispose();
                    const wasProbing = breaker.probing;
                    breaker.probing = false;
                    if (this.closeGeneration !== closeGen || this.slotGenerationOf(alias) !== slotGen) {
                        const reason = this.closeGeneration !== closeGen ? "关闭" : "重启";
                        throw new AcpPromptError(
                            `agent「${alias}」在建连期间已被${reason}`,
                            "connection-closed",
                            alias,
                            error instanceof AcpLoadError ? error : undefined,
                        );
                    }
                    if (!(error instanceof AcpLoadError)) throw error;
                    if (this.breakers.get(alias) === breaker) {
                        // auth-required 是业务待登录态而非进程/通道故障：不计入熔断也不触发熔断打开
                        if (error.kind !== "auth-required") {
                            breaker.failures = wasProbing ? this.breaker.threshold : breaker.failures + 1;
                            if (breaker.failures >= this.breaker.threshold) {
                                breaker.openUntil = Date.now() + this.breaker.cooldownMs;
                                breaker.failures = 0;
                                getAcpContext().log.warn(`[acp-agents] ${alias} 连续 ${this.breaker.threshold} 次连接失败，熔断 ${humanizeMs(this.breaker.cooldownMs)}`);
                            }
                        }
                        this.lastErrors.set(alias, { kind: error.kind, message: error.message, at: Date.now() });
                    }
                    throw new AcpPromptError(error.message, error.kind, alias, error);
                })
                .finally(() => {
                    if (this.connectingAborts.get(alias) === connectAbort) this.connectingAborts.delete(alias);
                });
            if (this.closeGeneration !== closeGen || this.slotGenerationOf(alias) !== slotGen) {
                capabilities?.dispose();
                await this.closeConnectionBounded(alias, connection);
                clearInFlightKillSync();
                const reason = this.closeGeneration !== closeGen ? "关闭" : "重启";
                throw new AcpPromptError(`agent「${alias}」在建连期间已被${reason}`, "connection-closed", alias);
            }
            slot.connection = connection;
            slot.capabilities = capabilities;
            slot.lastActivityAt = Date.now();
            this.slots.set(alias, slot);
            clearInFlightKillSync();
            this.ensureSweepTimer();
            breaker.failures = 0;
            breaker.openUntil = 0;
            breaker.probing = false;
            this.lastErrors.delete(alias);
            // 崩溃自愈：进程一退出（非本端正常关闭）槽即作废——在途调用的请求会因连接关闭被拒，
            // 之后的调用重新拉起；agent 侧会话随进程消失，续接会得到「不存在或已回收」
            void connection.exited.then((exit) => {
                if (this.slots.get(alias) !== slot) return;
                this.slots.delete(alias);
                if (this.slots.size === 0) this.stopSweepTimer();
                for (const pooled of slot.sessions.values()) pooled.session.dispose();
                slot.capabilities?.dispose();
                const why = exit.signal ? `signal ${exit.signal}` : `code ${exit.code}`;
                this.lastErrors.set(alias, { kind: "connection-closed", message: `agent 进程已退出（${why}）`, at: Date.now() });
                getAcpContext().log.warn(`[acp-agents] ${alias} 进程退出（${why}），下次调用将重新拉起；已有会话上下文丢失`);
                this.notifySlot(alias);
            });
            this.notifySlot(alias);
            return slot;
        } finally {
            clearInFlightKillSync();
        }
    }

    private notifySlot(alias: string): void {
        if (!this.options.onSlotChange) return;
        try {
            this.options.onSlotChange(this.listSlots().find((info) => info.alias === alias) ?? { alias, state: "disconnected", authMethods: [], sessions: 0, busySessions: 0 });
        } catch (error) {
            getAcpContext().log.warn(`[acp-agents] onSlotChange 回调抛出（忽略）：${error instanceof Error ? error.message : String(error)}`);
        }
    }

    /**
     * 执行一轮 prompt。不带 sessionId：新开 session，直接执行（不等任何调用）；
     * 带 sessionId：排在该 session 在途的一轮之后执行，上下文连续。
     */
    async prompt(alias: string, input: PromptInput): Promise<PromptOutcome> {
        if (!this.optionsByAlias.has(alias)) throw new AcpPromptError(`agent「${alias}」未登记`, "other", alias);
        const cancelledOutcome = (cwd = input.cwd): PromptOutcome => ({
            text: "",
            stopReason: "cancelled",
            cancelled: true,
            sessionId: input.sessionId ?? "",
            turn: 0,
            cwd,
        });
        // 入口预中止短路：避免已取消的调用白拉子进程或空等握手超时
        if (input.abortSignal.aborted) return cancelledOutcome();

        const slotPromise = this.slotFor(alias);
        // 防止在途建连因本调用中止提前返回后晚点拒绝触发未捕获异常
        slotPromise.catch(() => undefined);
        const slotRaced = await raceAbort(slotPromise, input.abortSignal);
        if (slotRaced.aborted) return cancelledOutcome();
        const slot = slotRaced.value;

        // 先清扫再定位：刚被回收的 session 按「不存在」处理，而不是续到半死句柄上
        if (this.idleTimeoutMs > 0) {
            const sweepPromise = this.sweepIdle(alias, slot);
            sweepPromise.catch(() => undefined);
            const sweepRaced = await raceAbort(sweepPromise, input.abortSignal);
            if (sweepRaced.aborted) return cancelledOutcome();
        }
        if (!input.sessionId) return this.runPrompt(alias, slot, input);

        const key = sessionKey(input.ownerKey, input.sessionId);
        const pooled = slot.sessions.get(key);
        if (!pooled) throw new AcpPromptError(unknownSessionMessage(input.sessionId, this.idleTimeoutMs), "unknown-session", alias);
        const previous = slot.chains.get(key) ?? Promise.resolve();
        const settledPrevious = previous.catch(() => undefined);
        // 串行化：本调用等前一轮完成（无论成败），链上不传播前一轮的异常；
        // 轮到自己时复核槽、会话与取消态（若排队期已中止则直接跳过 runPrompt，保持后续排队轮次严格串行不重叠）
        const run = settledPrevious.then(() => {
            if (input.abortSignal.aborted) return cancelledOutcome(pooled.cwd);
            if (this.slots.get(alias) !== slot) {
                throw new AcpPromptError(`agent「${alias}」的连接已断开或重启，已有会话上下文丢失，请不带 sessionId 重试。`, "connection-closed", alias);
            }
            if (slot.sessions.get(key) !== pooled) {
                throw new AcpPromptError(unknownSessionMessage(input.sessionId!, this.idleTimeoutMs), "unknown-session", alias);
            }
            return this.runPrompt(alias, slot, input, pooled);
        });
        // chainTail 仅用于串行化排队与清理，不得向外传播拒绝触发 UnhandledRejection
        const chainTail = run
            .catch(() => undefined)
            .finally(() => {
                if (slot.chains.get(key) === chainTail) slot.chains.delete(key);
            });
        slot.chains.set(key, chainTail);
        // 排队等待前一轮期间竞争 abortSignal：中止后立刻以 cancelled 返回，不阻塞调用方
        const queueRaced = await raceAbort(settledPrevious, input.abortSignal);
        if (queueRaced.aborted) return cancelledOutcome(pooled.cwd);
        return await run;
    }

    private async runPrompt(alias: string, slot: AgentSlot, input: PromptInput, pooled?: PooledSession): Promise<PromptOutcome> {
        const { abortSignal } = input;
        if (abortSignal.aborted) {
            return { text: "", stopReason: "cancelled", cancelled: true, sessionId: input.sessionId ?? "", turn: 0, cwd: input.cwd };
        }
        // 续接的 session 沿用创建时的 cwd（ACP session 与工作目录绑定）；新开按本次 cwd 建
        let target: PooledSession;
        try {
            const opened = pooled ?? (await this.openSession(alias, slot, input));
            if (!opened) {
                return { text: "", stopReason: "cancelled", cancelled: true, sessionId: input.sessionId ?? "", turn: 0, cwd: input.cwd };
            }
            target = opened;
        } catch (error) {
            throw await this.toPromptError(alias, slot, error);
        }
        const releaseNewSession = () => {
            if (pooled) return;
            const key = sessionKey(input.ownerKey, target.session.sessionId);
            if (slot.sessions.get(key) === target) slot.sessions.delete(key);
            if (this.slots.get(alias) !== slot) {
                target.session.dispose();
                return;
            }
            void this.closeSession(alias, slot, target);
        };
        target.busy = true;
        slot.lastActivityAt = Date.now();
        this.notifySlot(alias);
        try {
            let applied: boolean;
            try {
                applied = await this.applyOptions(alias, slot, target, input);
            } catch (error) {
                // 本轮新开的会话在 applyOptions 就失败时调用方拿不到 sessionId：主动摘除并关闭，防止孤儿会话常驻泄漏
                releaseNewSession();
                // 续接会话若远端已关闭/不存在，立即摘除本地句柄防止后续续接持续失败
                if (pooled && isSessionClosedError(error)) {
                    this.detachSession(slot, input.ownerKey, target);
                }
                throw await this.toPromptError(alias, slot, error, pooled ? target.session.sessionId : undefined);
            }
            // openSession / applyOptions 期间可能已被调用方中止：不再发出 session/prompt
            if (!applied || abortSignal.aborted) {
                if (!pooled) {
                    releaseNewSession();
                    return { text: "", stopReason: "cancelled", cancelled: true, sessionId: "", turn: 0, cwd: target.cwd, options: target.options };
                }
                return { text: "", stopReason: "cancelled", cancelled: true, sessionId: target.session.sessionId, turn: target.turns, cwd: target.cwd, options: target.options };
            }
            // v2：发新 prompt 前排空回合间残留的闲置 state_update(idle)，防止立即提前结束本轮
            if (slot.connection.protocol === "v2") {
                await this.drainStaleV2Updates(alias, target);
            }
            target.turns += 1;
            try {
                return await this.drive(alias, slot, target, input);
            } catch (error) {
                // 第 1 轮新会话 prompt 失败时调用方拿不到 sessionId：主动摘除并关闭，防止泄漏
                releaseNewSession();
                throw error;
            }
        } finally {
            target.busy = false;
            const now = Date.now();
            target.lastUsed = now;
            slot.lastActivityAt = now;
            this.notifySlot(alias);
        }
    }

    /** 排空 v2 会话在回合间收到的闲置状态更新（保留 config_option_update / current_mode_update / plan / plan_update / plan_removed），不阻断、不留 waiter、有界迭代。 */
    private async drainStaleV2Updates(alias: string, target: PooledSession): Promise<void> {
        for (let i = 0; i < MAX_DRAIN_UPDATES; i++) {
            const probe = new AbortController();
            const pending = target.session.nextUpdate(probe.signal);
            probe.abort();
            try {
                const msg = await pending;
                if (msg.kind !== "session_update") continue;
                const update = msg.update;
                if (update.sessionUpdate === "config_option_update") {
                    target.options = mergeSessionOptions(target.options, update.configOptions);
                    this.notifyOptions(alias, target.options);
                } else if (update.sessionUpdate === "current_mode_update" && typeof update.currentModeId === "string") {
                    target.options.currentModeId = update.currentModeId;
                    this.notifyOptions(alias, target.options);
                } else if (update.sessionUpdate === "plan" || update.sessionUpdate === "plan_update") {
                    recordPlanId(target.knownPlanIds, extractPlanId(update));
                } else if (update.sessionUpdate === "plan_removed") {
                    target.knownPlanIds.delete(extractPlanId(update));
                }
            } catch {
                break;
            }
        }
    }

    private controlOpTimeoutMs(): number {
        return this.handshakeTimeoutMs > 0 ? this.handshakeTimeoutMs : DEFAULT_HANDSHAKE_TIMEOUT_MS;
    }

    private async closeRawSession(alias: string, slot: AgentSlot, session: AcpActiveSession): Promise<void> {
        if (this.slots.get(alias) !== slot) {
            session.dispose();
            return;
        }
        try {
            await withTimeout(slot.connection.context.request("session/close", { sessionId: session.sessionId }), CLOSE_TIMEOUT_MS, `session/close ${session.sessionId}`);
        } catch {
            /* session/close 是可选能力或连接已关闭，按已释放处理 */
        } finally {
            session.dispose();
        }
    }

    private notifyOptions(alias: string, options: AcpSessionOptions): void {
        if (!this.options.onOptions) return;
        try {
            this.options.onOptions(alias, options);
        } catch (error) {
            getAcpContext().log.warn(`[acp-agents] onOptions 回调抛出（忽略）：${error instanceof Error ? error.message : String(error)}`);
        }
    }

    private async openSession(alias: string, slot: AgentSlot, input: PromptInput): Promise<PooledSession | undefined> {
        return this.withSlotOp(slot, async () => {
            const builder = slot.connection.context.buildSession(input.cwd);
            // SDK 要求附加目录是绝对路径：相对路径不传（传了整轮都失败），留痕即可
            const extra = (input.addDirs ?? []).filter((dir) => isAbsolute(dir));
            if (extra.length !== (input.addDirs ?? []).length) getAcpContext().log.warn(`[acp-agents] 忽略非绝对路径的附加目录：${(input.addDirs ?? []).filter((dir) => !isAbsolute(dir)).join(", ")}`);
            if (extra.length) builder.withAdditionalDirectories(extra);
            const timeoutMs = this.controlOpTimeoutMs();
            const startPromise = builder.start();
            const raced = await raceAbortAndTimeout(startPromise, input.abortSignal, timeoutMs);
            if (raced.kind === "aborted") {
                void startPromise.then((late) => this.closeRawSession(alias, slot, late)).catch(() => {});
                return undefined;
            }
            if (raced.kind === "timeout") {
                void startPromise.then((late) => this.closeRawSession(alias, slot, late)).catch(() => {});
                getAcpContext().log.warn(`[acp-agents] ${alias} session/new 超时（${timeoutMs}ms），判定槽卡住并重启`);
                if (this.slots.get(alias) === slot) void this.restartSlot(alias);
                throw new AcpPromptError(`agent「${alias}」创建会话（session/new）超时（${timeoutMs}ms），已重启 agent，请重试。`, "timeout", alias);
            }
            const session = raced.value;
            if (this.slots.get(alias) !== slot) {
                session.dispose();
                throw new AcpPromptError(`agent「${alias}」的连接已断开或重启，请重试。`, "connection-closed", alias);
            }
            if (input.abortSignal.aborted) {
                void this.closeRawSession(alias, slot, session);
                return undefined;
            }
            const options = readSessionOptions(session.newSessionResponse);
            this.notifyOptions(alias, options);
            const accessDirs = [input.cwd, ...extra];
            const pooled: PooledSession = { session, ownerKey: input.ownerKey, cwd: input.cwd, turns: 0, lastUsed: Date.now(), busy: false, options, accessDirs, knownPlanIds: new Set() };
            slot.sessions.set(sessionKey(input.ownerKey, session.sessionId), pooled);
            return pooled;
        });
    }

    /** 把本次要求的模式 / 模型 / 思考深度落到 agent 会话上（先切 model 再切 thoughtLevel，防止换模型后档位清单联动变化）。返回 false 表示期间被中止。 */
    private async applyOptions(alias: string, slot: AgentSlot, target: PooledSession, input: PromptInput): Promise<boolean> {
        const { sessionId } = target.session;
        // 不能把 context.request 解构出来：它是原型方法，离开 this 就拿不到连接
        const context = slot.connection.context;
        const protocol = slot.connection.protocol;
        const timeoutMs = this.controlOpTimeoutMs();
        const sendControl = async (label: string, run: () => Promise<unknown>): Promise<{ aborted: true } | { aborted: false; value: unknown }> => {
            const raced = await raceAbortAndTimeout(run(), input.abortSignal, timeoutMs);
            if (raced.kind === "aborted") return { aborted: true };
            if (raced.kind === "timeout") {
                getAcpContext().log.warn(`[acp-agents] ${alias} ${label} 超时（${timeoutMs}ms），判定槽卡住并重启`);
                if (this.slots.get(alias) === slot) void this.restartSlot(alias);
                throw new AcpPromptError(`agent「${alias}」${label}超时（${timeoutMs}ms），已重启 agent，请重试。`, "timeout", alias);
            }
            return { aborted: false, value: raced.value };
        };
        const setConfig = async (configId: string, value: string): Promise<boolean> => {
            // 两版的请求形状不同（SDK 2.12.1 schema 核实）：v1 直接带 value，v2 要带 type:"id"；应答两版都带更新后的 configOptions
            const res = await sendControl(`设置配置项（${configId}）`, () =>
                context.request("session/set_config_option", protocol === "v2" ? { sessionId, configId, type: "id", value } : { sessionId, configId, value }),
            );
            if (res.aborted) return false;
            const response = res.value as { configOptions?: unknown } | null | undefined;
            if (Array.isArray(response?.configOptions)) {
                target.options = mergeSessionOptions(target.options, response.configOptions);
            }
            return true;
        };
        if (input.mode) {
            const mode = findOption(target.options.modes, input.mode);
            if (!mode) {
                throw new AcpPromptError(
                    target.options.modes.length
                        ? `agent「${alias}」没有模式「${input.mode}」，可用：${target.options.modes.map((item) => item.id).join("、")}`
                        : `agent「${alias}」没有报告任何模式，无法切换到「${input.mode}」`,
                    "unknown-option",
                    alias,
                );
            }
            if (mode.id !== target.options.currentModeId) {
                if (target.options.modeConfigId) {
                    if (!(await setConfig(target.options.modeConfigId, mode.id))) return false;
                } else if (protocol === "v1") {
                    // 只在 v1 发：v2 的方法表里没有它，SDK 会直接拒绝
                    const res = await sendControl("切换模式（session/set_mode）", () => context.request("session/set_mode", { sessionId, modeId: mode.id }));
                    if (res.aborted) return false;
                } else {
                    // v2 没有 set_mode（方法表里没有它）：模式必须是配置项才切得动
                    throw new AcpPromptError(`agent「${alias}」在 ACP v2 下没有把模式作为配置项报告，无法切换到「${input.mode}」`, "unknown-option", alias);
                }
                target.options.currentModeId = mode.id;
                this.notifyOptions(alias, target.options);
            }
        }
        if (input.model) {
            const model = findOption(target.options.models, input.model);
            if (!model) {
                throw new AcpPromptError(
                    target.options.models.length
                        ? `agent「${alias}」没有模型「${input.model}」，可用：${target.options.models.map((item) => item.id).join("、")}`
                        : `agent「${alias}」没有报告可选模型，无法指定「${input.model}」`,
                    "unknown-option",
                    alias,
                );
            }
            if (model.id !== target.options.currentModel) {
                if (target.options.modelConfigId) {
                    if (!(await setConfig(target.options.modelConfigId, model.id))) return false;
                } else if (target.options.legacyModels && protocol === "v1") {
                    const res = await sendControl("切换模型（session/set_model）", () => context.request("session/set_model", { sessionId, modelId: model.id }));
                    if (res.aborted) return false;
                } else {
                    throw new AcpPromptError(`agent「${alias}」的模型选项不可设置`, "unknown-option", alias);
                }
                target.options.currentModel = model.id;
                this.notifyOptions(alias, target.options);
            }
        }
        if (input.thoughtLevel) {
            const thought = findOption(target.options.thoughtLevels, input.thoughtLevel);
            if (!thought) {
                throw new AcpPromptError(
                    target.options.thoughtLevels.length
                        ? `agent「${alias}」没有思考深度「${input.thoughtLevel}」，可用：${target.options.thoughtLevels.map((item) => item.id).join("、")}`
                        : `agent「${alias}」没有报告思考深度选项，无法指定「${input.thoughtLevel}」`,
                    "unknown-option",
                    alias,
                );
            }
            if (thought.id !== target.options.currentThoughtLevel) {
                if (!target.options.thoughtLevelConfigId) {
                    throw new AcpPromptError(`agent「${alias}」的思考深度选项不可设置`, "unknown-option", alias);
                }
                if (!(await setConfig(target.options.thoughtLevelConfigId, thought.id))) return false;
                target.options.currentThoughtLevel = thought.id;
                this.notifyOptions(alias, target.options);
            }
        }
        return true;
    }

    /** 一轮 prompt 的执行体：发 prompt → 读更新到 stop；处理取消、超时与卡住。 */
    private drive(alias: string, slot: AgentSlot, target: PooledSession, input: PromptInput): Promise<PromptOutcome> {
        const { abortSignal } = input;
        const session = target.session;
        // 本轮的身份信息：每条收尾路径都原样带出
        const meta = { sessionId: session.sessionId, turn: target.turns, cwd: target.cwd };
        // 观察旁路异常必须隔离：否则在 finish() 内的 flushAll() 抛错会卡死 resolve，或在定时器里变成未捕获异常崩进程
        const emit = (event: AcpPromptEvent) => {
            if (!input.onEvent) return;
            try {
                input.onEvent(event);
            } catch (error) {
                getAcpContext().log.warn(`[acp-agents] onEvent 回调抛出（忽略）：${error instanceof Error ? error.message : String(error)}`);
            }
        };
        target.activeEvents = emit;
        if (target.options.currentModel || target.options.currentThoughtLevel || target.options.currentModeId) {
            emit({
                kind: "options",
                model: target.options.currentModel,
                thoughtLevel: target.options.currentThoughtLevel,
                mode: target.options.currentModeId,
            });
        }
        // 图片过滤：agent 没声明输入能力就别发（发过去会被拒）。被丢的图片在 note 里说明
        const droppedImages = input.images?.length && !slot.connection.promptCapabilities.image ? input.images.length : 0;
        const images: NonNullable<PromptInput["images"]> = droppedImages ? [] : (input.images ?? []);

        return new Promise<PromptOutcome>((resolve, reject) => {
            // 文本与思考按 (kind, messageId) 聚合——对齐 Zed keyed_message_location(kind, id) 与 SDK readTextUntilIdle：
            // 分块追加到自己的槽位，整条 agent_message / agent_thought 替换同槽位内容；
            // 无 messageId（v1 常见）在切换 text/thinking 或经过工具调用时开新分段，避免复用已落盘槽位；
            // 最终文本按首次出现顺序只拼 text 块。
            const order: string[] = [];
            const drafts = new Map<string, { messageId: string; draft: MessageDraft }>();
            let unkeyedSeq = 0;
            let activeUnkeyed: { kind: AcpTextBlock["type"]; key: string } | undefined;
            const resolveDraftKey = (kind: AcpTextBlock["type"], messageId: string | null | undefined): string => {
                if (messageId) {
                    activeUnkeyed = undefined;
                    return `${kind}\u0000${messageId}`;
                }
                if (activeUnkeyed?.kind === kind) return activeUnkeyed.key;
                unkeyedSeq += 1;
                const key = `${kind}\u0000__seg_${unkeyedSeq}`;
                activeUnkeyed = { kind, key };
                return key;
            };
            const draftForKey = (key: string, messageId: string | null | undefined) => {
                if (!drafts.has(key)) {
                    order.push(key);
                    drafts.set(key, { messageId: messageId ?? "", draft: createDraft() });
                }
                return drafts.get(key)!.draft;
            };
            const flushEntry = (entry: { messageId: string; draft: MessageDraft }) => {
                const pending = entry.draft.takePending();
                if (pending.length) emit({ kind: "assistant_message", messageId: entry.messageId, blocks: pending });
            };
            /** 把除 currentKey 之外有未落盘增量的草稿全部交出——支持交错 messageId 与无 id 切换，不丢也不重。 */
            const flushOther = (currentKey?: string) => {
                for (const key of order) {
                    if (key === currentKey) continue;
                    flushEntry(drafts.get(key)!);
                }
            };
            const flushAll = () => flushOther();
            const textNow = () => order.flatMap((key) => drafts.get(key)!.draft.blocks.filter((block) => block.type === "text").map((block) => block.text)).join("");
            /** 工具调用按 toolCallId 累积（对齐 Zed upsert_tool_call_patch + tool_call_content_chunk）：部分更新不丢标题/状态/内容。 */
            let anonToolSeq = 0;
            const toolCalls = new Map<string, { title: string; status: string; toolKind?: string; rawInput?: unknown; contents: string[] }>();
            /** 上下文压缩按 compactionId 累积（对齐 Zed acp_thread.rs）：summary_chunk 先累积，update 按补丁语义合并后落事件。 */
            const compactions = new Map<string, { status: string; summary: string; error?: string }>();
            /** 跨轮维护的 planId（存在 PooledSession 上）：Turn 1 建的计划在 Turn 2 收到 plan_removed 时正常生效。 */
            const knownPlanIds = target.knownPlanIds;
            /** 每轮专用的读取消控制器：SDK v2 的 nextUpdate(signal) 在本轮结束/失败时立即注销 waiter，不留僵尸读循环。 */
            const readAbort = new AbortController();
            const emitToolCall = (toolCallId: string, state: { title: string; status: string; toolKind?: string; rawInput?: unknown; contents: string[] }, isChunk = false) => {
                // v2 tool_call_content_chunk 仅累积到 state.contents，不在每块上做 O(K²) 全量拼接；终态 tool_call_update 时一次性产出完整 content
                const content = isChunk ? undefined : state.contents.filter(Boolean).join("\n\n") || undefined;
                emit({
                    kind: "tool_call",
                    toolCallId,
                    title: state.title || "(tool)",
                    status: state.status,
                    ...(state.toolKind ? { toolKind: state.toolKind } : {}),
                    ...(state.rawInput !== undefined ? { rawInput: state.rawInput } : {}),
                    ...(content ? { content } : {}),
                    ...(isChunk ? { isChunk: true } : {}),
                });
            };
            let title: string | undefined;
            let finished = false;
            let cancelling = false;
            /** 本端已发出取消（超时 / 卡住）：之后不管 agent 回什么，本轮都按「被终止」收场。 */
            let terminateNote: string | undefined;
            /** 卡住：收场后重启 agent。 */
            let stalled = false;
            let timedOut = false;
            let timer: NodeJS.Timeout | undefined;
            let stallTimer: NodeJS.Timeout | undefined;
            const cleanup = () => {
                abortSignal.removeEventListener("abort", onAbort);
                readAbort.abort();
                if (timer) clearTimeout(timer);
                if (stallTimer) clearTimeout(stallTimer);
            };
            // 会话句柄 / 轮次 / 目录由 meta 统一补上，调用处只给本轮的内容
            const finish = (outcome: Omit<PromptOutcome, "sessionId" | "turn" | "cwd">) => {
                if (finished) return;
                finished = true;
                cleanup();
                target.activeEvents = undefined;
                flushAll();
                // 取消一旦发出，本轮就定性为「被终止」：agent 无视取消、在宽限期内才交出的结果照样算终止，
                // 否则显示层刚说过「正在终止」、结果却是正常完成，自相矛盾。已收到的文本原样带出
                const imageNote = droppedImages ? `该 agent 未声明支持图片，已忽略 ${droppedImages} 张附带图片。` : undefined;
                const mergedNote = [terminateNote ?? outcome.note, imageNote].filter((part): part is string => !!part).join("\n") || undefined;
                const final = terminateNote
                    ? { ...outcome, stopReason: "cancelled" as const, cancelled: true, ...(mergedNote ? { note: mergedNote } : {}) }
                    : { ...outcome, ...(mergedNote ? { note: mergedNote } : {}) };
                resolve({ ...final, ...meta, ...(title ? { title } : {}), options: target.options });
                // 卡住的 agent 不可信：仅在仍是当前槽时重启，防止误杀已被替换的新槽
                if (stalled && this.slots.get(alias) === slot) void this.restartSlot(alias);
            };
            const fail = (error: unknown) => {
                if (finished) return;
                finished = true;
                cleanup();
                target.activeEvents = undefined;
                flushAll();
                // ACP v1 的 nextUpdate() 忽略 AbortSignal：prompt 异常退出时若连接仍存活，主动摘除并 dispose 会话防僵尸 waiter 偷吃下轮消息；
                // ACP v2 下若远端会话已关闭/不存在，也必须立即摘除本地句柄，避免后续续接持续失败直到闲置回收
                if (slot.connection.protocol === "v1" || isSessionClosedError(error)) {
                    this.detachSession(slot, input.ownerKey, target);
                }
                // 连接断开时退出码可能还没落地：toPromptError 里会等一小会儿
                void this.toPromptError(alias, slot, error, input.sessionId ? target.session.sessionId : undefined).then(reject);
            };
            // 取消：协议规定 session/cancel 幂等；agent 随后以 cancelled 结束本轮。
            // 兜底：agent 不按协议响应 cancel 时，给 5s 宽限后本地直接落幕，并摘除失同步的 session
            // 防止遗留的 nextUpdate 循环在下一轮里偷吃消息
            const cancelWithGrace = () => {
                if (cancelling || finished) return;
                cancelling = true;
                void this.cancel(alias, slot, session.sessionId);
                if (timer) clearTimeout(timer);
                timer = setTimeout(() => {
                    this.detachSession(slot, input.ownerKey, target);
                    finish({ text: textNow(), stopReason: "cancelled", cancelled: true });
                }, CANCEL_GRACE_MS);
            };
            const onAbort = () => {
                terminateNote ??= timedOut
                    ? `达到单轮时限（${humanizeMs(input.timeoutMs ?? this.promptTimeoutMs)}），本轮被终止；已收到的文本如下`
                    : "调用方已中止，本轮未完成；已收到的文本如下";
                cancelWithGrace();
            };
            const armStall = () => {
                if (this.stallTimeoutMs <= 0) return;
                if (stallTimer) clearTimeout(stallTimer);
                stallTimer = setTimeout(() => {
                    if (finished || terminateNote) return;
                    stalled = true;
                    terminateNote = `agent 已 ${humanizeMs(this.stallTimeoutMs)}没有任何更新（卡住），本轮被终止并重启 agent；已有会话上下文丢失，需要时请不带 sessionId 重试。已收到的文本如下`;
                    getAcpContext().log.warn(`[acp-agents] ${alias}/${session.sessionId} 已 ${humanizeMs(this.stallTimeoutMs)}没有任何更新，判定卡住并重启`);
                    emit({ kind: "notice", text: `agent 已 ${humanizeMs(this.stallTimeoutMs)}没有任何更新，正在终止并重启` });
                    cancelWithGrace();
                }, this.stallTimeoutMs);
            };
            const limit = input.timeoutMs ?? this.promptTimeoutMs;
            if (limit > 0) {
                timer = setTimeout(() => {
                    getAcpContext().log.warn(`[acp-agents] prompt timeout (${limit}ms) for ${alias}`);
                    timedOut = true;
                    if (!finished) onAbort();
                }, limit);
            }
            abortSignal.addEventListener("abort", onAbort, { once: true });
            armStall();

            // prompt 的 promise 与 update 队列并行：
            // v1 与 v2 统一由 nextUpdate() 的 stop 消息收尾（SDK v1 的 prompt() 在应答后把 stop 压入更新队列末尾，
            // 不在 promptPromise.then 里抢跑 finish，避免丢掉队列中尚未读完的尾部更新）；
            // prompt 被对端拒绝（连接断 / -32000 等）时由拒绝分支收口。
            // 不给 prompt 传 cancellationSignal：那是 JSON-RPC 层的 $/cancel_request，
            // 取消 prompt 回合的协议方法是上面的 session/cancel
            const blocks: AcpContentBlock[] = [{ type: "text", text: input.prompt }, ...images.map((image) => ({ type: "image" as const, data: image.data, mimeType: image.mimeType }))];
            let promptStatus: "pending" | "resolved" | "rejected" = "pending";
            let resolvePromptSettled!: () => void;
            const promptSettled = new Promise<void>((res) => {
                resolvePromptSettled = res;
            });
            const promptPromise = session.prompt(blocks);
            promptPromise.then(
                () => {
                    promptStatus = "resolved";
                    resolvePromptSettled();
                },
                (error) => {
                    promptStatus = "rejected";
                    resolvePromptSettled();
                    // ACP v2 规范：session/cancel 恰好在 prompt 尚未插入时到达，agent 回 -32800（Request cancelled），属正常取消；
                    // 若在 v1 上触发该分支，nextUpdate 忽略 signal，需摘除会话防僵尸 waiter
                    if (cancelling && typeof error === "object" && error !== null && (error as { code?: unknown }).code === -32800) {
                        if (slot.connection.protocol === "v1") {
                            this.detachSession(slot, input.ownerKey, target);
                        }
                        finish({ text: textNow(), stopReason: "cancelled", cancelled: true });
                        return;
                    }
                    fail(error);
                },
            );
            const currentPromptStatus = () => promptStatus;
            void (async () => {
                try {
                    while (true) {
                        const message = await session.nextUpdate(readAbort.signal);
                        if (finished) return;
                        if (message.kind === "stop") {
                            if (slot.connection.protocol === "v2" && currentPromptStatus() === "pending") {
                                // v2 下 state_update(idle) 通知可能先于 session/prompt RPC 应答/拒绝到达：
                                // 等 promptPromise 落定（或本轮被中止）再收尾，防止先到的 idle 掩盖 prompt 拒绝
                                let onReadAbort: (() => void) | undefined;
                                try {
                                    await Promise.race([
                                        promptSettled,
                                        new Promise<void>((res) => {
                                            if (readAbort.signal.aborted) {
                                                res();
                                                return;
                                            }
                                            onReadAbort = () => res();
                                            readAbort.signal.addEventListener("abort", onReadAbort, { once: true });
                                        }),
                                    ]);
                                } finally {
                                    if (onReadAbort) readAbort.signal.removeEventListener("abort", onReadAbort);
                                }
                                if (finished || currentPromptStatus() !== "resolved") return;
                            }
                            const stopReason = stopReasonOf(message);
                            finish({ text: textNow(), stopReason, cancelled: stopReason === "cancelled" });
                            return;
                        }
                        armStall();
                        const update: AcpSessionUpdate = message.update;
                        switch (update.sessionUpdate) {
                            case "agent_thought_chunk": {
                                // 思考流：ACP v1/v2 携带标准 ContentBlock（type:"text"），这里映射成 thinking 块，
                                // 只进轨迹与状态行——最终文本（textNow）只拼 text 块，思考不进结果。
                                const key = resolveDraftKey("thinking", update.messageId);
                                flushOther(key);
                                const blocks = toThoughtBlocks(blocksOf(update.content) ?? []);
                                if (blocks.length) {
                                    draftForKey(key, update.messageId).append(blocks);
                                    for (const block of blocks) emit({ kind: "assistant_delta", messageId: update.messageId ?? "", block: { ...block } });
                                }
                                break;
                            }
                            case "agent_thought": {
                                // v2 整条 thought（对齐 Zed upsert_thought & SDK readTextUntilIdle）：
                                // 先登记消息号固定排序位；undefined 保留已有分块，null 清空，数组替换并交出未落盘增量
                                const key = resolveDraftKey("thinking", update.messageId);
                                const draft = draftForKey(key, update.messageId);
                                if (update.content !== undefined) {
                                    flushOther(key);
                                    draft.replace(update.content === null ? [] : toThoughtBlocks(blocksOf(update.content) ?? []));
                                    flushEntry(drafts.get(key)!);
                                }
                                break;
                            }
                            case "notice": {
                                emit({
                                    kind: "agent_notice",
                                    severity: typeof update.severity === "string" ? update.severity : "info",
                                    title: typeof update.title === "string" ? update.title : "",
                                    ...(typeof update.description === "string" && update.description ? { description: update.description } : {}),
                                });
                                break;
                            }
                            case "compaction_update": {
                                const cid = typeof update.compactionId === "string" ? update.compactionId : "";
                                const prev = compactions.get(cid) ?? { status: "in_progress", summary: "" };
                                const nextStatus =
                                    update.status === undefined
                                        ? prev.status
                                        : update.status === null
                                          ? "in_progress"
                                          : typeof update.status === "string" && update.status
                                            ? update.status
                                            : prev.status;
                                const nextSummary =
                                    update.summary === undefined
                                        ? prev.summary
                                        : update.summary === null
                                          ? ""
                                          : Array.isArray(update.summary)
                                            ? toTextBlocks(update.summary).map((block) => block.text).join("\n").trim()
                                            : prev.summary;
                                const nextError =
                                    update.error === undefined
                                        ? prev.error
                                        : update.error === null || update.error === ""
                                          ? undefined
                                          : typeof update.error === "string"
                                            ? update.error
                                            : prev.error;
                                const merged = { status: nextStatus, summary: nextSummary, ...(nextError ? { error: nextError } : {}) };
                                compactions.set(cid, merged);
                                emit({
                                    kind: "compaction",
                                    status: merged.status,
                                    ...(merged.summary ? { summary: merged.summary } : {}),
                                    ...(merged.error ? { error: merged.error } : {}),
                                });
                                break;
                            }
                            case "compaction_summary_chunk": {
                                const cid = typeof update.compactionId === "string" ? update.compactionId : "";
                                const prev = compactions.get(cid) ?? { status: "in_progress", summary: "" };
                                const piece = toTextBlocks(blocksOf(update.content) ?? []).map((block) => block.text).join("");
                                if (piece) {
                                    prev.summary += piece;
                                    compactions.set(cid, prev);
                                }
                                break;
                            }
                            case "config_option_update": {
                                // 选项清单中途变化（模型上新 / 改名）：重读列表与当前值——之后的 model / thoughtLevel 参数按新表校验
                                target.options = mergeSessionOptions(target.options, update.configOptions);
                                this.notifyOptions(alias, target.options);
                                emit({
                                    kind: "options",
                                    model: target.options.currentModel,
                                    thoughtLevel: target.options.currentThoughtLevel,
                                    mode: target.options.currentModeId,
                                });
                                break;
                            }
                            case "plan":
                            case "plan_update":
                            case "plan_removed": {
                                // v1 有整条初始 plan；plan_update 的载体是 {type:"items", entries} | {type:"markdown", content}；removed 只带 planId
                                const plan =
                                    update.sessionUpdate === "plan"
                                        ? Array.isArray(update.entries)
                                            ? { type: "items", entries: update.entries }
                                            : undefined
                                        : (update.plan as Record<string, unknown> | undefined);
                                const planId = extractPlanId(update);
                                if (update.sessionUpdate === "plan_removed") {
                                    if (!knownPlanIds.has(planId)) break;
                                    knownPlanIds.delete(planId);
                                    emit({ kind: "plan", entries: [], removed: true });
                                    break;
                                }
                                recordPlanId(knownPlanIds, planId);
                                let entries: unknown[] | undefined;
                                if (plan?.type === "items" && Array.isArray(plan.entries)) entries = plan.entries;
                                else if (plan?.type === "markdown" && typeof plan.content === "string") entries = [{ content: plan.content, status: "pending", priority: "medium" }];
                                emit({ kind: "plan", entries: entries ?? [] });
                                break;
                            }
                            case "agent_message_chunk": {
                                const key = resolveDraftKey("text", update.messageId);
                                // 新的消息号或分段开始：把其它草稿未落盘的增量先交出
                                flushOther(key);
                                const blocks = toTextBlocks(blocksOf(update.content) ?? []);
                                draftForKey(key, update.messageId).append(blocks);
                                for (const block of blocks) emit({ kind: "assistant_delta", messageId: update.messageId ?? "", block: { ...block } });
                                break;
                            }
                            case "agent_message": {
                                // SDK 同款：先登记消息号固定排序位；undefined 不清空已有分块；v2 显式 null 清空；数组替换并交出未落盘增量
                                const key = resolveDraftKey("text", update.messageId);
                                const draft = draftForKey(key, update.messageId);
                                if (update.content !== undefined) {
                                    flushOther(key);
                                    draft.replace(update.content === null ? [] : toTextBlocks(blocksOf(update.content) ?? []));
                                    flushEntry(drafts.get(key)!);
                                }
                                break;
                            }
                            case "tool_call":
                            case "tool_call_update": {
                                // 工具调用到来前落盘未交出的文本/思考并断段，保持轨迹时间线顺序
                                flushAll();
                                activeUnkeyed = undefined;
                                const toolCallId = typeof update.toolCallId === "string" && update.toolCallId ? update.toolCallId : `__anon_${++anonToolSeq}`;
                                const prev = toolCalls.get(toolCallId) ?? { title: "", status: "pending", contents: [] };
                                const nextTitle =
                                    update.title === null
                                        ? ""
                                        : (typeof update.title === "string" ? update.title.trim() : "") ||
                                          (typeof update.name === "string" ? update.name.trim() : "") ||
                                          prev.title ||
                                          (update.rawInput === undefined ? "(tool)" : JSON.stringify(update.rawInput).slice(0, 120));
                                const nextStatus =
                                    update.status === null
                                        ? "pending"
                                        : typeof update.status === "string" && update.status
                                          ? update.status
                                          : prev.status;
                                const nextKind =
                                    update.kind === null
                                        ? undefined
                                        : typeof update.kind === "string" && update.kind
                                          ? update.kind
                                          : prev.toolKind;
                                const nextRawInput = update.rawInput !== undefined ? update.rawInput : prev.rawInput;
                                // tool_call_update.content：数组替换已有内容集合，null 清空，undefined 保留先前累积
                                const nextContents =
                                    update.content === null
                                        ? []
                                        : Array.isArray(update.content)
                                          ? (() => {
                                                const md = toolContentMarkdown(slot.connection.protocol, update.content);
                                                return md ? [md] : [];
                                            })()
                                          : prev.contents;
                                const merged = { title: nextTitle, status: nextStatus, toolKind: nextKind, rawInput: nextRawInput, contents: nextContents };
                                toolCalls.set(toolCallId, merged);
                                emitToolCall(toolCallId, merged);
                                break;
                            }
                            case "tool_call_content_chunk": {
                                // v2 增量追加单条 ToolCallContent（对齐 Zed append_tool_call_content_chunk）
                                flushAll();
                                activeUnkeyed = undefined;
                                const toolCallId = typeof update.toolCallId === "string" && update.toolCallId ? update.toolCallId : `__anon_${++anonToolSeq}`;
                                const prev = toolCalls.get(toolCallId) ?? { title: "", status: "pending", contents: [] };
                                const md = update.content !== undefined && update.content !== null ? toolContentMarkdown(slot.connection.protocol, [update.content]) : undefined;
                                if (md) prev.contents.push(md);
                                toolCalls.set(toolCallId, prev);
                                emitToolCall(toolCallId, prev, true);
                                break;
                            }
                            case "session_info_update":
                                if (typeof update.title === "string") {
                                    title = update.title;
                                    emit({ kind: "title", title: update.title });
                                }
                                break;
                            case "current_mode_update":
                                if (typeof update.currentModeId === "string") {
                                    target.options.currentModeId = update.currentModeId;
                                    emit({ kind: "mode", modeId: update.currentModeId });
                                }
                                break;
                            case "usage_update":
                                if (typeof update.used === "number") emit({ kind: "usage", used: update.used, size: typeof update.size === "number" ? update.size : null });
                                break;
                            default:
                                break;
                        }
                    }
                } catch (error) {
                    if (finished || readAbort.signal.aborted) return;
                    fail(error);
                }
            })();
        });
    }

    /** 把一轮里的异常统一成 AcpPromptError（连接断开 / 需要登录 / 会话已关 / 其它）。 */
    private async toPromptError(alias: string, slot: AgentSlot | undefined, error: unknown, resumedSessionId?: string): Promise<AcpPromptError> {
        if (error instanceof AcpPromptError) return error;
        if (isAuthRequiredError(error)) {
            const methods = slot?.connection.authMethods ?? [];
            const listed = methods.length ? `可用的登录方式：${methods.map((method) => `${method.id}（${method.name ?? method.type}）`).join("、")}。` : "";
            return new AcpPromptError(
                `agent「${alias}」需要登录：${error instanceof Error ? error.message : String(error)}。请先调用 acp_login（alias: ${alias}）完成登录再重试。${listed}`,
                "auth-required",
                alias,
            );
        }
        const message = error instanceof Error ? error.message : String(error);
        const hasJsonRpcCode = typeof error === "object" && error !== null && typeof (error as { code?: unknown }).code === "number";
        const slotDetached = slot !== undefined && this.slots.get(alias) !== slot;
        // 仅当无 JSON-RPC 业务错误码且命中 SDK/传输层断连前缀时视作断连线索，避免 agent 业务错误文案含 "connection closed" 被误判为连接断开
        const transportClosedHint =
            !hasJsonRpcCode &&
            /^(?:(?:acp|json-?rpc|stdio|transport)\s+)?(?:connection|stream)\s+closed(?:\b|$)|^(?:连接已关闭|连接已断开)/i.test(message.trim());
        // 请求被拒（stdout 先结束）比进程的 close 事件早：等一小会儿拿到真实的退出码 / 信号
        const exited = (slotDetached || transportClosedHint) && slot ? await settledWithin(slot.connection.exited, 300) : undefined;
        const slotDetachedNow = slot !== undefined && this.slots.get(alias) !== slot;
        const last = this.lastErrors.get(alias);
        if (slotDetached || slotDetachedNow || exited !== undefined || transportClosedHint || last?.kind === "connection-closed") {
            return new AcpPromptError(`agent「${alias}」的连接已断开（${last?.message ?? message}），本轮未完成；已有会话上下文丢失，请不带 sessionId 重试。`, "connection-closed", alias);
        }
        if (resumedSessionId && isSessionClosedError(error)) {
            return new AcpPromptError(
                `agent 会话「${resumedSessionId}」已在远端关闭或不存在（${message}）。请不带 sessionId 重试，并在任务描述里补足所需上下文。`,
                "unknown-session",
                alias,
            );
        }
        return new AcpPromptError(message, "other", alias);
    }

    /** 重启一个槽：递增代际并立即中止在途建连，重置熔断并关掉当前进程，下次调用按最新配置重新拉起。 */
    async restartSlot(alias: string): Promise<void> {
        this.slotGenerations.set(alias, this.slotGenerationOf(alias) + 1);
        const abort = this.connectingAborts.get(alias);
        if (abort) {
            this.connectingAborts.delete(alias);
            abort.abort();
        }
        const hadConnecting = this.connecting.delete(alias);
        const existingBreaker = this.breakers.get(alias);
        if (existingBreaker) {
            existingBreaker.failures = 0;
            existingBreaker.openUntil = 0;
            existingBreaker.probing = false;
        }
        const hadBreaker = this.breakers.delete(alias);
        const hadError = this.lastErrors.delete(alias);
        const slot = this.slots.get(alias);
        if (!slot) {
            if (hadConnecting || hadBreaker || hadError) this.notifySlot(alias);
            return;
        }
        this.slots.delete(alias);
        for (const pooled of slot.sessions.values()) pooled.session.dispose();
        slot.capabilities?.dispose();
        await this.closeConnectionBounded(alias, slot.connection);
        if (this.slots.size === 0) this.stopSweepTimer();
        this.notifySlot(alias);
    }

    /** 摘除失同步的 session（如取消宽限期满仍未落幕）：释放本地路由句柄，防遗留读循环偷吃后续消息。 */
    private detachSession(slot: AgentSlot, ownerKey: string, pooled: PooledSession): void {
        const key = sessionKey(ownerKey, pooled.session.sessionId);
        if (slot.sessions.get(key) === pooled) {
            slot.sessions.delete(key);
        }
        pooled.session.dispose();
    }

    /** 清扫该 alias 下闲置超时的 session（有在途一轮或排队中的跳过；并行关闭避免队头阻塞）。 */
    private async sweepIdle(alias: string, slot: AgentSlot): Promise<void> {
        const now = Date.now();
        const expired: PooledSession[] = [];
        for (const [key, pooled] of slot.sessions) {
            if (pooled.busy || slot.chains.has(key) || now - pooled.lastUsed <= this.idleTimeoutMs) continue;
            slot.sessions.delete(key);
            expired.push(pooled);
        }
        if (expired.length) {
            await Promise.all(expired.map((pooled) => this.closeSession(alias, slot, pooled)));
        }
    }

    /** 回收一个 session：先让 agent 释放它，再丢弃本地句柄。
     *  session/close 是 agent 的可选能力——不支持的回 -32601、不应答的到点放手，
     *  两种情况都按已关闭处理（本地句柄照样丢弃，续接会得到「不存在或已回收」）。 */
    private async closeSession(alias: string, slot: AgentSlot, pooled: PooledSession): Promise<void> {
        const { sessionId } = pooled.session;
        try {
            await withTimeout(slot.connection.context.request("session/close", { sessionId }), CLOSE_TIMEOUT_MS, `session/close ${sessionId}`);
        } catch (error) {
            getAcpContext().log.info(`[acp-agents] session/close ${alias}/${sessionId} 未确认（按已关闭处理）：${error instanceof Error ? error.message : String(error)}`);
        } finally {
            pooled.session.dispose();
        }
    }

    /** 发 session/cancel（协议幂等；失败只记日志）。
     *  cancel 在协议里是 client → agent 的 **notification**（无应答，agent 以
     *  stopReason:"cancelled" 结束本轮作间接确认），不是 request——端到端测试实证。 */
    private async cancel(alias: string, slot: AgentSlot, sessionId: string): Promise<void> {
        try {
            await slot.connection.context.notify("session/cancel", { sessionId });
        } catch (error) {
            getAcpContext().log.info(`[acp-agents] cancel failed for ${alias}/${sessionId}: ${error instanceof Error ? error.message : String(error)}`);
        }
    }
}

/** stop 消息里的停止原因：v2 直接带（state_update: idle 的 stopReason，可为 null），v1 在 response.stopReason 里；都没有当 end_turn。 */
function stopReasonOf(message: Extract<AcpActiveSessionMessage, { kind: "stop" }>): AcpStopReason {
    return message.stopReason || message.response?.stopReason || "end_turn";
}

/** 远端会话已被关闭 / 不存在（ACP 标准 -32002 Resource not found 或明确会话已关文案）。 */
function isSessionClosedError(error: unknown): boolean {
    if (typeof error === "object" && error !== null && (error as { code?: unknown }).code === -32002) {
        return true;
    }
    const message = error instanceof Error ? error.message : String(error);
    return /\bsession\b.*(?:not found|closed|disposed|expired|does not exist)|(?:unknown|closed|missing)\b.*\bsession\b/i.test(message);
}
