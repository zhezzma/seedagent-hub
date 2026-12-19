/**
 * team-chat HTTP 端点单测（hub 形态：群寻址键=壳会话 sessionId；真 Hono app.request）。
 *
 * 断言面：建群校验（空名/空成员/agent 不存在/hub 自引用/公告超长）、发消息全链
 * （requestId 幂等记账 → 人消息回投 → router 决选 → waiting 链建任务）、skip 语义、
 * stop abortTask 队首、DELETE 解散、列表端点已删（GET /groups 404）、详情
 * name=壳会话 SeedMeta.title、PATCH 改名只写 title 不落 doc.name、PATCH icon
 *（dataURL 写入/null 清除/前缀与超长 400）+ 详情 icon 透传。
 * 建群 hubDefaults：首建 hub 时写 AgentConfig 默认三件（inline 成员「跟随群
 * 默认」的真实来源）；不带值不落；hub 已存在静默忽略；脏值 400。
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defineDoc } from "@earendil-works/pi-durable";
import type { ExtensionContext } from "@seedagent/sdk";
import { setTeamChatContext } from "@/extensions/team-chat/ctx.js";

const { createGroupSpace, readGroupDoc, destroyGroupSpace } = vi.hoisted(() => ({
    createGroupSpace: vi.fn(),
    readGroupDoc: vi.fn(),
    destroyGroupSpace: vi.fn(),
}));

const { postCustomEntry, withSessionDocs, getSessionInfo, readBranchEntries, abortSession, refreshAgentTooling } = vi.hoisted(() => ({
    postCustomEntry: vi.fn(),
    withSessionDocs: vi.fn(),
    getSessionInfo: vi.fn(),
    readBranchEntries: vi.fn(),
    abortSession: vi.fn(),
    refreshAgentTooling: vi.fn(),
}));

const { resolveResourceInvocation, expandResourceText } = vi.hoisted(() => ({
    resolveResourceInvocation: vi.fn(),
    expandResourceText: vi.fn(),
}));

// S-I1 时序钉：包一层计数透传（其余用例不受影响——mentions 等模式直通纯路由）。
// dedup 命中必须在路由决选（decider 所在入口）与资源展开之前——网络重试不重复
// 付 classifier 调用/扫盘成本（v7.4.3 评审 S-I1）
const { resolvePostRespondersSpy, resolvePostRespondersOverride } = vi.hoisted(() => ({
    resolvePostRespondersSpy: vi.fn(),
    resolvePostRespondersOverride: { impl: null as ((...args: any[]) => Promise<any>) | null },
}));
vi.mock("@/extensions/team-chat/auto-decider.js", async (importOriginal) => {
    const actual = await importOriginal<typeof import("@/extensions/team-chat/auto-decider.js")>();
    return {
        ...actual,
        resolvePostResponders: (...args: Parameters<typeof actual.resolvePostResponders>) => {
            resolvePostRespondersSpy(...args);
            if (resolvePostRespondersOverride.impl) return resolvePostRespondersOverride.impl(...args);
            return actual.resolvePostResponders(...args);
        },
    };
});

// hubDefaults 用例穿透到真实 createGroupSpace/ensureHubAgent（见下方 describe
// beforeEach 的 delegation）：agentHost/fs/agentConfigLoader 按 group-space.test.ts
// 同款 mock 形态补位（config 存内存 Map，断言 save 面）
const { createAgent, reloadAgent, newSession, withAgentDocs } = vi.hoisted(() => ({
    createAgent: vi.fn(),
    reloadAgent: vi.fn(),
    newSession: vi.fn(),
    withAgentDocs: vi.fn(),
}));

const { agentConfigStore, hasAgent, loadAgentConfig, saveAgentConfig } = vi.hoisted(() => {
    const agentConfigStore = new Map<string, Record<string, unknown>>();
    return {
        agentConfigStore,
        hasAgent: vi.fn((agentId: string) => agentId === "main"),
        loadAgentConfig: vi.fn((agentId: string) => agentConfigStore.get(agentId) ?? { name: agentId, updatedAt: "" }),
        saveAgentConfig: vi.fn((agentId: string, config: Record<string, unknown>) => {
            agentConfigStore.set(agentId, config);
        }),
    };
});

vi.mock("@/extensions/team-chat/group-space.js", async (importOriginal) => {
    const actual = await importOriginal<typeof import("@/extensions/team-chat/group-space.js")>();
    return {
        ...actual,
        createGroupSpace,
        readGroupDoc,
        destroyGroupSpace,
    };
});

const { loadSourcedSkillsSpy, fsWriteFileSync, fsMkdirSync } = vi.hoisted(() => ({
    loadSourcedSkillsSpy: vi.fn(),
    fsWriteFileSync: vi.fn(),
    fsMkdirSync: vi.fn(),
}));

// ensureHubAgent 真实执行时拦住标记/中性模板落盘（group-space.test.ts 同款形态；
// 只覆写这几个，readFileSync 等保持 actual 免影响导入期行为）
vi.mock("node:fs", async (importOriginal) => {
    const actual = await importOriginal<typeof import("node:fs")>();
    return {
        ...actual,
        writeFileSync: fsWriteFileSync,
        mkdirSync: (...args: Parameters<typeof actual.mkdirSync>) => {
            fsMkdirSync(...args);
            return actual.mkdirSync(...args);
        },
        existsSync: vi.fn(() => false),
    };
});

const SeedMeta = defineDoc<{ title?: string; titleSet?: boolean; icon?: string | null; deleted?: boolean; archivedAt?: number | null; ownerSessionId?: string; createdAt?: number; updatedAt?: number }>({
    kind: "seed.meta",
    version: 1,
    scope: "conversation",
    history: "latest",
    fork: "current",
    initial: () => ({}),
    checkpointWhen: () => false,
});

function installTeamChatCtx() {
    setTeamChatContext({
        id: "team-chat",
        log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
        paths: {
            rootDir: join(tmpdir(), "seedagent-tc-routes"),
            dataDir: join(tmpdir(), "seedagent-tc-routes", "extension-data", "team-chat"),
            agentDir: (agentId: string) => join(tmpdir(), "seedagent-tc-routes", "agents", agentId),
            agentWorkspaceDir: (agentId: string) => join(tmpdir(), "seedagent-tc-routes", "agents", agentId, "ws"),
            resolveWorkspaceDir: (agentId: string, cfg?: { workspaceDir?: string }) =>
                cfg?.workspaceDir || join(tmpdir(), "seedagent-tc-routes", "agents", agentId, "ws"),
        },
        agents: {
            has: hasAgent,
            list: vi.fn(() => ["main"]),
            load: loadAgentConfig,
            save: saveAgentConfig,
            create: createAgent,
            reload: reloadAgent,
            destroy: vi.fn(),
            getSkills: vi.fn(async () => []),
            getTools: vi.fn(async () => [
                { name: "read", description: "read" },
                { name: "write", description: "write" },
                { name: "edit", description: "edit" },
                { name: "bash", description: "bash" },
            ]),
            getExtensionCatalogGlobal: vi.fn(() => []),
            getGlobalCatalogSnapshot: vi.fn(async () => {
                const skillsRes = loadSourcedSkillsSpy.getMockImplementation()
                    ? loadSourcedSkillsSpy([{ path: "/project/skills", source: "project" }, { path: "/global/skills", source: "global" }])
                    : { skills: [] };
                return {
                    tools: [
                        { name: "read", description: "read" },
                        { name: "write", description: "write" },
                        { name: "edit", description: "edit" },
                        { name: "bash", description: "bash" },
                    ],
                    skills: skillsRes?.skills ?? [],
                };
            }),
        },
        sessions: {
            postCustomEntry,
            info: getSessionInfo,
            branchEntries: readBranchEntries,
            abort: abortSession,
            refreshAgentTooling,
            withSessionDocs: (sessionId: string, job: (h: unknown, convId: number) => Promise<unknown>) =>
                withSessionDocs(sessionId, job),
            withAgentDocs: (agentId: string, job: (h: unknown) => Promise<unknown>) =>
                withAgentDocs(agentId, job),
            new: newSession,
            deleteMany: vi.fn(async () => undefined),
            resolveResourceInvocation,
            expandResource: expandResourceText,
            readMeta: async (harness: { snapshot: (t: unknown, id: unknown, c?: unknown) => Promise<unknown> }, convId: unknown, c?: unknown) =>
                harness.snapshot(SeedMeta, convId, c),
            patchMeta: async (tx: { doc: (t: unknown, id: unknown) => Promise<Record<string, unknown> | undefined> }, convId: unknown, patch: Record<string, unknown>) => {
                const meta = await tx.doc(SeedMeta, convId);
                if (meta) Object.assign(meta, patch);
            },
            getOwnerSessionId: (meta: { ownerSessionId?: string | number } | undefined, convId: unknown) => {
                const raw = meta?.ownerSessionId;
                const s = raw !== undefined && raw !== null ? String(raw).trim() : "";
                return s || String(convId);
            },
        },
        events: {
            broadcast: vi.fn(),
            emit: vi.fn(),
            shouldAutoNotify: vi.fn(() => false),
            dispatchNotification: vi.fn(),
            collect: vi.fn(),
        },
        host: {
            contracts: {
                getNoSubsessionExtensionIds: () => ["subagents", "team-chat"],
                getInteractiveTools: () => [],
            },
        },
        models: {
            resolveModel: vi.fn(() => undefined),
            directCall: vi.fn(),
        },
        config: {
            get: () => ({}),
            update: vi.fn(),
            host: () => ({ disabledExtensions: [] }),
        },
    } as unknown as ExtensionContext);
}
installTeamChatCtx();

// 群 doc 状态（commit 直改这个对象）
let docState: Record<string, unknown>;
// 壳会话 SeedMeta 状态（详情 name 真相源；PATCH 改名 commit 直改这个对象）
let metaState: Record<string, unknown>;
let createdTasks: { input: Record<string, unknown>; options: Record<string, unknown> }[];
const abortTask = vi.fn();
/** 任务面 fixture：/tasks 三端点消费（shape 对齐 TaskRecord 投影面） */
let taskRecords: Record<string, any>[];

