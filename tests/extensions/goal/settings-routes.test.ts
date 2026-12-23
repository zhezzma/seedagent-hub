import { beforeEach, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import { createGoalSettingsRoutes } from "@/extensions/goal/settings-routes.js";
import { createGoalControlRoutes } from "@/extensions/goal/server-routes.js";
import { goalOff, goalResume, goalRestart, goalClear } from "@/extensions/goal/index.js";

let currentConfig: any = null;
const updateSpy = vi.fn();

const state = {
    authorizedModels: [] as Array<{ type: string; provider: string; id: string }>,
    registryModels: [] as Array<{ type: string; provider: string; id: string }>,
    registryError: null as Error | null,
};

function toCatalog(models: Array<{ provider: string; id: string }>) {
    const map = new Map<string, string[]>();
    for (const m of models) {
        const list = map.get(m.provider) ?? [];
        list.push(m.id);
        map.set(m.provider, list);
    }
    return [...map.entries()].map(([provider, ids]) => ({ provider, models: ids }));
}

const app = new Hono();
app.route(
    "/",
    createGoalSettingsRoutes({
        config: {
            get: () => currentConfig,
            update: (updater) => {
                updateSpy("goal", updater);
                const next = updater(currentConfig ?? {});
                currentConfig = next;
                return next;
            },
        },
        models: {
            listAuthorizedCatalog: async () => {
                if (state.registryError) throw state.registryError;
                return toCatalog(state.authorizedModels);
            },
            listCatalog: async () => {
                if (state.registryError) throw state.registryError;
                return toCatalog(state.registryModels);
            },
        },
    }),
);
// Control routes mounted AFTER settings routes (matches index.ts)
app.route("/", createGoalControlRoutes({ goalOff, goalResume, goalRestart, goalClear }));

function putJson(body: unknown) {
    return app.request("/settings", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
    });
}

