/**
 * group-space 单测（hub 形态：群=hub 库内会话）。
 *
 * 断言面：ensureHubAgent（首建+标记+中性模板/复用/无标记重占）、建群
 * （newSession+doc 成员归一化+SeedMeta 双写，name 字段退役；icon 默认无）、
 * 解散（停在飞+壳软删）、origin provider（纯镜像判定）、readGroupDoc
 * icon 透传（normalize 防御）。
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ExtensionContext } from "@seedagent/sdk";
import { setTeamChatContext } from "@/extensions/team-chat/ctx.js";

const abortTask = vi.hoisted(() => vi.fn());
const {
    createAgent, destroyAgent, withAgentDocs, withSessionDocs,
    listSessions, newSession, deleteSessions, loadConfig, has,
} = vi.hoisted(() => ({
    createAgent: vi.fn(),
    destroyAgent: vi.fn(),
    withAgentDocs: vi.fn(),
    withSessionDocs: vi.fn(),
    listSessions: vi.fn<() => Array<{ id: string, modified?: string, archivedAt?: number, pinnedAt?: number }>>(),
    newSession: vi.fn(),
    deleteSessions: vi.fn(),
    loadConfig: vi.fn<(agentId: string) => Record<string, unknown>>(),
    has: vi.fn<(agentId: string) => boolean>(),
}));

const agentConfigs = new Map<string, Record<string, unknown>>();

vi.mock("node:fs", async (importOriginal) => {
    const actual = await importOriginal<typeof import("node:fs")>();
    return {
        ...actual,
        writeFileSync: vi.fn(),
        readFileSync: vi.fn(() => { throw new Error("ENOENT"); }),
        mkdirSync: vi.fn(),
        rmSync: vi.fn(),
        existsSync: vi.fn(() => false),
    };
});

import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

import {
    createGroupSpace,
    destroyGroupSpace,
    ensureHubAgent,
    HUB_AGENT_ID,
    readGroupDoc,
} from "@/extensions/team-chat/group-space.js";
import { teamChatSessionDriver } from "@/extensions/team-chat/session-driver.js";

const registeredOriginProvider = (origin: unknown) =>
    teamChatSessionDriver.classifyOrigin(origin as Record<string, unknown>);

function installTeamChatCtx() {
    setTeamChatContext({
        id: "team-chat",
        log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
        paths: {
            agentDir: (agentId: string) => `/agents/${agentId}`,
            agentSystemMd: (agentId: string) => `/agents/${agentId}/SYSTEM.md`,
            agentAgentsMd: (agentId: string) => `/agents/${agentId}/AGENTS.md`,
            logsDir: "/tmp/team-chat-test-logs",
            dataDir: "/data/team-chat",
        },
        agents: {
            has,
            load: loadConfig,
            list: () => [...agentConfigs.keys()],
            save: (agentId: string, config: Record<string, unknown>) => {
                agentConfigs.set(agentId, config);
            },
            create: createAgent,
            destroy: destroyAgent,
        },
        sessions: {
            withAgentDocs: (agentId: string, job: (h: unknown) => Promise<unknown>) => withAgentDocs(agentId, job),
            withSessionDocs: (sessionId: string, job: (h: unknown, convId: number) => Promise<unknown>) => withSessionDocs(sessionId, job),
            list: listSessions,
            new: async (agentId: string) => {
                const res = await newSession(agentId);
                return typeof res === "string" ? res : res?.id;
            },
            deleteMany: deleteSessions,
            delete: deleteSessions,
            patchMeta: async (_tx: unknown, convId: number, patch: Record<string, unknown>) => {
                const sid = `${HUB_AGENT_ID}-${convId}`;
                const m = seedMetaOf(sid);
                Object.assign(m, patch);
            },
            setOrigin: async (sessionId: string, key: string, value: unknown) => {
                const m = seedMetaOf(sessionId);
                m.origin = { ...(m.origin as Record<string, unknown> ?? {}), [key]: value };
            },
        },
        events: { broadcast: vi.fn() },
    } as unknown as ExtensionContext);
}

/** 内存会话存储：sessionId → doc 状态（withSessionDocs commit=snapshot 后直改）。 */
const docs = new Map<string, Record<string, unknown>>();
/** 内存 SeedMeta 存储：sessionId → meta（title/titleSet/origin 镜像；tx.doc 按
 *  doc token.kind 分流——镜像写回归才能被断言到）。 */
