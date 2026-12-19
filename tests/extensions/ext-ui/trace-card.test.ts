// trace-card 纯函数行为基线（对应 e591565^ 删除的 agent-trace-card 客户端测试，
// 逻辑迁移至 packages/ext-ui-sdk/src/trace-card.ts——AcpToolCard/SubagentToolCard/
// BgAgentsBar 等轨迹类工具卡共享）。
import { describe, expect, it } from "vitest";
import {
    effectiveAgentStatus,
    extractAgentTraceResults,
    extractTraceTarget,
    extractTraceTask,
    formatAgentCardStatusText,
    formatElapsed,
    getStatusIcon,
    getStatusLabel,
    isAbortErrorMessage,
    isActiveRowStatus,
    isToolCardAborted,
    normalizeAgentTraceRows,
    normalizeToolArgs,
    sortAgentRows,
} from "@seedagent/sdk/ui";

describe("状态判定", () => {
    it("isActiveRowStatus：五个活跃态 true，终态/未知 false", () => {
        for (const s of ["pending", "initializing", "thinking", "tool_running", "working"]) {
            expect(isActiveRowStatus(s)).toBe(true);
        }
        for (const s of ["completed", "error", "aborted", "interrupted", "idle", undefined, ""]) {
            expect(isActiveRowStatus(s)).toBe(false);
        }
    });

    it("isAbortErrorMessage：识别消息级中止", () => {
        expect(isAbortErrorMessage("Request was aborted")).toBe(true);
        expect(isAbortErrorMessage("operation was aborted")).toBe(true);
        expect(isAbortErrorMessage("Connection refused")).toBe(false);
        expect(isAbortErrorMessage(undefined)).toBe(false);
        expect(isAbortErrorMessage("")).toBe(false);
    });

    it("isToolCardAborted：<harness> 块内 abort 诊断", () => {
        const harness = "<harness>\n[error] Tool bash was aborted\n</harness>";
        expect(isToolCardAborted(harness)).toBe(true);
        // harness 块内无 abort 行 → 不算
        expect(isToolCardAborted("<harness>\n[error] other\n</harness>")).toBe(false);
        // 无 harness 包裹的裸 abort 行（消息级不匹配该形态）→ 走 errorMessage 路
        expect(isToolCardAborted("[error] Tool x was aborted")).toBe(false);
    });

    it("isToolCardAborted：content 数组/对象形态的 harness 块", () => {
        const block = { type: "text", text: "<harness>\n[error] Tool x was aborted\n</harness>" };
        expect(isToolCardAborted([block])).toBe(true);
        expect(isToolCardAborted({ type: "text", text: "<harness>\n[error] Tool x was aborted\n</harness>" })).toBe(true);
        expect(isToolCardAborted({ content: [block] })).toBe(true);
    });

    it("isToolCardAborted：JSON 字符串 errorMessage 解析后命中 harness 块", () => {
        const json = JSON.stringify({ content: [{ type: "text", text: "<harness>\n[error] Tool x was aborted\n</harness>" }] });
        expect(isToolCardAborted(undefined, json)).toBe(true);
        expect(isToolCardAborted(undefined, "  ")).toBe(false);
        expect(isToolCardAborted(undefined, "Request was aborted")).toBe(true);
    });
});

describe("extractAgentTraceResults / effectiveAgentStatus", () => {
    it("仅提取 mode+results 形态且含标识字段的行", () => {
        expect(extractAgentTraceResults(null)).toEqual([]);
        expect(extractAgentTraceResults({ results: [] })).toEqual([]);
        expect(extractAgentTraceResults({ mode: "parallel", results: [{ agent: "a" }] })).toEqual([]);
        const rows = extractAgentTraceResults({
            mode: "parallel",
            results: [
                { agent: "a", status: "completed" },
                { agent: "b", traceSessionId: "t1" },
                { agent: "c", exitCode: 1 },
                "junk",
            ],
        });
        expect(rows).toHaveLength(3);
    });

    it("有效终态：前台已结算 + exitCode 驱动", () => {
        expect(effectiveAgentStatus({ status: "working", exitCode: 1 }, [{ status: "working", exitCode: 1 }], "parallel", "success")).toBe("error");
        expect(effectiveAgentStatus({ status: "working", exitCode: 0 }, [{ status: "working", exitCode: 0 }], "parallel", "success")).toBe("completed");
        // 后台模式未结算 → 原样返回
        expect(effectiveAgentStatus({ status: "working", exitCode: 1 }, [], "background", "success")).toBe("working");
        // 终态原样透传（含 interrupted）
        expect(effectiveAgentStatus({ status: "completed" }, [], "parallel", "success")).toBe("completed");
        expect(effectiveAgentStatus({ status: "interrupted" }, [], "parallel", "success")).toBe("interrupted");
        // cardState=error + aborted → aborted
        expect(effectiveAgentStatus({ status: "thinking" }, [], "parallel", "error", true)).toBe("aborted");
        expect(effectiveAgentStatus({ status: "thinking" }, [], "parallel", "error", false)).toBe("error");
        // 多行且有人 completed → 无 exitCode 的残留行视为 aborted（stop 场景）
        expect(effectiveAgentStatus({ status: "working" }, [{ status: "completed" }, { status: "working" }], "parallel", "success")).toBe("aborted");
        // 多行已结算且行带 exitCode === 0 → 永不误判为 aborted
        expect(
            effectiveAgentStatus(
                { status: "working", exitCode: 0 },
                [{ status: "completed" }, { status: "working", exitCode: 0 }],
                "parallel",
                "success",
            ),
        ).toBe("completed");
    });

    it("normalizeAgentTraceRows：终态清 currentTool", () => {
        const rows = normalizeAgentTraceRows(
            [{ status: "working", currentTool: "bash" }],
            "parallel",
            "success",
        );
        expect(rows[0]).toMatchObject({ status: "completed", currentTool: undefined });
    });
});