import { createTeamChatRoutes } from "@/extensions/team-chat/server-routes.js";
import { abortAllHubGroupTurns } from "@/extensions/team-chat/dispatch.js";

const SHELL = "team-chat-hub-42";

function baseDoc(): Record<string, unknown> {
    return {
        members: [
            { key: "in-bob", name: "Bob", source: { type: "inline", systemPrompt: "x" }, persistent: false },
            { key: "ag-main", name: "Main", source: { type: "agent", agentId: "main" }, persistent: false },
        ],
        bulletin: "",
        defaultResponder: { kind: "mentions" },
        persistentSessions: {},
       
        queue: [],
        seenRequestIds: [],
       
    };
}

beforeEach(() => {
    vi.clearAllMocks();
    installTeamChatCtx();
    docState = baseDoc();
    metaState = { title: "壳会话标题", createdAt: 0, updatedAt: 0, titleSet: true };
    taskRecords = [];
    createdTasks = [];
    postCustomEntry.mockResolvedValue(undefined);
    // 壳存活检查（默认活；软删用例 mockReturnValueOnce 覆盖）
    getSessionInfo.mockResolvedValue({ deleted: false });
    readGroupDoc.mockResolvedValue(docState);
    createGroupSpace.mockResolvedValue({ shellSessionId: "team-chat-hub-43" });
    destroyGroupSpace.mockResolvedValue(undefined);
    // hubDefaults 穿透用例的依赖面缺省（真实 ensureHubAgent/createGroupSpace 消费）
    createAgent.mockResolvedValue(undefined);
    reloadAgent.mockResolvedValue(undefined);
    refreshAgentTooling.mockResolvedValue(undefined);
    newSession.mockResolvedValue("team-chat-hub-42");
    agentConfigStore.clear();
    // withAgentDocs：真实 createGroupSpace 建群事务（壳 conv=42，复用 withSessionDocs
    // mock 的 doc token 分流 harness）
    withAgentDocs.mockImplementation(async (_agentId: string, job: (h: unknown) => Promise<unknown>) =>
        withSessionDocs("team-chat-hub-42", job));
    withSessionDocs.mockImplementation(
        async (sessionId: string, job: (h: unknown, convId: number) => Promise<unknown>) =>
            job(
                {
                    commit: async (fn: (tx: unknown) => Promise<unknown>) => {
                        return await fn({
                            // 按 doc token 分流：SeedMeta 返 meta fixture、群 doc 返群 doc
                            //（旧形态对任意 token 恒返群 doc——详情读 SeedMeta 会错拿群 doc）
                            doc: async (token: unknown, id: unknown) =>
                                (Number(id) === 42 ? (token === SeedMeta ? metaState : docState) : undefined),
                            scanTasks: async (query: Record<string, unknown>, limit: number) => ({
                                items: taskRecords
                                    .filter((t) =>
                                        query.conversationId === undefined
                                            ? (!query.kind || t.kind === query.kind)
                                            : String(t.conversationId) === String(query.conversationId),
                                    )
                                    .slice(0, limit),
                                next: undefined,
                            }),
                            task: async (id: number) => taskRecords.find((t) => Number(t.id) === Number(id)),
                            createTask: async (_task: unknown, input: Record<string, unknown>, options: Record<string, unknown>) => {
                                createdTasks.push({ input, options });
                                return 9001;
                            },
                            appendEntry: async (conversationId: number, draft: { kind: string; data?: unknown }) => {
                                await postCustomEntry("team-chat-hub", conversationId, draft.kind, draft.data);
                                return { id: 1, conversationId, kind: draft.kind, data: draft.data };
                            },
                        });
                    },
                    abortTask,
                    snapshot: async (token: unknown, id: unknown) =>
                        (Number(id) === 42 ? (token === SeedMeta ? metaState : docState) : undefined),
                    getTask: async (id: number) => taskRecords.find((t) => Number(t.id) === Number(id)),
                },
                Number(/-(\d+)$/.exec(sessionId)?.[1] ?? 0),
            ),
    );
});

const app = createTeamChatRoutes();

describe("POST /groups（建群）", () => {
    it("空名/空成员/公告超长/hub 自引用 → 400", async () => {
        const r1 = await app.request("/groups", { method: "POST", body: JSON.stringify({ name: "", members: [{}] }) });
        expect(r1.status).toBe(400);
        const r2 = await app.request("/groups", { method: "POST", body: JSON.stringify({ name: "g", members: [] }) });
        expect(r2.status).toBe(400);
        const r3 = await app.request("/groups", {
            method: "POST",
            body: JSON.stringify({ name: "g", members: [{ name: "B", source: { type: "inline", systemPrompt: "x" } }], bulletin: "长".repeat(12001) }),
        });
        expect(r3.status).toBe(400);
        const r4 = await app.request("/groups", {
            method: "POST",
            body: JSON.stringify({ name: "g", members: [{ name: "H", source: { type: "agent", agentId: "team-chat-hub" } }] }),
        });
        expect(r4.status).toBe(400);
    });

    it("agent 引用不存在 → 400；成功 → createGroupSpace + 200", async () => {
        const r = await app.request("/groups", {
            method: "POST",
            body: JSON.stringify({ name: "g", members: [{ name: "B", source: { type: "agent", agentId: "ghost" } }] }),
        });
        expect(r.status).toBe(400);

        const ok = await app.request("/groups", {
            method: "POST",
            body: JSON.stringify({
                name: "新群",
                members: [
                    { name: "B", source: { type: "inline", systemPrompt: "x" } },
                    { name: "M", source: { type: "agent", agentId: "main" } },
                ],
            }),
        });
        expect(ok.status).toBe(200);
        expect(createGroupSpace).toHaveBeenCalled();
    });

    it("inline 成员 systemPrompt 空串 → 200（人格可空，仅名字必填）", async () => {
        const r = await app.request("/groups", {
            method: "POST",
            body: JSON.stringify({ name: "g", members: [{ name: "B", persistent: true, source: { type: "inline", systemPrompt: "" } }] }),
        });
        expect(r.status).toBe(200);
        const doc = createGroupSpace.mock.calls.at(-1)![0] as { members: Array<{ name: string; persistent: boolean; source: { systemPrompt: string } }> };
        expect(doc.members[0]).toMatchObject({ name: "B", persistent: true, source: { type: "inline", systemPrompt: "" } });
    });

    it("inline 成员缺 systemPrompt 字段 → 400（字段形状必填，值可空）", async () => {
        const r = await app.request("/groups", {
            method: "POST",
            body: JSON.stringify({ name: "g", members: [{ name: "B", source: { type: "inline" } }] }),
        });
        expect(r.status).toBe(400);
        expect(createGroupSpace).not.toHaveBeenCalled();
    });

    it("inline 成员 systemPrompt 非字符串 → 400（不走 .trim() TypeError 落 500）", async () => {
        const r = await app.request("/groups", {
            method: "POST",
            body: JSON.stringify({ name: "g", members: [{ name: "B", source: { type: "inline", systemPrompt: 123 } }] }),
        });
        expect(r.status).toBe(400);
        expect(createGroupSpace).not.toHaveBeenCalled();
    });

    it("成员子代理级配置非法（模型半填/思考档位白名单外/工具数组脏值）→ 400", async () => {
        const base = { name: "B", persistent: false };
        const r1 = await app.request("/groups", {
            method: "POST",
            body: JSON.stringify({ name: "g", members: [{ ...base, source: { type: "inline", systemPrompt: "x", provider: "p" } }] }),
        });
        expect(r1.status).toBe(400);
        const r2 = await app.request("/groups", {
            method: "POST",
            body: JSON.stringify({ name: "g", members: [{ ...base, source: { type: "inline", systemPrompt: "x", thinkingLevel: "ultra" } }] }),
        });
        expect(r2.status).toBe(400);
        const r3 = await app.request("/groups", {
            method: "POST",
            body: JSON.stringify({ name: "g", members: [{ ...base, source: { type: "inline", systemPrompt: "x", disabledTools: [1] } }] }),
        });
        expect(r3.status).toBe(400);
    });

    it("成员子代理级配置合法（模型成对+思考+工具/技能/扩展）→ 200 透传", async () => {
        const ok = await app.request("/groups", {
            method: "POST",
            body: JSON.stringify({
                name: "配置群",
                members: [{
                    name: "B", persistent: true,
                    source: {
                        type: "inline", systemPrompt: "x",
                        provider: "p", model: "m", thinkingLevel: "high",
                        disabledTools: ["bash"],
                        skills: { type: "custom", disabledSkills: ["s1"] },
                        extensions: ["music"],
                    },
                }],
            }),
        });
        expect(ok.status).toBe(200);
        const passed = createGroupSpace.mock.calls[0]![0] as { members: Array<{ source: Record<string, unknown> }> };
        expect(passed.members[0]!.source).toMatchObject({
            provider: "p", model: "m", thinkingLevel: "high",
            disabledTools: ["bash"], extensions: ["music"],
        });
    });
});

