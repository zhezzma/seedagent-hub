import type { JsonValue } from "@earendil-works/chord/json";
import type { Message } from "@earendil-works/pi-ai";
import type { ToolExecutionResult } from "@earendil-works/pi-durable";
import type {
    AgentTraceBackgroundEntry,
    AgentTraceDetails,
    AgentTraceDetailsResult,
    AgentTraceDisplayItem,
    AgentTraceStatus,
    AgentTraceUsageCostBreakdown,
    AgentTraceUsageStats,
} from "@seedagent/sdk";

export type UsageCostBreakdown = AgentTraceUsageCostBreakdown;
export type UsageStats = AgentTraceUsageStats;

/** 子代理当前的运行状态 */
export type SubagentStatus = AgentTraceStatus;

interface ModelSnapshot {
    selectedModelRef?: string;
    actualModelRef?: string;
}

export interface SingleResult extends ModelSnapshot {
    agent: string;
    task: string;
    exitCode: number;
    messages: Message[];
    usage: UsageStats;
    model?: string;
    stopReason?: string;
    errorMessage?: string;
    step?: number;

    // ─── 实时进度追踪字段 ───
    /** 当前状态 */
    status?: SubagentStatus;
    /** LLM 正在流式生成的文本（实时更新） */
    streamingText?: string;
    /** 当前正在执行的工具名称 */
    currentTool?: string;
    /** 当前工具的参数（可选，简略） */
    currentToolArgs?: Record<string, any>;
    /** 开始时间 (ms) */
    startedAt?: number;
    /** 结束时间 (ms)：进入终态（completed/error/aborted）时写入，供前端展示最终耗时 */
    endedAt?: number;
    /** 上次活动时间 (ms)，前端可用于判断是否"卡住" */
    lastActivityAt?: number;

    // ─── 轨迹回放字段（客户端「查看子代理轨迹」用）───
    /** 子代理自身 session 的 id；轨迹存于随会话的 durable 存储（SQLite），非独立 jsonl 文件。
     *  随 details 事件流与最终 toolResult details 一并到达前端，供其定位轨迹会话。 */
    subagentSessionId?: string;
    /** 恢复续跑（action:"resume"）：本结果来自从哪个子会话 fork 续跑（源子会话 id 字符串化）；首跑无此字段。 */
    resumedFrom?: string;
    /** 后台工人名（bg-N，status 动作的 results 随行）：与子代理配置 id（agent 字段的
     *  ephemeral_* 名）对不上号，卡片行展示 bg-N 靠它；前台/resume 结果无此字段。 */
    bgName?: string;
}

export type SubagentDetailsResult = AgentTraceDetailsResult & ModelSnapshot;
export type BackgroundTraceEntry = AgentTraceBackgroundEntry;
export type SubagentDetails = AgentTraceDetails;
export type DisplayItem = AgentTraceDisplayItem;

/**
 * onUpdate 流式部分结果：上游 ToolExecutionResult 的子集——流式只需 output/details/usage/isError/control，
 * 无 diagnostics。T 不加 JsonValue 约束，类型收口发生在最终结果（ToolExecutionResult）。
 */
export type ToolProgress<T> = Pick<ToolExecutionResult<JsonValue>, "output" | "isError" | "usage" | "control"> & {
    details?: T;
};

export type OnUpdateCallback = (partial: ToolProgress<SubagentDetails>) => void;
