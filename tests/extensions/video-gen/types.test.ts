/**
 * video-gen 公共类型层测试：配置读取（loadConfig）、渠道选择（selectVideoProvider
 * 三步规则与文案）、caption 截断（码点级，不切断代理对）与工具参数 schema
 * （枚举/描述从注册表派生）。渠道事实用例（模型档位 / 请求校验）见
 * providers/minimax.test.ts。
 */

import { beforeEach, describe, expect, it } from "vitest";
import {
    buildToolParams,
    getProviderSettings,
    loadConfig,
    selectVideoProvider,
    truncateCaption,
    type VideoGenConfigReader,
} from "@/extensions/video-gen/types.js";
import { MINIMAX_MODELS, minimaxProvider } from "@/extensions/video-gen/providers/minimax.js";

const state = { config: null as any };
const configApi: VideoGenConfigReader = {
    get: <T>() => state.config as T,
};

describe("video-gen types", () => {
    beforeEach(() => {
        state.config = null;
    });

    describe("配置读取", () => {
        it("无扩展配置时 loadConfig 返回空对象", () => {
            expect(loadConfig(configApi)).toEqual({});
        });
    });

    describe("truncateCaption", () => {
        it("201 个 emoji 截成 200 个码点，不产生孤立代理对", () => {
            const prompt = "🌊".repeat(201);
            const caption = truncateCaption(prompt);
            expect([...caption].length).toBe(200);
            // UTF-16 长度 = 400（每个 emoji 一个代理对），尾部不是孤立高位代理
            expect(caption.length).toBe(400);
            expect(caption).not.toMatch(/[\uD800-\uDBFF]$/);
        });

        it("不足 200 字符原样返回", () => {
            expect(truncateCaption("海边日落")).toBe("海边日落");
        });
    });

    describe("工具参数 schema", () => {
        it("buildToolParams：枚举从注册表派生（当前 = MiniMax 清单），provider 枚举 [minimax]", () => {
            const schema = buildToolParams();
            expect(schema.properties.provider).toMatchObject({ enum: ["minimax"] });
            expect(schema.properties.model).toMatchObject({ enum: [...MINIMAX_MODELS] });
            expect(schema.properties.resolution).toMatchObject({ enum: ["480P", "768P", "2K"] });
            expect(schema.properties.ratio).toMatchObject({ enum: ["adaptive", "21:9", "16:9", "4:3", "1:1", "3:4", "9:16"] });
            expect(schema.required).toEqual(["prompt"]);
            expect(schema.properties.model.description).toContain("MiniMax-H3-Max");
            expect(schema.properties.duration.description).toContain("5~15");
            expect(schema.properties.prompt.description).toContain("7000");
            expect(schema.properties.provider.description).toContain("minimax（MiniMax）");
            // 素材与扩写参数键齐全（execute 直收 params 不经 schema，缺键只能靠这里守）
            for (const key of ["firstFrame", "lastFrame", "referenceImages", "referenceVideos", "referenceAudios", "promptExpansionMode"]) {
                expect(schema.properties[key as keyof typeof schema.properties], key).toBeDefined();
            }
        });
    });

    describe("selectVideoProvider", () => {
        // state.config 每例重置为 null（beforeEach）

        it("显式未知 provider → 报错列出可用 id", () => {
            state.config = { providers: { minimax: { apiKey: "k" } } };
            expect(() => selectVideoProvider(configApi, { provider: "ghost" })).toThrow("未知的视频提供商：ghost。可用：minimax。");
        });

        it("provider 非字符串 → 报错", () => {
            expect(() => selectVideoProvider(configApi, { provider: 1 })).toThrow('provider 必须是字符串（如 "minimax"）。');
        });

        it("provider 为 null（JSON 可选参数常见形态）→ 按未指定处理", () => {
            state.config = { providers: { minimax: { apiKey: "k" } } };
            expect(selectVideoProvider(configApi, { provider: null }).provider.id).toBe("minimax");
        });

        it("provider 为空串/空白 → 按未指定处理", () => {
            state.config = { providers: { minimax: { apiKey: "k" } } };
            expect(selectVideoProvider(configApi, { provider: "  " }).provider.id).toBe("minimax");
        });

        it("显式 minimax 未配置 → 报该渠道未配置", () => {
            expect(() => selectVideoProvider(configApi, { provider: "minimax" })).toThrow("MiniMax（minimax）未配置 API 密钥。");
        });

        it("按 model 反查命中但渠道未配置 → 报该渠道未配置（不落到随机）", () => {
            expect(() => selectVideoProvider(configApi, { model: " MiniMax-H3-Max " })).toThrow("MiniMax（minimax）未配置 API 密钥。");
        });

        it("未知 model 且未指定 provider → 落到默认/随机，返回已配置渠道（未知模型由渠道 validate 报）", () => {
            state.config = { providers: { minimax: { apiKey: "k" } } };
            expect(selectVideoProvider(configApi, { model: "Veo-9" }).provider.id).toBe("minimax");
        });

        it("defaultProvider 留空时随机命中已配置渠道；settings 为该渠道切片", () => {
            state.config = { defaultProvider: "  ", providers: { minimax: { apiKey: "k", extra: 1 } } };
            expect(selectVideoProvider(configApi, {})).toEqual({ provider: minimaxProvider, settings: { apiKey: "k", extra: 1 } });
        });

        it("defaultProvider 显式配置且有效时命中该渠道", () => {
            state.config = { defaultProvider: "minimax", providers: { minimax: { apiKey: "k", extra: 1 } } };
            expect(selectVideoProvider(configApi, {})).toEqual({ provider: minimaxProvider, settings: { apiKey: "k", extra: 1 } });
        });

        it("defaultProvider 失效（未注册或未配置密钥）→ 直接报错，绝不静默随机（F17e+F22e）", () => {
            state.config = { defaultProvider: "ghost", providers: { minimax: { apiKey: "k", extra: 1 } } };
            expect(() => selectVideoProvider(configApi, {})).toThrow(/默认视频提供商（ghost）未注册/);

            state.config = { defaultProvider: "minimax", providers: { minimax: {} } };
            expect(() => selectVideoProvider(configApi, {})).toThrow(/默认视频提供商 MiniMax（minimax）未配置 API 密钥/);
        });

        it("一个都没配置 → 报「未配置任何可用的视频提供商」", () => {
            expect(() => selectVideoProvider(configApi, {})).toThrow("未配置任何可用的视频提供商。");
        });

        it("v1 扁平配置（顶层 apiKey）不被读取 → 视为未配置", () => {
            state.config = { apiKey: "sk-flat" };
            expect(() => selectVideoProvider(configApi, {})).toThrow("未配置任何可用的视频提供商。");
        });

        it("getProviderSettings：切片非对象（字符串/数组/null）返回 undefined", () => {
            state.config = { providers: { minimax: "oops" } };
            expect(getProviderSettings(configApi, "minimax")).toBeUndefined();
        });
    });
});