// ── 建群 hubDefaults：惰性首建 hub 时写默认模型/思考（inline 成员「跟随群默认」
//    的回退来源：turn-task hubDefaults 读的正是 hub AgentConfig 这三件）──

describe("POST /groups（群默认模型/思考：TeamGroupDoc 单一真相源）", () => {
    beforeEach(async () => {
        const actual = await vi.importActual<typeof import("@/extensions/team-chat/group-space.js")>(
            "@/extensions/team-chat/group-space.js",
        );
        createGroupSpace.mockImplementation(actual.createGroupSpace);
    });

    it("建群带 defaultProvider/defaultModel/defaultThinkingLevel → 仅落 TeamGroupDoc，不写 hub AgentConfig", async () => {
        const r = await app.request("/groups", {
            method: "POST",
            body: JSON.stringify({
                name: "首建群",
                members: [{ name: "B", source: { type: "inline", systemPrompt: "x" } }],
                defaultProvider: "anthropic",
                defaultModel: "claude-sonnet-4",
                defaultThinkingLevel: "high",
            }),
        });
        expect(r.status).toBe(200);
        expect(createAgent).toHaveBeenCalledWith("team-chat-hub", { name: "群聊服务" });
        expect(docState.defaultProvider).toBe("anthropic");
        expect(docState.defaultModel).toBe("claude-sonnet-4");
        expect(docState.defaultThinkingLevel).toBe("high");
        const saved = agentConfigStore.get("team-chat-hub");
        expect(saved?.internal).toBe(true);
        expect(saved?.defaultProvider).toBeUndefined();
        expect(saved?.defaultModel).toBeUndefined();
        expect(saved?.defaultThinkingLevel).toBeUndefined();
    });

    it("defaultProvider/defaultModel 半填或 defaultThinkingLevel 非法 → 400 不建群", async () => {
        const base = { name: "g", members: [{ name: "B", source: { type: "inline", systemPrompt: "x" } }] };
        const r1 = await app.request("/groups", { method: "POST", body: JSON.stringify({ ...base, defaultModel: "m" }) });
        expect(r1.status).toBe(400);
        const r2 = await app.request("/groups", {
            method: "POST",
            body: JSON.stringify({ ...base, defaultProvider: "p", defaultModel: "m", defaultThinkingLevel: "ultra" }),
        });
        expect(r2.status).toBe(400);
        expect(createAgent).not.toHaveBeenCalled();
    });
});

describe("GET /catalog（纯只读）与 POST /hub/init（显式初始化）", () => {
    it("hub 未初始化时 GET /catalog 纯只读返回默认核心工具与全局技能，且不创建 team-chat-hub 目录", async () => {
        loadSourcedSkillsSpy.mockImplementationOnce((inputs: Array<{ path: string; source: string }>) => {
            expect(inputs.map((i) => i.source)).toEqual(["project", "global"]);
            return {
                skills: [
                    {
                        name: "global-demo-skill",
                        description: "全局技能",
                        content: "body",
                        filePath: "/global/skills/global-demo-skill/SKILL.md",
                        sourceInfo: { source: "global" },
                        disableModelInvocation: false,
                    },
                ],
                diagnostics: [],
            };
        });
        const r = await app.request("/catalog");
        expect(r.status).toBe(200);
        const body = await r.json() as {
            payload: {
                tools: Array<{ name: string; description: string }>;
                skills: Array<{ id: string; name: string }>;
                extensions: unknown[];
                noSubsessionExtensionIds: unknown[];
            };
        };
        const toolNames = body.payload.tools.map((t) => t.name);
        expect(toolNames).toEqual(expect.arrayContaining(["read", "write", "edit", "bash"]));
        expect(body.payload.skills).toEqual([{ id: "global-demo-skill", name: "global-demo-skill" }]);
        expect(Array.isArray(body.payload.extensions)).toBe(true);
        expect(Array.isArray(body.payload.noSubsessionExtensionIds)).toBe(true);
        expect(createAgent).not.toHaveBeenCalled();
        expect(fsWriteFileSync).not.toHaveBeenCalled();
        expect(fsMkdirSync.mock.calls.some(([p]) => String(p).includes("team-chat-hub"))).toBe(false);
    });

    it("POST /hub/init 显式初始化 hub agent 并返回 agentId", async () => {
        const r = await app.request("/hub/init", { method: "POST" });
        expect(r.status).toBe(200);
        const body = await r.json() as { payload: { ok: boolean; agentId: string } };
        expect(body.payload).toEqual({ ok: true, agentId: "team-chat-hub" });
        expect(createAgent).toHaveBeenCalledWith("team-chat-hub", { name: "群聊服务" });
    });
});

