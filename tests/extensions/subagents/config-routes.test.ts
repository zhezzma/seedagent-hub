import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ExtensionContext } from "@seedagent/sdk";
import { setSubagentContext } from "@/extensions/subagents/ctx.js";

const { state } = vi.hoisted(() => ({
    state: {
        agents: new Map<string, unknown>(),
        store: new Map<string, any>(),
        corrupted: new Set<string>(),
    },
}));

const mockInvalidateResources = vi.fn();
beforeEach(() => {
    mockInvalidateResources.mockClear();
    setSubagentContext({
        id: "subagents",
        log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
        agents: {
            has: (id: string) => state.agents.has(id),
            invalidateResources: mockInvalidateResources,
        },
        config: { get: () => ({}), update: vi.fn() },
    } as unknown as ExtensionContext);
});

vi.mock("@/extensions/subagents/subagent-config-loader.js", () => {
    function key(agentId: string, id: string) {
        return `${agentId}/${id}`;
    }
    return {
        loadSubagentsForAgent: (agentId: string) =>
            Array.from(state.store.entries())
                .filter(([k]) => k.startsWith(`${agentId}/`))
                .map(([, v]) => v),
        hasSubagentFile: (agentId: string, id: string) => {
            const k = key(agentId, id);
            return state.store.has(k) || state.corrupted.has(k);
        },
        getSubagent: (agentId: string, id: string) => {
            const k = key(agentId, id);
            if (state.corrupted.has(k)) {
                throw new Error(`Invalid subagent markdown "/secret/data/agents/${agentId}/subagents/${id}.md": missing required field "description"`);
            }
            return state.store.get(k) ?? null;
        },
        // 保真导出：路由前置校验消费（与真实 sanitizeId 同规则）
        sanitizeId: (id: string) => id.replace(/[^a-zA-Z0-9_-]/g, "_"),
        saveSubagent: vi.fn((agentId: string, input: any) => {
            // 模拟真实 loader：id 必须通过 sanitizeId 往返不变（非法字符 fail-loud）
            if (input.id.replace(/[^a-zA-Z0-9_-]/g, "_") !== input.id) {
                throw new Error(`子代理 id 只能包含字母、数字、下划线与连字符（收到 "${input.id}"）`);
            }
            if (typeof input.description !== "string" || input.description.trim() === "") {
                throw new Error('Subagent "description" is required');
            }
            // 模拟真实 loader：非法 thinkingLevel 抛错；null/空字符串清空为 undefined
            const valid = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
            let thinkingLevel: string | undefined;
            if (input.thinkingLevel === undefined || input.thinkingLevel === null || input.thinkingLevel === "") {
                thinkingLevel = undefined;
            } else if (valid.includes(input.thinkingLevel)) {
                thinkingLevel = input.thinkingLevel;
            } else {
                throw new Error(`Invalid thinkingLevel "${input.thinkingLevel}"`);
            }
            const saved = {
                id: input.id,
                name: input.name,
                description: input.description,
                extensions: Array.isArray(input.extensions) ? input.extensions : [],
                // 模拟真实 loader：非 'config' 一律归一化为 undefined（custom 缺省）
                extensionsMode: input.extensionsMode === "config" ? "config" : undefined,
                tools: input.tools ?? { type: "inherit" },
                skills: input.skills ?? { type: "none" },
                provider: input.provider,
                model: input.model,
                thinkingLevel,
                systemPrompt: input.systemPrompt,
                filePath: `/agents/${agentId}/subagents/${input.id}.md`,
            };
            const k = key(agentId, input.id);
            state.corrupted.delete(k);
            state.store.set(k, saved);
            return saved;
        }),
        deleteSubagent: (agentId: string, id: string) => {
            const k = key(agentId, id);
            return state.store.delete(k) || state.corrupted.delete(k);
        },
    };
});

import { createSubagentConfigRoutes } from "@/extensions/subagents/config-routes.js";

const VALID_AGENT = "coder";

function seed(id: string, overrides: Record<string, unknown> = {}) {
    state.store.set(`${VALID_AGENT}/${id}`, {
        id,
        name: "Reviewer",
        description: "Reviews code",
        tools: { type: "inherit" },
        skills: { type: "none" },
        systemPrompt: "Review code carefully.",
        thinkingLevel: "high",
        filePath: `/agents/${VALID_AGENT}/subagents/${id}.md`,
        ...overrides,
    });
}

