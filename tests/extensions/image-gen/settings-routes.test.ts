import { beforeEach, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import { createImageGenSettingsRoutes } from "@/extensions/image-gen/settings-routes.js";
import { initImageGenTestContext } from "./setup-ctx.js";

const updateSpy = vi.fn();
let currentConfig: Record<string, unknown> = {};
const state = {
    get config() {
        return currentConfig;
    },
    set config(v: Record<string, unknown>) {
        currentConfig = v;
        initImageGenTestContext({
            config: currentConfig,
            updateConfig: (updater) => updateSpy("image-gen", updater),
        });
    },
};

const app = new Hono();
app.route("/api/extensions/image-gen", createImageGenSettingsRoutes());

function putSettings(body: unknown) {
    return app.request("/api/extensions/image-gen/settings", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
    });
}

describe("image-gen settings routes", () => {
    beforeEach(() => {
        updateSpy.mockClear();
        state.config = {};
    });

    it("GET /settings 返回模型分组与当前默认值；未配置时为空串", async () => {
        state.config = {
            defaultModel: "p/b/2",
            imageModels: [
                { model: "a/1", provider: "p", generateType: "openai" },
                { model: "b/2", provider: "p", generateType: "openai" },
            ],
        };
        const res = await app.request("/api/extensions/image-gen/settings");
        expect(res.status).toBe(200);
        await expect(res.json()).resolves.toEqual({
            ok: true,
            payload: {
                defaultModel: "p/b/2",
                defaultVisionModel: "",
                modelGroups: [
                    {
                        provider: "p",
                        models: [
                            { id: "a/1", name: "a/1" },
                            { id: "b/2", name: "b/2" },
                        ],
                    },
                ],
                visionModelGroups: [],
                defaultModelStatus: "ok",
                defaultVisionModelStatus: "ok",
            },
        });

        state.config = { imageModels: [{ model: "a/1", provider: "p", generateType: "openai" }] };
        const emptyRes = await app.request("/api/extensions/image-gen/settings");
        const emptyBody = await emptyRes.json() as { payload: { defaultModel: string; defaultVisionModel: string } };
        expect(emptyBody.payload.defaultModel).toBe("");
        expect(emptyBody.payload.defaultVisionModel).toBe("");
    });

    it("GET /settings：modelGroups 与 visionModelGroups 均按 preferred partner 优先排序", async () => {
        state.config = {
            imageModels: [
                { provider: "zeta", model: "z/1", generateType: "openai" },
                { provider: "openrouter", model: "o/1", generateType: "openai" },
                { provider: "anthropic", model: "a/1", generateType: "openai" },
                { provider: "radius", model: "r/1", generateType: "openai" },
            ],
            visionModels: [
                { provider: "zeta", model: "zv/1" },
                { provider: "openrouter", model: "ov/1" },
                { provider: "anthropic", model: "av/1" },
                { provider: "radius", model: "rv/1" },
            ],
        };
        const res = await app.request("/api/extensions/image-gen/settings");
        expect(res.status).toBe(200);
        const body = await res.json() as { payload: { modelGroups: Array<{ provider: string }>; visionModelGroups: Array<{ provider: string }> } };
        expect(body.payload.modelGroups.map((group) => group.provider)).toEqual([
            "radius",
            "openrouter",
            "anthropic",
            "zeta",
        ]);
        expect(body.payload.visionModelGroups.map((group) => group.provider)).toEqual([
            "radius",
            "openrouter",
            "anthropic",
            "zeta",
        ]);
    });

    it("GET /settings：defaultModel 不在列表时保留原值并标记 missing；PUT 拒绝失效值", async () => {
        state.config = {
            defaultModel: "gone/model",
            imageModels: [{ model: "a/1", provider: "p", generateType: "openai" }],
        };
        const res = await app.request("/api/extensions/image-gen/settings");
        expect(res.status).toBe(200);
        const body = await res.json() as { payload: Record<string, unknown> };
        expect(body.payload.defaultModel).toBe("gone/model");
        expect(body.payload.defaultModelStatus).toBe("missing");
        expect(body.payload.modelGroups).toEqual([
            { provider: "p", models: [{ id: "a/1", name: "a/1" }] },
        ]);

        const rejected = await putSettings({ defaultModel: "gone/model", defaultVisionModel: "" });
        expect(rejected.status).toBe(400);
        await expect(rejected.json()).resolves.toEqual({ ok: false, error: "未知模型：gone/model" });
        expect(updateSpy).not.toHaveBeenCalled();

        const resetRes = await putSettings({ defaultModel: "", defaultVisionModel: "" });
        expect(resetRes.status).toBe(200);
        const validRes = await putSettings({ defaultModel: "p/a/1", defaultVisionModel: "" });
        expect(validRes.status).toBe(200);
    });

    it("PUT /settings 合法值合并写入并保留 imageModels/visionModels（手写配置）", async () => {
        state.config = {
            imageModels: [{ model: "a/1", provider: "p", generateType: "openai" }],
        };
        const res = await putSettings({ defaultModel: "p/a/1", defaultVisionModel: "" });
        expect(res.status).toBe(200);
        const updater = updateSpy.mock.calls[0]![1] as (cur: Record<string, unknown>) => Record<string, unknown>;
        expect(updater({ imageModels: state.config.imageModels, visionModels: [] })).toEqual({
            imageModels: state.config.imageModels,
            visionModels: [],
            defaultModel: "p/a/1",
            defaultVisionModel: "",
        });
    });

    it("PUT /settings 拒绝不在模型列表中的值与非字符串", async () => {
        state.config = { imageModels: [{ model: "a/1", provider: "p", generateType: "openai" }] };
        const unknownRes = await putSettings({ defaultModel: "x/9", defaultVisionModel: "" });
        expect(unknownRes.status).toBe(400);
        await expect(unknownRes.json()).resolves.toEqual({ ok: false, error: "未知模型：x/9" });

        const numRes = await putSettings({ defaultModel: 42, defaultVisionModel: "" });
        expect(numRes.status).toBe(400);
        await expect(numRes.json()).resolves.toEqual({ ok: false, error: "defaultModel 必须是字符串" });

        const arrRes = await putSettings({ defaultModel: [], defaultVisionModel: "" });
        expect(arrRes.status).toBe(400);
        await expect(arrRes.json()).resolves.toEqual({ ok: false, error: "defaultModel 必须是字符串" });
        expect(updateSpy).not.toHaveBeenCalled();
    });

    it("识图模型：GET 标记失效并列出分组；PUT 合并写入与拒绝非法值", async () => {
        state.config = {
            defaultVisionModel: "gone/v",
            visionModels: [{ model: "v/1", provider: "p" }],
        };
        const res = await app.request("/api/extensions/image-gen/settings");
        const body = await res.json() as { payload: Record<string, unknown> };
        expect(body.payload.defaultVisionModel).toBe("gone/v");
        expect(body.payload.defaultVisionModelStatus).toBe("missing");
        expect(body.payload.visionModelGroups).toEqual([
            { provider: "p", models: [{ id: "v/1", name: "v/1" }] },
        ]);

        const badVision = await putSettings({ defaultModel: "", defaultVisionModel: "gone/v" });
        expect(badVision.status).toBe(400);
        await expect(badVision.json()).resolves.toEqual({ ok: false, error: "未知识图模型：gone/v" });

        const badType = await putSettings({ defaultModel: "", defaultVisionModel: 42 });
        expect(badType.status).toBe(400);
        await expect(badType.json()).resolves.toEqual({ ok: false, error: "defaultVisionModel 必须是字符串" });
        expect(updateSpy).not.toHaveBeenCalled();

        const okRes = await putSettings({ defaultModel: "", defaultVisionModel: "p/v/1" });
        expect(okRes.status).toBe(200);
        const updater = updateSpy.mock.calls[0]![1] as (cur: Record<string, unknown>) => Record<string, unknown>;
        expect(updater({ imageModels: [], visionModels: state.config.visionModels })).toEqual({
            imageModels: [],
            visionModels: state.config.visionModels,
            defaultModel: "",
            defaultVisionModel: "p/v/1",
        });
    });

    it("PUT /settings 支持空串恢复随机", async () => {
        state.config = {};
        const res = await putSettings({ defaultModel: "", defaultVisionModel: "" });
        expect(res.status).toBe(200);
        const updater = updateSpy.mock.calls[0]![1] as (cur: Record<string, unknown>) => Record<string, unknown>;
        expect(updater({ imageModels: [] })).toEqual({
            imageModels: [],
            defaultModel: "",
            defaultVisionModel: "",
        });
    });

    it("GET / PUT /settings：disabled:true 标记 disabled 且 PUT 拒绝；存在启用副本时放行", async () => {
        state.config = {
            defaultModel: "p/off",
            imageModels: [{ model: "off", provider: "p", generateType: "openai", disabled: true }],
        };
        const getDisabled = await app.request("/api/extensions/image-gen/settings");
        expect(getDisabled.status).toBe(200);
        const disabledBody = await getDisabled.json() as { payload: Record<string, unknown> };
        expect(disabledBody.payload.defaultModelStatus).toBe("disabled");
        expect(disabledBody.payload.modelGroups).toEqual([]);

        const putDisabled = await putSettings({ defaultModel: "p/off", defaultVisionModel: "" });
        expect(putDisabled.status).toBe(400);
        await expect(putDisabled.json()).resolves.toEqual({ ok: false, error: "模型已被禁用：p/off" });
        expect(updateSpy).not.toHaveBeenCalled();

        // 重复条目：前一条 disabled、后一条启用 → 与 GET 一致，允许保存
        state.config = {
            defaultModel: "p/dup",
            imageModels: [
                { model: "dup", provider: "p", generateType: "openai", disabled: true },
                { model: "dup", provider: "p", generateType: "openai" },
            ],
        };
        const getDup = await app.request("/api/extensions/image-gen/settings");
        expect(((await getDup.json()) as { payload: { defaultModelStatus: string } }).payload.defaultModelStatus).toBe("ok");
        const putDup = await putSettings({ defaultModel: "p/dup", defaultVisionModel: "" });
        expect(putDup.status).toBe(200);
    });
});
