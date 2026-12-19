import { fail, reply } from "@seedagent/sdk";
import { getSubagentContext } from "./ctx.js";
/**
 * Subagent CRUD API Routes（每预设子代理定义的管理端点）
 *
 * 管理每个 agent 下的子代理定义（存储为 .md 文件）。
 * 挂载点：/api/extensions/subagents/agents/...（扩展路由机制，注册入口见本目录 routes.ts）。
 * 旧路径 /api/subagents/:agentId[/:id]（server/routes 独立挂载）已随本扩展收敛废弃。
 *
 * Routes（相对扩展基座 /api/extensions/subagents）:
 *   GET    /agents/:agentId          → 列出所有子代理
 *   GET    /agents/:agentId/:id      → 获取单个子代理
 *   POST   /agents/:agentId          → 创建子代理
 *   PUT    /agents/:agentId/:id      → 更新子代理
 *   DELETE /agents/:agentId/:id      → 删除子代理
 */

import { Hono, type Context } from "hono";
import {
    loadSubagentsForAgent,
    hasSubagentFile,
    getSubagent,
    saveSubagent,
    deleteSubagent,
    sanitizeId,
    type SubagentCreateInput,
    type SubagentConfig,
} from "./subagent-config-loader.js";

/** API 响应的子代理 DTO：四处端点共用 */
function toSubagentDto(s: SubagentConfig) {
    return {
        id: s.id,
        name: s.name,
        description: s.description,
        provider: s.provider,
        model: s.model,
        thinkingLevel: s.thinkingLevel,
        tools: s.tools,
        skills: s.skills,
        extensions: s.extensions,
        extensionsMode: s.extensionsMode,
        systemPrompt: s.systemPrompt,
        filePath: s.filePath,
    };
}

