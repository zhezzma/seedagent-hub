import { afterEach, describe, expect, it, vi } from "vitest";
import {
    buildToolParams,
    findModelEntry,
    getEnabledModels,
    getModels,
    pickRandomModel,
    type ModelEntry,
} from "@/extensions/image-gen/types.js";
import {
    findRegisteredImageEntry,
    imageGenImagesCapability,
    registerImageGenAdapters,
} from "@/extensions/image-gen/images-adapters.js";
import { Hono } from "hono";
import { createImageGenSettingsRoutes } from "@/extensions/image-gen/settings-routes.js";
import { initImageGenTestContext } from "./setup-ctx.js";

vi.mock("@/extensions/image-gen/generate-openai.js", () => ({ generateOpenai: vi.fn() }));
vi.mock("@/extensions/image-gen/generate-gemini-chat.js", () => ({ generateGeminiChat: vi.fn() }));
vi.mock("@/extensions/image-gen/generate-openai-chat.js", () => ({ generateOpenaiChat: vi.fn() }));

/** 启用条目（openai 类型） */
const ENABLED_A: ModelEntry = { model: "gpt-image-2.5", provider: "relay-a", generateType: "openai" };
/** 启用条目（gemini-chat 类型，带 defaultModel 指向用） */
const ENABLED_B: ModelEntry = { model: "gemini-3-pro-image", provider: "gw", generateType: "gemini-chat" };
/** 禁用条目（额度用完临时下线语义） */
const DISABLED_C: ModelEntry = { model: "flux-pro", provider: "relay-b", generateType: "openai", disabled: true };
/** 显式 false = 启用（宽语义：仅显式 true 才禁用） */
const EXPLICIT_ENABLED_D: ModelEntry = { model: "xai-grok", provider: "relay-c", generateType: "openai", disabled: false };

const updateSpy = vi.fn();

/** 用给定 imageModels 覆盖扩展配置 */
function mockImageModels(imageModels: ModelEntry[], extra: Record<string, unknown> = {}): void {
    initImageGenTestContext({
        config: { imageModels, ...extra },
        updateConfig: (updater) => updateSpy("image-gen", updater),
    });
}

afterEach(() => {
    vi.restoreAllMocks();
});

