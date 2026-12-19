import { beforeEach, describe, expect, it, vi } from "vitest";

// 模块级闭包：mock 工厂只引用（不立即访问）这些变量，避免 vi.mock hoisting TDZ。
let currentConfig: any = null;

import { configureGoalConfig, loadGoalDefaults } from "@/extensions/goal/config.js";

configureGoalConfig({
    get: () => currentConfig,
    update: (fn) => {
        currentConfig = fn(currentConfig ?? {});
        return currentConfig;
    },
});

describe("loadGoalDefaults", () => {
    beforeEach(() => {
        currentConfig = null;
    });

    it("合法字段全部透传", () => {
        currentConfig = { turns: 5, turnPrompt: "推进", judgeModel: "openai/gpt-4o" };
        expect(loadGoalDefaults()).toEqual({ turns: 5, turnPrompt: "推进", judgeModel: "openai/gpt-4o" });
    });

    it("无配置 / 空配置返回空对象（裸 /goal 保持内置行为）", () => {
        currentConfig = null;
        expect(loadGoalDefaults()).toEqual({});
        currentConfig = {};
        expect(loadGoalDefaults()).toEqual({});
    });

    it("judgeModel 斜杠位置坏的值静默忽略（与 parseExplicitJudgeModel 同规则）", () => {
        // 这些值若被放行，会让所有不带显式 --judge-model 的 /goal 调用抛错
        for (const bad of ["openrouter/", "/gpt-4o", "/", "无斜杠"]) {
            currentConfig = { judgeModel: bad };
            expect(loadGoalDefaults()).toEqual({});
        }
    });

    it("非法 turns（非整数/非正数）静默忽略", () => {
        for (const bad of [0, -3, 2.5, "10"]) {
            currentConfig = { turns: bad };
            expect(loadGoalDefaults()).toEqual({});
        }
    });

    it("空白 turnPrompt 静默忽略", () => {
        currentConfig = { turnPrompt: "   " };
        expect(loadGoalDefaults()).toEqual({});
    });
});
