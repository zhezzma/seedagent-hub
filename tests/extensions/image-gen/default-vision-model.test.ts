import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getVisionModels, pickVisionModel } from "@/extensions/image-gen/types.js";
import { initImageGenTestContext } from "./setup-ctx.js";

const state = {
    get config() {
        return currentConfig;
    },
    set config(v: Record<string, unknown>) {
        currentConfig = v;
        initImageGenTestContext({ config: currentConfig });
    },
};
let currentConfig: Record<string, unknown> = {};

describe("image-gen defaultVisionModel（识图默认模型）", () => {
    beforeEach(() => {
        state.config = {};
    });

    afterEach(() => {
        vi.restoreAllMocks();
    });

    it("未配置 defaultVisionModel 时随机选择识图模型", () => {
        // 钉死 Math.random=0 → 随机命中列表首个，断言确定性
        vi.spyOn(Math, "random").mockReturnValue(0);
        state.config = {
            visionModels: [
                { model: "v/1", provider: "p1" },
                { model: "v/2", provider: "p1" },
            ],
        };
        expect(pickVisionModel()).toEqual({ model: "v/1", provider: "p1" });
    });

    it("配置 defaultVisionModel 时优先返回该识图模型（不落到随机）", () => {
        // Math.random=0：若无优先级逻辑会随机命中 v/1，断言将确定性失败
        vi.spyOn(Math, "random").mockReturnValue(0);
        state.config = {
            defaultVisionModel: "p1/v/2",
            visionModels: [
                { model: "v/1", provider: "p1" },
                { model: "v/2", provider: "p1" },
            ],
        };
        expect(pickVisionModel()).toEqual({ model: "v/2", provider: "p1" });
    });

    it("defaultVisionModel 不在识图列表中时直接报错（F17e+F22e：不静默随机换别家付费渠道）", () => {
        vi.spyOn(Math, "random").mockReturnValue(0.5);
        state.config = {
            defaultVisionModel: "gone/v",
            visionModels: [
                { model: "v/1", provider: "p1" },
                { model: "v/2", provider: "p1" },
            ],
        };
        expect(() => pickVisionModel()).toThrow(/配置的默认识图模型（gone\/v）不可用/);
        expect(() => pickVisionModel()).toThrow(/扩展管理 → 图片生成 → 设置/);
    });

    it("识图模型列表为空且未配置 defaultVisionModel（留空）时返回 undefined；配置了则直接报错", () => {
        state.config = {};
        expect(getVisionModels()).toEqual([]);
        expect(pickVisionModel()).toBeUndefined();

        state.config = { defaultVisionModel: "   " };
        expect(pickVisionModel()).toBeUndefined();

        state.config = { defaultVisionModel: "x/y" };
        expect(() => pickVisionModel()).toThrow(/配置的默认识图模型（x\/y）不可用/);
    });
});