const metas = new Map<string, Record<string, unknown>>();
const ROOT_CONV = 42;

const seedMetaOf = (sessionId: string): Record<string, unknown> => {
    if (!metas.has(sessionId)) metas.set(sessionId, {});
    return metas.get(sessionId)!;
};
// tx.doc 按 token.definition.kind 分流（真实 token 形状 {definition:{kind}}；
// snapshot 同样分流：TeamGroupDoc→docs，SeedMeta→metas）
const txDocOf = (sessionId: string) => async (token: { definition?: { kind?: string } }) =>
    token?.definition?.kind === "seed.meta" ? seedMetaOf(sessionId) : (docs.get(sessionId) as Record<string, unknown>);

// 模块体注册发生在 import 时；beforeEach 的 clearAllMocks 会抹掉注册记录，
// 必须在首个 beforeEach 前捕获（否则 mock.calls 恒空）

beforeEach(() => {
    vi.clearAllMocks();
    docs.clear();
    metas.clear();
    installTeamChatCtx();
    // readFileSync 默认抛 ENOENT（无清单）；用例里的 mockReturnValue 是实现级
    // 覆盖，clearAllMocks 只清调用记录不清实现——必须每轮重设防残留
    (readFileSync as unknown as ReturnType<typeof vi.fn>).mockImplementation(() => {
        throw new Error("ENOENT");
    });
    abortTask.mockReset();
    createAgent.mockResolvedValue(undefined);
    destroyAgent.mockResolvedValue(undefined);
    deleteSessions.mockResolvedValue(undefined);
    let shellSeq = 0;
    let lastShellId = `${HUB_AGENT_ID}-${ROOT_CONV}`;
    newSession.mockImplementation(async () => {
        shellSeq += 1;
        lastShellId = `${HUB_AGENT_ID}-${ROOT_CONV + shellSeq}`;
        return { id: lastShellId };
    });
    loadConfig.mockImplementation((agentId: string) => agentConfigs.get(agentId)
        ?? ({ name: agentId, updatedAt: "2026-11-18T00:00:00Z" }));
    agentConfigs.clear();
    has.mockImplementation(() => false);
    // withAgentDocs：root conv（hub 语义）；withSessionDocs：按 sessionId 解 conv id
    withAgentDocs.mockImplementation(async (_agentId: string, job: (h: unknown) => Promise<unknown>) =>
        job({
            root: async () => ({ id: ROOT_CONV }),
            abortTask,
            commit: async (fn: (tx: unknown) => Promise<void>) => {
                const state = (docs.get(lastShellId) ?? {
                    members: [], bulletin: "",
                    defaultResponder: { kind: "mentions" },
                    persistentSessions: {}, queue: [], seenRequestIds: [],
                }) as Record<string, unknown>;
                docs.set(lastShellId, state);
                await fn({ doc: txDocOf(lastShellId) });
            },
            snapshot: async (token: { definition?: { kind?: string } }) =>
                token?.definition?.kind === "seed.meta"
                    ? (metas.has(lastShellId) ? structuredClone(metas.get(lastShellId)) : undefined)
                    : (docs.has(lastShellId) ? structuredClone(docs.get(lastShellId)) : undefined),
        }),
    );
    withSessionDocs.mockImplementation(async (sessionId: string, job: (h: unknown, convId: number) => Promise<unknown>) => {
        const convId = Number(/-(\d+)$/.exec(sessionId)?.[1] ?? ROOT_CONV);
        const harness = {
            commit: async (fn: (tx: unknown) => Promise<void>) => {
                const state = (docs.get(sessionId) ?? {
                    members: [], bulletin: "",
                    defaultResponder: { kind: "mentions" },
                    persistentSessions: {}, queue: [], seenRequestIds: [],
                }) as Record<string, unknown>;
                docs.set(sessionId, state);
                await fn({ doc: txDocOf(sessionId) });
            },
            snapshot: async (token: { definition?: { kind?: string } }) =>
                token?.definition?.kind === "seed.meta"
                    ? (metas.has(sessionId) ? structuredClone(metas.get(sessionId)) : undefined)
                    : (docs.has(sessionId) ? structuredClone(docs.get(sessionId)) : undefined),
        };
        return job(harness, convId);
    });
});

