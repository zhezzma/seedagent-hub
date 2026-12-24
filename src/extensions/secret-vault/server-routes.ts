// src/extensions/secret-vault/server-routes.ts
//
// secret-vault 凭据增删改查 HTTP 路由。挂载点：/api/extensions/secret-vault
// - GET    /services        列出全部凭据账号（含密钥值，受服务端 Bearer 鉴权保护）
// - GET    /services/:dir   读取单个账号详情
// - POST   /services        新增账号（201）
// - PUT    /services/:dir   更新账号（200）
// - DELETE /services/:dir   删除账号（200）
import { Hono } from "hono";
import { fail, reply } from "@seedagent/sdk";
import { credentialsDir } from "./paths.js";
import {
    createVaultService,
    deleteVaultService,
    getVaultService,
    listVaultServices,
    updateVaultService,
} from "./store.js";

async function readJsonBody(c: { req: { json: () => Promise<unknown> } }): Promise<unknown | undefined> {
    try {
        return await c.req.json();
    } catch {
        return undefined;
    }
}

export function createSecretVaultRoutes(): Hono {
    const app = new Hono();
    app.onError((_error, c) => fail(c, "Credential storage unavailable; no credential changes were confirmed", 503));

    // 所有凭据接口响应含明文密钥：禁止浏览器与中间代理缓存
    app.use("*", async (c, next) => {
        await next();
        c.header("cache-control", "no-store");
        c.header("vary", "Authorization");
    });

    app.get("/services", (c) => {
        return reply(c, {
            services: listVaultServices(),
            credentialsDir: credentialsDir(),
        });
    });

    app.get("/services/:dir", (c) => {
        const dir = c.req.param("dir");
        const result = getVaultService(dir);
        if (!result.ok) return fail(c, result.message, result.status);
        return reply(c, { service: result.value });
    });

    app.post("/services", async (c) => {
        const raw = await readJsonBody(c);
        if (raw === undefined) return fail(c, "请求体必须是合法 JSON", 400);
        const result = createVaultService(raw);
        if (!result.ok) return fail(c, result.message, result.status);
        return reply(c, { service: result.value }, 201);
    });

    app.put("/services/:dir", async (c) => {
        const raw = await readJsonBody(c);
        if (raw === undefined) return fail(c, "请求体必须是合法 JSON", 400);
        const dir = c.req.param("dir");
        const result = updateVaultService(dir, raw);
        if (!result.ok) return fail(c, result.message, result.status);
        return reply(c, { service: result.value });
    });

    app.delete("/services/:dir", (c) => {
        const dir = c.req.param("dir");
        const result = deleteVaultService(dir);
        if (!result.ok) return fail(c, result.message, result.status);
        return reply(c, result.value);
    });

    return app;
}
