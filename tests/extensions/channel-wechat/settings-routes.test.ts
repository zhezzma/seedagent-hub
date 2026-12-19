import { beforeEach, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";

const updateSpy = vi.fn();

const { state } = vi.hoisted(() => ({
    state: {
        // 授权面（GET 数据源）：凭据完整的 provider 模型清单
        authorizedModels: [] as Array<{ type: string; provider: string; id: string }>,
        // 全量面（PUT 存在性校验）：额外含无 key 提供商（google）
        registryModels: [] as Array<{ type: string; provider: string; id: string }>,
        // 非 null 时模拟注册表不可用（ModelBridge 未构建 / auth 检查抛错）
        registryError: null as Error | null,
        lastAuthQuery: undefined as unknown,
        lastRegistryQuery: undefined as unknown,
    },
}));

const configApi = {
    get: vi.fn(() => ({ allowAgents: ["coder"] }) as Record<string, unknown>),
    update: (updater: (cur: Record<string, unknown>) => Record<string, unknown>) => {
        updateSpy("channel-wechat", updater({}));
        return {};
    },
};

function toCatalog(models: Array<{ type: string; provider: string; id: string }>, opts?: { type?: string }) {
    const map = new Map<string, string[]>();
    for (const m of models) {
        if (opts?.type && m.type !== opts.type) continue;
        const list = map.get(m.provider) ?? [];
        list.push(m.id);
        map.set(m.provider, list);
    }
    return [...map.entries()].map(([provider, ids]) => ({ provider, models: ids }));
}

import { setWechatContext } from "@/extensions/channel-wechat/ctx.js";
import { createChannelWechatSettingsRoutes } from "@/extensions/channel-wechat/settings-routes.js";

setWechatContext({
    config: configApi,
    agents: { list: () => ["coder", "main"] },
    models: {
        listAuthorizedCatalog: async (opts?: { type?: string }) => {
            state.lastAuthQuery = opts;
            if (state.registryError) throw state.registryError;
            return toCatalog(state.authorizedModels, opts);
        },
        listCatalog: async (opts?: { type?: string }) => {
            state.lastRegistryQuery = opts;
            if (state.registryError) throw state.registryError;
            return toCatalog(state.registryModels, opts);
        },
    },
} as any);

const app = new Hono();
app.route("/api/extensions/channel-wechat", createChannelWechatSettingsRoutes());

function putSettings(body: unknown) {
    return app.request("/api/extensions/channel-wechat/settings", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
    });
}