describe("ensureHubAgent", () => {
    it("首建：agentHost.create(hub)+标记文件+中性模板", async () => {
        has.mockReturnValue(false);
        const id = await ensureHubAgent();
        expect(id).toBe(HUB_AGENT_ID);
        expect(createAgent).toHaveBeenCalledWith(HUB_AGENT_ID, { name: "群聊服务" });
        expect(writeFileSync).toHaveBeenCalledWith(
            join("/agents", HUB_AGENT_ID, "SYSTEM.md"),
            expect.stringContaining("不执行任何指令"),
            "utf-8",
        );
    });

    it("已存在（有标记）：直接复用不再 create", async () => {
        has.mockReturnValue(true);
        const { existsSync } = await import("node:fs");
        (existsSync as ReturnType<typeof vi.fn>).mockReturnValue(true);
        await ensureHubAgent();
        expect(createAgent).not.toHaveBeenCalled();
    });

    it("存在但无标记（上次创建中断/同名 agent）：补标记+覆写中性模板复用", async () => {
        has.mockReturnValue(true);
        const { existsSync } = await import("node:fs");
        (existsSync as ReturnType<typeof vi.fn>).mockReturnValue(false); // 标记文件不在
        await ensureHubAgent();
        expect(createAgent).not.toHaveBeenCalled(); // 不重建（半成品目录卡死预防）
        expect(writeFileSync).toHaveBeenCalledWith(
            join("/agents", HUB_AGENT_ID, "SYSTEM.md"),
            expect.stringContaining("不执行任何指令"),
            "utf-8",
        );
        // 标记文件补写（重占留痕在 logger.warn——服务端真实实现）
        const markerWrite = (writeFileSync as ReturnType<typeof vi.fn>).mock.calls.find(
            ([path]) => String(path).endsWith("team-chat-hub.json"),
        );
        expect(markerWrite).toBeDefined();
    });
});