describe("subagents PUT thinkingLevel semantics", () => {
    beforeEach(() => {
        state.agents.clear();
        state.store.clear();
        state.agents.set(VALID_AGENT, { id: VALID_AGENT });
    });

    it("PUT thinkingLevel=null clears the value", async () => {
        seed("reviewer");
        const app = createSubagentConfigRoutes();

        const response = await app.request(`http://localhost/agents/${VALID_AGENT}/reviewer`, {
            method: "PUT",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ thinkingLevel: null }),
        });

        expect(response.status).toBe(200);
        const json = (await response.json()) as { payload: { thinkingLevel: unknown } };
        expect(json.payload.thinkingLevel).toBeUndefined();
        expect(state.store.get(`${VALID_AGENT}/reviewer`)?.thinkingLevel).toBeUndefined();
    });

    it("PUT thinkingLevel=\"\" clears the value", async () => {
        seed("reviewer");
        const app = createSubagentConfigRoutes();

        const response = await app.request(`http://localhost/agents/${VALID_AGENT}/reviewer`, {
            method: "PUT",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ thinkingLevel: "" }),
        });

        expect(response.status).toBe(200);
        const json = (await response.json()) as { payload: { thinkingLevel: unknown } };
        expect(json.payload.thinkingLevel).toBeUndefined();
    });

    it("PUT omitting thinkingLevel preserves existing value", async () => {
        seed("reviewer", { thinkingLevel: "medium" });
        const app = createSubagentConfigRoutes();

        const response = await app.request(`http://localhost/agents/${VALID_AGENT}/reviewer`, {
            method: "PUT",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ description: "Updated description" }),
        });

        expect(response.status).toBe(200);
        const json = (await response.json()) as { payload: { thinkingLevel: unknown } };
        expect(json.payload.thinkingLevel).toBe("medium");
    });

    it("PUT invalid thinkingLevel returns 400", async () => {
        seed("reviewer");
        const app = createSubagentConfigRoutes();

        const response = await app.request(`http://localhost/agents/${VALID_AGENT}/reviewer`, {
            method: "PUT",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ thinkingLevel: "highest" }),
        });

        expect(response.status).toBe(400);
    });

    it("POST invalid thinkingLevel returns 400", async () => {
        const app = createSubagentConfigRoutes();

        const response = await app.request(`http://localhost/agents/${VALID_AGENT}`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
                id: "reviewer",
                name: "Reviewer",
                description: "Reviews code",
                systemPrompt: "Review code carefully.",
                thinkingLevel: "highest",
            }),
        });

        expect(response.status).toBe(400);
    });
});

describe("subagents extensions 白名单 DTO 与合并语义", () => {
    beforeEach(() => {
        state.agents.clear();
        state.store.clear();
        state.agents.set(VALID_AGENT, { id: VALID_AGENT });
    });

    it("GET DTO 暴露 extensions", async () => {
        seed("reviewer", { extensions: ["tasklist"] });
        const app = createSubagentConfigRoutes();

        const response = await app.request(`http://localhost/agents/${VALID_AGENT}/reviewer`);

        expect(response.status).toBe(200);
        const json = (await response.json()) as { payload: { extensions: string[] } };
        expect(json.payload.extensions).toEqual(["tasklist"]);
    });

    it("PUT 显式传 extensions 覆盖", async () => {
        seed("reviewer", { extensions: ["tasklist"] });
        const app = createSubagentConfigRoutes();

        const response = await app.request(`http://localhost/agents/${VALID_AGENT}/reviewer`, {
            method: "PUT",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ extensions: ["code-review"] }),
        });

        expect(response.status).toBe(200);
        const json = (await response.json()) as { payload: { extensions: string[] } };
        expect(json.payload.extensions).toEqual(["code-review"]);
    });

    it("PUT 未传 extensions 时保留现有值", async () => {
        seed("reviewer", { extensions: ["tasklist"] });
        const app = createSubagentConfigRoutes();

        const response = await app.request(`http://localhost/agents/${VALID_AGENT}/reviewer`, {
            method: "PUT",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ name: "Renamed" }),
        });

        expect(response.status).toBe(200);
        const json = (await response.json()) as { payload: { extensions: string[]; name: string } };
        expect(json.payload.extensions).toEqual(["tasklist"]);
        expect(json.payload.name).toBe("Renamed");
    });

    it("POST 创建时透传 extensions", async () => {
        const app = createSubagentConfigRoutes();

        const response = await app.request(`http://localhost/agents/${VALID_AGENT}`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
                id: "writer", name: "Writer", description: "d",
                systemPrompt: "sp", extensions: ["tasklist"],
            }),
        });

        expect(response.status).toBe(201);
        const json = (await response.json()) as { payload: { extensions: string[] } };
        expect(json.payload.extensions).toEqual(["tasklist"]);
    });
});