export function createSubagentConfigRoutes(): Hono {
    const app = new Hono();

    /** GET /agents/:agentId — List all subagents for an agent */
    app.get("/agents/:agentId", (c: Context) => {
        const agentId = c.req.param("agentId")!;
        if (!getSubagentContext().agents.has(agentId)) {
            return fail(c, "Agent not found", 404);
        }

        const subagents = loadSubagentsForAgent(agentId);
        return reply(c, subagents.map(toSubagentDto));
    });

    /** GET /agents/:agentId/:id — Get a single subagent */
    app.get("/agents/:agentId/:id", (c: Context) => {
        const agentId = c.req.param("agentId")!;
        const id = c.req.param("id")!;

        if (!getSubagentContext().agents.has(agentId)) {
            return fail(c, "Agent not found", 404);
        }

        try {
            const subagent = getSubagent(agentId, id);
            if (!subagent) {
                return fail(c, `Subagent "${id}" not found`, 404);
            }

            return reply(c, toSubagentDto(subagent));
        } catch (err: unknown) {
            return fail(c, err instanceof Error ? err.message : String(err), 500);
        }
    });

    /** POST /agents/:agentId — Create a new subagent */
    app.post("/agents/:agentId", async (c: Context) => {
        const agentId = c.req.param("agentId")!;

        if (!getSubagentContext().agents.has(agentId)) {
            return fail(c, "Agent not found", 404);
        }

        try {
            const body = await c.req.json<SubagentCreateInput>();

            if (!body.id || !body.name || !body.description || !body.systemPrompt) {
                return fail(c, "id, name, description, and systemPrompt are required", 400);
            }

            // extensions 白名单：非数组入参 fail-loud（客户端子代理编辑表单直传此字段），
            // 避免静默归一化成空集后把已有挂载清空
            if (body.extensions !== undefined && !Array.isArray(body.extensions)) {
                return fail(c, "extensions 必须是字符串数组", 400);
            }

            // extensionsMode：非法值 fail-loud（同上，客户端编辑表单直传此字段）
            if (body.extensionsMode !== undefined
                && body.extensionsMode !== "custom" && body.extensionsMode !== "config") {
                return fail(c, "extensionsMode 只能是 custom 或 config", 400);
            }

            // id 字符集前置校验（同 PUT：非法 id 一律 400 先于槽位检查——碰撞
            // 检查里 getSubagent 内部 sanitize 归一化，非法形态（如 "a b"）在
            // 归一化槽位已占时会先得到引用未归一化 id 的 409，契约漂移）
            if (body.id !== undefined && body.id !== sanitizeId(body.id)) {
                return fail(c, `id 含非法字符（仅字母/数字/_/-）: ${body.id}`, 400);
            }

            // 仅按文件存在性查重：同名坏文件也统一返回 409，避免解析抛错误返 400 或暴露内部文件路径
            if (hasSubagentFile(agentId, body.id)) {
                return fail(c, `Subagent "${body.id}" already exists. Use PUT to update.`, 409);
            }

            const saved = saveSubagent(agentId, body);
            // subagent 变更后使工具缓存失效，确保 GET /tools 返回最新数据
            getSubagentContext().agents.invalidateResources(agentId);
            return reply(c, toSubagentDto(saved), 201);
        } catch (err: unknown) {
            return fail(c, err instanceof Error ? err.message : String(err), 400);
        }
    });

    /** PUT /agents/:agentId/:id — Update an existing subagent */
    app.put("/agents/:agentId/:id", async (c: Context) => {
        const agentId = c.req.param("agentId")!;
        const id = c.req.param("id")!;

        if (!getSubagentContext().agents.has(agentId)) {
            return fail(c, "Agent not found", 404);
        }

        try {
            const body = await c.req.json<Partial<SubagentCreateInput>>();

            // extensions 白名单：非数组入参 fail-loud（客户端子代理编辑表单直传此字段），
            // 避免静默归一化成空集后把已有挂载清空
            if (body.extensions !== undefined && !Array.isArray(body.extensions)) {
                return fail(c, "extensions 必须是字符串数组", 400);
            }

            // extensionsMode：非法值 fail-loud（同上，客户端编辑表单直传此字段）
            if (body.extensionsMode !== undefined
                && body.extensionsMode !== "custom" && body.extensionsMode !== "config") {
                return fail(c, "extensionsMode 只能是 custom 或 config", 400);
            }

            // 获取现有配置（如果存在）；若原文件已损坏，不直接阻断，允许携带完整合法必填字段直接覆盖修复
            let existing: SubagentConfig | null = null;
            let existingCorrupted = false;
            try {
                existing = getSubagent(agentId, id);
            } catch {
                existingCorrupted = true;
            }

            if (
                existingCorrupted &&
                (typeof body.name !== "string" ||
                    body.name.trim() === "" ||
                    typeof body.description !== "string" ||
                    body.description.trim() === "" ||
                    typeof body.systemPrompt !== "string" ||
                    body.systemPrompt.trim() === "")
            ) {
                return fail(
                    c,
                    `Subagent "${id}" existing config is corrupted; provide valid name, description, and systemPrompt to overwrite and repair it.`,
                    400,
                );
            }

            const input: SubagentCreateInput = {
                id: body.id || id,
                name: body.name || existing?.name || id,
                description: body.description || existing?.description || "",
                tools: body.tools !== undefined ? body.tools : existing?.tools,
                skills: body.skills !== undefined ? body.skills : existing?.skills,
                // extensions 合并语义与 tools/skills 一致：未传保留 existing，显式传（含空数组）覆盖
                extensions: body.extensions !== undefined ? body.extensions : existing?.extensions,
                // extensionsMode 同理：未传保留 existing；显式传 custom/config 覆盖（含切回 custom）
                extensionsMode: body.extensionsMode !== undefined ? body.extensionsMode : existing?.extensionsMode,
                provider: body.provider !== undefined ? body.provider : existing?.provider,
                model: body.model !== undefined ? body.model : existing?.model,
                // 使用 "in" 区分 "未传" 与 "显式传空"：
                //   - body 未包含该字段 -> 保留 existing
                //   - body 显式传 null/空串 -> 清空（coerceThinkingLevelInput 会归一为 undefined）
                //   - body 传非法字符串 -> saveSubagent 报错 -> catch 返回 400
                thinkingLevel: ("thinkingLevel" in body) ? body.thinkingLevel : existing?.thinkingLevel,
                systemPrompt: body.systemPrompt || existing?.systemPrompt || "",
            };

            if (!input.description || !input.systemPrompt) {
                return fail(c, "description and systemPrompt are required", 400);
            }

            // id 字符集前置校验（先于改名碰撞检查：非法 id 一律 400，行为确定
            // 不依赖槽位占用——碰撞检查里 hasSubagentFile 内部已 sanitize 归一化，
            // 非法形态先撞检查会得到引用未归一化 id 的 409，契约漂移）
            if (input.id !== sanitizeId(input.id)) {
                return fail(c, `id 含非法字符（仅字母/数字/_/-）: ${input.id}`, 400);
            }

            // 改名碰撞 fail-loud（409）：仅查目标文件存在性，同名坏文件也统一返 409（不暴露路径也不误返 400）。
            // 同 id 重写（input.id === id）不算碰撞；id 字符集由上方与 saveSubagent 双重校验。
            if (input.id !== id && hasSubagentFile(agentId, input.id)) {
                return fail(c, `Subagent "${input.id}" already exists. Rename or delete it first.`, 409);
            }

            const saved = saveSubagent(agentId, input);

            // 如果重命名了 id，删除旧文件
            if (input.id !== id) {
                deleteSubagent(agentId, id);
            }

            // subagent 变更后使工具缓存失效，确保 GET /tools 返回最新数据
            getSubagentContext().agents.invalidateResources(agentId);

            return reply(c, toSubagentDto(saved));
        } catch (err: unknown) {
            return fail(c, err instanceof Error ? err.message : String(err), 400);
        }
    });

    /** DELETE /agents/:agentId/:id — Delete a subagent */
    app.delete("/agents/:agentId/:id", (c: Context) => {
        const agentId = c.req.param("agentId")!;
        const id = c.req.param("id")!;

        if (!getSubagentContext().agents.has(agentId)) {
            return fail(c, "Agent not found", 404);
        }

        const deleted = deleteSubagent(agentId, id);
        if (!deleted) {
            return fail(c, `Subagent "${id}" not found`, 404);
        }

        // subagent 删除后使工具缓存失效，确保 GET /tools 返回最新数据
        getSubagentContext().agents.invalidateResources(agentId);

        return reply(c, { message: `Subagent "${id}" deleted` });
    });

    return app;
}
