/**
 * settings-routes.test.ts — memory 扩展设置 REST 路由（/settings 与 /vendor/*）测试。
 */
import { Hono } from "hono";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { SECRET_FIELD_MASK } from "@/shared/model-selection.js";
import { initMemoryTestContext } from "./setup-ctx.js";

const state = {
    authorizedModels: [] as Array<{ type: string; provider: string; id: string }>,
    registryModels: [] as Array<{ type: string; provider: string; id: string }>,
    registryError: null as Error | null,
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

initMemoryTestContext({
    models: {
        listAuthorizedCatalog: async () => {
            if (state.registryError) throw state.registryError;
            return groupCatalog(state.authorizedModels);
        },
        listCatalog: async () => {
            if (state.registryError) throw state.registryError;
            return groupCatalog(state.registryModels);
        },
    },
});

import {
    createMemorySettingsRoutes,
    type MemorySettingsRoutesDeps,
} from "@/extensions/memory/settings-routes.js";
import {
    DEFAULT_MEMORY_CONFIG,
    readMemoryConfig,
    updateMemoryConfig,
} from "@/extensions/memory/config.js";

function createApp(deps: MemorySettingsRoutesDeps = {}) {
    const app = new Hono();
    app.route("/", createMemorySettingsRoutes(deps));
    return app;
}

async function putJson(app: Hono, body: unknown) {
    const res = await app.request("/settings", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
    });
    return { status: res.status, body: (await res.json()) as any };
}