describe("subagents extensions 非数组入参 fail-loud（客户端编辑表单直传字段）", () => {
    beforeEach(() => {
        state.agents.clear();
        state.store.clear();
        state.agents.set(VALID_AGENT, { id: VALID_AGENT });
    });

    it("PUT extensions 非数组 → 400（不再静默清空已有挂载）", async () => {
        seed("reviewer", { extensions: ["tasklist"] });
        const app = createSubagentConfigRoutes();

        const response = await app.request(`http://localhost/agents/${VALID_AGENT}/reviewer`, {
            method: "PUT",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ extensions: "tasklist" }),
        });

        expect(response.status).toBe(400);
        // 静默清空会造成挂载面丢失：既有值必须原样保留
        expect(state.store.get(`${VALID_AGENT}/reviewer`).extensions).toEqual(["tasklist"]);
    });

    it("POST extensions 非数组 → 400", async () => {
        const app = createSubagentConfigRoutes();

        const response = await app.request(`http://localhost/agents/${VALID_AGENT}`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
                id: "w1", name: "W", description: "d", systemPrompt: "sp",
                extensions: { a: 1 },
            }),
        });

        expect(response.status).toBe(400);
    });
});

describe("subagents extensionsMode DTO、合并与校验", () => {
    beforeEach(() => {
        state.agents.clear();
        state.store.clear();
        state.agents.set(VALID_AGENT, { id: VALID_AGENT });
    });

    it("GET DTO 暴露 extensionsMode", async () => {
        seed("follower", { extensionsMode: "config" });
        const app = createSubagentConfigRoutes();

        const response = await app.request(`http://localhost/agents/${VALID_AGENT}/follower`);

        expect(response.status).toBe(200);
        const json = (await response.json()) as { payload: { extensionsMode?: string } };
        expect(json.payload.extensionsMode).toBe("config");
    });

    it("PUT 显式传 config 覆盖（custom 白名单忽略仅保留）", async () => {
        seed("reviewer", { extensions: ["tasklist"], extensionsMode: "custom" });
        const app = createSubagentConfigRoutes();

        const response = await app.request(`http://localhost/agents/${VALID_AGENT}/reviewer`, {
            method: "PUT",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ extensionsMode: "config" }),
        });

        expect(response.status).toBe(200);
        const json = (await response.json()) as { payload: { extensionsMode?: string; extensions: string[] } };
        expect(json.payload.extensionsMode).toBe("config");
        // 切到 config 模式时白名单数据保留，切回 custom 不丢勾选
        expect(json.payload.extensions).toEqual(["tasklist"]);
    });

    it("PUT 显式传 custom 切回白名单模式", async () => {
        seed("reviewer", { extensionsMode: "config" });
        const app = createSubagentConfigRoutes();

        const response = await app.request(`http://localhost/agents/${VALID_AGENT}/reviewer`, {
            method: "PUT",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ extensionsMode: "custom" }),
        });

        expect(response.status).toBe(200);
        const json = (await response.json()) as { payload: { extensionsMode?: string } };
        expect(json.payload.extensionsMode).toBeUndefined();
    });

    it("PUT 未传 extensionsMode 保留现有值", async () => {
        seed("reviewer", { extensionsMode: "config" });
        const app = createSubagentConfigRoutes();

        const response = await app.request(`http://localhost/agents/${VALID_AGENT}/reviewer`, {
            method: "PUT",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ name: "Renamed" }),
        });

        expect(response.status).toBe(200);
        const json = (await response.json()) as { payload: { extensionsMode?: string } };
        expect(json.payload.extensionsMode).toBe("config");
    });

    it("POST 创建时透传 extensionsMode", async () => {
        const app = createSubagentConfigRoutes();

        const response = await app.request(`http://localhost/agents/${VALID_AGENT}`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
                id: "follower", name: "F", description: "d", systemPrompt: "sp",
                extensionsMode: "config",
            }),
        });

        expect(response.status).toBe(201);
        const json = (await response.json()) as { payload: { extensionsMode?: string } };
        expect(json.payload.extensionsMode).toBe("config");
    });

    it("PUT 非法 extensionsMode → 400（客户端编辑表单直传字段，fail-loud）", async () => {
        seed("reviewer", { extensionsMode: "config" });
        const app = createSubagentConfigRoutes();

        const response = await app.request(`http://localhost/agents/${VALID_AGENT}/reviewer`, {
            method: "PUT",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ extensionsMode: "inherit" }),
        });

        expect(response.status).toBe(400);
        // 校验失败不打脏数据：既有模式原样保留
        expect(state.store.get(`${VALID_AGENT}/reviewer`).extensionsMode).toBe("config");
    });

    it("POST 非法 extensionsMode → 400", async () => {
        const app = createSubagentConfigRoutes();

        const response = await app.request(`http://localhost/agents/${VALID_AGENT}`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
                id: "w2", name: "W", description: "d", systemPrompt: "sp",
                extensionsMode: "bogus",
            }),
        });

        expect(response.status).toBe(400);
    });
});

