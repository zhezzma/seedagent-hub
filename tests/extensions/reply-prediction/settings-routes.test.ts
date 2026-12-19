import { beforeEach, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import { createReplyPredictionConfig } from "@/extensions/reply-prediction/config.js";
import { createReplyPredictionSettingsRoutes } from "@/extensions/reply-prediction/settings-routes.js";

const updateSpy = vi.fn();

const state = {
    authorizedModels: [] as Array<{ type: string; provider: string; id: string }>,
    registryModels: [] as Array<{ type: string; provider: string; id: string }>,
    registryError: null as Error | null,
    config: {} as Record<string, unknown>,
    lastAuthQuery: undefined as unknown,
    lastRegistryQuery: undefined as unknown,
};

function groupCatalog(entries: Array<{ type: string; provider: string; id: string }>, opts?: { type?: string }) {
    const byProvider = new Map<string, string[]>();
    for (const entry of entries) {
        if (opts?.type && entry.type !== opts.type) continue;
        const list = byProvider.get(entry.provider) ?? [];
        list.push(entry.id);
        byProvider.set(entry.provider, list);
    }
    return [...byProvider.entries()].map(([provider, models]) => ({ provider, models }));
}

const configDomain = {
    get: vi.fn(() => state.config),
    update: (updater: (cur: Record<string, unknown>) => Record<string, unknown>) => {
        const next = updater(state.config);
        updateSpy("reply-prediction", next);
        state.config = next;
        return next;
    },
};

const modelsDomain = {
    listAuthorizedCatalog: async (opts?: { type?: string }) => {
        state.lastAuthQuery = opts;
        if (state.registryError) throw state.registryError;
        return groupCatalog(state.authorizedModels, opts);
    },
    listCatalog: async (opts?: { type?: string }) => {
        state.lastRegistryQuery = opts;
        if (state.registryError) throw state.registryError;
        return groupCatalog(state.registryModels, opts);
    },
};

const cfg = createReplyPredictionConfig({ config: configDomain as never });
const app = new Hono().route(
    "/",
    createReplyPredictionSettingsRoutes(
        { config: configDomain as never, models: modelsDomain as never },
        cfg,
    ),
);

function putJson(body: unknown) {
    return app.request("/settings", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
    });
}

