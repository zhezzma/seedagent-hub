import { beforeEach, describe, expect, it } from "vitest";
import { buildModelDescription, findModelEntry, getModels, pickRandomModel } from "@/extensions/image-gen/types.js";
import { initImageGenTestContext } from "./setup-ctx.js";

let currentConfig: Record<string, unknown> = {};
const state = {
    get config() {
        return currentConfig;
    },
    set config(v: Record<string, unknown>) {
        currentConfig = v;
        initImageGenTestContext({ config: currentConfig });
    },
};

describe("image-gen defaultModel（provider/model 复合标识）", () => {
    beforeEach(() => {
        state.config = {};
        initImageGenTestContext({ config: state.config });
    });

    it("未配置 defaultModel 时随机选择（返回复合标识）", () => {
        state.config = {
            imageModels: [
                { model: "a/1", provider: "p1", generateType: "openai" },
                { model: "b/2", provider: "p1", generateType: "openai" },
            ],
        };
        expect(["p1/a/1", "p1/b/2"]).toContain(pickRandomModel());
    });

    it("配置 defaultModel（provider/model）时优先返回该模型的复合标识", () => {
        state.config = {
            defaultModel: "p1/b/2",
            imageModels: [
                { model: "a/1", provider: "p1", generateType: "openai" },
                { model: "b/2", provider: "p1", generateType: "openai" },
            ],
        };
        expect(pickRandomModel()).toBe("p1/b/2");
    });

    it("同名 model 不同 provider 时按复合标识区分，不再互相遮蔽", () => {
        state.config = {
            defaultModel: "p2/b/2",
            imageModels: [
                { model: "b/2", provider: "p1", generateType: "openai" },
                { model: "b/2", provider: "p2", generateType: "openai" },
            ],
        };
        expect(pickRandomModel()).toBe("p2/b/2");
        // findModelEntry 同样按 provider/model 精确匹配
        expect(findModelEntry("p1/b/2")?.provider).toBe("p1");
        expect(findModelEntry("p2/b/2")?.provider).toBe("p2");
        expect(findModelEntry("p3/b/2")).toBeUndefined();
    });

    it("model 本身含 / 时复合标识取第一个 / 作为 provider 分隔", () => {
        state.config = {
            imageModels: [
                { model: "google/imagen-4.0-fast", provider: "gateway", generateType: "openai" },
            ],
        };
        expect(findModelEntry("gateway/google/imagen-4.0-fast")?.provider).toBe("gateway");
        expect(pickRandomModel()).toBe("gateway/google/imagen-4.0-fast");
    });

    it("defaultModel 不在模型列表中时直接报错（F17e+F22e：不静默随机换别家付费渠道）", () => {
        state.config = {
            defaultModel: "gone/model",
            imageModels: [{ model: "a/1", provider: "p1", generateType: "openai" }],
        };
        expect(() => pickRandomModel()).toThrow(/配置的默认生图模型（gone\/model）不可用/);
        expect(() => pickRandomModel()).toThrow(/扩展管理 → 图片生成 → 设置/);
    });

    it("defaultModel 指向已禁用模型时直接报错（不静默随机换别家）", () => {
        state.config = {
            defaultModel: "p1/b/2",
            imageModels: [
                { model: "a/1", provider: "p1", generateType: "openai" },
                { model: "b/2", provider: "p1", generateType: "openai", disabled: true },
            ],
        };
        expect(() => pickRandomModel()).toThrow(/配置的默认生图模型（p1\/b\/2）已被禁用/);
        expect(() => pickRandomModel()).toThrow(/扩展管理 → 图片生成 → 设置/);
    });

    it("模型列表为空且未配置 defaultModel（留空）时返回 undefined；配置了 defaultModel 时直接报错", () => {
        state.config = {};
        expect(getModels()).toEqual([]);
        expect(pickRandomModel()).toBeUndefined();

        state.config = { defaultModel: "   " };
        expect(pickRandomModel()).toBeUndefined();

        state.config = { defaultModel: "x/y" };
        expect(() => pickRandomModel()).toThrow(/配置的默认生图模型（x\/y）不可用/);
    });

    it("buildModelDescription 与 pickRandomModel 行为一致：显式默认失效/禁用时明示报错而非宣称随机", () => {
        state.config = {
            imageModels: [{ model: "a/1", provider: "p1", generateType: "openai" }],
        };
        expect(buildModelDescription().split("\n")[0]).toContain("随机选择");

        state.config = {
            defaultModel: "p1/a/1",
            imageModels: [{ model: "a/1", provider: "p1", generateType: "openai" }],
        };
        expect(buildModelDescription().split("\n")[0]).toContain("使用配置的默认模型（p1/a/1）");

        state.config = {
            defaultModel: "gone/model",
            imageModels: [{ model: "a/1", provider: "p1", generateType: "openai" }],
        };
        expect(buildModelDescription().split("\n")[0]).toContain("直接报错");
        expect(buildModelDescription().split("\n")[0]).toContain("gone/model");

        state.config = {
            defaultModel: "p1/a/1",
            imageModels: [{ model: "a/1", provider: "p1", generateType: "openai", disabled: true }],
        };
        expect(buildModelDescription().split("\n")[0]).toContain("已被禁用");
        expect(buildModelDescription().split("\n")[0]).toContain("直接报错");
    });
});