describe("memory settings routes", () => {
    beforeEach(() => {
        state.authorizedModels = [
            { type: "chat", provider: "openai", id: "gpt-4o-mini" },
            { type: "chat", provider: "openai", id: "gpt-4o" },
            { type: "chat", provider: "anthropic", id: "claude-haiku-4" },
        ];
        state.registryModels = [...state.authorizedModels];
        state.registryError = null;
        updateMemoryConfig({
            enabled: DEFAULT_MEMORY_CONFIG.enabled,
            injectContext: DEFAULT_MEMORY_CONFIG.injectContext,
            memoryModel: "",
            recallStrategy: "keyword",
            everyNConversations: 5,
            idleEvictMinutes: 10,
            embedding: { ...DEFAULT_MEMORY_CONFIG.embedding },
        });
    });

    it("GET /settings：默认返回 useSessionModel=true、keyword 与授权模型分组", async () => {
        const app = createApp({ readStatus: () => ({ installed: false }) });
        const res = await app.request("/settings");
        expect(res.status).toBe(200);
        const body = (await res.json()) as any;
        expect(body.ok).toBe(true);
        expect(body.payload).toMatchObject({
            enabled: true,
            injectContext: true,
            recallStrategy: "keyword",
            everyNConversations: "5",
            idleEvictMinutes: "10",
            useSessionModel: true,
            memoryModel: "",
            embedding: {
                enabled: false,
                baseUrl: "",
                apiKey: "",
                model: "",
                dimensions: "1536",
                sendDimensions: true,
            },
        });
        expect(body.payload.modelGroups.map((g: { provider: string }) => g.provider)).toEqual([
            "anthropic",
            "openai",
        ]);
    });

    it("PUT /settings：支持切换指定模型并回显，也支持切回 session 模型", async () => {
        const onConfigSaved = vi.fn();
        const app = createApp({
            readStatus: () => ({ installed: true, version: "1.0.3", healthy: true }),
            onConfigSaved,
        });

        const res1 = await putJson(app, {
            enabled: true,
            injectContext: true,
            recallStrategy: "keyword",
            everyNConversations: "3",
            idleEvictMinutes: "15",
            useSessionModel: false,
            memoryModel: "openai/gpt-4o-mini",
            embedding: { enabled: false },
        });
        expect(res1.status).toBe(200);
        expect(onConfigSaved).toHaveBeenCalledTimes(1);
        expect(res1.body.payload).toMatchObject({
            useSessionModel: false,
            memoryModel: "openai/gpt-4o-mini",
            everyNConversations: "3",
            idleEvictMinutes: "15",
        });
        expect(readMemoryConfig()).toMatchObject({
            memoryModel: "openai/gpt-4o-mini",
            everyNConversations: 3,
            idleEvictMinutes: 15,
        });

        const res2 = await putJson(app, {
            enabled: true,
            injectContext: false,
            recallStrategy: "keyword",
            everyNConversations: "5",
            idleEvictMinutes: "10",
            useSessionModel: true,
            embedding: { enabled: false },
        });
        expect(res2.status).toBe(200);
        expect(readMemoryConfig()).toMatchObject({
            memoryModel: "",
            injectContext: false,
        });
    });

    it("PUT /settings：拒绝非法模型、越界参数与不完整的 Embedding 配置", async () => {
        const app = createApp({ readStatus: () => ({ installed: false }) });

        expect((await putJson(app, {
            enabled: true, injectContext: true, recallStrategy: "keyword",
            everyNConversations: "5", idleEvictMinutes: "10",
            useSessionModel: false, memoryModel: "openai/",
            embedding: { enabled: false },
        })).status).toBe(400);

        expect((await putJson(app, {
            enabled: true, injectContext: true, recallStrategy: "keyword",
            everyNConversations: "5", idleEvictMinutes: "10",
            useSessionModel: false, memoryModel: "openai/nonexistent-model",
            embedding: { enabled: false },
        })).status).toBe(400);

        expect((await putJson(app, {
            enabled: true, injectContext: true, recallStrategy: "keyword",
            everyNConversations: "0", idleEvictMinutes: "10",
            useSessionModel: true,
            embedding: { enabled: false },
        })).status).toBe(400);

        expect((await putJson(app, {
            enabled: true, injectContext: true, recallStrategy: "hybrid",
            everyNConversations: "5", idleEvictMinutes: "10",
            useSessionModel: true, embedding: { enabled: false },
        })).status).toBe(400);

        expect((await putJson(app, {
            enabled: true, injectContext: true, recallStrategy: "hybrid",
            everyNConversations: "5", idleEvictMinutes: "10",
            useSessionModel: true,
            embedding: {
                enabled: true,
                baseUrl: "https://api.openai.com/v1",
                apiKey: "",
                model: "text-embedding-3-small",
                dimensions: "1536",
                sendDimensions: true,
            },
        })).status).toBe(400);

        // 缺少或非布尔字段 / 非对象 embedding 必须 400
        expect((await putJson(app, {
            injectContext: true, recallStrategy: "keyword",
            everyNConversations: "5", idleEvictMinutes: "10",
            useSessionModel: true, embedding: { enabled: false },
        })).status).toBe(400);
        expect((await putJson(app, {
            enabled: true, injectContext: true, recallStrategy: "keyword",
            everyNConversations: "5", idleEvictMinutes: "10",
            useSessionModel: true,
        })).status).toBe(400);
        expect((await putJson(app, {
            enabled: true, injectContext: true, recallStrategy: "hybrid",
            everyNConversations: "5", idleEvictMinutes: "10",
            useSessionModel: true,
            embedding: {
                enabled: true,
                baseUrl: "https://api.openai.com/v1",
                apiKey: "k",
                model: "text-embedding-3-small",
                dimensions: "1536",
            },
        })).status).toBe(400);
    });

    it("PUT /settings：关闭 Embedding 时保留已配置凭据与维度", async () => {
        const app = createApp({ readStatus: () => ({ installed: true, version: "1.0.3", healthy: true }) });

        expect((await putJson(app, {
            enabled: true, injectContext: true, recallStrategy: "hybrid",
            everyNConversations: "5", idleEvictMinutes: "10",
            useSessionModel: true,
            embedding: {
                enabled: true,
                baseUrl: "https://embed.example.com/v1",
                apiKey: "emb-secret-key",
                model: "BAAI/bge-m3",
                dimensions: "1024",
                sendDimensions: false,
            },
        })).status).toBe(200);

        expect((await putJson(app, {
            enabled: true, injectContext: true, recallStrategy: "keyword",
            everyNConversations: "5", idleEvictMinutes: "10",
            useSessionModel: true,
            embedding: { enabled: false },
        })).status).toBe(200);

        expect(readMemoryConfig().embedding).toMatchObject({
            enabled: false,
            baseUrl: "https://embed.example.com/v1",
            apiKey: "emb-secret-key",
            model: "BAAI/bge-m3",
            dimensions: 1024,
            sendDimensions: false,
        });
    });

    it("Embedding API Key 掩码与 Base URL 校验闭环", async () => {
        const app = createApp({ readStatus: () => ({ installed: true, version: "1.0.3", healthy: true }) });

        // 1. 无旧密钥时提交掩码拒绝
        expect((await putJson(app, {
            enabled: true, injectContext: true, recallStrategy: "hybrid",
            everyNConversations: "5", idleEvictMinutes: "10", useSessionModel: true,
            embedding: {
                enabled: true,
                baseUrl: "https://embed.example.com/v1",
                apiKey: SECRET_FIELD_MASK,
                model: "BAAI/bge-m3",
                dimensions: "1024",
                sendDimensions: true,
            },
        })).status).toBe(400);

        // 2. 首次保存明文密钥后 GET 返回掩码不回显明文
        expect((await putJson(app, {
            enabled: true, injectContext: true, recallStrategy: "hybrid",
            everyNConversations: "5", idleEvictMinutes: "10", useSessionModel: true,
            embedding: {
                enabled: true,
                baseUrl: "https://embed.example.com/v1",
                apiKey: "emb-secret-v1",
                model: "BAAI/bge-m3",
                dimensions: "1024",
                sendDimensions: false,
            },
        })).status).toBe(200);

        const masked = (await (await app.request("/settings")).json()) as any;
        expect(masked.payload.embedding.apiKey).toBe(SECRET_FIELD_MASK);
        expect(JSON.stringify(masked)).not.toContain("emb-secret-v1");

        // 3. 原样提交掩码保旧值
        expect((await putJson(app, {
            enabled: true, injectContext: true, recallStrategy: "embedding",
            everyNConversations: "5", idleEvictMinutes: "10", useSessionModel: true,
            embedding: {
                enabled: true,
                baseUrl: "https://embed.example.com/v2",
                apiKey: SECRET_FIELD_MASK,
                model: "text-embedding-3-small",
                dimensions: "1536",
                sendDimensions: true,
            },
        })).status).toBe(200);
        expect(readMemoryConfig().embedding.apiKey).toBe("emb-secret-v1");

        // 4. 新值覆盖
        expect((await putJson(app, {
            enabled: true, injectContext: true, recallStrategy: "embedding",
            everyNConversations: "5", idleEvictMinutes: "10", useSessionModel: true,
            embedding: {
                enabled: true,
                baseUrl: "https://embed.example.com/v2",
                apiKey: "emb-secret-v2",
                model: "text-embedding-3-small",
                dimensions: "1536",
                sendDimensions: true,
            },
        })).status).toBe(200);
        expect(readMemoryConfig().embedding.apiKey).toBe("emb-secret-v2");

        // 5. 空密钥拒绝且不覆盖旧值
        expect((await putJson(app, {
            enabled: true, injectContext: true, recallStrategy: "embedding",
            everyNConversations: "5", idleEvictMinutes: "10", useSessionModel: true,
            embedding: {
                enabled: true,
                baseUrl: "https://embed.example.com/v2",
                apiKey: "   ",
                model: "text-embedding-3-small",
                dimensions: "1536",
                sendDimensions: true,
            },
        })).status).toBe(400);
        expect(readMemoryConfig().embedding.apiKey).toBe("emb-secret-v2");

        // 6. 非法 Base URL 拒绝
        for (const badUrl of [
            "ftp://embed.example.com/v1",
            "embed.example.com/v1",
            "https://embed.example.com/v1 extra",
            "http:///",
            "https://:8080",
            "https://",
            "http://embed.example.com:99999/v1",
        ]) {
            const res = await putJson(app, {
                enabled: true, injectContext: true, recallStrategy: "embedding",
                everyNConversations: "5", idleEvictMinutes: "10", useSessionModel: true,
                embedding: {
                    enabled: true,
                    baseUrl: badUrl,
                    apiKey: SECRET_FIELD_MASK,
                    model: "text-embedding-3-small",
                    dimensions: "1536",
                    sendDimensions: true,
                },
            });
            expect(res.status).toBe(400);
            expect(res.body.error).toContain("http://");
        }

        // 7. 合法 IP+端口 http URL 允许
        expect((await putJson(app, {
            enabled: true, injectContext: true, recallStrategy: "embedding",
            everyNConversations: "5", idleEvictMinutes: "10", useSessionModel: true,
            embedding: {
                enabled: true,
                baseUrl: "http://127.0.0.1:8080/v1",
                apiKey: SECRET_FIELD_MASK,
                model: "text-embedding-3-small",
                dimensions: "1536",
                sendDimensions: true,
            },
        })).status).toBe(200);
    });

    it("/vendor：install 前必须先调用 reset（onConfigSaved），并支持 status / check-update / unhealthy 提示", async () => {
        let installed = false;
        let healthy = true;
        const callOrder: string[] = [];
        const onConfigSaved = vi.fn(() => {
            callOrder.push("reset");
        });
        const app = createApp({
            readStatus: () => (installed ? { installed: true, version: "1.0.3", healthy } : { installed: false }),
            installEngine: async () => {
                callOrder.push("install");
                installed = true;
                return { version: "1.0.3" };
            },
            fetchLatest: async () => "1.0.3",
            onConfigSaved,
        });

        const s0 = (await (await app.request("/vendor/status")).json()) as any;
        expect(s0.ok).toBe(true);
        expect(s0.payload.statusText).toContain("未安装");

        const installRes = await app.request("/vendor/install", { method: "POST" });
        expect(installRes.status).toBe(200);
        const installBody = (await installRes.json()) as any;
        expect(installBody.ok).toBe(true);
        expect(onConfigSaved).toHaveBeenCalledTimes(1);
        expect(callOrder).toEqual(["reset", "install"]);
        expect(installBody.payload.statusText).toContain("最新");
        expect(installBody.payload.statusText).toContain("1.0.3");

        const checkRes = await app.request("/vendor/check-update", { method: "POST" });
        expect(checkRes.status).toBe(200);
        expect(((await checkRes.json()) as any).payload.latest).toBe("1.0.3");

        healthy = false;
        const unhealthyStatus = (await (await app.request("/vendor/status")).json()) as any;
        expect(unhealthyStatus.payload.statusText).toContain("不完整或文件损坏");
    });
});
