import { describe, expect, it } from "vitest";

import { parseGoalCommand } from "@/extensions/goal/parser.js";

describe("goal parser", () => {
    it("parses space-separated options", () => {
        expect(
            parseGoalCommand(
                '执行任务 --turns 10 --turn-prompt "继续推进" --judge-model local-codex/gpt-5.5',
            ),
        ).toMatchObject({
            kind: "start",
            startMessage: "执行任务",
            maxTurns: 10,
            turnMessage: expect.stringContaining("继续推进"),
            llmJudge: {
                enabled: true,
                mode: "explicit",
                provider: "local-codex",
                model: "gpt-5.5",
            },
        });
    });

    it("裸 /goal（无 --turns、无裁判配置）默认 maxTurns=0 且启用 session 裁判", () => {
        expect(parseGoalCommand("执行任务")).toMatchObject({
            kind: "start",
            startMessage: "执行任务",
            maxTurns: 0,
            llmJudge: { enabled: true, mode: "session" },
        });
    });

    it("仅 --turns（无裁判配置）进入固定轮数模式，不启用裁判", () => {
        expect(parseGoalCommand("执行任务 --turns 3")).toMatchObject({
            kind: "start",
            startMessage: "执行任务",
            maxTurns: 3,
            llmJudge: { enabled: false },
        });
    });

    it("单独 --turn-prompt（无 --turns、无裁判配置）仍落入默认裁判模式，turnMessage 作为 fallback", () => {
        expect(parseGoalCommand('执行任务 --turn-prompt "继续推进"')).toMatchObject({
            kind: "start",
            startMessage: "执行任务",
            maxTurns: 0,
            turnMessage: expect.stringContaining("继续推进"),
            llmJudge: { enabled: true, mode: "session" },
        });
    });

    it("enables session judge with custom prompt for --judge-prompt alone", () => {
        expect(
            parseGoalCommand('执行任务 --judge-prompt "完成一次则继续下一次"'),
        ).toMatchObject({
            kind: "start",
            startMessage: "执行任务",
            maxTurns: 0,
            llmJudge: {
                enabled: true,
                mode: "session",
                judgePrompt: "完成一次则继续下一次",
            },
        });
    });

    it("--turns 与 --judge-prompt 同时存在：裁判启用且 maxTurns 作为兜底上限", () => {
        expect(
            parseGoalCommand('执行任务 --turns 10 --judge-prompt "没完成就继续"'),
        ).toMatchObject({
            kind: "start",
            startMessage: "执行任务",
            maxTurns: 10,
            llmJudge: { enabled: true, mode: "session", judgePrompt: "没完成就继续" },
        });
    });

    it("combines --judge-prompt with --judge-model regardless of order", () => {
        const expected = {
            kind: "start",
            startMessage: "执行任务",
            llmJudge: {
                enabled: true,
                mode: "explicit",
                provider: "local-codex",
                model: "gpt-5.5",
                judgePrompt: "自定义规则",
            },
        };
        expect(
            parseGoalCommand('执行任务 --judge-model local-codex/gpt-5.5 --judge-prompt "自定义规则"'),
        ).toMatchObject(expected);
        expect(
            parseGoalCommand('执行任务 --judge-prompt "自定义规则" --judge-model local-codex/gpt-5.5'),
        ).toMatchObject(expected);
    });

    it("treats removed --stop as plain start message text", () => {
        expect(parseGoalCommand("执行任务 --stop 完成")).toMatchObject({
            kind: "start",
            startMessage: "执行任务 --stop 完成",
        });
    });

    it("off/stop 控制词已移除：拒绝并提示按钮入口（不得落入 start 解析被当任务消息）", () => {
        for (const word of ["off", "stop"]) {
            expect(() => parseGoalCommand(word)).toThrow("/goal off 已移除");
        }
    });

    it("空引号参数保留占位，不被丢弃（同步上游 pi #10867 修复）", () => {
        // tokenize 层与上游 parseCommandArgs 对齐："" 是独立空 token，不再被跳过；
        // 旧实现在此返回 "执行 任务"（单空格，空 token 被吞）。
        expect(parseGoalCommand('执行 "" 任务')).toMatchObject({
            kind: "start",
            startMessage: "执行  任务",
        });
        expect(parseGoalCommand("a '' c --turns 2")).toMatchObject({
            kind: "start",
            startMessage: "a  c",
            maxTurns: 2,
        });
    });

    it("treats status as start message, not a control command", () => {
        expect(parseGoalCommand("执行任务 status")).toMatchObject({
            kind: "start",
            startMessage: "执行任务 status",
        });
    });

    it("rejects malformed explicit --judge-model value", () => {
        expect(() => parseGoalCommand("执行任务 --judge-model openai")).toThrow(
            "--judge-model 格式必须是 provider/model",
        );
    });

    it("rejects equals-style options", () => {
        expect(() => parseGoalCommand("执行任务 --turns=10")).toThrow("请使用空格分隔参数");
        expect(() => parseGoalCommand("执行任务 --turn-prompt=继续")).toThrow("请使用空格分隔参数");
        expect(() => parseGoalCommand("执行任务 --judge-prompt=规则")).toThrow("请使用空格分隔参数");
        expect(() => parseGoalCommand("执行任务 --judge-model=local-codex/gpt-5.5")).toThrow(
            "请使用空格分隔参数",
        );
    });

    it("--turns 与 explicit 裁判同时存在：maxTurns 作为硬上限、裁判为 explicit", () => {
        expect(
            parseGoalCommand("执行任务 --turns 10 --judge-model local-codex/gpt-5.5"),
        ).toMatchObject({
            kind: "start",
            startMessage: "执行任务",
            maxTurns: 10,
            llmJudge: { enabled: true, mode: "explicit", provider: "local-codex", model: "gpt-5.5" },
        });
    });

    it("rejects missing option values before another flag", () => {
        expect(() => parseGoalCommand("执行任务 --turns --judge-prompt x")).toThrow("--turns 需要一个值");
        expect(() => parseGoalCommand("执行任务 --turn-prompt --judge-prompt x")).toThrow("--turn-prompt 需要一个值");
        expect(() => parseGoalCommand("执行任务 --judge-prompt --turns 2")).toThrow("--judge-prompt 需要一个值");
        expect(() => parseGoalCommand("执行任务 --judge-model --turns 2")).toThrow(
            "--judge-model 需要一个值，格式 provider/model",
        );
    });
});

