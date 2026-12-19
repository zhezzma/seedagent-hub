/**
 * subagents 流式 update payload 瘦身断言（2026-09-03 OOM 复盘修复）。
 *
 * 事故链：tool_execution_update 的 partialResult 由 executor._doEmitUpdate 组装，
 * content=最后一条 assistant 全文 + details.messages=全部 assistant 消息全文
 * （makeDetails/getDisplayItems 无截断）。子代理断流残稿（88K+ 字符）完结进
 * currentResult.messages 后，每条推送从 ~1KB 膨胀到 354-521KB，3.3 条/秒 ×
 * 27 分钟在 SSE 写链闭包中线性堆积 → V8 堆 768MB OOM。
 *
 * 修复：流式路径（single/parallel/chain 三处 emit 点）的 results 一律
 * 经 toStreamResult 白名单瘦身——只保留前端/TUI/attach 快照恢复实际消费的
 * 小体积字段；全量数据仍由任务结束时的 makeDetails 组装（一次性，可进持久化）。
 */
import { describe, expect, it } from "vitest";
import { toStreamResult } from "@/extensions/subagents/utils.js";
import type { SingleResult } from "@/extensions/subagents/types.js";

/** 构造带大文本的完整 SingleResult（模拟断流残稿场景：88K 字符 assistant 全文） */
function makeFullResult(overrides: Partial<SingleResult> = {}): SingleResult {
    return {
        agent: "01a06776",
        task: "柴山林第9~12步生图 prompt 组装",
        exitCode: 0,
        messages: [
            {
                role: "assistant",
                content: [{ type: "text", text: "X".repeat(88_531) }],
            } as any,
            {
                role: "assistant",
                content: [{ type: "text", text: "Y".repeat(86_133) }],
            } as any,
        ],
        usage: {
            input: 100,
            output: 200,
            cacheRead: 0,
            cacheWrite: 0,
            cacheWrite1h: 0,
            cacheWrite1hReported: false,
            reasoning: 0,
            reasoningReported: false,
            cost: 0.01,
            costBreakdown: { input: 0, output: 0.01, cacheRead: 0, cacheWrite: 0 },
            contextTokens: 300,
            turns: 2,
        },
        model: "zai_glm-5.3-flash",
        status: "thinking",
        streamingText: "S".repeat(500),
        startedAt: 1756914576000,
        lastActivityAt: 1756914600000,
        subagentSessionId: "_sub01a06776",
        stopReason: undefined,
        errorMessage: undefined,
        ...overrides,
    } as SingleResult;
}

describe("toStreamResult", () => {
    it("payload 体积与 messages 体量解耦（88K×2 全文输入仍 < 2KB）", () => {
        const slim = toStreamResult(makeFullResult());
        const json = JSON.stringify(slim);
        expect(json.length).toBeLessThan(2000);
        // 明确不含任何残留全文
        expect(json).not.toContain("X".repeat(1000));
        expect(json).not.toContain("Y".repeat(1000));
    });

    it("不携带 task 与 messages 全文（前端/TUI 零消费的死重量）", () => {
        const slim = toStreamResult(makeFullResult());
        expect(slim.messages).toEqual([]);
        expect((slim as any).task).toBeUndefined();
    });

    it("保留前端消费字段：agent/status/exitCode/subagentSessionId/streamingText", () => {
        const slim = toStreamResult(makeFullResult());
        expect(slim.agent).toBe("01a06776");
        expect(slim.status).toBe("thinking");
        expect(slim.exitCode).toBe(0);
        expect(slim.subagentSessionId).toBe("_sub01a06776");
        expect(slim.streamingText).toHaveLength(500);
    });

    it("保留小体积元数据：usage/model/step/时间戳/errorMessage", () => {
        const slim = toStreamResult(makeFullResult({
            step: 9,
            errorMessage: "Stream ended without finish_reason",
            stopReason: "error",
        }));
        expect(slim.usage.turns).toBe(2);
        expect(slim.model).toBe("zai_glm-5.3-flash");
        expect(slim.step).toBe(9);
        expect(slim.errorMessage).toBe("Stream ended without finish_reason");
        expect(slim.stopReason).toBe("error");
        expect(slim.startedAt).toBe(1756914576000);
        expect(slim.lastActivityAt).toBe(1756914600000);
    });

    it("对已瘦身结果幂等（parallel 流式期间 allResults 混合完整/瘦身元素重复过 map）", () => {
        const once = toStreamResult(makeFullResult());
        const twice = toStreamResult(once as SingleResult);
        expect(JSON.stringify(twice)).toBe(JSON.stringify(once));
    });
});
