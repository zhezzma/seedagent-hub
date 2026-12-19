import { describe, expect, it } from "vitest";

import { isRetryableErrorMessage, parseJudgeResponse } from "@/extensions/goal/judge.js";

describe("goal isRetryableErrorMessage", () => {
    it("临时性错误文本可重试", () => {
        expect(isRetryableErrorMessage("overloaded_error")).toBe(true);
        expect(isRetryableErrorMessage("AI call timed out after 60000ms")).toBe(true);
        expect(isRetryableErrorMessage("503 service unavailable")).toBe(true);
    });

    it("额度/账单类不可重试", () => {
        expect(isRetryableErrorMessage("insufficient_quota")).toBe(false);
    });

    it("未知文本 / undefined 不可重试", () => {
        expect(isRetryableErrorMessage("something weird")).toBe(false);
        expect(isRetryableErrorMessage(undefined)).toBe(false);
    });
});

describe("goal parseJudgeResponse", () => {
    it("纯散文（无任何 JSON）抛出清晰错误，而不是 JSON.parse 天书报错", () => {
        expect(() => parseJudgeResponse("我看到了上一轮的工作，看起来已经完成了。")).toThrow(
            /裁判未返回 JSON/,
        );
    });

    it("合法 JSON 正常解析", () => {
        expect(parseJudgeResponse('{"continue": true, "continueMessage": "继续"}')).toEqual({
            continue: true,
            continueMessage: "继续",
        });
    });

    it("散文夹带 JSON 仍能抠出并解析", () => {
        expect(
            parseJudgeResponse('好的，我的判断是：{"continue": false, "continueMessage": ""} 以上。'),
        ).toEqual({ continue: false, continueMessage: "" });
    });

    it("散文夹带非法 JSON（如 {结论:继续}）抛清晰错误，而不是 JSON.parse 天书报错", () => {
        expect(() => parseJudgeResponse("判断如下 {结论:继续} 以上")).toThrow(
            /裁判未返回合法 JSON/,
        );
    });

    it("只有 { 没有 } / 空串都抛“裁判未返回 JSON”", () => {
        expect(() => parseJudgeResponse("{")).toThrow(/裁判未返回 JSON/);
        expect(() => parseJudgeResponse("")).toThrow(/裁判未返回 JSON/);
    });

    it("合法 JSON 但缺少 continue 字段抛对应错误", () => {
        expect(() => parseJudgeResponse('{"continueMessage": "x"}')).toThrow(
            /缺少 continue 字段/,
        );
    });

    it("```json 代码块包裹也能解析", () => {
        expect(parseJudgeResponse('```json\n{"continue": true}\n```')).toEqual({
            continue: true,
            continueMessage: undefined,
        });
    });
});