describe("subagents id 安全程与改名碰撞（saveSubagent 路由面）", () => {
    beforeEach(() => {
        state.agents.clear();
        state.store.clear();
        state.agents.set(VALID_AGENT, { id: VALID_AGENT });
    });

    it("PUT 改名撞既有 id → 409（不静默覆盖既有定义）", async () => {
        seed("alpha");
        seed("beta");
        const app = createSubagentConfigRoutes();

        const response = await app.request(`http://localhost/agents/${VALID_AGENT}/alpha`, {
            method: "PUT",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ id: "beta", description: "d", systemPrompt: "sp" }),
        });

        expect(response.status).toBe(409);
        // 既有 beta 定义不被覆盖
        expect(state.store.get(`${VALID_AGENT}/beta`).description).toBe("Reviews code");
    });

    it("PUT 改名到不存在的 id → 200 + 旧条目删除（正常改名路径）", async () => {
        seed("alpha");
        const app = createSubagentConfigRoutes();

        const response = await app.request(`http://localhost/agents/${VALID_AGENT}/alpha`, {
            method: "PUT",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ id: "renamed", description: "d", systemPrompt: "sp" }),
        });

        expect(response.status).toBe(200);
        expect(state.store.has(`${VALID_AGENT}/alpha`)).toBe(false);
        expect(state.store.has(`${VALID_AGENT}/renamed`)).toBe(true);
    });

    it("PUT 同 id 重写不算碰撞 → 200", async () => {
        seed("alpha");
        const app = createSubagentConfigRoutes();

        const response = await app.request(`http://localhost/agents/${VALID_AGENT}/alpha`, {
            method: "PUT",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ description: "d2", systemPrompt: "sp" }),
        });

        expect(response.status).toBe(200);
    });

    it("id 含非法字符（sanitize 归一撞名自毁防护）→ 400", async () => {
        seed("a_b");
        const app = createSubagentConfigRoutes();

        const response = await app.request(`http://localhost/agents/${VALID_AGENT}/a_b`, {
            method: "PUT",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ id: "a b", description: "d", systemPrompt: "sp" }),
        });

        expect(response.status).toBe(400);
        expect(state.store.has(`${VALID_AGENT}/a b`)).toBe(false);
    });

    it("POST id 含非法字符 → 400", async () => {
        const app = createSubagentConfigRoutes();

        const response = await app.request(`http://localhost/agents/${VALID_AGENT}`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ id: "x/y", name: "X", description: "d", systemPrompt: "sp" }),
        });

        expect(response.status).toBe(400);
    });

    it("POST id 非法且归一化槽位已占 → 400 先于 409（与 PUT 前置校验同构）", async () => {
        // 田场景：body.id="a b"，而归一化形态 a_b 已存在——前置校验须先拦 400，
        // 不能落成引用未归一化 id 的 409 already exists
        seed("a_b");
        const app = createSubagentConfigRoutes();

        const response = await app.request(`http://localhost/agents/${VALID_AGENT}`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ id: "a b", name: "X", description: "d", systemPrompt: "sp" }),
        });

        expect(response.status).toBe(400);
    });
});

