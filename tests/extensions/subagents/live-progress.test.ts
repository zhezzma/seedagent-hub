/**
 * applyLiveProgress 单元测试：durable 前台模式无逐消息流式事件，轮询到新条目时
 * 从子会话条目提取实时进度（turns/currentTool/streamingText/状态切换）是前端
 * 运行中卡片（ToolInvocation：🔧 工具行 / Turn N / ▸ streaming 预览）的唯一增量来源。
 */
import { describe, expect, it } from "vitest";
import { applyLiveProgress } from "@/extensions/subagents/executor.js";
import type { SingleResult } from "@/extensions/subagents/types.js";

function baseResult(): SingleResult {
    return {
        agent: "researcher",
        task: "t",
        exitCode: 0,
        messages: [],
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0, cacheWrite1hReported: false, reasoning: 0, reasoningReported: false, cost: 0, costBreakdown: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextTokens: 0, turns: 0 },
        model: undefined,
        step: undefined,
        status: "initializing",
        streamingText: "",
        startedAt: 0,
        lastActivityAt: 0,
    } as unknown as SingleResult;
}

const entry = (...messages: unknown[]) => ({ model: messages });

describe("applyLiveProgress", () => {
    it("末条 assistant 带 toolCall → tool_running + currentTool", () => {
        const r = baseResult();
        applyLiveProgress(r, [
            entry({ role: "assistant", stopReason: "toolUse", content: [{ type: "toolCall", name: "bash" }] }),
        ] as never);
        expect(r.status).toBe("tool_running");
        expect(r.currentTool).toBe("bash");
        expect(r.usage.turns).toBe(1);
        expect(r.streamingText).toBe("");
    });

    it("末条 assistant 纯文本 → thinking + 尾部预览", () => {
        const r = baseResult();
        applyLiveProgress(r, [
            entry({ role: "assistant", stopReason: "toolUse", content: [{ type: "toolCall", name: "bash" }] }),
            entry({ role: "assistant", stopReason: "endTurn", content: [{ type: "text", text: "AB".repeat(300) }] }),
        ] as never);
        expect(r.status).toBe("thinking");
        expect(r.currentTool).toBeUndefined();
        expect(r.usage.turns).toBe(2);
        // 只留尾部 400 字符（流式推送瘦身约束）
        expect(r.streamingText?.length).toBe(400);
        expect(r.streamingText?.endsWith("AB")).toBe(true);
    });

    it("末条 assistant 带 toolCall 且 toolResult 已落盘 → 切回 thinking 并清空 currentTool", () => {
        const r = baseResult();
        applyLiveProgress(r, [
            entry({
                role: "assistant",
                stopReason: "toolUse",
                content: [{ type: "toolCall", id: "call-1", name: "bash" }],
            }),
            entry({
                role: "toolResult",
                toolCallId: "call-1",
                content: [{ type: "text", text: "ok" }],
            }),
        ] as never);
        expect(r.status).toBe("thinking");
        expect(r.currentTool).toBeUndefined();
        expect(r.usage.turns).toBe(1);
    });

    it("同轮多个 toolCall 部分返回 → 保持 tool_running 并指向尚未完成的工具", () => {
        const r = baseResult();
        applyLiveProgress(r, [
            entry({
                role: "assistant",
                stopReason: "toolUse",
                content: [
                    { type: "toolCall", id: "c1", name: "read" },
                    { type: "toolCall", id: "c2", name: "grep" },
                ],
            }),
            entry({
                role: "toolResult",
                toolCallId: "c2",
                content: [{ type: "text", text: "matches" }],
            }),
        ] as never);
        expect(r.status).toBe("tool_running");
        expect(r.currentTool).toBe("read");
        expect(r.usage.turns).toBe(1);
    });

    it("无 assistant 条目 → 保持现状不炸", () => {
        const r = baseResult();
        applyLiveProgress(r, [entry({ role: "user", content: "hi" })] as never);
        expect(r.status).toBe("initializing");
        expect(r.usage.turns).toBe(0);
    });
});