describe("POST /groups/:sessionId/messages", () => {
    it("@ 命中：requestId 记账 → 人消息回投 → waiting 链建任务（picks 落 input）", async () => {
        const r = await app.request(`/groups/${SHELL}/messages`, {
            method: "POST",
            body: JSON.stringify({ text: "@Bob 干活" }),
        });
        expect(r.status).toBe(200);
        const body = await r.json() as { ok: boolean; payload: { dispatched: boolean; taskId: string; picks: string[] } };
        expect(body.payload.dispatched).toBe(true);
        expect(body.payload.picks).toEqual(["in-bob"]);

        // 人消息 entry（标准 seed.message 协议）
        expect(postCustomEntry).toHaveBeenCalledWith(
            "team-chat-hub", 42, "seed.message",
            expect.objectContaining({ role: "user", content: "@Bob 干活", sender: expect.objectContaining({ name: "主人" }) }),
        );
        // 任务：conversation-owned background、picks/answered 形态、无 groupId 字段
        expect(createdTasks).toHaveLength(1);
        expect(createdTasks[0]!.input).toMatchObject({ shellConversationId: 42, picks: ["in-bob"], relayDepth: 0, speakerName: "主人" });
        expect(createdTasks[0]!.input.groupId).toBeUndefined();
        expect(createdTasks[0]!.options).toMatchObject({ background: true });
        // queue 登记
        expect((docState.queue as unknown[]).length).toBe(1);
    });

    it("无 @（mentions 模式）→ dispatched:false（消息已回投群历史）", async () => {
        const r = await app.request(`/groups/${SHELL}/messages`, {
            method: "POST",
            body: JSON.stringify({ text: "大家好" }),
        });
        const body = await r.json() as { payload: { dispatched: boolean } };
        expect(body.payload.dispatched).toBe(false);
        // skip 也回投（群历史不断档）
        expect(postCustomEntry).toHaveBeenCalledTimes(1);
        expect(createdTasks).toHaveLength(0);
    });

    it("资源命令（/skill:名 指令）命中：展开文本投成员，transcript/queue 记原文", async () => {
        resolveResourceInvocation.mockResolvedValueOnce({ kind: "skill", name: "demo", additionalInstructions: "干活" });
        expandResourceText.mockResolvedValueOnce('<skill name="demo">\n正文\n</skill>\n\n干活');
        const r = await app.request(`/groups/${SHELL}/messages`, {
            method: "POST",
            body: JSON.stringify({ text: "/skill:demo @Bob 干活" }),
        });
        expect(r.status).toBe(200);
        // 资源面用 hub agentId，路由按原文（@Bob 仍命中）
        expect(resolveResourceInvocation).toHaveBeenCalledWith("team-chat-hub", "/skill:demo @Bob 干活");
        expect(createdTasks).toHaveLength(1);
        // TurnInput.message = 展开文本（成员看到 <skill> 块照办）
        expect(createdTasks[0]!.input.message).toBe('<skill name="demo">\n正文\n</skill>\n\n干活');
        // transcript/queue 记原文（群历史紧凑可读）
        expect(postCustomEntry).toHaveBeenCalledWith(
            "team-chat-hub", 42, "seed.message",
            expect.objectContaining({ role: "user", content: "/skill:demo @Bob 干活" }),
        );
        expect(docState.queue[0]).toMatchObject({ message: "/skill:demo @Bob 干活", picks: ["in-bob"] });
    });

    it("资源命令未命中（非 / 开头或名字不存在）→ 原文透传不展开", async () => {
        resolveResourceInvocation.mockResolvedValueOnce(null);
        const r = await app.request(`/groups/${SHELL}/messages`, {
            method: "POST",
            body: JSON.stringify({ text: "/compact @Bob" }),
        });
        expect(r.status).toBe(200);
        expect(createdTasks[0]!.input.message).toBe("/compact @Bob");
    });

    it("requestId 幂等：同键消息记账后 → deduped 不双投不双发", async () => {
        await app.request(`/groups/${SHELL}/messages`, {
            method: "POST",
            body: JSON.stringify({ text: "@Bob 干活", requestId: "req-1" }),
        });
        const r2 = await app.request(`/groups/${SHELL}/messages`, {
            method: "POST",
            body: JSON.stringify({ text: "@Bob 干活", requestId: "req-1" }),
        });
        const body = await r2.json() as { payload: { dispatched: boolean; deduped?: boolean } };
        expect(body.payload.deduped).toBe(true);
        // 第二次不再回投 user_message、不再建任务
        expect(postCustomEntry).toHaveBeenCalledTimes(1);
        expect(createdTasks).toHaveLength(1);
        // 记账进 seenRequestIds 账本
        expect(docState.seenRequestIds).toContain("req-1");
    });

    it("requestId 账本滚动：超上限挤最旧（SEEN_REQUEST_IDS_MAX=200，旧键被挤出后可重投）", async () => {
        docState.seenRequestIds = Array.from({ length: 200 }, (_, i) => `old-${i}`);
        await app.request(`/groups/${SHELL}/messages`, {
            method: "POST",
            body: JSON.stringify({ text: "@Bob 干活", requestId: "req-new" }),
        });
        expect(docState.seenRequestIds).toHaveLength(200);
        expect(docState.seenRequestIds).toContain("req-new");
        // 最旧的 old-0 已被挤出（挤出后同键重投不再命中判重）
        expect(docState.seenRequestIds).not.toContain("old-0");
        expect(docState.seenRequestIds[0]).toBe("old-1");
    });

    it("S-I1 时序：dedup 命中在路由决选/资源展开之前（重试不重复付 decider/扫盘成本）", async () => {
        // 触发面挑最贵的组合：auto 模式（路由入口会走 decider 装饰）+ / 开头
        //（会进 resolveResourceInvocation 扫盘）+ requestId 重试。首投各付 1 次，
        // 重试命中账本 → 三笔成本均不重复发生（若把记账挪回决选之后，本用例红）
        docState.defaultResponder = { kind: "auto" };
        const body = JSON.stringify({ text: "/skill:demo 大家好", requestId: "req-si1" });
        const r1 = await app.request(`/groups/${SHELL}/messages`, { method: "POST", body });
        expect(r1.status).toBe(200);
        const r2 = await app.request(`/groups/${SHELL}/messages`, { method: "POST", body });
        const payload = (await r2.json() as { payload: { deduped?: boolean } }).payload;
        expect(payload.deduped).toBe(true);
        // 路由决选入口（resolvePostResponders）与资源展开（resolveResourceInvocation）
        // 各只发生 1 次——重试未重复付费
        expect(resolvePostRespondersSpy).toHaveBeenCalledTimes(1);
        expect(resolveResourceInvocation).toHaveBeenCalledTimes(1);
        expect(postCustomEntry).toHaveBeenCalledTimes(1);
        expect(createdTasks).toHaveLength(1);
    });

    it("第二条消息带 prevTaskId（waiting 链串行）", async () => {
        await app.request(`/groups/${SHELL}/messages`, { method: "POST", body: JSON.stringify({ text: "@Bob 一" }) });
        await app.request(`/groups/${SHELL}/messages`, { method: "POST", body: JSON.stringify({ text: "@Bob 二" }) });
        expect(createdTasks[1]!.input.prevTaskId).toBe("9001");
    });

    it("壳已软删（解散后并发消息）→ 404 拒收不建任务", async () => {
        getSessionInfo.mockResolvedValueOnce({ deleted: true });
        const r = await app.request(`/groups/${SHELL}/messages`, {
            method: "POST",
            body: JSON.stringify({ text: "@Bob 干活" }),
        });
        expect(r.status).toBe(404);
        expect(createdTasks).toHaveLength(0);
        expect(postCustomEntry).not.toHaveBeenCalled();
    });

    it("非法 sessionId → 404", async () => {
        const r = await app.request("/groups/not-a-session/messages", {
            method: "POST",
            body: JSON.stringify({ text: "@Bob 干活" }),
        });
        expect(r.status).toBe(404);
    });

    it("标量类型脏值（text/speaker/requestId 非字符串）→ 400：不走 .trim() 500 / 不毒化 transcript / 不混账本", async () => {
        // text 脏值：旧路径 (123).trim() TypeError → 500
        const r1 = await app.request(`/groups/${SHELL}/messages`, {
            method: "POST",
            body: JSON.stringify({ text: 123 }),
        });
        expect(r1.status).toBe(400);
        // speaker 脏值：落进 custom entry 会经成员 prompt 的 noteField .replace
        // 毒化本回合及窗口内后续回合
        const r2 = await app.request(`/groups/${SHELL}/messages`, {
            method: "POST",
            body: JSON.stringify({ text: "hi", speaker: 123 }),
        });
        expect(r2.status).toBe(400);
        // requestId 脏值：数字形态混进 seenRequestIds 使后续字符串重试判重失配
        const r3 = await app.request(`/groups/${SHELL}/messages`, {
            method: "POST",
            body: JSON.stringify({ text: "hi", requestId: 123 }),
        });
        expect(r3.status).toBe(400);
        // 三者均在记账/回投/决选之前拦截：零写入
        expect(docState.seenRequestIds).toEqual([]);
        expect(postCustomEntry).not.toHaveBeenCalled();
        expect(createdTasks).toHaveLength(0);
    });
});

describe("POST /groups/:sessionId/stop", () => {
    it("队列为空 → stopped:false；有任务 → abortTask(队首)", async () => {
        const empty = await app.request(`/groups/${SHELL}/stop`, { method: "POST", body: "{}" });
        expect(((await empty.json()) as { payload: { stopped: boolean } }).payload.stopped).toBe(false);

        await app.request(`/groups/${SHELL}/messages`, { method: "POST", body: JSON.stringify({ text: "@Bob 干活" }) });
        const r = await app.request(`/groups/${SHELL}/stop`, { method: "POST", body: "{}" });
        expect(((await r.json()) as { payload: { stopped: boolean } }).payload.stopped).toBe(true);
        expect(abortTask).toHaveBeenCalledWith(9001, expect.anything());
    });
});

