/**
 * trace-writer.ts — ACP agent 的通用轨迹写入器（基于 `@seedagent/sdk` 轨迹契约）。
 *
 * 三条出口：
 * - details()：AgentTraceDetails 形状（mode:"foreground", action:"spawn", sessionId, results, statusText）。
 * - flush()：ext.acp_trace 推送载荷 { subId, total, baseOffset, entries }，无新条目返回 null。
 * - writeSidecar()：`<DATA_DIR>/extension-data/acp-agents/traces/<ownerKey>/<startedAt>_<subId>.jsonl`
 *   首次原子创建并清理同 subId 旧侧车，后续仅追加新增条目（O(Δ)），异常或重置时回退全量原子覆写。
 *
 * 边界：仅依赖核心契约 `@seedagent/sdk` 与 `session-data-cleanup.js`，
 * 与其他扩展完全解耦。
 */
import { appendFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import type { AssistantMessage, JsonObject, Message, Usage } from "@earendil-works/pi-ai";
import { isSafeSessionId } from "@seedagent/sdk";
import type {
    AgentTraceDetails,
    AgentTraceDetailsResult,
    AgentTraceEntryRecord,
    AgentTracePushPayload,
    AgentTraceStatus,
} from "@seedagent/sdk";
import { writeFileAtomicSync } from "../../shared/atomic-write.js";
import { getAcpContext } from "./ctx.js";

const EXTENSION_EVENT_PREFIX = "ext.";

/** ACP 轨迹增量推送事件名（自有命名空间，与 subagents 彻底解耦）。 */
export const ACP_TRACE_EVENT = `${EXTENSION_EVENT_PREFIX}acp_trace`;

/** ACP 轨迹侧车根目录：<DATA_DIR>/extension-data/acp-agents/traces。 */
export function acpTraceRootDir(): string | null {
    const dataDir = getAcpContext().paths.dataDir;
    if (!dataDir) return null;
    return join(dataDir, "traces");
}

/** 主 session 的 ACP 轨迹存储目录；id 非法（路径注入风险）或 paths 未就绪时返回 null，绝不拼路径。 */
export function acpTraceSessionsDir(parentSessionId: string): string | null {
    const root = acpTraceRootDir();
    if (!root) return null;
    if (!isSafeSessionId(parentSessionId)) {
        getAcpContext().log.error(`[acp-agents] Refusing trace dir for malformed parentSessionId: ${JSON.stringify(parentSessionId.slice(0, 50))}`);
        return null;
    }
    return join(root, parentSessionId);
}

export interface AcpTraceRuntimeMeta {
    model?: string;
    thoughtLevel?: string;
    mode?: string;
}

export interface LiveAcpTraceStatus extends AcpTraceRuntimeMeta {
    status: string;
    done: boolean;
    sessionId?: string;
}

export interface AcpTraceDetailsResult extends AgentTraceDetailsResult {
    thoughtLevel?: string;
    mode?: string;
}

function normalizeMetaValue(value: unknown): string | undefined {
    if (typeof value !== "string") return undefined;
    const trimmed = value.trim();
    return trimmed ? trimmed : undefined;
}

/** 活跃与终态 ACP 运行态追踪（有界 LRU，供 GET /sessions/:id/traces/:subId 报告真实 status / done 与运行配置，含 error/aborted 终态）。 */
const MAX_LIVE_STATUS_ENTRIES = 500;
const liveTraceStatusStore = new Map<string, LiveAcpTraceStatus>();
function liveTraceStatusMap(): Map<string, LiveAcpTraceStatus> {
    return liveTraceStatusStore;
}

export function setLiveAcpTraceStatus(
    subId: string,
    status: string,
    done = false,
    meta?: AcpTraceRuntimeMeta,
    sessionId?: string,
): void {
    if (!subId) return;
    const map = liveTraceStatusMap();
    const prev = map.get(subId);
    const resolvedSessionId = sessionId !== undefined ? normalizeMetaValue(sessionId) : prev?.sessionId;
    const model = meta && "model" in meta ? normalizeMetaValue(meta.model) : prev?.model;
    const thoughtLevel = meta && "thoughtLevel" in meta ? normalizeMetaValue(meta.thoughtLevel) : prev?.thoughtLevel;
    const mode = meta && "mode" in meta ? normalizeMetaValue(meta.mode) : prev?.mode;
    const entry: LiveAcpTraceStatus = {
        status,
        done,
        ...(resolvedSessionId ? { sessionId: resolvedSessionId } : {}),
        ...(model ? { model } : {}),
        ...(thoughtLevel ? { thoughtLevel } : {}),
        ...(mode ? { mode } : {}),
    };
    map.delete(subId);
    map.set(subId, entry);
    while (map.size > MAX_LIVE_STATUS_ENTRIES) {
        const oldest = map.keys().next().value;
        if (oldest === undefined) break;
        map.delete(oldest);
    }
}

export function getLiveAcpTraceStatus(subId: string): LiveAcpTraceStatus | undefined {
    const map = liveTraceStatusMap();
    const hit = map.get(subId);
    if (!hit) return undefined;
    map.delete(subId);
    map.set(subId, hit);
    return hit;
}

/** 孤儿目录对账：清理已不存在主会话的 ACP 轨迹目录。 */
export async function sweepOrphanAcpTraceDirs(): Promise<void> {
    const root = acpTraceRootDir();
    if (!root) return;
    await getAcpContext().sessions.sweepOrphanDirs(root, "acp-agents trace dir");
}

export async function purgeAcpTraceDir(sessionId: string): Promise<void> {
    const dir = acpTraceSessionsDir(sessionId);
    if (!dir) return;
    await rm(dir, { recursive: true, force: true }).catch(() => {});
}

/** assistant 消息的一个内容块（pi-ai AssistantMessage["content"] 元素）。 */
export type AcpTraceBlock =
    | { type: "text"; text: string }
    | { type: "thinking"; text: string }
    | { type: "toolCall"; id: string; name: string; arguments: Record<string, unknown> };

/** 运行状态快照（镜像实时进度字段）；setStatus 接收它的 Partial 作为补丁。 */
export interface AcpTraceStatus {
    status: AgentTraceStatus; model?: string; thoughtLevel?: string; mode?: string; streamingText?: string; currentTool?: string; currentToolArgs?: Record<string, unknown>;
    errorMessage?: string; stopReason?: string; exitCode?: number; endedAt?: number;
}

export interface TraceWriterParams { ownerKey: string; subId: string; agent: string; task: string; model?: string; thoughtLevel?: string; mode?: string }

export interface TraceWriter {
    readonly startedAt: number;
    appendUser(text: string): void;
    appendAssistant(blocks: AcpTraceBlock[]): void;
    appendToolResult(toolCallId: string, toolName: string, content: string, isError?: boolean): void;
    setStatus(patch: Partial<AcpTraceStatus>): void;
    details(): AgentTraceDetails;
    flush(): AgentTracePushPayload | null;
    writeSidecar(): string | null;
    entries(): AgentTraceEntryRecord[];
}

/** 只保留 [A-Za-z0-9._-]，其余字符替换为 _；保证非空。 */
export function safeSubId(input: string): string {
    const safe = input.replace(/[^A-Za-z0-9._-]/g, "_");
    // 空串 / 全非法输入也要有可辨识的文件名成分，用单个下划线占位
    return safe.length > 0 ? safe : "_";
}

/** 终态集合：首次进入时写 endedAt。 */
const TERMINAL_STATUSES: ReadonlySet<AgentTraceStatus> = new Set<AgentTraceStatus>(["completed", "error", "aborted"]);

/** 内部状态 = AcpTraceStatus 去掉 endedAt：endedAt 由写入器按「首次终态」规则单独维护，
 *  不接受补丁直接改写（patch.endedAt 只在首次进入终态时作为优先值被采用）。 */
type StatusState = Omit<AcpTraceStatus, "endedAt">;

/** 全零 pi-ai Usage（AssistantMessage.usage 必填；可选分项不上报）。 */
function zeroUsage(): Usage {
    return {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    };
}

export function createTraceWriter(params: TraceWriterParams): TraceWriter {
    const startedAt = Date.now();
    const records: AgentTraceEntryRecord[] = [];
    // flush 游标：已随推送载荷发出的条数（= 下一批的 baseOffset）
    let emitted = 0;
    // 侧车增量写游标：记录已落盘条数、字节数、目标路径与旧侧车清理状态；首次落盘走原子创建+清理，
    // 后续 2s 周期刷新仅 appendFileSync 追加新增条目（O(Δ)），异常/文件缺失/字节数不符/重置时回退全量覆写。
    let writtenCount = 0;
    let writtenBytes = 0;
    let sidecarTarget: string | null = null;
    let cleanedOldSidecars = false;
    const state: StatusState = {
        status: "initializing",
        ...(params.model !== undefined ? { model: params.model } : {}),
        ...(params.thoughtLevel !== undefined ? { thoughtLevel: params.thoughtLevel } : {}),
        ...(params.mode !== undefined ? { mode: params.mode } : {}),
    };
    let lastActivityAt = startedAt;
    let endedAt: number | undefined;

    function push(message: Message): void {
        records.push({ kind: "entry", type: "message", message });
    }

    function appendUser(text: string): void {
        push({ role: "user", content: text, timestamp: Date.now() });
    }

    /** 块映射：thinking 块字段名 text → pi-ai 的 thinking；toolCall 块原样。 */
    function toAssistantContent(block: AcpTraceBlock): AssistantMessage["content"][number] {
        switch (block.type) {
            case "text":
                return { type: "text", text: block.text };
            case "thinking":
                return { type: "thinking", thinking: block.text };
            case "toolCall":
                // 浅拷贝脱离调用方的块对象（调用方复用/改写它不得污染已入轨迹的消息）；
                // arguments 原样引用——接口面是 Record<string, unknown>，pi-ai 要求 JsonObject 视图
                return { type: "toolCall", id: block.id, name: block.name, arguments: block.arguments as JsonObject };
        }
    }

    function appendAssistant(blocks: AcpTraceBlock[]): void {
        push({
            role: "assistant",
            content: blocks.map(toAssistantContent),
            api: "acp",
            provider: "acp-agents",
            model: state.model ?? params.agent,
            usage: zeroUsage(),
            // ACP 不暴露逐消息的 stop 原因：按当前运行态区分 error / aborted / stop
            stopReason: state.status === "error" ? "error" : state.status === "aborted" ? "aborted" : "stop",
            timestamp: Date.now(),
        });
    }

    function appendToolResult(toolCallId: string, toolName: string, content: string, isError?: boolean): void {
        push({
            role: "toolResult",
            toolCallId,
            toolName,
            content: [{ type: "text", text: content }],
            isError: isError === true,
            timestamp: Date.now(),
        });
    }

    function setStatus(patch: Partial<AcpTraceStatus>): void {
        const now = Date.now();
        // status 是必填字段：只接受有值的补丁（显式 undefined 不改）
        if (patch.status !== undefined) state.status = patch.status;
        // 可选字段按「键出现即覆盖」：显式 undefined = 清空（如切回 thinking 时清 currentTool），
        // 未出现的键保持不动——调用方传的是当前状态的快照，而不是全量替换
        if ("model" in patch) state.model = patch.model;
        if ("thoughtLevel" in patch) state.thoughtLevel = patch.thoughtLevel;
        if ("mode" in patch) state.mode = patch.mode;
        if ("streamingText" in patch) state.streamingText = patch.streamingText;
        if ("currentTool" in patch) state.currentTool = patch.currentTool;
        if ("currentToolArgs" in patch) state.currentToolArgs = patch.currentToolArgs;
        if ("errorMessage" in patch) state.errorMessage = patch.errorMessage;
        if ("stopReason" in patch) state.stopReason = patch.stopReason;
        if ("exitCode" in patch) state.exitCode = patch.exitCode;
        // 每次 setStatus 都算一次活动（前端「是否卡住」的判定基准）
        lastActivityAt = now;
        // endedAt 只写一次：首次进入终态时落定（调用方显式给出的值优先，可能更精确），之后任何补丁都不改
        if (endedAt === undefined && TERMINAL_STATUSES.has(state.status)) {
            endedAt = patch.endedAt ?? now;
        }
    }

    /** 状态行（与 subagents executor 的 statusLineOf 逐字同款）。 */
    function statusText(): string {
        const agent = params.agent;
        switch (state.status) {
            case "initializing":
                return `⏳ [${agent}] 正在初始化...`;
            case "thinking": {
                // 只留尾部预览（流式推送瘦身，防长残稿进每条心跳）；无预览时只有首行
                const preview = (state.streamingText || "").slice(-120);
                return preview ? `🧠 [${agent}] 正在思考...\n> ${preview}` : `🧠 [${agent}] 正在思考...`;
            }
            case "tool_running":
                return `🔧 [${agent}] 正在执行工具: ${state.currentTool || "unknown"}`;
            case "completed":
                return `✅ [${agent}] 已完成`;
            case "error":
                return `❌ [${agent}] 出错: ${state.errorMessage || "unknown"}`;
            case "aborted":
                return `⛔ [${agent}] 已中止`;
            default:
                return `⏳ [${agent}] 运行中...`;
        }
    }

    /** 单条结果（AcpTraceDetailsResult 形状；可选字段未设置时不落键，JSON 面等价于 undefined）。 */
    function result(): AcpTraceDetailsResult {
        const model = state.model;
        const thoughtLevel = state.thoughtLevel;
        const mode = state.mode;
        return {
            // ACP 不采集 token usage 且轨迹走侧车/推送，省略可选的 messages / usage
            agent: params.agent,
            exitCode: state.exitCode ?? (state.status === "error" ? 1 : 0),
            ...(model !== undefined ? { model } : {}),
            ...(thoughtLevel !== undefined ? { thoughtLevel } : {}),
            ...(mode !== undefined ? { mode } : {}),
            ...(state.stopReason !== undefined ? { stopReason: state.stopReason } : {}),
            ...(state.errorMessage !== undefined ? { errorMessage: state.errorMessage } : {}),
            status: state.status,
            ...(state.streamingText !== undefined ? { streamingText: state.streamingText } : {}),
            ...(state.currentTool !== undefined ? { currentTool: state.currentTool } : {}),
            ...(state.currentToolArgs !== undefined ? { currentToolArgs: state.currentToolArgs } : {}),
            startedAt,
            ...(endedAt !== undefined ? { endedAt } : {}),
            lastActivityAt,
            subagentSessionId: params.subId,
        };
    }

    function details(): AgentTraceDetails {
        return {
            agentTrace: true,
            mode: "foreground",
            action: "spawn",
            sessionId: params.ownerKey,
            results: [result()],
            statusText: statusText(),
        };
    }

    /** 全部条目的浅拷贝（调用方改数组不影响写入器）。 */
    function entries(): AgentTraceEntryRecord[] {
        return records.slice();
    }

    /** 自上次 flush 以来的增量；无新条目返回 null。 */
    function flush(): AgentTracePushPayload | null {
        if (records.length <= emitted) return null;
        const baseOffset = emitted;
        emitted = records.length;
        return { subId: params.subId, total: records.length, baseOffset, entries: records.slice(baseOffset) };
    }

    function writeSidecar(): string | null {
        try {
            const dir = acpTraceSessionsDir(params.ownerKey);
            // ownerKey 非法 / paths 未就绪：目录函数返回 null，绝不自己拼路径
            if (dir === null) return null;
            // subId 只接受 [A-Za-z0-9._-]：读端按「原始 subId」做后缀匹配（server-routes），
            // 安全化后的文件名客户端永远找不到——与其写一份孤儿文件，不如不落盘
            const subId = safeSubId(params.subId);
            if (subId !== params.subId) return null;
            const name = `${startedAt}_${subId}.jsonl`;
            const target = join(dir, name);

            if (sidecarTarget !== target) {
                sidecarTarget = null;
                writtenCount = 0;
                writtenBytes = 0;
                cleanedOldSidecars = false;
            }

            // 增量追加路径（O(Δ)）：目标文件已由本 writer 创建且条数单调增长，跳过全量序列化与 readdirSync
            if (sidecarTarget === target && records.length >= writtenCount) {
                if (records.length === writtenCount) {
                    try {
                        if (statSync(target).size === writtenBytes) return target;
                    } catch {
                        // 目标文件意外缺失或已被截断：重置状态并回退全量覆写
                    }
                    sidecarTarget = null;
                    writtenCount = 0;
                    writtenBytes = 0;
                } else {
                    try {
                        if (statSync(target).size === writtenBytes) {
                            const deltaPayload = `${records.slice(writtenCount).map((record) => JSON.stringify(record)).join("\n")}\n`;
                            appendFileSync(target, deltaPayload, "utf8");
                            writtenCount = records.length;
                            writtenBytes += Buffer.byteLength(deltaPayload, "utf8");
                            return target;
                        }
                    } catch {
                        // 追加失败或文件缺失：重置游标并回退全量原子覆写
                    }
                    sidecarTarget = null;
                    writtenCount = 0;
                    writtenBytes = 0;
                }
            }

            // 首次写入或异常/重置回退：全量原子写盘（同目录临时文件 + rename）
            sidecarTarget = null;
            writtenCount = 0;
            writtenBytes = 0;
            const payload = records.length > 0 ? `${records.map((record) => JSON.stringify(record)).join("\n")}\n` : "";
            writeFileAtomicSync(target, payload);
            sidecarTarget = target;
            writtenCount = records.length;
            writtenBytes = Buffer.byteLength(payload, "utf8");

            // 跨 run 旧侧车防御性清理：每实例仅首次落盘执行一次，避免后续 2s 刷新重复 readdirSync；
            // 独立 try/catch 避免清理失败误报已成功的落盘失败
            if (!cleanedOldSidecars) {
                cleanedOldSidecars = true;
                try {
                    const escapedSubId = subId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
                    const sameSubPattern = new RegExp(`^\\d+_${escapedSubId}\\.jsonl$`);
                    for (const other of readdirSync(dir)) {
                        if (other === name || !sameSubPattern.test(other)) continue;
                        try { rmSync(join(dir, other), { force: true }); } catch { /* 尽力而为 */ }
                    }
                } catch {
                    /* 尽力而为 */
                }
            }
            return target;
        } catch (error) {
            // 轨迹是辅助展示面：落盘失败只告警，不阻断调用方主流程；null 让调用方知道没写上
            const message = error instanceof Error ? error.message : String(error);
            getAcpContext().log.warn(`[acp-agents] trace sidecar write failed (subId=${params.subId}): ${message}`);
            return null;
        }
    }

    return {
        startedAt,
        appendUser,
        appendAssistant,
        appendToolResult,
        setStatus,
        details,
        flush,
        writeSidecar,
        entries,
    };
}
