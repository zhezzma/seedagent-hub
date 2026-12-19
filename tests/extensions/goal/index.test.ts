/**
 * goal 扩展单测（pi-harness 契约形态，Task 11b 复活重写）。
 *
 * 纯函数面（evaluateGoalTurn）。findLastAssistantMessage 及其 stopReason 分支随旧
 * agent_end 机制一并移除（before_run_end 只在成功完成边界触发，中止/失败 run 不进钩子）。
 * 契约布线（before_run_end.followUp / /goal 命令）见 agent-end.test.ts。
 */
import { describe, expect, it } from "vitest";

import { evaluateGoalTurn } from "@/extensions/goal/index.js";

describe("goal evaluateGoalTurn", () => {
    const baseState = {
        enabled: true,
        turnCount: 0,
        startedAt: 0,
        startMessage: "",
        turnMessage: "",
        maxTurns: 0,
        llmJudge: { enabled: false },
    } as any;

    it("正常推进轮数", () => {
        const decision = evaluateGoalTurn(baseState);
        expect(decision.stop).toBe(false);
        expect(decision.nextTurnCount).toBe(1);
    });

    it("达到 maxTurns 上限时停止为 max", () => {
        const limited = { ...baseState, turnCount: 4, maxTurns: 5 };
        const decision = evaluateGoalTurn(limited);
        expect(decision.stop).toBe(true);
        expect(decision.kind).toBe("max");
    });
});