describe("DELETE /groups/:sessionId（解散）", () => {
    it("destroyGroupSpace(shellSessionId) 编排", async () => {
        const r = await app.request(`/groups/${SHELL}`, { method: "DELETE" });
        expect(r.status).toBe(200);
        expect(destroyGroupSpace).toHaveBeenCalledWith(SHELL);
    });
});

describe("GET /groups（专属群聊列表：单次 withAgentDocs 批量读，零 N+1）", () => {
    it("hub 未初始化时返回空列表 200", async () => {
        const r = await app.request("/groups");
        expect(r.status).toBe(200);
        const body = await r.json() as { payload: { groups: unknown[] } };
        expect(body.payload.groups).toEqual([]);
        expect(withAgentDocs).not.toHaveBeenCalled();
    });

    it("hub 已初始化时仅一次 withAgentDocs 批量读全部非删根会话，跳过 task-owned/deleted/fork 并按 updatedAt 降序", async () => {
        hasAgent.mockImplementation((id: string) => id === "main" || id === "team-chat-hub");
        const metas = new Map<number, Record<string, unknown>>([
            [10, { title: "旧群", updatedAt: 1000, ownerSessionId: 10 }],
            [11, { title: "新群", updatedAt: 2000, archivedAt: 1500, ownerSessionId: "" }],
            [12, { title: "已删群", updatedAt: 3000, deleted: true }],
            [13, { title: "分支fork", updatedAt: 4000, ownerSessionId: "10" }],
        ]);
        const docs = new Map<number, Record<string, unknown>>([
            [10, { ...baseDoc(), executionMode: "parallel", queue: [{ taskId: "1", message: "m", picks: ["in-bob"], enqueuedAt: 1 }] }],
            [11, { ...baseDoc(), icon: "data:image/png;base64,abc", executionMode: "sequential", queue: [] }],
            [12, baseDoc()],
            [13, baseDoc()],
        ]);
        withAgentDocs.mockImplementationOnce(async (_agentId: string, job: (h: unknown) => Promise<unknown>) =>
            job({
                commit: async (fn: (tx: unknown) => Promise<unknown>) =>
                    fn({
                        scanConversations: async () => ({
                            items: [
                                { id: 10 },
                                { id: 11 },
                                { id: 12 },
                                { id: 13 },
                                { id: 14, owner: { kind: "task", taskId: 99 } },
                            ],
                            next: undefined,
                        }),
                    }),
                snapshot: async (token: unknown, id: number) =>
                    token === SeedMeta ? metas.get(id) : docs.get(id),
            }));

        const r = await app.request("/groups");
        expect(r.status).toBe(200);
        expect(withAgentDocs).toHaveBeenCalledTimes(1);
        expect(withSessionDocs).not.toHaveBeenCalled();
        const body = await r.json() as { payload: { groups: Array<Record<string, unknown>> } };
        expect(body.payload.groups).toHaveLength(2);
        expect(body.payload.groups[0]).toMatchObject({
            shellSessionId: "team-chat-hub-11",
            name: "新群",
            icon: "data:image/png;base64,abc",
            memberCount: 2,
            executionMode: "sequential",
            busy: false,
            queueLength: 0,
            archived: true,
        });
        expect(body.payload.groups[1]).toMatchObject({
            shellSessionId: "team-chat-hub-10",
            name: "旧群",
            memberCount: 2,
            executionMode: "parallel",
            busy: true,
            queueLength: 1,
            archived: false,
        });
    });
});

describe("GET /groups/:sessionId（群详情）", () => {
    it("name 取壳会话 SeedMeta.title；members/bulletin/queue 透传", async () => {
        docState.queue = [{ taskId: "9001", message: "排队中", picks: ["in-bob"], enqueuedAt: 1 }];
        const r = await app.request(`/groups/${SHELL}`);
        expect(r.status).toBe(200);
        const body = await r.json() as {
            payload: { shellSessionId: string; name: string; bulletin: string; members: Array<Record<string, unknown>>; queue: Array<Record<string, unknown>> };
        };
        expect(body.payload.shellSessionId).toBe(SHELL);
        expect(body.payload.name).toBe("壳会话标题");
        expect(body.payload.members).toEqual(docState.members);
        expect(body.payload.bulletin).toBe("");
        expect(body.payload.queue).toEqual([{ taskId: "9001", message: "排队中", picks: ["in-bob"], enqueuedAt: 1 }]);
    });

    it("非法 sessionId / 无群 doc → 404", async () => {
        const r1 = await app.request("/groups/not-a-session");
        expect(r1.status).toBe(404);
        // 详情走真实 readGroupDetail（单次开仓同刻快照 doc+SeedMeta）：无群 doc
        // 用 fixture 的 snapshot 对 TeamGroupDoc 返 undefined 模拟
        docState = undefined as unknown as Record<string, unknown>;
        const r2 = await app.request(`/groups/${SHELL}`);
        expect(r2.status).toBe(404);
    });
});

describe("PATCH /groups/:sessionId（改名走壳 SeedMeta.title）", () => {
    it("只改 title+置位 titleSet；群 doc 不落 name", async () => {
        const r = await app.request(`/groups/${SHELL}`, {
            method: "PATCH",
            body: JSON.stringify({ name: "新群名" }),
        });
        expect(r.status).toBe(200);
        expect(metaState.title).toBe("新群名");
        expect(metaState.titleSet).toBe(true);
        expect(docState.name).toBeUndefined();
    });
});

describe("PATCH /groups/:sessionId（icon：群头像 dataURL）", () => {
    it("PATCH {icon: dataURL} → 写入群 doc；详情返回同值", async () => {
        const icon = "data:image/jpeg;base64,/9j/4AAQSkZJRg==";
        const r = await app.request(`/groups/${SHELL}`, {
            method: "PATCH",
            body: JSON.stringify({ icon }),
        });
        expect(r.status).toBe(200);
        expect(docState.icon).toBe(icon);
        // 详情（GET）透传 icon
        const detail = await app.request(`/groups/${SHELL}`);
        const body = await detail.json() as { payload: { icon?: string } };
        expect(body.payload.icon).toBe(icon);
    });

    it("PATCH {icon: null} → 清除（详情 icon 为 undefined）", async () => {
        docState.icon = "data:image/png;base64,old";
        const r = await app.request(`/groups/${SHELL}`, {
            method: "PATCH",
            body: JSON.stringify({ icon: null }),
        });
        expect(r.status).toBe(200);
        expect(docState.icon).toBeUndefined();
        const detail = await app.request(`/groups/${SHELL}`);
        const body = await detail.json() as { payload: Record<string, unknown> };
        expect(body.payload.icon).toBeUndefined();
    });

    it("PATCH {icon: 非 data:image/ 前缀 / 超长（>700k 字符）} → 400 不写入", async () => {
        const r1 = await app.request(`/groups/${SHELL}`, {
            method: "PATCH",
            body: JSON.stringify({ icon: "not-an-image" }),
        });
        expect(r1.status).toBe(400);
        const r2 = await app.request(`/groups/${SHELL}`, {
            method: "PATCH",
            body: JSON.stringify({ icon: `data:image/png;base64,${"a".repeat(700_001)}` }),
        });
        expect(r2.status).toBe(400);
        expect(docState.icon).toBeUndefined();
    });
});

// ── 任务历史三端点（v7.3 群管理任务 tab）──

describe("PATCH /groups/:sessionId（defaultResponder 存活校验 + 标量类型面）", () => {
    it("移除 responder 指向的成员且 body 未重设 → 回落指向新 members[0]（客户端 C-I4 同口径）", async () => {
        docState.defaultResponder = { kind: "member", memberKey: "ag-main" };
        const r = await app.request(`/groups/${SHELL}`, {
            method: "PATCH",
            body: JSON.stringify({
                members: [
                    { key: "in-bob", name: "Bob", source: { type: "inline", systemPrompt: "x" }, persistent: false },
                ],
            }),
        });
        expect(r.status).toBe(200);
        // 悬空 memberKey 会让 member 模式每条消息 skip（静默失效）——回落群主
        expect(docState.defaultResponder).toEqual({ kind: "member", memberKey: "in-bob" });
        // 消失成员的 persistent 登记同步清理
        expect(docState.persistentSessions["ag-main"]).toBeUndefined();
    });

    it("未动成员面时 responder 原样保留（不误回落）", async () => {
        docState.defaultResponder = { kind: "member", memberKey: "ag-main" };
        const r = await app.request(`/groups/${SHELL}`, {
            method: "PATCH",
            body: JSON.stringify({ bulletin: "新公告" }),
        });
        expect(r.status).toBe(200);
        expect(docState.defaultResponder).toEqual({ kind: "member", memberKey: "ag-main" });
    });

    it("name/bulletin 非字符串 → 400（不落 500/不绕长度限制写脏值）", async () => {
        const r1 = await app.request(`/groups/${SHELL}`, {
            method: "PATCH",
            body: JSON.stringify({ name: 123 }),
        });
        expect(r1.status).toBe(400);
        const r2 = await app.request(`/groups/${SHELL}`, {
            method: "PATCH",
            body: JSON.stringify({ bulletin: 123 }),
        });
        expect(r2.status).toBe(400);
        expect(docState.bulletin).toBe("");
        // 建群面同款：POST name 非字符串 → 400
        const r3 = await app.request("/groups", {
            method: "POST",
            body: JSON.stringify({ name: 123, members: [{ name: "B", source: { type: "inline", systemPrompt: "x" } }] }),
        });
        expect(r3.status).toBe(400);
    });
});

