import { fixtureCredentials } from "./credential-fixture.js";
/**
 * key-rotator 扩展机制单测（凭证层轮换：afterResponse 错误上报面）。
 *
 * 钉住的布线（defineExtension 官方形态，`export const extension` 自动点亮）：
 * - shouldReportGenerationError：stopReason 开放枚举或面（error / 非空
 *   errorMessage / 错误文本特征词），成功响应不命中任何一面；
 * - reportGenerationError：类型与空串防御 + rotator.reportProviderError 接线
 *   （provider 即组基名，无别名→组映射、无会话归因键），lastPick 归因禁用。
 * 轮换本体（credentialStoreWithRotation 装饰器）由 rotator.test.ts 覆盖；
 * read 轮换 + 归因链路由 attribution.integration.test.ts 覆盖。
 */
import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const fixtureDir = vi.hoisted(() => `/tmp/key-rotator-index-test-${process.pid}`);

import {
    extension,
    reportGenerationError,
    shouldReportGenerationError,
} from "@/extensions/key-rotator/index.js";
import { configureKeyRotatorRuntime, getKeyRotatorRuntime } from "@/extensions/key-rotator/runtime.js";
import type { KeyRotatorConfigShape } from "@/extensions/key-rotator/config.js";

const CONFIG_FILE = join(fixtureDir, "extension-data", "key-rotator", "key-rotator.json");

/** 写入轮换组配置（每个测试用独立组名，避免 rotator 单例的计数器/lastPick 串扰）。 */
function saveGroup(group: string, keys: string[]): void {
    const runtime = getKeyRotatorRuntime();
    const providers = { ...runtime.config.get().providers };
    providers[group] = {
        strategy: "round-robin",
        autoDisable: { matchText: "429", recover: "fixed", fixedMinutes: 30 },
        keys: keys.map((key) => ({ key, disabled: false, recoverAt: null })),
    };
    runtime.config.save({ providers });
}

function readPersistedKeys(group: string): Array<{ key: string; disabled: boolean }> {
    const shape = JSON.parse(readFileSync(CONFIG_FILE, "utf-8")) as KeyRotatorConfigShape;
    return shape.providers[group]!.keys;
}

beforeAll(() => {
    mkdirSync(fixtureDir, { recursive: true });
});

afterAll(() => {
    rmSync(fixtureDir, { recursive: true, force: true });
});

beforeEach(() => {
    rmSync(CONFIG_FILE, { force: true });
    configureKeyRotatorRuntime({
        configFile: CONFIG_FILE,
        credentials: fixtureCredentials(CONFIG_FILE),
        log: { info: vi.fn(), warn: vi.fn() },
        isDisabled: () => false,
    });
});

describe("shouldReportGenerationError（stopReason 开放枚举防御面）", () => {
    it("stopReason 为 error 或错误文本特征命中（如 rate_limited）→ 进入上报", () => {
        expect(shouldReportGenerationError({ stopReason: "error", errorMessage: "boom" })).toBe(true);
        expect(shouldReportGenerationError({ stopReason: "rate_limited" })).toBe(true);
        expect(shouldReportGenerationError({ stopReason: "quota_exceeded" })).toBe(true);
        // 正则不容许无含义子串误报：只命中错误特征词才进（"stop" 不含特征词）
        expect(shouldReportGenerationError({ stopReason: "finish" })).toBe(false);
    });

    it("钉死：errorMessage 存在但 stopReason 非 error（如 stop/新枚举）→ 必须上报", () => {
        expect(shouldReportGenerationError({ stopReason: "stop", errorMessage: "Error 429 rate limited" })).toBe(true);
        expect(shouldReportGenerationError({ stopReason: "some_future_reason", errorMessage: "quota" })).toBe(true);
    });

    it("成功响应（stopReason 正常停因且无 errorMessage）→ 不上报（不过度上报）", () => {
        expect(shouldReportGenerationError({ stopReason: "stop" })).toBe(false);
        expect(shouldReportGenerationError({ stopReason: "end_turn" })).toBe(false);
        expect(shouldReportGenerationError({ stopReason: "stop", errorMessage: "" })).toBe(false);
    });
});