describe("ModelEntry.disabled —— 生图模型临时禁用", () => {
    it("getEnabledModels 过滤 disabled:true，显式 false 与缺省均视为启用；getModels 保持全量", () => {
        mockImageModels([ENABLED_A, ENABLED_B, DISABLED_C, EXPLICIT_ENABLED_D]);
        expect(getEnabledModels()).toEqual([ENABLED_A, ENABLED_B, EXPLICIT_ENABLED_D]);
        expect(getModels()).toHaveLength(4);
    });

    it("findModelEntry 视 disabled 条目为不存在（显式指定时将按未知模型报错）", () => {
        mockImageModels([ENABLED_A, DISABLED_C, EXPLICIT_ENABLED_D]);
        expect(findModelEntry("relay-b/flux-pro")).toBeUndefined();
        expect(findModelEntry("relay-a/gpt-image-2.5")).toBe(ENABLED_A);
        expect(findModelEntry("relay-c/xai-grok")).toBe(EXPLICIT_ENABLED_D);
    });

    it("pickRandomModel 留空时只在启用条目中随机；defaultModel 指向 disabled 条目时直接报错（不静默随机）", () => {
        // 留空：只在启用条目中随机，绝不抽中 disabled
        mockImageModels([ENABLED_A, ENABLED_B, DISABLED_C]);
        const seen = new Set<string>();
        for (let i = 0; i < 40; i++) {
            const picked = pickRandomModel();
            expect(picked).toBeDefined();
            expect(picked).not.toBe("relay-b/flux-pro");
            seen.add(picked!);
        }
        // 两个启用条目都有机会被抽中（随机性冒烟：40 次内 2 选 1 全命中的概率 1-2*(1/2)^40 ≈ 1）
        expect(seen.has("relay-a/gpt-image-2.5")).toBe(true);
        expect(seen.has("gw/gemini-3-pro-image")).toBe(true);

        // 显式 defaultModel 指向 disabled 条目：直接抛出明确错误，绝不静默随机换别家
        mockImageModels([ENABLED_A, ENABLED_B, DISABLED_C], { defaultModel: "relay-b/flux-pro" });
        expect(() => pickRandomModel()).toThrow(/配置的默认生图模型（relay-b\/flux-pro）已被禁用/);
    });

    it("工具 model 参数描述只列启用条目（disabled 不进提示词）", () => {
        mockImageModels([ENABLED_A, DISABLED_C]);
        const params = buildToolParams();
        const description = String((params.properties as Record<string, { description?: string }>).model?.description ?? "");
        expect(description).toContain("relay-a/gpt-image-2.5");
        expect(description).not.toContain("relay-b/flux-pro");
    });

    it("registerImageGenAdapters 跳过 disabled 条目：不注册、能力对该 provider 不生效", () => {
        mockImageModels([ENABLED_A, DISABLED_C]);
        registerImageGenAdapters();
        expect(findRegisteredImageEntry("relay-a", "gpt-image-2.5")).toBeDefined();
        expect(findRegisteredImageEntry("relay-b", "flux-pro")).toBeUndefined();
        expect(imageGenImagesCapability.appliesTo("relay-a")).toBe(true);
        expect(imageGenImagesCapability.appliesTo("relay-b")).toBe(false);
    });

    it("同一 provider 混合启用/禁用条目：注册面逐条过滤（非整组丢弃）", () => {
        const disabledSameProvider: ModelEntry = { model: "flux-lite", provider: "relay-a", generateType: "openai", disabled: true };
        mockImageModels([ENABLED_A, disabledSameProvider]);
        registerImageGenAdapters();
        expect(findRegisteredImageEntry("relay-a", "gpt-image-2.5")).toBeDefined();
        expect(findRegisteredImageEntry("relay-a", "flux-lite")).toBeUndefined();
        expect(imageGenImagesCapability.appliesTo("relay-a")).toBe(true);
    });

    it("设置路由：modelGroups 只列启用条目；defaultModel 指向 disabled 时保留原值并标记 disabled；PUT 拒绝已禁用模型", async () => {
        const disabledOther: ModelEntry = { model: "flux-other", provider: "relay-d", generateType: "openai", disabled: true };
        mockImageModels([ENABLED_A, DISABLED_C, disabledOther], { defaultModel: "relay-b/flux-pro" });
        const app = new Hono();
        app.route("/api/extensions/image-gen", createImageGenSettingsRoutes());

        const res = await app.request("/api/extensions/image-gen/settings");
        expect(res.status).toBe(200);
        const { payload } = (await res.json()) as {
            payload: {
                defaultModel: string;
                defaultModelStatus: string;
                modelGroups: Array<{ provider: string; models: Array<{ id: string; name: string }> }>;
            };
        };
        expect(payload.modelGroups).toEqual([
            { provider: "relay-a", models: [{ id: "gpt-image-2.5", name: "gpt-image-2.5" }] },
        ]);
        expect(payload.defaultModel).toBe("relay-b/flux-pro");
        expect(payload.defaultModelStatus).toBe("disabled");
        expect(payload.modelGroups.some((g) => g.provider === "relay-d")).toBe(false);

        const rejected = await app.request("/api/extensions/image-gen/settings", {
            method: "PUT",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ defaultModel: "relay-b/flux-pro", defaultVisionModel: "" }),
        });
        expect(rejected.status).toBe(400);
        await expect(rejected.json()).resolves.toEqual({ ok: false, error: "模型已被禁用：relay-b/flux-pro" });

        const unknown = await app.request("/api/extensions/image-gen/settings", {
            method: "PUT",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ defaultModel: "nope/ghost", defaultVisionModel: "" }),
        });
        expect(unknown.status).toBe(400);
        await expect(unknown.json()).resolves.toEqual({ ok: false, error: "未知模型：nope/ghost" });

        const accepted = await app.request("/api/extensions/image-gen/settings", {
            method: "PUT",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ defaultModel: "relay-a/gpt-image-2.5", defaultVisionModel: "" }),
        });
        expect(accepted.status).toBe(200);
    });

    it("设置保存空串可清空指向禁用条目的 defaultModel（让用户能从设置页恢复）", async () => {
        mockImageModels([ENABLED_A, DISABLED_C], { defaultModel: "relay-b/flux-pro" });
        const app = new Hono();
        app.route("/api/extensions/image-gen", createImageGenSettingsRoutes());
        updateSpy.mockClear();

        const res1 = await app.request("/api/extensions/image-gen/settings", {
            method: "PUT",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ defaultModel: "", defaultVisionModel: "" }),
        });
        expect(res1.status).toBe(200);
        expect(updateSpy).toHaveBeenCalledTimes(1);
        const write1 = (updateSpy.mock.calls[0]![1] as (c: unknown) => Record<string, unknown>)({ imageModels: [ENABLED_A, DISABLED_C] });
        expect(write1.defaultModel).toBe("");

        mockImageModels([ENABLED_A, DISABLED_C], { defaultModel: "relay-a/gpt-image-2.5" });
        updateSpy.mockClear();
        const res2 = await app.request("/api/extensions/image-gen/settings", {
            method: "PUT",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ defaultModel: "", defaultVisionModel: "" }),
        });
        expect(res2.status).toBe(200);
        const write2 = (updateSpy.mock.calls[0]![1] as (c: unknown) => Record<string, unknown>)({});
        expect(write2.defaultModel).toBe("");
    });
});