describe("channel-wechat settings routes", () => {
    beforeEach(() => {
        updateSpy.mockClear();
        state.authorizedModels = [
            { type: "chat", provider: "autoclaw", id: "zai_glm-5.3-flash" },
            { type: "chat", provider: "autoclaw", id: "zai_glm-5.3" },
            { type: "chat", provider: "openai", id: "gpt-5.6" },
        ];
        state.registryModels = [
            ...state.authorizedModels,
            { type: "chat", provider: "google", id: "gemini-3-pro" },
        ];
        state.registryError = null;
        state.lastAuthQuery = undefined;
        state.lastRegistryQuery = undefined;
    });

    it("GET /settings 返回 allowAgents、availableAgents、defaultModel 与授权 modelGroups", async () => {
        const res = await app.request("/api/extensions/channel-wechat/settings");
        expect(res.status).toBe(200);
        expect(state.lastAuthQuery).toEqual({ type: "chat" });
        await expect(res.json()).resolves.toEqual({
            ok: true,
            payload: {
                allowAgents: ["coder"],
                availableAgents: ["coder", "main"],
                defaultModel: "",
                modelGroups: [
                    {
                        provider: "autoclaw",
                        models: [
                            { id: "zai_glm-5.3-flash", name: "zai_glm-5.3-flash" },
                            { id: "zai_glm-5.3", name: "zai_glm-5.3" },
                        ],
                    },
                    {
                        provider: "openai",
                        models: [{ id: "gpt-5.6", name: "gpt-5.6" }],
                    },
                ],
            },
        });
    });

    it("GET /settings 预填已保存的 provider/model 合成 defaultModel", async () => {
        configApi.get.mockReturnValueOnce({
            allowAgents: ["coder"],
            defaultModel: "zai_glm-5.3-flash",
            defaultProvider: "autoclaw",
        });
        const res = await app.request("/api/extensions/channel-wechat/settings");
        const body = await res.json() as { payload: { defaultModel: string } };
        expect(body.payload.defaultModel).toBe("autoclaw/zai_glm-5.3-flash");
    });

    it("GET /settings 注册表不可用时返回空 modelGroups 而不失败", async () => {
        state.registryError = new Error("ModelBridge is not built");
        const res = await app.request("/api/extensions/channel-wechat/settings");
        expect(res.status).toBe(200);
        const body = await res.json() as { payload: { modelGroups: unknown[]; defaultModel: string } };
        expect(body.payload.modelGroups).toEqual([]);
        expect(body.payload.defaultModel).toBe("");
    });

    it("PUT /settings 必填校验：缺 provider/model 或格式非法均拒绝", async () => {
        for (const bad of ["", "autoclaw/", "/zai_glm-5.3-flash", undefined]) {
            const res = await putSettings({ allowAgents: [], defaultModel: bad });
            expect(res.status).toBe(400);
            await expect(res.json()).resolves.toEqual({ ok: false, error: "提供者与模型为必填项" });
        }
        expect(updateSpy).not.toHaveBeenCalled();
    });

    it("PUT /settings 存在性校验：未知 provider / 未知 model 均拒绝", async () => {
        const unknownProvider = await putSettings({ allowAgents: [], defaultModel: "ghost/gpt-5.6" });
        expect(unknownProvider.status).toBe(400);
        const pBody = await unknownProvider.json() as { error: string };
        expect(pBody.error).toContain("ghost");

        const unknownModel = await putSettings({ allowAgents: [], defaultModel: "autoclaw/no-such-model" });
        expect(unknownModel.status).toBe(400);
        const mBody = await unknownModel.json() as { error: string };
        expect(mBody.error).toContain("no-such-model");
        expect(updateSpy).not.toHaveBeenCalled();
    });

    it("PUT /settings 成对有效时拆分写入 defaultProvider/defaultModel（含 trim）", async () => {
        const res = await putSettings({ allowAgents: ["main", "main"], defaultModel: "autoclaw/ zai_glm-5.3-flash " });
        expect(res.status).toBe(200);
        expect(state.lastRegistryQuery).toEqual({ type: "chat" });
        expect(state.lastAuthQuery).toEqual({ type: "chat" });
        expect(updateSpy).toHaveBeenCalledWith(
            "channel-wechat",
            expect.objectContaining({
                allowAgents: ["main"],
                defaultModel: "zai_glm-5.3-flash",
                defaultProvider: "autoclaw",
            }),
        );
    });

    it("PUT /settings 拒绝非字符串数组 allowAgents", async () => {
        const res = await putSettings({ allowAgents: { coder: true }, defaultModel: "autoclaw/zai_glm-5.3" });
        expect(res.status).toBe(400);
        await expect(res.json()).resolves.toEqual({ ok: false, error: "allowAgents 必须是字符串数组" });

        const blankRes = await putSettings({ allowAgents: [" "], defaultModel: "autoclaw/zai_glm-5.3" });
        expect(blankRes.status).toBe(400);
        expect(updateSpy).not.toHaveBeenCalled();
    });

    it("GET /settings 过滤已删除智能体；PUT /settings 拒绝未知智能体 ID", async () => {
        configApi.get.mockReturnValueOnce({
            allowAgents: ["coder", "deleted-zombie"],
        });
        const getRes = await app.request("/api/extensions/channel-wechat/settings");
        expect(getRes.status).toBe(200);
        const getBody = await getRes.json() as { payload: { allowAgents: string[] } };
        expect(getBody.payload.allowAgents).toEqual(["coder"]);

        const putRes = await putSettings({
            allowAgents: ["coder", "ghost-agent"],
            defaultModel: "autoclaw/zai_glm-5.3",
        });
        expect(putRes.status).toBe(400);
        expect((await putRes.json()).error).toContain("ghost-agent");
        expect(updateSpy).not.toHaveBeenCalled();
    });

    it("PUT /settings 注册表未就绪时：未改模型放行保存其他开关，修改模型仍 fail-closed 拦截", async () => {
        state.registryError = new Error("ModelBridge is not built");
        configApi.get.mockReturnValue({
            allowAgents: ["coder"],
            defaultProvider: "autoclaw",
            defaultModel: "zai_glm-5.3-flash",
        });
        try {
            const okRes = await putSettings({
                allowAgents: ["main"],
                defaultModel: "autoclaw/zai_glm-5.3-flash",
            });
            expect(okRes.status).toBe(200);
            expect(updateSpy).toHaveBeenCalledWith(
                "channel-wechat",
                expect.objectContaining({
                    allowAgents: ["main"],
                    defaultProvider: "autoclaw",
                    defaultModel: "zai_glm-5.3-flash",
                }),
            );

            updateSpy.mockClear();
            const rejected = await putSettings({
                allowAgents: ["coder"],
                defaultModel: "autoclaw/zai_glm-5.3",
            });
            expect(rejected.status).toBe(400);
            await expect(rejected.json()).resolves.toEqual({
                ok: false,
                error: "模型注册表未就绪，暂无法校验提供者与模型",
            });
            expect(updateSpy).not.toHaveBeenCalled();
        } finally {
            configApi.get.mockReset();
            configApi.get.mockReturnValue({ allowAgents: ["coder"] });
        }
    });
});
