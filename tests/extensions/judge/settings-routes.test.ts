import { beforeEach, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import { configureJudgeConfig, loadJudgeDefaultModel } from "@/extensions/judge/provider.js";
import { createJudgeSettingsRoutes } from "@/extensions/judge/settings-routes.js";

const state = {
    extensionConfig: {} as Record<string, unknown>,
    updateSpy: vi.fn(),
    availableModels: [] as Array<{ type: string; provider: string; id: string }>,
    lastAuthQuery: undefined as unknown,
    lastRegistryQuery: undefined as unknown,
};

function groupCatalog(entries: Array<{ provider: string; id: string }>) {
    const byProvider = new Map<string, string[]>();
    for (const entry of entries) {
        const list = byProvider.get(entry.provider) ?? [];
        list.push(entry.id);
        byProvider.set(entry.provider, list);
    }
    return [...byProvider.entries()].map(([provider, models]) => ({ provider, models }));
}

const configDomain = {
    get: () => state.extensionConfig.judge,
    update: (updater: (current: Record<string, unknown>) => Record<string, unknown>) => {
        state.updateSpy("judge", updater);
        const next = updater((state.extensionConfig.judge as Record<string, unknown>) ?? {});
        state.extensionConfig.judge = next;
        return next;
    },
};

const modelsDomain = {
    listAuthorizedCatalog: async (opts?: unknown) => {
        state.lastAuthQuery = opts;
        return groupCatalog(state.availableModels);
    },
    listCatalog: async (opts?: unknown) => {
        state.lastRegistryQuery = opts;
        return groupCatalog(state.availableModels);
    },
};

function createApp() {
    const app = new Hono();
    app.route(
        "/api/extensions/judge",
        createJudgeSettingsRoutes({ config: configDomain as never, models: modelsDomain as never }),
    );
    return app;
}

describe("judge settings routes", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        state.extensionConfig = {};
        state.lastAuthQuery = undefined;
        state.lastRegistryQuery = undefined;
        state.availableModels = [
            { type: "classifier", provider: "alpha", id: "alpha-judge" },
            { type: "classifier", provider: "beta", id: "beta-judge" },
        ];
        configureJudgeConfig(configDomain as never);
    });

    it("GET /settings：以 type=classifier 查询已授权清单并返回 defaultModel 与 modelGroups", async () => {
        state.extensionConfig.judge = { defaultModel: "alpha/alpha-judge" };
        const app = createApp();

        const res = await app.request("/api/extensions/judge/settings");
        expect(res.status).toBe(200);
        expect(state.lastAuthQuery).toEqual({ type: "classifier" });
        await expect(res.json()).resolves.toEqual({
            ok: true,
            payload: {
                defaultModel: "alpha/alpha-judge",
                modelGroups: [
                    { provider: "alpha", models: [{ id: "alpha-judge", name: "alpha-judge" }] },
                    { provider: "beta", models: [{ id: "beta-judge", name: "beta-judge" }] },
                ],
            },
        });
    });

    it("GET /settings：全部无 key 时 modelGroups 为空，不降级全量", async () => {
        state.availableModels = [];
        const app = createApp();

        const res = await app.request("/api/extensions/judge/settings");
        expect(res.status).toBe(200);
        await expect(res.json()).resolves.toEqual({
            ok: true,
            payload: {
                defaultModel: "",
                modelGroups: [],
            },
        });
    });

    it("PUT /settings：校验 type=classifier 并写回 defaultModel，保留其他键", async () => {
        state.extensionConfig.judge = { futureKey: { some: "data" } };
        const app = createApp();

        const res = await app.request("/api/extensions/judge/settings", {
            method: "PUT",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ defaultModel: "beta/beta-judge" }),
        });
        expect(res.status).toBe(200);
        expect(state.lastRegistryQuery).toEqual({ type: "classifier" });
        expect(state.updateSpy).toHaveBeenCalledWith("judge", expect.any(Function));
        const updater = state.updateSpy.mock.calls[0]![1] as (current: Record<string, unknown>) => Record<string, unknown>;
        expect(updater({ futureKey: { some: "data" } })).toEqual({
            futureKey: { some: "data" },
            defaultModel: "beta/beta-judge",
        });
        const body = await res.json() as { ok: boolean; payload: { defaultModel: string } };
        expect(body.ok).toBe(true);
        expect(body.payload.defaultModel).toBe("beta/beta-judge");
    });

    it("PUT /settings：不在注册表（无 key provider）拒绝落库", async () => {
        const app = createApp();

        const res = await app.request("/api/extensions/judge/settings", {
            method: "PUT",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ defaultModel: "no-key-provider/whatever" }),
        });
        expect(res.status).toBe(400);
        expect(state.updateSpy).not.toHaveBeenCalled();
    });

    it("PUT /settings：defaultModel 留空或格式非法时拒绝", async () => {
        const app = createApp();

        const emptyRes = await app.request("/api/extensions/judge/settings", {
            method: "PUT",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ defaultModel: "" }),
        });
        expect(emptyRes.status).toBe(400);

        const missingRes = await app.request("/api/extensions/judge/settings", {
            method: "PUT",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({}),
        });
        expect(missingRes.status).toBe(400);
        expect(state.updateSpy).not.toHaveBeenCalled();
    });

    it("loadJudgeDefaultModel 支持注入 config 覆盖且拒绝纯空白 provider/model", async () => {
        const override = {
            get: () => ({ defaultModel: "  /  " }),
            update: vi.fn(),
        };
        expect(loadJudgeDefaultModel(override as never)).toBeUndefined();

        const validOverride = {
            get: () => ({ defaultModel: " beta / beta-judge " }),
            update: vi.fn(),
        };
        expect(loadJudgeDefaultModel(validOverride as never)).toBe("beta/beta-judge");

        // 路由层透传 deps.config，不读取全局 configuredConfig
        state.extensionConfig.judge = { defaultModel: "alpha/alpha-judge" };
        const isolated = new Hono().route(
            "/api/extensions/judge",
            createJudgeSettingsRoutes({ config: validOverride as never, models: modelsDomain as never }),
        );
        const res = await isolated.request("/api/extensions/judge/settings");
        expect(res.status).toBe(200);
        expect((await res.json()).payload.defaultModel).toBe("beta/beta-judge");
    });
});
