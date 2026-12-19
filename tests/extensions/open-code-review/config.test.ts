// tests/extensions/open-code-review/config.test.ts
import { beforeEach, describe, expect, it } from "vitest";
import {
    configureOcrConfig,
    DEFAULT_CONCURRENCY,
    DEFAULT_TIMEOUT_MINUTES,
    MAX_CONCURRENCY,
    MAX_TIMEOUT_MINUTES,
    loadConfig,
    saveConfig,
} from "@/extensions/open-code-review/config.js";

let extensionConfig: Record<string, unknown> | undefined;
let savedExtensionConfig: Record<string, unknown> | undefined;

describe("open-code-review config", () => {
    beforeEach(() => {
        extensionConfig = undefined;
        savedExtensionConfig = undefined;
        configureOcrConfig({
            get: () => extensionConfig,
            update: (updater) => {
                const next = updater(extensionConfig ?? {});
                savedExtensionConfig = next;
                extensionConfig = next;
                return next;
            },
        } as never);
    });

    it("未配置 → 默认配置（无 reviewModel = 跟随会话模型，并发数默认 2，配置永远可选）", () => {
        expect(loadConfig()).toEqual({ timeoutMinutes: DEFAULT_TIMEOUT_MINUTES, concurrency: DEFAULT_CONCURRENCY });
    });

    it("timeoutMinutes 非法值（0/负数/字符串/NaN）回退默认", () => {
        for (const bad of [0, -3, "abc", Number.NaN, null, {}]) {
            extensionConfig = { timeoutMinutes: bad };
            expect(loadConfig()?.timeoutMinutes).toBe(DEFAULT_TIMEOUT_MINUTES);
        }
    });

    it("timeoutMinutes 超上限被 clamp 到 MAX_TIMEOUT_MINUTES；合法值完整读出", () => {
        extensionConfig = { timeoutMinutes: 9999 };
        expect(loadConfig()?.timeoutMinutes).toBe(MAX_TIMEOUT_MINUTES);

        extensionConfig = { timeoutMinutes: 30 };
        expect(loadConfig()).toEqual({ timeoutMinutes: 30, concurrency: DEFAULT_CONCURRENCY });
    });

    it("saveConfig 写入 open-code-review 区块；超上限同样被 clamp", () => {
        saveConfig({ timeoutMinutes: 9999 });
        expect(savedExtensionConfig).toEqual({ timeoutMinutes: MAX_TIMEOUT_MINUTES, concurrency: DEFAULT_CONCURRENCY });

        saveConfig({ timeoutMinutes: 5 });
        expect(savedExtensionConfig).toEqual({ timeoutMinutes: 5, concurrency: DEFAULT_CONCURRENCY });
    });

    describe("concurrency（并发 subtask 数）", () => {
        it("非法值（0/负数/字符串/NaN）回退默认 2", () => {
            for (const bad of [0, -1, "abc", Number.NaN, null, {}]) {
                extensionConfig = { concurrency: bad };
                expect(loadConfig()?.concurrency).toBe(DEFAULT_CONCURRENCY);
            }
        });

        it("超上限 clamp 到 MAX_CONCURRENCY；小数向下取整；合法值完整读出", () => {
            extensionConfig = { concurrency: 9999 };
            expect(loadConfig()?.concurrency).toBe(MAX_CONCURRENCY);

            extensionConfig = { concurrency: 2.9 };
            expect(loadConfig()?.concurrency).toBe(2);

            extensionConfig = { concurrency: 6 };
            expect(loadConfig()?.concurrency).toBe(6);
        });

        it("saveConfig 未传 concurrency 时也写入默认（字段必有值）", () => {
            saveConfig({ concurrency: 12 });
            expect(savedExtensionConfig).toMatchObject({ concurrency: 12 });
        });
    });

    describe("调优参数（成本上限/排除/规则/scan 开关）", () => {
        it("合法值完整读出；未配置字段不出现在结果里", () => {
            extensionConfig = {
                maxGitProcs: 8,
                maxTokens: 12000,
                maxTokensBudget: 500000,
                maxTools: 80,
                budgetMinutes: 10,
                exclude: "**/dist/**",
                ruleFile: "/rules/team.json",
                noFilter: true,
                batch: "by-language",
                noPlan: true,
                noDedup: true,
                noSummary: true,
            };
            expect(loadConfig()).toEqual({
                timeoutMinutes: DEFAULT_TIMEOUT_MINUTES,
                concurrency: DEFAULT_CONCURRENCY,
                maxGitProcs: 8,
                maxTokens: 12000,
                maxTokensBudget: 500000,
                maxTools: 80,
                budgetMinutes: 10,
                exclude: "**/dist/**",
                ruleFile: "/rules/team.json",
                noFilter: true,
                batch: "by-language",
                noPlan: true,
                noDedup: true,
                noSummary: true,
            });
        });

        it("非法值（非正数/错误类型/空串/false/未知 batch）视为未配置", () => {
            extensionConfig = {
                maxGitProcs: 0,
                maxTokens: -5,
                maxTokensBudget: "abc",
                maxTools: Number.NaN,
                budgetMinutes: null,
                exclude: "   ",
                ruleFile: 42,
                noFilter: false,
                batch: "by-mood",
                noPlan: "yes",
                noDedup: 1,
                noSummary: null,
            };
            expect(loadConfig()).toEqual({ timeoutMinutes: DEFAULT_TIMEOUT_MINUTES, concurrency: DEFAULT_CONCURRENCY });
        });

        it("saveConfig 写入调优字段；null/undefined/false/空串 = 清除（保留无关键）", () => {
            extensionConfig = { unrelated: "keep", exclude: "old", noFilter: true, batch: "none", maxTools: 50 };
            saveConfig({
                exclude: " **/generated/* ",
                ruleFile: " /rules/team.json ",
                noFilter: true,
                batch: "by-directory",
                maxGitProcs: 4,
                maxTokens: 8000,
                maxTokensBudget: 100000,
                maxTools: 100,
                budgetMinutes: 30,
                noPlan: true,
                noDedup: true,
                noSummary: true,
            });
            expect(savedExtensionConfig).toEqual({
                unrelated: "keep",
                timeoutMinutes: DEFAULT_TIMEOUT_MINUTES,
                concurrency: DEFAULT_CONCURRENCY,
                exclude: "**/generated/*",
                ruleFile: "/rules/team.json",
                noFilter: true,
                batch: "by-directory",
                maxGitProcs: 4,
                maxTokens: 8000,
                maxTokensBudget: 100000,
                maxTools: 100,
                budgetMinutes: 30,
                noPlan: true,
                noDedup: true,
                noSummary: true,
            });

            // 全部清除：exclude/ruleFile 空串、布尔 false、batch null、数字 0（ocr 语义里 0 = 默认）
            saveConfig({
                exclude: "",
                ruleFile: null,
                noFilter: false,
                batch: "by-mood",
                maxGitProcs: 0,
                maxTokens: 0,
                maxTokensBudget: 0,
                maxTools: 0,
                budgetMinutes: 0,
                noPlan: false,
                noDedup: false,
                noSummary: false,
            });
            // 固有字段恒写入；可选字段全部清除
            expect(savedExtensionConfig).toEqual({
                unrelated: "keep",
                timeoutMinutes: DEFAULT_TIMEOUT_MINUTES,
                concurrency: DEFAULT_CONCURRENCY,
            });
        });
    });

    describe("reviewModel（自定义审查模型）", () => {
        it("合法 provider/model 合串完整读出", () => {
            extensionConfig = { reviewModel: "openai/gpt-4o" };
            expect(loadConfig()).toEqual({
                timeoutMinutes: DEFAULT_TIMEOUT_MINUTES,
                concurrency: DEFAULT_CONCURRENCY,
                reviewModel: "openai/gpt-4o",
            });
        });

        it("非法形态（无斜杠/斜杠在首尾/非字符串）视为未配置，静默回退会话模型", () => {
            for (const bad of ["gpt-4o", "/gpt-4o", "openai/", 42, null, true, {}]) {
                extensionConfig = { reviewModel: bad };
                expect(loadConfig()).toEqual({ timeoutMinutes: DEFAULT_TIMEOUT_MINUTES, concurrency: DEFAULT_CONCURRENCY });
            }
        });

        it("saveConfig 写入 reviewModel；null/缺省 = 清除（保留无关字段）", () => {
            extensionConfig = { timeoutMinutes: 5, reviewModel: "old/model", unrelated: "keep" };
            saveConfig({ timeoutMinutes: 5, reviewModel: "openai/gpt-4o" });
            expect(savedExtensionConfig).toEqual({
                unrelated: "keep",
                timeoutMinutes: 5,
                concurrency: DEFAULT_CONCURRENCY,
                reviewModel: "openai/gpt-4o",
            });

            saveConfig({ timeoutMinutes: 10, reviewModel: null });
            expect(savedExtensionConfig).toEqual({ unrelated: "keep", timeoutMinutes: 10, concurrency: DEFAULT_CONCURRENCY });

            saveConfig({ timeoutMinutes: 10 });
            expect(savedExtensionConfig).toEqual({ unrelated: "keep", timeoutMinutes: 10, concurrency: DEFAULT_CONCURRENCY });
        });
    });

    it("saveConfig 保留区块内既有键（不砸掉同区块其他配置）", () => {
        extensionConfig = { someFutureKey: "keep-me" };
        saveConfig({ timeoutMinutes: 20 });
        expect(savedExtensionConfig).toEqual({ someFutureKey: "keep-me", timeoutMinutes: 20, concurrency: DEFAULT_CONCURRENCY });
    });
});