describe("reportGenerationError（afterResponse 上报主体：reportProviderError 接线）", () => {
    it("assistant 错误命中 matchText：禁用最近 pick 的 key（lastPick 归因）", () => {
        saveGroup("t1", ["k1", "k2"]);
        const { rotator } = getKeyRotatorRuntime();
        rotator.pickKey("t1", Date.now()); // lastPick = k1

        expect(
            reportGenerationError({
                role: "assistant",
                provider: "t1",
                errorMessage: "Error 429 insufficient_quota",
                stopReason: "error",
            }),
        ).toBe(true);

        const keys = readPersistedKeys("t1");
        expect(keys.find((k) => k.key === "k1")?.disabled).toBe(true);
        expect(keys.find((k) => k.key === "k2")?.disabled).toBe(false);
    });

    it("非 assistant / 错误文本不命中 / provider 未配置：静默返回 false", () => {
        saveGroup("t2", ["k1"]);
        const { rotator } = getKeyRotatorRuntime();
        rotator.pickKey("t2", Date.now());

        expect(reportGenerationError({ role: "user", provider: "t2", errorMessage: "429" })).toBe(false);
        expect(reportGenerationError({ role: "assistant", provider: "t2", errorMessage: "unrelated" })).toBe(false);
        expect(reportGenerationError({ role: "assistant", provider: "unknown", errorMessage: "429" })).toBe(false);
        expect(readPersistedKeys("t2").find((k) => k.key === "k1")?.disabled).toBe(false);
    });

    it("类型与空串防御：truthy 非字符串 provider/errorMessage 不进入 rotator", () => {
        saveGroup("t3", ["k1"]);
        const { rotator } = getKeyRotatorRuntime();
        rotator.pickKey("t3", Date.now());

        expect(reportGenerationError({ role: "assistant", provider: 42, errorMessage: "429", stopReason: "error" })).toBe(false);
        expect(reportGenerationError({ role: "assistant", provider: "t3", errorMessage: { text: "429" }, stopReason: "error" })).toBe(false);
        expect(reportGenerationError({ role: "assistant", provider: "", errorMessage: "429", stopReason: "error" })).toBe(false);
        expect(reportGenerationError({ role: "assistant", provider: "t3", errorMessage: "", stopReason: "error" })).toBe(false);
        expect(readPersistedKeys("t3").find((k) => k.key === "k1")?.disabled).toBe(false);
    });
});

describe("extension 形态（1.0.0 官方 defineExtension）", () => {
    it("导出名为 key-rotator 的 Extension，钩子挂在 GenerationTask 上", () => {
        expect(extension).toBeTruthy();
        expect((extension as { name: string }).name).toBe("key-rotator");
        expect((extension as { hooks: unknown[] }).hooks).toHaveLength(1);
    });
});

describe("afterResponse 钩子异常隔离", () => {
    const generationHandlers = (extension.hooks![0] as unknown as {
        handlers: { afterResponse: (message: unknown) => Promise<void> };
    }).handlers;

    it("reportProviderError 抛异常时 afterResponse 不向外抛（告警后放行）", async () => {
        saveGroup("t9", ["k1"]);
        const { rotator } = getKeyRotatorRuntime();
        rotator.pickKey("t9", Date.now());
        const spy = vi.spyOn(rotator, "reportProviderError").mockImplementation(() => {
            throw new Error("persist failed");
        });

        // 上报链路异常不能炸掉扩展事件层：钩子 resolve 且不影响后续钩子/响应交付
        await expect(
            generationHandlers.afterResponse({
                role: "assistant",
                provider: "t9",
                errorMessage: "Error 429",
                stopReason: "error",
            }),
        ).resolves.toBeUndefined();
        expect(spy).toHaveBeenCalledTimes(1);
        spy.mockRestore();
    });
});