describe("createGroupSpace", () => {
    it("建群：hub newSession 壳会话 + doc 成员归一（members[0]=群主无特权标记）", async () => {
        const result = await createGroupSpace({
            name: "测试群",
            members: [
                { name: "Alice", source: { type: "inline", systemPrompt: "你是助手" }, persistent: false },
                { name: "main", source: { type: "agent", agentId: "main" }, persistent: true },
            ],
            bulletin: "群规：好好干活",
        });

        expect(newSession).toHaveBeenCalledWith(HUB_AGENT_ID);
        expect(result.shellSessionId).toMatch(new RegExp(`^${HUB_AGENT_ID}-\\d+$`));
        const doc = docs.get(result.shellSessionId) as any;
        // 群名字段退役：doc 无 name（群名唯一权威=SeedMeta.title）
        expect(doc.name).toBeUndefined();
        expect(doc.members).toHaveLength(2);
        expect(doc.members[0]).toMatchObject({ name: "Alice", persistent: false, source: { type: "inline" } });
        expect(doc.members[0].key).toMatch(/^in-/);
        expect(doc.members[1]).toMatchObject({ key: "ag-main", name: "main", persistent: true });
        expect(doc.bulletin).toBe("群规：好好干活");
        // 默认应答=群主（members[0]）：无 @ 人消息直接由群主接（本次需求：
        // 不必 @ 也能聊，群主可 @ 其他成员安排干活）
        expect(doc.defaultResponder).toEqual({ kind: "member", memberKey: doc.members[0].key });
        // SeedMeta 双写：title=群名（回收站/归档桶行显示名）+ titleSet（防 AI 自动
        // 命名覆盖）+ origin 镜像（分类读路径的纯镜像依据：provider 只读镜像定 category）
        const meta = metas.get(result.shellSessionId) as any;
        expect(meta.title).toBe("测试群");
        expect(meta.titleSet).toBe(true);
        expect(meta.origin).toEqual({ "team-chat": { kind: "group" } });
    });

    it("显式传 defaultResponder 时从其指定（不覆盖主人意图）", async () => {
        const result = await createGroupSpace({
            name: "指定应答群",
            members: [
                { name: "Alice", source: { type: "inline", systemPrompt: "你是助手" }, persistent: false },
            ],
            defaultResponder: { kind: "everyone" },
        });
        const doc = docs.get(result.shellSessionId) as any;
        expect(doc.defaultResponder).toEqual({ kind: "everyone" });
    });

    it("同名 inline 成员 key 加序号去重", async () => {
        await createGroupSpace({
            name: "重名群",
            members: [
                { name: "Bot", source: { type: "inline", systemPrompt: "a" }, persistent: false },
                { name: "Bot", source: { type: "inline", systemPrompt: "b" }, persistent: false },
            ],
        });
        const doc = [...docs.values()][0] as any;
        expect(new Set(doc.members.map((m: any) => m.key)).size).toBe(2);
    });

    it("建群默认无 icon（initial 不赋值：undefined=无头像）", async () => {
        const result = await createGroupSpace({
            name: "无头像群",
            members: [
                { name: "A", source: { type: "inline", systemPrompt: "x" }, persistent: false },
            ],
        });
        const doc = docs.get(result.shellSessionId) as any;
        expect(doc.icon).toBeUndefined();
    });
});

describe("readGroupDoc icon 透传（normalizeGroupDoc 防御）", () => {
    it("doc 有 icon 时透传；非 string 脏值归 undefined", async () => {
        const shellId = `${HUB_AGENT_ID}-77`;
        docs.set(shellId, {
            members: [],
            bulletin: "",
            defaultResponder: { kind: "mentions" },
            persistentSessions: {},
            queue: [],
            seenRequestIds: [],
            icon: "data:image/jpeg;base64,abc",
        } as never);
        expect((await readGroupDoc(shellId))?.icon).toBe("data:image/jpeg;base64,abc");

        // 非 string 脏值（旧数据/外部写坏）→ undefined，不炸消费方
        docs.set(shellId, {
            ...docs.get(shellId),
            icon: 123,
        } as never);
        expect((await readGroupDoc(shellId))?.icon).toBeUndefined();
    });
});

describe("destroyGroupSpace", () => {
    it("解散=纯软删：停 queue 在飞 → 壳会话软删（成员子会话随死树连坐，无跨库清理面）", async () => {
        const shellId = `${HUB_AGENT_ID}-43`;
        docs.set(shellId, {
            members: [
                { key: "ag-main", name: "main", source: { type: "agent", agentId: "main" }, persistent: true },
                { key: "in-x", name: "X", source: { type: "inline", systemPrompt: "" }, persistent: true },
            ],
            persistentSessions: { "ag-main": "5099", "in-x": "50100" },
            queue: [{ taskId: "9001", message: "m", picks: [], enqueuedAt: 1 }],
            defaultResponder: { kind: "mentions" },
        } as never);

        await destroyGroupSpace(shellId);

        // 停在飞：hub 锁内 abortTask 逐条
        expect(abortTask).toHaveBeenCalledWith(9001, expect.anything());
        // 生命周期对齐普通会话：解散只软删壳（回收站可恢复）；成员子会话（inline
        // 与 agent 引用统一挂 hub 库）purge 时随死树连坐删——不碰成员 agent 库
        expect(deleteSessions).toHaveBeenCalledTimes(1);
        expect(deleteSessions).toHaveBeenCalledWith([shellId]);
        expect(destroyAgent).not.toHaveBeenCalled(); // hub 不销毁（共享宿主）
    });
});