describe("goal parser 配置默认值注入", () => {
    it("defaults.turns 使裸命令落入固定轮数模式（等效隐式 --turns）", () => {
        expect(parseGoalCommand("执行任务", { turns: 10 })).toMatchObject({
            kind: "start",
            maxTurns: 10,
            llmJudge: { enabled: false },
        });
    });

    it("defaults.judgeModel 将裸命令的默认 session 裁判升级为 explicit", () => {
        expect(parseGoalCommand("执行任务", { judgeModel: "openai/gpt-4o" })).toMatchObject({
            kind: "start",
            maxTurns: 0,
            llmJudge: { enabled: true, mode: "explicit", provider: "openai", model: "gpt-4o" },
        });
    });

    it("defaults.turns + judgeModel 组合 = explicit 裁判 + 轮数硬上限", () => {
        expect(parseGoalCommand("执行任务", { turns: 5, judgeModel: "openai/gpt-4o" })).toMatchObject({
            kind: "start",
            maxTurns: 5,
            llmJudge: { enabled: true, mode: "explicit", provider: "openai", model: "gpt-4o" },
        });
    });

    it("显式 --turns + defaults.judgeModel 等效隐式带 --judge-model：启用 explicit 裁判", () => {
        expect(parseGoalCommand("执行任务 --turns 3", { judgeModel: "openai/gpt-4o" })).toMatchObject({
            kind: "start",
            maxTurns: 3,
            llmJudge: { enabled: true, mode: "explicit", provider: "openai", model: "gpt-4o" },
        });
    });

    it("--judge-prompt + defaults.judgeModel 升级为 explicit 且保留 judgePrompt", () => {
        expect(
            parseGoalCommand('执行任务 --judge-prompt "完成一次则继续"', { judgeModel: "openai/gpt-4o" }),
        ).toMatchObject({
            kind: "start",
            llmJudge: {
                enabled: true,
                mode: "explicit",
                provider: "openai",
                model: "gpt-4o",
                judgePrompt: "完成一次则继续",
            },
        });
    });

    it("命令行显式参数优先于配置默认值", () => {
        expect(
            parseGoalCommand(
                '执行任务 --turns 3 --turn-prompt "命令行消息" --judge-model local/x',
                { turns: 10, turnPrompt: "配置消息", judgeModel: "openai/gpt-4o" },
            ),
        ).toMatchObject({
            kind: "start",
            maxTurns: 3,
            turnMessage: expect.stringContaining("命令行消息"),
            llmJudge: { enabled: true, mode: "explicit", provider: "local", model: "x" },
        });
    });

    it("defaults.turnPrompt 注入，且单独注入时不改变默认裁判模式", () => {
        expect(parseGoalCommand("执行任务", { turnPrompt: "配置续跑消息" })).toMatchObject({
            kind: "start",
            turnMessage: expect.stringContaining("配置续跑消息"),
            llmJudge: { enabled: true, mode: "session" },
        });
    });

    it("所有来源的 turnMessage 统一追加「汇报当前完成状态」要求（默认/--turn-prompt/配置默认值）", () => {
        const suffix = (message: string) => {
            const result = parseGoalCommand(`执行任务 --turn-prompt "${message}"`);
            if (result.kind !== "start") throw new Error("期望 start");
            return result.turnMessage;
        };
        const configured = parseGoalCommand("执行任务", { turnPrompt: "配置消息" });
        const bare = parseGoalCommand("执行任务");
        if (configured.kind !== "start" || bare.kind !== "start") throw new Error("期望 start");

        for (const message of [suffix("自定义消息"), configured.turnMessage, bare.turnMessage]) {
            expect(message).toContain("汇报当前完成状态");
        }
        // 追加不改变原文：自定义消息仍是前缀
        expect(suffix("自定义消息").startsWith("自定义消息\n\n")).toBe(true);
    });

    it("非法 defaults（非正整数 turns）被防御性忽略", () => {
        expect(parseGoalCommand("执行任务", { turns: -3 })).toMatchObject({
            kind: "start",
            maxTurns: 0,
            llmJudge: { enabled: true, mode: "session" },
        });
    });

    it("非法 defaults.judgeModel 格式直接抛错（provider/model 校验）", () => {
        expect(() => parseGoalCommand("执行任务", { judgeModel: "无斜杠" })).toThrow(
            "--judge-model 格式必须是 provider/model",
        );
    });
});