describe("goal settings routes", () => {
    beforeEach(() => {
        updateSpy.mockClear();
        currentConfig = null;
        state.authorizedModels = [
            { type: "chat", provider: "openai", id: "gpt-4o" },
            { type: "chat", provider: "openai", id: "gpt-4o-mini" },
            { type: "chat", provider: "anthropic", id: "claude-sonnet-4" },
        ];
        state.registryModels = [...state.authorizedModels];
        state.registryError = null;
    });

    it("GET /settings 无配置时默认使用 session 模型并返回授权模型分组", async () => {
        const res = await app.request("/settings");
        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body.ok).toBe(true);
        expect(body.payload).toEqual({
            turns: null,
            turnPrompt: "",
            useSessionModel: true,
            judgeModel: "",
            modelGroups: [
                {
                    provider: "anthropic",
                    models: [{ id: "claude-sonnet-4", name: "claude-sonnet-4" }],
                },
                {
                    provider: "openai",
                    models: [
                        { id: "gpt-4o", name: "gpt-4o" },
                        { id: "gpt-4o-mini", name: "gpt-4o-mini" },
                    ],
                },
            ],
        });
    });

    it("GET /settings 已配置显式裁判模型时返回 useSessionModel=false 和 judgeModel", async () => {
        currentConfig = { turns: 10, judgeModel: "openai/gpt-4o", turnPrompt: "配置消息" };
        const res = await app.request("/settings");
        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body.payload).toMatchObject({
            turns: 10,
            turnPrompt: "配置消息",
            useSessionModel: false,
            judgeModel: "openai/gpt-4o",
        });
    });

    it("GET /settings 过滤非法 turns 与缺斜杠 judgeModel", async () => {
        currentConfig = { turns: -5, judgeModel: "gpt-4o" };
        const res = await app.request("/settings");
        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body.payload).toMatchObject({
            turns: null,
            useSessionModel: true,
            judgeModel: "",
        });
    });

    it("GET /settings 注册表不可用时 modelGroups 降级为空数组", async () => {
        state.registryError = new Error("ModelBridge is not built");
        currentConfig = { judgeModel: "openai/gpt-4o" };
        const res = await app.request("/settings");
        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body.payload).toEqual({
            turns: null,
            turnPrompt: "",
            useSessionModel: false,
            judgeModel: "openai/gpt-4o",
            modelGroups: [],
        });
    });

    it("PUT /settings 非法 JSON 或非对象返回 400", async () => {
        const badJson = await app.request("/settings", {
            method: "PUT",
            headers: { "content-type": "application/json" },
            body: "{not-json",
        });
        expect(badJson.status).toBe(400);

        const badShape = await putJson(["not-object"]);
        expect(badShape.status).toBe(400);
        expect(updateSpy).not.toHaveBeenCalled();
    });

    it("PUT /settings 勾选 session 模型时清除 judgeModel（保留无关字段）", async () => {
        currentConfig = { unrelated: "keep", judgeModel: "a/b" };
        const res = await putJson({ turns: 5, useSessionModel: true, turnPrompt: "推进" });
        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body.ok).toBe(true);
        expect(body.payload).toEqual({
            turns: 5,
            turnPrompt: "推进",
            useSessionModel: true,
            judgeModel: "",
        });
        expect(currentConfig).toEqual({
            unrelated: "keep",
            turns: 5,
            turnPrompt: "推进",
        });
    });

    it("PUT /settings 取消勾选 + 有效模型时写入 judgeModel（含 trim）", async () => {
        currentConfig = { unrelated: "keep" };
        const res = await putJson({
            turns: "",
            useSessionModel: false,
            turnPrompt: "",
            judgeModel: " openai / gpt-4o ",
        });
        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body.payload).toEqual({
            turns: null,
            turnPrompt: "",
            useSessionModel: false,
            judgeModel: "openai/gpt-4o",
        });
        expect(currentConfig).toEqual({
            unrelated: "keep",
            judgeModel: "openai/gpt-4o",
        });
    });

    it("PUT /settings 取消勾选但缺 provider/model 时拒绝", async () => {
        for (const payload of [
            { turns: "", useSessionModel: false, turnPrompt: "", judgeModel: "/gpt-4o" },
            { turns: "", useSessionModel: false, turnPrompt: "", judgeModel: "openai/" },
            { turns: "", useSessionModel: false, turnPrompt: "", judgeModel: "" },
            { turns: "", useSessionModel: false, turnPrompt: "" },
        ]) {
            const res = await putJson(payload);
            expect(res.status).toBe(400);
            const body = await res.json();
            expect(body.ok).toBe(false);
            expect(body.error).toBe("提供者与模型为必填项");
        }
        expect(updateSpy).not.toHaveBeenCalled();
    });

    it("PUT /settings 取消勾选但 provider/model 不在注册表时拒绝", async () => {
        const unknownProvider = await putJson({
            turns: "",
            useSessionModel: false,
            turnPrompt: "",
            judgeModel: "ghost/gpt-4o",
        });
        expect(unknownProvider.status).toBe(400);
        expect((await unknownProvider.json()).error).toContain("ghost");

        const unknownModel = await putJson({
            turns: "",
            useSessionModel: false,
            turnPrompt: "",
            judgeModel: "openai/no-such",
        });
        expect(unknownModel.status).toBe(400);
        expect((await unknownModel.json()).error).toContain("no-such");
        expect(updateSpy).not.toHaveBeenCalled();
    });

    it("PUT /settings 注册表未就绪时：未改裁判模型放行，修改模型 fail-closed 拦截", async () => {
        currentConfig = { turns: 5, judgeModel: "openai/gpt-4o", turnPrompt: "旧消息" };
        state.registryError = new Error("ModelBridge is not built");

        const ok = await putJson({
            turns: 12,
            turnPrompt: "新消息",
            useSessionModel: false,
            judgeModel: "openai/gpt-4o",
        });
        expect(ok.status).toBe(200);
        expect(currentConfig).toEqual({
            turns: 12,
            turnPrompt: "新消息",
            judgeModel: "openai/gpt-4o",
        });

        updateSpy.mockClear();
        const rejected = await putJson({
            turns: 12,
            turnPrompt: "新消息",
            useSessionModel: false,
            judgeModel: "openai/gpt-4o-mini",
        });
        expect(rejected.status).toBe(400);
        expect((await rejected.json()).error).toBe("模型注册表未就绪，暂无法校验提供者与模型");
        expect(updateSpy).not.toHaveBeenCalled();
    });

    it("PUT /settings 拒绝非布尔 useSessionModel", async () => {
        const res = await putJson({ turns: "", useSessionModel: "on", turnPrompt: "" });
        expect(res.status).toBe(400);
        expect((await res.json()).error).toBe("使用当前 session 模型必须是布尔值");
        expect(updateSpy).not.toHaveBeenCalled();
    });

    it("PUT /settings 拒绝非字符串 turnPrompt", async () => {
        const res = await putJson({ turns: "", useSessionModel: true, turnPrompt: 123 });
        expect(res.status).toBe(400);
        expect((await res.json()).error).toBe("默认续跑消息必须是字符串");
        expect(updateSpy).not.toHaveBeenCalled();
    });

    it("PUT /settings 拒绝非字符串 judgeModel", async () => {
        const res = await putJson({ judgeModel: 123 });
        expect(res.status).toBe(400);
        expect((await res.json()).error).toBe("judgeModel 必须是字符串");
        expect(updateSpy).not.toHaveBeenCalled();
    });

    it("PUT /settings 拒绝非正整数轮数", async () => {
        for (const badTurns of [0, -1, 2.5, true, "abc"]) {
            const res = await putJson({ turns: badTurns, useSessionModel: true, turnPrompt: "" });
            expect(res.status).toBe(400);
            expect((await res.json()).error).toBe("默认轮数必须是大于 0 的整数");
        }
        expect(updateSpy).not.toHaveBeenCalled();
    });

    it("PUT /settings 空字符串清除 turns/turnPrompt，勾选 session 模型清除 judgeModel", async () => {
        currentConfig = { turns: 5, judgeModel: "a/b", turnPrompt: "x", extra: 1 };
        const res = await putJson({ turns: "", useSessionModel: true, turnPrompt: "" });
        expect(res.status).toBe(200);
        expect(currentConfig).toEqual({ extra: 1 });
    });

    it("PUT /settings 未传 useSessionModel 但传非空 judgeModel 时也执行校验并保存", async () => {
        const res = await putJson({ judgeModel: "anthropic/claude-sonnet-4" });
        expect(res.status).toBe(200);
        expect(currentConfig).toEqual({ judgeModel: "anthropic/claude-sonnet-4" });
    });

    it("PUT /settings 未初始化 config 域返回 500", async () => {
        const unconfigured = new Hono().route("/", createGoalSettingsRoutes({}));
        const res = await unconfigured.request("/settings", {
            method: "PUT",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ useSessionModel: true }),
        });
        expect(res.status).toBe(500);
        expect((await res.json()).error).toBe("goal 配置域未初始化");
    });
});
