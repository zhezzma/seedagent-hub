import { beforeEach, describe, expect, it } from "vitest";
import { Hono } from "hono";
import type { ExtensionModelsDomain } from "@seedagent/sdk";
import { createContextCompressorSettingsRoutes } from "@/extensions/context-compressor/settings-routes.js";
import {
    configureCompressorConfig,
    readConfig,
    toolGroupOf,
    updateCompressorConfig,
} from "@/extensions/context-compressor/config.js";

const state = {
    authorizedModels: [] as Array<{ type: string; provider: string; id: string }>,
    registryModels: [] as Array<{ type: string; provider: string; id: string }>,
    registryError: null as Error | null,
    lastAuthQuery: undefined as unknown,
    lastRegistryQuery: undefined as unknown,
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

const mockModels: Pick<ExtensionModelsDomain, "listAuthorizedCatalog" | "listCatalog"> = {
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
};

let extConfig: Record<string, unknown> = {};

configureCompressorConfig({
    get: () => extConfig,
    update: (fn) => {
        extConfig = fn(extConfig);
        return extConfig;
    },
});

const app = new Hono().route("/", createContextCompressorSettingsRoutes(mockModels));

function putJson(body: unknown) {
    return app.request("/settings", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
    });
}

describe("context-compressor settings routes", () => {
    beforeEach(() => {
        state.authorizedModels = [
            { type: "chat", provider: "autoclaw", id: "zai_glm-5.3-flash" },
            { type: "chat", provider: "autoclaw", id: "zai_glm-5.3" },
            { type: "chat", provider: "openai", id: "gpt-5.6" },
        ];
        state.registryModels = [...state.authorizedModels];
        state.registryError = null;
        state.lastAuthQuery = undefined;
        state.lastRegistryQuery = undefined;
        updateCompressorConfig({
            enabled: true,
            tools: { bash: true, grep: true, mcp: true, web: true, other: false },
            llmReducer: false,
            reducerModel: "",
            graceSends: 2,
        });
    });

    it("GET /settings 返回默认配置与授权模型分组", async () => {
        const res = await app.request("/settings");
        expect(res.status).toBe(200);
        expect(state.lastAuthQuery).toEqual({ type: "chat" });
        const body = await res.json();
        expect(body.ok).toBe(true);
        expect(body.payload).toMatchObject({
            enabled: true,
            bash: true,
            grep: true,
            mcp: true,
            web: true,
            other: false,
            llmReducer: false,
            graceSends: 2,
            useSessionModel: true,
            reducerModel: "",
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
        });
    });

    it("GET /settings 注册表不可用时 modelGroups 降级为空数组", async () => {
        state.registryError = new Error("ModelBridge is not built");
        const res = await app.request("/settings");
        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body.payload).toMatchObject({
            useSessionModel: true,
            reducerModel: "",
            modelGroups: [],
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

    it("PUT /settings 写入布尔开关并保留未提供的键", async () => {
        const res = await putJson({ enabled: false, other: true });
        expect(res.status).toBe(200);
        const config = readConfig();
        expect(config.enabled).toBe(false);
        expect(config.tools.other).toBe(true);
        expect(config.tools.bash).toBe(true);
    });

    it("PUT /settings 拒绝非布尔值", async () => {
        expect((await (await putJson({ enabled: "yes" })).json()).error).toBe("enabled 必须是布尔值");
        expect((await (await putJson({ bash: 1 })).json()).error).toBe("bash 必须是布尔值");
        expect((await (await putJson({ llmReducer: "yes" })).json()).error).toBe("llmReducer 必须是布尔值");
        expect((await (await putJson({ llmReducer: true, useSessionModel: "on" })).json()).error)
            .toBe("使用当前 session 模型必须是布尔值");
        const badModel = await putJson({ llmReducer: true, reducerModel: 123 });
        expect(badModel.status).toBe(400);
        expect((await badModel.json()).error).toBe("reducerModel 必须是字符串");
    });

    it("PUT /settings 勾选 session 模型或未传 = 清空 reducerModel", async () => {
        expect((await putJson({ llmReducer: true, useSessionModel: true })).status).toBe(200);
        expect(readConfig().llmReducer).toBe(true);
        expect(readConfig().reducerModel).toBe("");

        expect((await putJson({ llmReducer: true })).status).toBe(200);
        expect(readConfig().reducerModel).toBe("");
    });

    it("PUT /settings 取消勾选 + 成对有效时保存（含 trim）", async () => {
        const res = await putJson({
            llmReducer: true,
            useSessionModel: false,
            reducerModel: "autoclaw/ zai_glm-5.3-flash ",
        });
        expect(res.status).toBe(200);
        expect(state.lastRegistryQuery).toEqual({ type: "chat" });
        expect(readConfig()).toMatchObject({
            llmReducer: true,
            reducerModel: "autoclaw/zai_glm-5.3-flash",
        });

        const getRes = await app.request("/settings");
        expect((await getRes.json()).payload).toMatchObject({
            useSessionModel: false,
            reducerModel: "autoclaw/zai_glm-5.3-flash",
        });
    });

    it("PUT /settings 取消勾选 + 混合设置拒绝", async () => {
        for (const bad of ["autoclaw/", "/zai_glm-5.3-flash", ""]) {
            const res = await putJson({ llmReducer: true, useSessionModel: false, reducerModel: bad });
            expect(res.status).toBe(400);
            expect((await res.json()).error).toBe("提供者与模型为必填项");
        }
    });

    it("PUT /settings 存在性校验：未知 provider / 未知 model 拒绝", async () => {
        const unknownProvider = await putJson({
            llmReducer: true,
            useSessionModel: false,
            reducerModel: "ghost/gpt-5.6",
        });
        expect(unknownProvider.status).toBe(400);
        expect((await unknownProvider.json()).error).toContain("ghost");

        const unknownModel = await putJson({
            llmReducer: true,
            useSessionModel: false,
            reducerModel: "autoclaw/no-such-model",
        });
        expect(unknownModel.status).toBe(400);
        expect((await unknownModel.json()).error).toContain("no-such-model");
    });

    it("PUT /settings 关闭 EPR（llmReducer=false）时保留已配回执模型", async () => {
        expect((await putJson({
            llmReducer: true,
            useSessionModel: false,
            reducerModel: "autoclaw/zai_glm-5.3-flash",
        })).status).toBe(200);
        expect(readConfig().reducerModel).toBe("autoclaw/zai_glm-5.3-flash");

        expect((await putJson({ llmReducer: false })).status).toBe(200);
        expect(readConfig()).toMatchObject({
            llmReducer: false,
            reducerModel: "autoclaw/zai_glm-5.3-flash",
        });
    });

    it("PUT /settings 注册表未就绪时：未改回执模型放行，修改模型 fail-closed 拦截", async () => {
        expect((await putJson({
            llmReducer: true,
            useSessionModel: false,
            reducerModel: "autoclaw/zai_glm-5.3-flash",
        })).status).toBe(200);

        state.registryError = new Error("ModelBridge is not built");
        expect((await putJson({
            bash: false,
            graceSends: 4,
            llmReducer: true,
            useSessionModel: false,
            reducerModel: "autoclaw/zai_glm-5.3-flash",
        })).status).toBe(200);
        expect(readConfig()).toMatchObject({
            graceSends: 4,
            reducerModel: "autoclaw/zai_glm-5.3-flash",
            tools: expect.objectContaining({ bash: false }),
        });

        const rejected = await putJson({
            llmReducer: true,
            useSessionModel: false,
            reducerModel: "autoclaw/zai_glm-5.3",
        });
        expect(rejected.status).toBe(400);
        expect((await rejected.json()).error).toBe("模型注册表未就绪，暂无法校验提供者与模型");
    });

    it("PUT /settings 接受数字/字符串 graceSends 并拒绝越界/空串/布尔", async () => {
        expect((await putJson({ graceSends: "3" })).status).toBe(200);
        expect(readConfig().graceSends).toBe(3);

        expect((await putJson({ graceSends: 0 })).status).toBe(200);
        expect(readConfig().graceSends).toBe(0);

        for (const bad of ["abc", 9, -1, "", true, 1.5]) {
            const res = await putJson({ graceSends: bad });
            expect(res.status).toBe(400);
            expect((await res.json()).error).toBe("graceSends 必须是 0-8 的整数");
        }
    });
});

describe("toolGroupOf", () => {
    it("classifies built-in grep, shell and MCP names without guessing other names", () => {
        expect(toolGroupOf("powershell")).toBe("bash");
        expect(toolGroupOf("bash")).toBe("bash");
        expect(toolGroupOf("grep")).toBe("grep");
        expect(toolGroupOf("mcp__docs__search")).toBe("mcp");
        expect(toolGroupOf("project_search")).toBe("other");
        expect(toolGroupOf("read")).toBe("other");
        expect(toolGroupOf("edit")).toBe("other");
        expect(toolGroupOf("headroom_retrieve")).toBe("never");
    });
    it("classifies actual registered web names irrespective of their spelling", () => {
        const webTools=new Set(["article_reader","new_lookup"]);
        expect(toolGroupOf("article_reader", webTools)).toBe("web");
        expect(toolGroupOf("new_lookup", webTools)).toBe("web");
        expect(toolGroupOf("web_search", webTools)).toBe("other");
        expect(toolGroupOf("web_fetch", webTools)).toBe("other");
    });
});