describe("GET /groups/:id/tasks（任务列表）", () => {
    it("投 hydrate：新→旧任务面 + queue 位置标注 + nextCursor 透传", async () => {
        docState.queue = [{ taskId: "8001", message: "排队中", picks: ["in-bob"], enqueuedAt: 1 }];
        taskRecords = [
            {
                id: 9002, conversationId: 42, kind: "seed.team-chat.turn",
                input: { message: "第二条", speakerName: "主人", picks: ["in-bob"], relayDepth: 0 },
                state: { status: "terminal", outcome: { status: "completed", result: { childSessions: { "in-bob": "team-chat-hub-77" } } } },
                startedAt: 111, endedAt: 222,
            },
            {
                id: 8001, conversationId: 42, kind: "seed.team-chat.turn",
                input: { message: "排队中", speakerName: "主人", picks: ["in-bob"], relayDepth: 0 },
                state: { status: "waiting" },
                startedAt: undefined, endedAt: undefined,
            },
        ];
        const r = await app.request(`/groups/${SHELL}/tasks`);
        expect(r.status).toBe(200);
        const body = await r.json() as any;
        // scanTasks mock 原序透传（生产 descending 由 storage 保证）
        expect(body.payload.tasks).toHaveLength(2);
        expect(body.payload.tasks[0]).toMatchObject({ taskId: "9002", message: "第二条", outcome: "completed" });
        expect(body.payload.tasks[1]).toMatchObject({ taskId: "8001", status: "waiting", queuePosition: 1 });
        expect(body.payload.tasks[0].queuePosition).toBeUndefined();
        expect(body.payload.nextCursor).toBeUndefined();
    });

    it("非法 cursor 视为首页（不 500）", async () => {
        const r = await app.request(`/groups/${SHELL}/tasks?cursor=not-json`);
        expect(r.status).toBe(200);
    });

    it("非群会话 404", async () => {
        const r = await app.request("/groups/team-chat-hub-999/tasks");
        expect(r.status).toBe(404);
    });
});

describe("GET /groups/:id/tasks/:taskId（任务详情：成员执行面）", () => {
    it("终态任务：outcome.childSessions → childSession（sessionId 形态）+ 成员名回填", async () => {
        taskRecords = [{
            id: 9002, conversationId: 42, kind: "seed.team-chat.turn",
            input: { message: "hi", speakerName: "主人", picks: ["in-bob", "ag-main"], relayDepth: 0 },
            state: { status: "terminal", outcome: { status: "completed", result: { childSessions: { "in-bob": "team-chat-hub-77" } } } },
        }];
        const r = await app.request(`/groups/${SHELL}/tasks/9002`);
        expect(r.status).toBe(200);
        const body = await r.json() as any;
        expect(body.payload.members).toEqual([
            { key: "in-bob", name: "Bob", persistent: false, childSession: "team-chat-hub-77" },
            { key: "ag-main", name: "Main", persistent: false, childSession: undefined },
        ]);
    });

    it("活任务：checkpoint.childIdByKey 优先于 outcome（裸 convId 归一）", async () => {
        taskRecords = [{
            id: 8001, conversationId: 42, kind: "seed.team-chat.turn",
            input: { message: "hi", speakerName: "主人", picks: ["in-bob"], relayDepth: 0 },
            state: { status: "running", checkpoint: { childIdByKey: { "in-bob": 88 } } },
        }];
        const r = await app.request(`/groups/${SHELL}/tasks/8001`);
        expect(r.status).toBe(200);
        const body = await r.json() as any;
        expect(body.payload.members[0].childSession).toBe("team-chat-hub-88");
    });

    it("persistent 成员兑底 persistentSessions（旧任务 result=null）", async () => {
        docState.persistentSessions = { "in-bob": "99" };
        taskRecords = [{
            id: 7001, conversationId: 42, kind: "seed.team-chat.turn",
            input: { message: "hi", speakerName: "主人", picks: ["in-bob"], relayDepth: 0 },
            state: { status: "terminal", outcome: { status: "completed", result: null } },
        }];
        const r = await app.request(`/groups/${SHELL}/tasks/7001`);
        const body = await r.json() as any;
        expect(body.payload.members[0].childSession).toBe("team-chat-hub-99");
    });

    it("persistentSessions 含空串/空白/0 时不折算为 convId=0（任务详情与轨迹均安全忽略）", async () => {
        docState.persistentSessions = { "in-bob": "   ", "ag-main": "" };
        taskRecords = [{
            id: 7002, conversationId: 42, kind: "seed.team-chat.turn",
            input: { message: "hi", speakerName: "主人", picks: ["in-bob", "ag-main"], relayDepth: 0 },
            state: { status: "terminal", outcome: { status: "completed", result: null } },
        }];
        const detail = await app.request(`/groups/${SHELL}/tasks/7002`);
        expect(detail.status).toBe(200);
        const body = await detail.json() as any;
        expect(body.payload.members).toEqual([
            { key: "in-bob", name: "Bob", persistent: false, childSession: undefined },
            { key: "ag-main", name: "Main", persistent: false, childSession: undefined },
        ]);

        const traceBlank = await app.request(`/groups/${SHELL}/tasks/7002/trace/in-bob`);
        expect(traceBlank.status).toBe(404);
        const traceEmpty = await app.request(`/groups/${SHELL}/tasks/7002/trace/ag-main`);
        expect(traceEmpty.status).toBe(404);
        expect(readBranchEntries).not.toHaveBeenCalled();
    });

    it("跨群/非 turn 任务 → 404（会话归属校验）", async () => {
        taskRecords = [{ id: 5, conversationId: 43, kind: "seed.team-chat.turn", input: {}, state: { status: "terminal" } }];
        const r = await app.request(`/groups/${SHELL}/tasks/5`);
        expect(r.status).toBe(404);
    });
});