describe("sortAgentRows / 汇总文案", () => {
    it("活跃行优先，组内按 lastActivityAt 降序", () => {
        const rows = sortAgentRows([
            { agent: "done", status: "completed", lastActivityAt: 999 },
            { agent: "act-old", status: "working", lastActivityAt: 1 },
            { agent: "act-new", status: "pending", lastActivityAt: 2 },
        ]);
        expect(rows.map((r) => r.agent)).toEqual(["act-new", "act-old", "done"]);
    });

    it("多行前台汇总：运行中 / 全成 / 全中止 / 全失败 / 混合", () => {
        const mk = (statuses: string[]) => statuses.map((s) => ({ agent: s, status: s }));
        expect(formatAgentCardStatusText("t", mk(["working", "completed"]), "parallel", "en")).toContain("Running 1/2");
        expect(formatAgentCardStatusText("t", mk(["completed", "completed"]), "parallel", "en")).toContain("Completed 2/2");
        expect(formatAgentCardStatusText("t", mk(["aborted", "aborted"]), "parallel", "en")).toContain("Aborted 2/2");
        expect(formatAgentCardStatusText("t", mk(["error", "error"]), "parallel", "en")).toContain("Failed 2/2");
        expect(formatAgentCardStatusText("t", mk(["completed", "error"]), "parallel", "en")).toContain("Failed/Aborted 1");
        // 中文 locale（多行才走汇总分支）
        expect(formatAgentCardStatusText("t", mk(["working", "completed"]), "parallel", "zh-CN")).toContain("运行中 1/2");
    });

    it("单行汇总：图标 + 名称 + 状态标签（含 interrupted）", () => {
        const text = formatAgentCardStatusText("subagent", [{ agent: "coder", status: "completed" }], "parallel", "zh");
        expect(text).toContain("✅");
        expect(text).toContain("subagent:");
        expect(text).toContain("coder");
        expect(text).toContain("已完成");

        const interruptedText = formatAgentCardStatusText("subagent", [{ agent: "coder", status: "interrupted" }], "parallel", "zh");
        expect(interruptedText).toBe("⚠️ subagent: coder 已中断");

        // 多行汇总时 interrupted 不得误归入运行中
        const multiText = formatAgentCardStatusText("subagent", [
            { agent: "a", status: "completed" },
            { agent: "b", status: "interrupted" },
        ], "parallel", "en");
        expect(multiText).not.toContain("Running");
        expect(multiText).toContain("Failed/Aborted 1");
    });
});

describe("工具参数提取", () => {
    it("normalizeToolArgs：对象透传、JSON 字符串解析、其余空对象", () => {
        expect(normalizeToolArgs({ a: 1 })).toEqual({ a: 1 });
        expect(normalizeToolArgs('{"agent":"x"}')).toEqual({ agent: "x" });
        expect(normalizeToolArgs("not json")).toEqual({});
        expect(normalizeToolArgs(null)).toEqual({});
        expect(normalizeToolArgs([1])).toEqual({});
    });

    it("extractTraceTarget：对象/JSON 字符串/引号字符串/双引号 name 兜底", () => {
        expect(extractTraceTarget({ agent: "coder" })).toBe("coder");
        expect(extractTraceTarget({ agent: '{"name":"coder"}' })).toBe("coder");
        expect(extractTraceTarget({ agent: '"coder"' })).toBe("coder");
        expect(extractTraceTarget({ agent: '{"nam":"x"}', name: "fallback" })).toBe("fallback");
        expect(extractTraceTarget({ agent: { name: "obj-agent" } })).toBe("obj-agent");
        expect(extractTraceTarget({ session: "sess-1" })).toBe("sess-1");
        expect(extractTraceTarget({})).toBe("");
    });

    it("extractTraceTask：按 message/task/instruction/prompt 顺序取首个非空", () => {
        expect(extractTraceTask({ message: "  do   it " })).toBe("do it");
        expect(extractTraceTask({ task: "t", message: "" })).toBe("t");
        expect(extractTraceTask({ prompt: "p" })).toBe("p");
        expect(extractTraceTask({})).toBe("");
    });
});

describe("展示辅助", () => {
    it("getStatusIcon / getStatusLabel", () => {
        expect(getStatusIcon("thinking")).toBe("🧠");
        expect(getStatusIcon("error")).toBe("❌");
        expect(getStatusIcon("interrupted")).toBe("⚠️");
        expect(getStatusIcon("unknown-status")).toBe("⏳");
        expect(getStatusLabel("completed", "zh")).toBe("已完成");
        expect(getStatusLabel("completed", "en-US")).toBe("Completed");
        expect(getStatusLabel("interrupted", "zh")).toBe("已中断");
        expect(getStatusLabel("interrupted", "en-US")).toBe("Interrupted");
        expect(getStatusLabel(undefined, "en")).toBe("Running");
    });

    it("formatElapsed：秒/分秒/空", () => {
        expect(formatElapsed(undefined)).toBe("");
        expect(formatElapsed(0, 65_000)).toBe(""); // startedAt 为 0/falsy 返回空
        expect(formatElapsed(60_000, 90_000)).toBe("30s");
        expect(formatElapsed(1_000, 126_000)).toBe("2m 5s");
    });
});