describe("reply-prediction settings routes", () => {
    beforeEach(() => {
        updateSpy.mockClear();
        configDomain.get.mockClear();
        state.config = {};
        state.authorizedModels = [];
        state.registryModels = [];
        state.registryError = null;
        state.lastAuthQuery = undefined;
        state.lastRegistryQuery = undefined;
    });

    it("GET /settings 无配置时默认 useSessionModel=true 且返回授权模型分组", async () => {
        state.authorizedModels = [
            { type: "chat", provider: "autoclaw", id: "GLM-5.3-Flash" },
            { type: "chat", provider: "autoclaw", id: "GLM-5.3" },
        ];
        state.registryModels = [...state.authorizedModels];

        const res = await app.request("/settings");
        expect(res.status).toBe(200);
        expect(state.lastAuthQuery).toEqual({ type: "chat" });
        const body = await res.json();
        expect(body.ok).toBe(true);
        expect(body.payload).toMatchObject({
            useSessionModel: true,
            model: "",
            injectText: "",
            tailTurns: null,
            modelGroups: [
                {
                    provider: "autoclaw",
                    models: [
                        { id: "GLM-5.3-Flash", name: "GLM-5.3-Flash" },
                        { id: "GLM-5.3", name: "GLM-5.3" },
                    ],
                },
            ],
        });
    });

    it("GET /settings 无配置且仅全量注册表有模型时不预填", async () => {
        state.registryModels = [
            { type: "chat", provider: "zai-coding-cn", id: "GLM-5.3-Flash" },
        ];
        const res = await app.request("/settings");
        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body.payload).toMatchObject({
            useSessionModel: true,
            model: "",
            modelGroups: [],
        });
    });

    it("GET /settings 已配置用户以配置为准（useSessionModel=false）", async () => {
        state.config = { defaultProvider: "openai", defaultModel: "gpt-5.6", tailTurns: 8 };
        state.authorizedModels = [{ type: "chat", provider: "openai", id: "gpt-5.6" }];
        state.registryModels = [...state.authorizedModels];

        const res = await app.request("/settings");
        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body.payload).toMatchObject({
            useSessionModel: false,
            model: "openai/gpt-5.6",
            tailTurns: 8,
        });
    });

    it("PUT /settings 非法 JSON 返回 400", async () => {
        const res = await app.request("/settings", {
            method: "PUT",
            headers: { "content-type": "application/json" },
            body: "{bad",
        });
        expect(res.status).toBe(400);
    });

    it("PUT /settings 存在性校验：provider 不在注册表拒绝；成对有效时写入含 injectText；切回 session 清除", async () => {
        state.registryModels = [
            { type: "chat", provider: "autoclaw", id: "GLM-5.3-Flash" },
        ];

        const unknown = await putJson({ useSessionModel: false, model: "ghost/x" });
        expect(unknown.status).toBe(400);
        expect((await unknown.json()).error).toContain("ghost");
        expect(updateSpy).not.toHaveBeenCalled();

        const ok = await putJson({
            useSessionModel: false,
            model: "autoclaw/GLM-5.3-Flash",
            injectText: "说话简短",
        });
        expect(ok.status).toBe(200);
        expect((await ok.json()).payload).toMatchObject({
            useSessionModel: false,
            model: "autoclaw/GLM-5.3-Flash",
            injectText: "说话简短",
        });
        expect(state.config).toMatchObject({
            defaultProvider: "autoclaw",
            defaultModel: "GLM-5.3-Flash",
            injectText: "说话简短",
        });

        const cleared = await putJson({ useSessionModel: true, injectText: "   " });
        expect(cleared.status).toBe(200);
        expect(Object.hasOwn(state.config, "defaultProvider")).toBe(false);
        expect(Object.hasOwn(state.config, "defaultModel")).toBe(false);
        expect(Object.hasOwn(state.config, "injectText")).toBe(false);
    });

    it("PUT /settings 拒绝非布尔 useSessionModel、非字符串 model/injectText 和超长 injectText", async () => {
        const badBool = await putJson({ useSessionModel: "on" });
        expect(badBool.status).toBe(400);
        expect((await badBool.json()).error).toBe("使用当前 session 模型必须是布尔值");

        const badModel = await putJson({ model: 123 });
        expect(badModel.status).toBe(400);
        expect((await badModel.json()).error).toBe("model 必须是字符串");

        const badInject = await putJson({ useSessionModel: true, injectText: 123 });
        expect(badInject.status).toBe(400);
        expect((await badInject.json()).error).toBe("自我说明必须是字符串");

        const tooLong = await putJson({ useSessionModel: true, injectText: "a".repeat(501) });
        expect(tooLong.status).toBe(400);
        expect((await tooLong.json()).error).toBe("自我说明过长（上限 500 字）");
    });

    it("PUT /settings 注册表未就绪时：未改预测模型放行，修改模型 fail-closed 拦截", async () => {
        state.config = {
            defaultProvider: "autoclaw",
            defaultModel: "GLM-5.3-Flash",
            injectText: "旧说明",
        };
        state.registryError = new Error("ModelBridge is not built");

        const ok = await putJson({
            useSessionModel: false,
            model: "autoclaw/GLM-5.3-Flash",
            injectText: "新说明",
            tailTurns: "10",
        });
        expect(ok.status).toBe(200);
        expect(state.config).toMatchObject({
            defaultProvider: "autoclaw",
            defaultModel: "GLM-5.3-Flash",
            injectText: "新说明",
            tailTurns: 10,
        });

        updateSpy.mockClear();
        const rejected = await putJson({
            useSessionModel: false,
            model: "autoclaw/GLM-5.3",
            injectText: "新说明",
        });
        expect(rejected.status).toBe(400);
        expect((await rejected.json()).error).toBe("模型注册表未就绪，暂无法校验提供者与模型");
        expect(updateSpy).not.toHaveBeenCalled();
    });

    it("PUT /settings tailTurns：合法整数写入，空串清除，越界/非整数/布尔拒绝", async () => {
        const saved = await putJson({ useSessionModel: true, injectText: "", tailTurns: "9" });
        expect(saved.status).toBe(200);
        expect(state.config.tailTurns).toBe(9);

        const cleared = await putJson({ useSessionModel: true, injectText: "", tailTurns: "" });
        expect(cleared.status).toBe(200);
        expect((await cleared.json()).payload.tailTurns).toBeNull();
        expect(Object.hasOwn(state.config, "tailTurns")).toBe(false);

        for (const bad of ["1", "25", "abc", "6.5", true]) {
            const res = await putJson({ useSessionModel: true, injectText: "", tailTurns: bad });
            expect(res.status).toBe(400);
            expect((await res.json()).error).toContain("回合数");
        }
    });
});