describe("GET /groups/:id/tasks/:taskId/trace/:memberKey（成员轨迹）", () => {
    it("终态 outcome 路径：entries 摄平为侧车形状 + offset/total 游标", async () => {
        taskRecords = [{
            id: 9002, conversationId: 42, kind: "seed.team-chat.turn",
            input: { message: "hi", speakerName: "主人", picks: ["in-bob"], relayDepth: 0 },
            state: { status: "terminal", outcome: { status: "completed", result: { childSessions: { "in-bob": "team-chat-hub-77" } } } },
        }];
        readBranchEntries.mockResolvedValue([
            { kind: "pi.user", model: [{ role: "user", content: "prompt" }] },
            { kind: "pi.compaction", model: [] },            // 空 model：不计入
            { kind: "pi.assistant", model: [{ role: "assistant", content: "答" }] },
        ]);
        const r = await app.request(`/groups/${SHELL}/tasks/9002/trace/in-bob`);
        expect(r.status).toBe(200);
        const body = await r.json() as any;
        expect(body.payload.status).toBe("completed");
        expect(body.payload.done).toBe(true);
        expect(body.payload.total).toBe(2);
        expect(body.payload.entries).toEqual([
            { kind: "entry", type: "message", message: { role: "user", content: "prompt" } },
            { kind: "entry", type: "message", message: { role: "assistant", content: "答" } },
        ]);
        // 增量游标：offset=1 只回后半
        const r2 = await app.request(`/groups/${SHELL}/tasks/9002/trace/in-bob?offset=1`);
        const body2 = await r2.json() as any;
        expect(body2.payload.entries).toHaveLength(1);
        expect(body2.payload.total).toBe(2);
    });

    it("终态 status 归一化：aborted/failed/faulted 均不回传裸 terminal", async () => {
        readBranchEntries.mockResolvedValue([
            { kind: "pi.user", model: [{ role: "user", content: "prompt" }] },
        ]);
        taskRecords = [
            {
                id: 9010, conversationId: 42, kind: "seed.team-chat.turn",
                input: { message: "hi", speakerName: "主人", picks: ["in-bob"], relayDepth: 0 },
                state: { status: "terminal", outcome: { status: "aborted", result: { childSessions: { "in-bob": "team-chat-hub-77" } } } },
            },
            {
                id: 9011, conversationId: 42, kind: "seed.team-chat.turn",
                input: { message: "hi", speakerName: "主人", picks: ["in-bob"], relayDepth: 0 },
                state: { status: "terminal", outcome: { status: "failed", result: { childSessions: { "in-bob": "team-chat-hub-77" } } } },
            },
        ];
        const rAborted = await app.request(`/groups/${SHELL}/tasks/9010/trace/in-bob`);
        expect((await rAborted.json() as any).payload).toMatchObject({ status: "aborted", done: true });
        const rFailed = await app.request(`/groups/${SHELL}/tasks/9011/trace/in-bob`);
        expect((await rFailed.json() as any).payload).toMatchObject({ status: "error", done: true });
    });

    it("轨迹状态收敛（waiting/sleeping→pending 且 done=false，orphaned/faulted→error 且 done=true）+ AbortError 归一", async () => {
        readBranchEntries.mockResolvedValue([
            {
                kind: "pi.assistant",
                model: [{
                    role: "assistant",
                    content: [{ type: "text", text: "半截" }],
                    stopReason: "error",
                    errorMessage: "This operation was aborted",
                }],
            },
        ]);
        taskRecords = [
            {
                id: 9020, conversationId: 42, kind: "seed.team-chat.turn",
                input: { message: "hi", speakerName: "主人", picks: ["in-bob"], relayDepth: 0 },
                state: { status: "sleeping", checkpoint: { childIdByKey: { "in-bob": 77 } } },
            },
            {
                id: 9021, conversationId: 42, kind: "seed.team-chat.turn",
                input: { message: "hi", speakerName: "主人", picks: ["in-bob"], relayDepth: 0 },
                state: { status: "waiting", checkpoint: { childIdByKey: { "in-bob": 77 } } },
            },
            {
                id: 9022, conversationId: 42, kind: "seed.team-chat.turn",
                input: { message: "hi", speakerName: "主人", picks: ["in-bob"], relayDepth: 0 },
                state: { status: "terminal", outcome: { status: "orphaned", result: { childSessions: { "in-bob": "team-chat-hub-77" } } } },
            },
        ];

        const rSleeping = await app.request(`/groups/${SHELL}/tasks/9020/trace/in-bob`);
        const bodySleeping = await rSleeping.json() as any;
        expect(bodySleeping.payload).toMatchObject({ status: "pending", done: false });
        expect(bodySleeping.payload.entries[0].message.stopReason).toBe("aborted");

        const rWaiting = await app.request(`/groups/${SHELL}/tasks/9021/trace/in-bob`);
        expect((await rWaiting.json() as any).payload).toMatchObject({ status: "pending", done: false });

        const rOrphaned = await app.request(`/groups/${SHELL}/tasks/9022/trace/in-bob`);
        expect((await rOrphaned.json() as any).payload).toMatchObject({ status: "error", done: true });
    });

    it("无任何映射（建会前失败）→ 404", async () => {
        taskRecords = [{
            id: 9003, conversationId: 42, kind: "seed.team-chat.turn",
            input: { message: "hi", speakerName: "主人", picks: ["in-bob"], relayDepth: 0 },
            state: { status: "terminal", outcome: { status: "completed", result: null } },
        }];
        const r = await app.request(`/groups/${SHELL}/tasks/9003/trace/in-bob`);
        expect(r.status).toBe(404);
    });
});

describe("GET /groups/:id/tasks/:taskId/trace/:memberKey（原型链键防护）", () => {
    it("memberKey=__proto__：三源查表命中 Object.prototype 也不 500，统一 404", async () => {
        taskRecords = [{
            id: 9004, conversationId: 42, kind: "seed.team-chat.turn",
            input: { message: "hi", speakerName: "主人", picks: ["in-bob"], relayDepth: 0 },
            state: { status: "terminal", outcome: { status: "completed", result: { childSessions: {} } } },
        }];
        const r = await app.request(`/groups/${SHELL}/tasks/9004/trace/__proto__`);
        expect(r.status).toBe(404);
        expect(readBranchEntries).not.toHaveBeenCalled();
    });
});