describe("subagents DELETE 与资源失效", () => {
    beforeEach(() => {
        state.agents.clear();
        state.store.clear();
        state.agents.set(VALID_AGENT, { id: VALID_AGENT });
    });

    it("DELETE 删除条目 + invalidateResources 调用", async () => {
        seed("reviewer");
        const app = createSubagentConfigRoutes();

        const response = await app.request(`http://localhost/agents/${VALID_AGENT}/reviewer`, { method: "DELETE" });

        expect(response.status).toBe(200);
        expect(state.store.has(`${VALID_AGENT}/reviewer`)).toBe(false);
        expect(mockInvalidateResources).toHaveBeenCalledWith(VALID_AGENT);
    });

    it("DELETE 不存在的条目 → 404", async () => {
        const app = createSubagentConfigRoutes();

        const response = await app.request(`http://localhost/agents/${VALID_AGENT}/ghost`, { method: "DELETE" });

        expect(response.status).toBe(404);
    });
});

describe("回归：损坏文件查重返 409 不泄路径 + PUT 允许携带完整必填字段覆盖修复损坏文件", () => {
    beforeEach(() => {
        state.agents.clear();
        state.store.clear();
        state.corrupted.clear();
        state.agents.set(VALID_AGENT, { id: VALID_AGENT });
    });

    it("POST 撞同名损坏文件 → 统一返 409 且不暴露内部文件路径", async () => {
        state.corrupted.add(`${VALID_AGENT}/broken`);
        const app = createSubagentConfigRoutes();

        const response = await app.request(`http://localhost/agents/${VALID_AGENT}`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ id: "broken", name: "B", description: "desc", systemPrompt: "sp" }),
        });

        expect(response.status).toBe(409);
        const body = (await response.json()) as { error?: string };
        expect(body.error).toContain("already exists");
        expect(body.error).not.toContain("/secret/data");
    });

    it("PUT 改名撞目标损坏文件 → 统一返 409 且不暴露内部文件路径", async () => {
        seed("alpha");
        state.corrupted.add(`${VALID_AGENT}/broken-target`);
        const app = createSubagentConfigRoutes();

        const response = await app.request(`http://localhost/agents/${VALID_AGENT}/alpha`, {
            method: "PUT",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ id: "broken-target", name: "Alpha", description: "desc", systemPrompt: "sp" }),
        });

        expect(response.status).toBe(409);
        const body = (await response.json()) as { error?: string };
        expect(body.error).toContain("already exists");
        expect(body.error).not.toContain("/secret/data");
    });

    it("PUT 目标文件损坏：缺必填字段返 400；携带完整合法必填字段允许覆盖修复返 200", async () => {
        state.corrupted.add(`${VALID_AGENT}/broken-self`);
        const app = createSubagentConfigRoutes();

        // 缺 name（仅传 description/systemPrompt）→ 拒绝
        const incomplete = await app.request(`http://localhost/agents/${VALID_AGENT}/broken-self`, {
            method: "PUT",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ description: "fixed desc", systemPrompt: "fixed sp" }),
        });
        expect(incomplete.status).toBe(400);
        expect(state.corrupted.has(`${VALID_AGENT}/broken-self`)).toBe(true);

        // 携带完整合法必填字段 → 直接覆盖修复成功
        const repaired = await app.request(`http://localhost/agents/${VALID_AGENT}/broken-self`, {
            method: "PUT",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ name: "Repaired", description: "fixed desc", systemPrompt: "fixed sp" }),
        });
        expect(repaired.status).toBe(200);
        expect(state.corrupted.has(`${VALID_AGENT}/broken-self`)).toBe(false);
        expect(state.store.get(`${VALID_AGENT}/broken-self`)).toMatchObject({
            id: "broken-self",
            name: "Repaired",
            description: "fixed desc",
            systemPrompt: "fixed sp",
        });
    });
});
