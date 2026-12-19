/**
 * hooks CRUD HTTP 路由（Task 3）。挂载点：/api/extensions/hooks
 * （GET / 列表、POST / 新建 201、PUT /:id 更新、DELETE /:id 删除）。
 * 校验失败 → 400 + message；PUT/DELETE 未知 id → 404。
 * 基础校验之外，POST/PUT 还过 windowsPathIssue：命令将由 POSIX shell 解析且含未加引号
 * 的盘符路径时 400 并提示修法，不等启动时静默失败。
 */
import { Hono } from "hono";
import { fail, reply, type ExtensionContext } from "@seedagent/sdk";
import { createHook, deleteHook, listHooks, updateHook, validateHookInput, windowsPathIssue } from "./store.js";

async function readJsonBody(c: { req: { json: () => Promise<unknown> } }): Promise<unknown | undefined> {
    try {
        return await c.req.json();
    } catch {
        return undefined;
    }
}

export function createHookRoutes(ctx: Pick<ExtensionContext, "config" | "log">): Hono {
    const app = new Hono();

    app.get("/", (c) => reply(c, { hooks: listHooks(ctx.config, ctx.log) }));

    app.post("/", async (c) => {
        const raw = await readJsonBody(c);
        if (raw === undefined) return fail(c, "请求体必须是合法 JSON");
        const result = validateHookInput(raw);
        if (!result.ok) return fail(c, result.message);
        const pathIssue = windowsPathIssue(result.value);
        if (pathIssue) return fail(c, pathIssue);
        return reply(c, createHook(ctx.config, result.value), 201);
    });

    app.put("/:id", async (c) => {
        const raw = await readJsonBody(c);
        if (raw === undefined) return fail(c, "请求体必须是合法 JSON");
        const result = validateHookInput(raw);
        if (!result.ok) return fail(c, result.message);
        // 仅在启用态校验 Windows 路径：允许用户在 UI 直接禁用存量坏路径钩子（enabled: false），
        // 重新启用或编辑为启用态时仍严格拦截，防止坏路径进入执行。
        if (result.value.enabled) {
            const pathIssue = windowsPathIssue(result.value);
            if (pathIssue) return fail(c, pathIssue);
        }
        const id = c.req.param("id");
        const updated = updateHook(ctx.config, id, result.value);
        if (!updated) return fail(c, `未找到钩子 ${id}`, 404);
        return reply(c, updated);
    });

    app.delete("/:id", (c) => {
        const id = c.req.param("id");
        if (!deleteHook(ctx.config, id)) return fail(c, `未找到钩子 ${id}`, 404);
        return reply(c, { deleted: id });
    });

    return app;
}