describe("增强路由：重名拦截 / executionMode / defaultResponder / 队列精细停止 / 记忆重置 / @命令展开", () => {
    it("建群：成员重名（忽略大小写）→ 400；description 超长 → 400；透传 defaultResponder 与 executionMode", async () => {
        const dup = await app.request("/groups", {
            method: "POST",
            body: JSON.stringify({
                name: "g",
                members: [
                    { name: "Alice", source: { type: "inline", systemPrompt: "" }, persistent: false },
                    { name: "alice", source: { type: "inline", systemPrompt: "" }, persistent: false },
                ],
            }),
        });
        expect(dup.status).toBe(400);

        const longDesc = await app.request("/groups", {
            method: "POST",
            body: JSON.stringify({
                name: "g",
                members: [
                    { name: "Alice", description: "长".repeat(201), source: { type: "inline", systemPrompt: "" }, persistent: false },
                ],
            }),
        });
        expect(longDesc.status).toBe(400);

        const ok = await app.request("/groups", {
            method: "POST",
            body: JSON.stringify({
                name: "协作群",
                members: [
                    { name: "Alice", description: "架构设计", source: { type: "inline", systemPrompt: "x" }, persistent: true },
                ],
                defaultResponder: { kind: "auto" },
                executionMode: "parallel",
            }),
        });
        expect(ok.status).toBe(200);
        expect(createGroupSpace).toHaveBeenCalledWith(expect.objectContaining({
            defaultResponder: { kind: "auto" },
            executionMode: "parallel",
        }));
    });

    it("PATCH executionMode 校验与落盘 + GET 详情透传 executionMode", async () => {
        const bad = await app.request(`/groups/${SHELL}`, {
            method: "PATCH",
            body: JSON.stringify({ executionMode: "bogus" }),
        });
        expect(bad.status).toBe(400);

        const ok = await app.request(`/groups/${SHELL}`, {
            method: "PATCH",
            body: JSON.stringify({ executionMode: "parallel" }),
        });
        expect(ok.status).toBe(200);
        expect(docState.executionMode).toBe("parallel");

        const detail = await app.request(`/groups/${SHELL}`);
        const json = await detail.json() as any;
        expect(json.payload.executionMode).toBe("parallel");
    });

    it("POST /stop：支持 scope:'all' 倒序清空队列 + 指定 taskId 取消单条", async () => {
        docState.queue = [
            { taskId: "101", message: "m1", picks: ["in-bob"], enqueuedAt: 1 },
            { taskId: "102", message: "m2", picks: ["in-bob"], enqueuedAt: 2 },
            { taskId: "103", message: "m3", picks: ["in-bob"], enqueuedAt: 3 },
        ];
        const single = await app.request(`/groups/${SHELL}/stop`, {
            method: "POST",
            body: JSON.stringify({ taskId: "102" }),
        });
        expect(single.status).toBe(200);
        expect(abortTask).toHaveBeenCalledWith(102, expect.anything());

        abortTask.mockClear();
        const all = await app.request(`/groups/${SHELL}/stop`, {
            method: "POST",
            body: JSON.stringify({ scope: "all" }),
        });
        expect(all.status).toBe(200);
        const body = await all.json() as any;
        expect(body.payload).toMatchObject({ stopped: true, count: 3, stoppedTaskIds: ["101", "102", "103"] });
        // 倒序 abort：先停排队的 103/102 再停队首 101
        expect(abortTask.mock.calls.map((c) => c[0])).toEqual([103, 102, 101]);
    });

    it("POST /groups/:id/members/:memberKey/reset：清 persistentSessions 与水位并 abort 旧子会话", async () => {
        docState.persistentSessions = { "in-bob": "5001" };
        docState.persistentWatermarks = { "in-bob": 123456 };
        const res = await app.request(`/groups/${SHELL}/members/in-bob/reset`, { method: "POST" });
        expect(res.status).toBe(200);
        const body = await res.json() as any;
        expect(body.payload).toEqual({ ok: true, memberKey: "in-bob", hadSession: true });
        expect((docState.persistentSessions as Record<string, string>)["in-bob"]).toBeUndefined();
        expect((docState.persistentWatermarks as Record<string, number>)["in-bob"]).toBeUndefined();
        expect(abortSession).toHaveBeenCalledWith("team-chat-hub-5001");

        const missing = await app.request(`/groups/${SHELL}/members/ghost/reset`, { method: "POST" });
        expect(missing.status).toBe(404);
    });

    it("POST /messages：支持 @成员 /命令 资源展开（保留原消息落 transcript，展开后投递任务）", async () => {
        resolveResourceInvocation.mockResolvedValue({ kind: "prompt", name: "review" });
        expandResourceText.mockResolvedValue("请按清单逐项审查代码");
        const res = await app.request(`/groups/${SHELL}/messages`, {
            method: "POST",
            body: JSON.stringify({ text: "@Bob /review src/a.ts" }),
        });
        expect(res.status).toBe(200);
        expect(resolveResourceInvocation).toHaveBeenCalledWith("team-chat-hub", "/review src/a.ts");
        expect(createdTasks[0]!.input.message).toBe("@Bob 请按清单逐项审查代码");
        expect(postCustomEntry).toHaveBeenCalledWith(
            "team-chat-hub", 42, "seed.message",
            expect.objectContaining({ role: "user", content: "@Bob /review src/a.ts" }),
        );
    });

    it("P1-5：POST /stop 非法 taskId/scope 返回 400 不误杀队首；含空格成员名支持 @Code Reviewer /cmd", async () => {
        docState.queue = [{ taskId: "101", message: "m1", picks: ["in-bob"], enqueuedAt: 1 }];
        const badTask = await app.request(`/groups/${SHELL}/stop`, {
            method: "POST",
            body: JSON.stringify({ taskId: "abc" }),
        });
        expect(badTask.status).toBe(400);
        const badScope = await app.request(`/groups/${SHELL}/stop`, {
            method: "POST",
            body: JSON.stringify({ scope: "bogus" }),
        });
        expect(badScope.status).toBe(400);
        expect(abortTask).not.toHaveBeenCalled();

        // 含空格成员名 + /cmd 展开
        docState.members = [
            { key: "in-cr", name: "Code Reviewer", source: { type: "inline", systemPrompt: "x" }, persistent: false },
        ];
        resolveResourceInvocation.mockResolvedValue({ kind: "prompt", name: "review" });
        expandResourceText.mockResolvedValue("展开内容");
        const res = await app.request(`/groups/${SHELL}/messages`, {
            method: "POST",
            body: JSON.stringify({ text: "@Code Reviewer /review file.ts" }),
        });
        expect(res.status).toBe(200);
        expect(createdTasks[0]!.input.message).toBe("@Code Reviewer 展开内容");
    });

    it("POST/PATCH 校验 defaultThinkingLevel 白名单并拒绝重复 agentId 成员", async () => {
        const badPostThinking = await app.request("/groups", {
            method: "POST",
            body: JSON.stringify({
                name: "g",
                members: [{ name: "B", source: { type: "inline", systemPrompt: "x" } }],
                defaultThinkingLevel: "turbo",
            }),
        });
        expect(badPostThinking.status).toBe(400);

        const badPatchThinking = await app.request(`/groups/${SHELL}`, {
            method: "PATCH",
            body: JSON.stringify({ defaultThinkingLevel: "turbo" }),
        });
        expect(badPatchThinking.status).toBe(400);
        expect(docState.defaultThinkingLevel).toBeUndefined();

        const dupPost = await app.request("/groups", {
            method: "POST",
            body: JSON.stringify({
                name: "g",
                members: [
                    { name: "A1", source: { type: "agent", agentId: "main" } },
                    { name: "A2", source: { type: "agent", agentId: "main" } },
                ],
            }),
        });
        expect(dupPost.status).toBe(400);

        const dupPatch = await app.request(`/groups/${SHELL}`, {
            method: "PATCH",
            body: JSON.stringify({
                members: [
                    { key: "ag-1", name: "A1", source: { type: "agent", agentId: "main" } },
                    { key: "ag-2", name: "A2", source: { type: "agent", agentId: "main" } },
                ],
            }),
        });
        expect(dupPatch.status).toBe(400);
    });

    it("abortAllHubGroupTurns：热禁用清扫 hub 全部非终态 turn 任务（跳过终态）", async () => {
        hasAgent.mockImplementation((id: string) => id === "main" || id === "team-chat-hub");
        taskRecords = [
            { id: 303, conversationId: 42, kind: "seed.team-chat.turn", state: { status: "waiting" } },
            { id: 302, conversationId: 42, kind: "seed.team-chat.turn", state: { status: "running" } },
            { id: 301, conversationId: 42, kind: "seed.team-chat.turn", state: { status: "terminal" } },
        ];
        const res = await abortAllHubGroupTurns();
        expect(res.stoppedCount).toBe(2);
        expect(abortTask.mock.calls.map((c) => c[0])).toEqual([303, 302]);
    });

    it("PATCH /hub/tools：合法 enable/disable 更新 hub disabledTools、落盘并刷新工具装配", async () => {
        hasAgent.mockImplementation((id: string) => id === "main" || id === "team-chat-hub");
        agentConfigStore.set("team-chat-hub", {
            id: "team-chat-hub",
            name: "team-chat-hub",
            internal: true,
            disabledTools: ["bash", "write"],
            updatedAt: "2026-01-01 00:00:00",
        });

        const res = await app.request("/hub/tools", {
            method: "PATCH",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ enable: ["write"], disable: ["read", "bash"] }),
        });
        expect(res.status).toBe(200);
        await expect(res.json()).resolves.toEqual({
            ok: true,
            payload: { disabledTools: ["bash", "read"] },
        });
        expect(saveAgentConfig).toHaveBeenCalledWith(
            "team-chat-hub",
            expect.objectContaining({
                internal: true,
                disabledTools: ["bash", "read"],
            }),
        );
        expect(reloadAgent).toHaveBeenCalledWith("team-chat-hub");
        expect(refreshAgentTooling).toHaveBeenCalledWith("team-chat-hub");
    });

    it("PATCH /hub/tools：非法 JSON 或非法 enable/disable 返回 400 且不落盘", async () => {
        const badJson = await app.request("/hub/tools", {
            method: "PATCH",
            headers: { "content-type": "application/json" },
            body: "{bad",
        });
        expect(badJson.status).toBe(400);

        for (const payload of [
            null,
            ["bash"],
            { enable: "bash" },
            { enable: [""] },
            { enable: ["   "] },
            { enable: [123] },
            { disable: "bash" },
            { disable: [""] },
            { disable: [null] },
        ]) {
            const res = await app.request("/hub/tools", {
                method: "PATCH",
                headers: { "content-type": "application/json" },
                body: JSON.stringify(payload),
            });
            expect(res.status, JSON.stringify(payload)).toBe(400);
        }
        expect(saveAgentConfig).not.toHaveBeenCalled();
        expect(reloadAgent).not.toHaveBeenCalled();
        expect(refreshAgentTooling).not.toHaveBeenCalled();
    });

    it("回归：DeciderConfigError 经 dispatchGroupMessage 与 POST /groups/:id/messages 统一返回 HTTP 400 可读错误", async () => {
        const { DeciderConfigError } = await import("@/extensions/team-chat/auto-decider.js");
        const { dispatchGroupMessage } = await import("@/extensions/team-chat/dispatch.js");
        docState.defaultResponder = { kind: "auto" };
        resolvePostRespondersOverride.impl = async () => {
            throw new DeciderConfigError(
                '群聊路由模型 deciderModel "bad" 格式非法（应为 "provider/model"）。请在 application.json 中修正 extensions["team-chat"].deciderModel，或改用 @成员 指定应答者。',
            );
        };
        try {
            const direct = await dispatchGroupMessage({ sessionId: SHELL, text: "大家好" });
            expect(direct).toEqual({
                ok: false,
                status: 400,
                error: expect.stringContaining('extensions["team-chat"].deciderModel'),
            });

            const res = await app.request(`/groups/${SHELL}/messages`, {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({ text: "大家好" }),
            });
            expect(res.status).toBe(400);
            const body = await res.json();
            expect(body.ok).toBe(false);
            expect(body.error).toContain('application.json');
            expect(createdTasks).toHaveLength(0);
        } finally {
            resolvePostRespondersOverride.impl = null;
        }
    });
});
