import type { Message, Usage } from "@earendil-works/pi-ai";
import type { SingleResult, SubagentDetailsResult, UsageStats } from "./types.js";

export function createUsageStats(): UsageStats {
    return {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        cacheWrite1h: 0,
        cacheWrite1hReported: false,
        reasoning: 0,
        reasoningReported: false,
        cost: 0,
        costBreakdown: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextTokens: 0,
        turns: 0,
    };
}

export function addUsageToStats(target: UsageStats, usage: Usage): void {
    target.input += usage.input;
    target.output += usage.output;
    target.cacheRead += usage.cacheRead;
    target.cacheWrite += usage.cacheWrite;
    if (usage.cacheWrite1h !== undefined) {
        target.cacheWrite1h = (target.cacheWrite1h ?? 0) + usage.cacheWrite1h;
        target.cacheWrite1hReported = true;
    }
    if (usage.reasoning !== undefined) {
        target.reasoning += usage.reasoning;
        target.reasoningReported = true;
    }
    // pi-ai 1.7.0：image usage 区分 image output tokens（output 子集，同 reasoning 模式）
    if (usage.imageOutput !== undefined) {
        target.imageOutput = (target.imageOutput ?? 0) + usage.imageOutput;
        target.imageOutputReported = true;
    }
    const costBreakdown = target.costBreakdown ??= { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
    costBreakdown.input += usage.cost?.input ?? 0;
    costBreakdown.output += usage.cost?.output ?? 0;
    costBreakdown.cacheRead += usage.cost?.cacheRead ?? 0;
    costBreakdown.cacheWrite += usage.cost?.cacheWrite ?? 0;
    target.cost += usage.cost?.total ?? 0;
    target.contextTokens = usage.totalTokens;
}

/**
 * 将多个子代理结果的 UsageStats 聚合为一个 pi-ai Usage 对象。
 * 供工具结果 usage 使用（ToolExecutionResult.usage，计入官方 pi.usage.tools 桶）。
 */
export function aggregateResultUsage(results: SingleResult[]): Usage | undefined {
    if (results.length === 0) return undefined;
    const totals = createUsageStats();
    for (const result of results) {
        const usage = result.usage;
        totals.input += usage.input;
        totals.output += usage.output;
        totals.cacheRead += usage.cacheRead;
        totals.cacheWrite += usage.cacheWrite;
        totals.cacheWrite1h = (totals.cacheWrite1h ?? 0) + (usage.cacheWrite1h ?? 0);
        totals.cacheWrite1hReported ||= usage.cacheWrite1hReported === true;
        totals.reasoning += usage.reasoning ?? 0;
        totals.reasoningReported ||= usage.reasoningReported ?? usage.reasoning !== 0;
        totals.imageOutput = (totals.imageOutput ?? 0) + (usage.imageOutput ?? 0);
        totals.imageOutputReported ||= usage.imageOutputReported === true;
        if (usage.costBreakdown) {
            totals.costBreakdown ??= { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
            totals.costBreakdown.input += usage.costBreakdown.input;
            totals.costBreakdown.output += usage.costBreakdown.output;
            totals.costBreakdown.cacheRead += usage.costBreakdown.cacheRead;
            totals.costBreakdown.cacheWrite += usage.costBreakdown.cacheWrite;
        }
        totals.cost += usage.cost;
    }

    const costBreakdown = totals.costBreakdown ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
    return {
        input: totals.input,
        output: totals.output,
        cacheRead: totals.cacheRead,
        cacheWrite: totals.cacheWrite,
        ...(totals.cacheWrite1hReported ? { cacheWrite1h: totals.cacheWrite1h } : {}),
        ...(totals.reasoningReported ? { reasoning: totals.reasoning } : {}),
        ...(totals.imageOutputReported ? { imageOutput: totals.imageOutput } : {}),
        totalTokens: totals.input + totals.output + totals.cacheRead + totals.cacheWrite,
        cost: {
            ...costBreakdown,
            total: totals.cost,
        },
    };
}

export function getFinalOutput(messages: Message[]): string {
    for (let i = messages.length - 1; i >= 0; i--) {
        const msg = messages[i];
        if (msg.role === "assistant") {
            for (const part of msg.content) {
                if (part.type === "text") return part.text;
            }
        }
    }
    return "";
}

/**
 * 流式 update 专用的 result 瘦身（2026-09-03 OOM 复盘）。
 *
 * tool_execution_update 以 ~3.3 条/秒推送、且在 SSE 背压下滞留写链闭包，
 * payload 必须是 KB 级常量。这里用显式字段白名单（不做 ...r 展开——那会把
 * 全量 messages 原样带出），只保留前端/TUI/attach 快照恢复实际消费的字段：
 * 前端（useChatState/ToolInvocation）读 agent/status/exitCode/subagentSessionId/
 * streamingText/mode/statusText；TUI 通用组件只读 content 文本块；轨迹走
 * server-routes 独立 API 直读落盘 jsonl。details.messages 全端零消费。
 *
 * 全量数据仍由任务结束时的 makeDetails 组装进最终 toolResult（一次性，可持久化）。
 * 对已瘦身结果幂等（parallel 流式期间 allResults 混合完整/瘦身元素重复过 map）。
 */
export function toStreamResult(r: SingleResult): SubagentDetailsResult {
    return {
        agent: r.agent,
        exitCode: r.exitCode,
        messages: [],
        usage: r.usage,
        model: r.model,
        selectedModelRef: r.selectedModelRef,
        actualModelRef: r.actualModelRef,
        stopReason: r.stopReason,
        errorMessage: r.errorMessage,
        step: r.step,
        status: r.status,
        streamingText: r.streamingText,
        currentTool: r.currentTool,
        startedAt: r.startedAt,
        endedAt: r.endedAt,
        lastActivityAt: r.lastActivityAt,
        subagentSessionId: r.subagentSessionId,
        resumedFrom: r.resumedFrom,
    };
}