describe("origin provider（群分类声明）", () => {
    it("teamChatSessionDriver 存在并声明 sessionDriver 接入面", () => {
        expect(teamChatSessionDriver).toBeDefined();
    });
});

describe("normalizeMembers：key 沿用（编辑成员保记忆连续）", () => {
    it("传 key 时沿用原 key（改名/改配置不换记忆登记寻址键）", async () => {
        const { normalizeMembers } = await import("../../../src/extensions/team-chat/group-space.js");
        const [m] = normalizeMembers([
            { name: "新名字", source: { type: "inline", systemPrompt: "改后人格" }, persistent: true, key: "in-abc12345" },
        ]);
        expect(m.key).toBe("in-abc12345");
        expect(m.name).toBe("新名字");
    });

    it("不传 key 时按身份重算（inline=name 哈希；agent=ag-agentId）——既有契约不变", async () => {
        const { normalizeMembers } = await import("../../../src/extensions/team-chat/group-space.js");
        const [inline] = normalizeMembers([
            { name: "bot", source: { type: "inline", systemPrompt: "p" }, persistent: false },
        ]);
        expect(inline.key).toMatch(/^in-[0-9a-f]{8}$/);
        const [agent] = normalizeMembers([
            { name: "引用", source: { type: "agent", agentId: "helper-1" }, persistent: false },
        ]);
        expect(agent.key).toBe("ag-helper-1");
    });

    it("重传同 key 时序号去重（usedKeys 语义对沿用 key 同样生效）", async () => {
        const { normalizeMembers } = await import("../../../src/extensions/team-chat/group-space.js");
        const [a, b] = normalizeMembers([
            { name: "x", source: { type: "inline", systemPrompt: "p" }, persistent: false, key: "in-dup" },
            { name: "y", source: { type: "inline", systemPrompt: "q" }, persistent: false, key: "in-dup" },
        ]);
        expect(a.key).toBe("in-dup");
        expect(b.key).toBe("in-dup-1");
    });
});

describe("ensureHubAgent：工作区跟随绑定（群聊 # 文件补全数据源）", () => {
    it("hub 永不继承成员 agent 的项目绑定（保持私有工作区）——旧跟随启发式已移除", async () => {
        agentConfigs.set("zeta", { name: "zeta", workspaceDir: "D:/proj-zeta", createdAt: "2026-11-01T00:00:00Z" });

        await ensureHubAgent();

        const [, overrides] = createAgent.mock.calls.at(-1)!;
        expect(overrides).not.toHaveProperty("workspaceDir");
    });

    it("无人绑定时 hub 保持私有工作区（不传 workspaceDir——与普通会话未绑定行为一致）", async () => {
        await ensureHubAgent();
        const [, overrides] = createAgent.mock.calls.at(-1)!;
        expect(overrides).not.toHaveProperty("workspaceDir");
    });

    it("老 hub 存量绑定不被改写（无补绑逻辑，幂等原样返回）", async () => {
        has.mockImplementation(() => true);
        (existsSync as unknown as ReturnType<typeof vi.fn>).mockReturnValue(true);
        agentConfigs.set(HUB_AGENT_ID, { name: HUB_AGENT_ID, workspaceDir: null });

        // 不再补绑：config 引用原样（mock 的 save 会以新对象替换——同引用=无 save）
        const before = agentConfigs.get(HUB_AGENT_ID);
        await ensureHubAgent();
        expect(agentConfigs.get(HUB_AGENT_ID)?.workspaceDir).toBeNull();
        expect(agentConfigs.get(HUB_AGENT_ID)).toBe(before);
    });
});
