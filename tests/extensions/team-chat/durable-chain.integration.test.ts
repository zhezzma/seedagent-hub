/**
 * team-chat durable 链路集成测试（真 Harness + MemoryStorage + faux provider，
 * subagents/background.test 同构夹具）：POST /groups 建群 → 连发（waiting 链
 * 串行）→ requestId 幂等 → crash resume（在飞中断 → 重开自动续排）→ stop 推进
 * （abort 队首，waiting 后继照常执行不挂死）。
 *
 * sessionOps 以 harness 直连替身接入（与生产 SessionDocReader 同缝：
 * withSessionDocs/withAgentDocs/readBranchEntries/postCustomEntry/
 * newSession=createConversation），调度/事务/子会话所有权/task 链全部真实——
 * 单测 mock 面（turn-task.test 直测相函数）之外的全链验证。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decodeSessionId, encodeSessionId, type ExtensionContext } from "@seedagent/sdk";
import { setTeamChatContext } from "@/extensions/team-chat/ctx.js";

const { wsBroadcastMock } = vi.hoisted(() => ({ wsBroadcastMock: vi.fn() }));
const state = vi.hoisted(() => ({
    dataRoot: "",
    harness: null as null | any,
    runs: [] as string[],
    gateFor: null as string | null,
}));

import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxProvider, fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai/providers/faux";
import type { FauxResponseStep } from "@earendil-works/pi-ai/providers/faux";
import { createRegistry, Harness, MemoryStorage, type Storage } from "@earendil-works/pi-durable";
import { openNodeJsonlStorage } from "@earendil-works/pi-durable/storage/jsonl/node";

const seedConversationSetup = async () => {};
class ResourceLayer { constructor(_opts: unknown) {} }

function installTeamChatCtx() {
    const harnessOf = () => {
        if (!state.harness) throw new Error("[fixture] harness not open");
        return state.harness;
    };
    setTeamChatContext({
        id: "team-chat",
        log: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), agent: vi.fn(), debug: vi.fn() },
        config: { get: () => ({}), update: vi.fn(), host: () => ({ serverPort: 3000, disabledExtensions: [] }) },
        paths: {
            get rootDir() { return state.dataRoot; },
            get dataDir() { return join(state.dataRoot, "extensions", "team-chat"); },
            agentDir: (agentId: string) => join(state.dataRoot, "agents", agentId),
            agentWorkspaceDir: (agentId: string) => join(state.dataRoot, "agents", agentId, "ws"),
        },
        agents: {
            has: (agentId: string) => agentId === "team-chat-hub",
            load: (agentId: string) => agentId === "team-chat-hub"
                ? { id: agentId, name: agentId, defaultProvider: "faux", defaultModel: "faux-1", defaultThinkingLevel: "low" }
                : { id: agentId, name: agentId },
            list: () => ["team-chat-hub"],
            save: vi.fn(),
            create: vi.fn(),
            destroy: vi.fn(),
            getSkills: async () => [],
            getExtensionCatalogGlobal: () => [],
            getGlobalCatalogSnapshot: async () => ({ tools: [], skills: [] }),
        },
        sessions: {
            new: async (agentId: string) => {
                const conv = await harnessOf().createConversation(
                    {
                        ownership: { kind: "ownerless" },
                        agent: { model: { provider: "faux", modelId: "shell-only" }, thinkingLevel: "off" },
                    },
                    CTX,
                );
                return encodeSessionId(agentId, conv.id);
            },
            withSessionDocs: async (sessionId: string, job: (h: unknown, convId: number) => Promise<unknown>) => {
                const decoded = decodeSessionId(sessionId);
                return decoded ? job(harnessOf(), Number(decoded.conversationId)) : undefined;
            },
            withAgentDocs: async (_agentId: string, job: (h: unknown) => Promise<unknown>) => job(harnessOf()),
            branchEntries: async (_agentId: string, convId: number) => {
                const conv = await harnessOf().conversation(convId, CTX);
                return conv ? (await conv.context(CTX)).entries : undefined;
            },
            postCustomEntry: async (_agentId: string, convId: number, kind: string, data?: unknown) => {
                const conv = await harnessOf().conversation(convId, CTX);
                if (!conv) throw new Error(`[fixture] conversation missing: ${convId}`);
                await conv.submit({ type: "write", entry: { kind, data } }, CTX);
            },
            info: async (sessionId: string) => ({ id: sessionId, deleted: false }),
            abort: async (sessionId: string) => {
                const decoded = decodeSessionId(sessionId);
                const conv = decoded ? await harnessOf().conversation(Number(decoded.conversationId), CTX) : undefined;
                if (conv) await conv.abort(CTX);
            },
            deleteMany: vi.fn(),
            list: vi.fn(async () => []),
            patchMeta: async (_tx: unknown, _convId: number, _patch: Record<string, unknown>) => {},
            readMeta: () => undefined,
        },
        events: {
            broadcast: wsBroadcastMock,
            shouldAutoNotify: () => false,
            dispatchNotification: vi.fn(),
        },
        host: {
            contracts: {
                getNoSubsessionExtensionIds: () => ["subagents", "team-chat"],
                getInteractiveTools: async () => ({}),
            },
        },
        models: {
            resolveModel: async () => undefined,
            directCall: async () => ({ text: "" }),
        },
    } as unknown as ExtensionContext);
}
installTeamChatCtx();
beforeEach(() => installTeamChatCtx());

import { TeamGroupDoc } from "@/extensions/team-chat/group-doc.js";
import { HUB_AGENT_ID } from "@/extensions/team-chat/group-space.js";
import { extension } from "@/extensions/team-chat/index.js";
import { createTeamChatRoutes } from "@/extensions/team-chat/server-routes.js";

const CTX: Context = BACKGROUND_CONTEXT;

/** faux 路由：按 prompt 末段（本条消息）里的 msg-N 应答「回-N」。取最后一个
 *  匹配——成员 prompt 含群 transcript 窗口（历史 msg-N 也在场），按首个匹配
 *  会把历史消息当本轮指令（路由错投）。命中门控挂起（仅 abort 信号解围）。 */
const route: FauxResponseStep = async (request, options) => {
    const last = request.messages.findLast((message) => message.role !== "system")!;
    const parts = typeof last.content === "string" ? [{ type: "text" as const, text: last.content }] : last.content;
    const text = parts.flatMap((part: { type: string; text?: string }) => (part.type === "text" ? [part.text ?? ""] : [])).join("");
    const n = [...text.matchAll(/msg-(\d+)/g)].at(-1)?.[1];
    state.runs.push(`run:${n ?? "?"}`);
    if (n && state.gateFor === n) {
        await Promise.race([
            new Promise<never>(() => { /* 永久挂起：只有 abort 信号能解（close/stop 级联） */ }),
            new Promise<never>((_, reject) => {
                options?.signal?.addEventListener("abort", () => reject(new Error("faux gate aborted")), { once: true });
            }),
        ]);
    }
    return fauxAssistantMessage([fauxText(`回-${n ?? "x"}`)]);
};

function pinResourceLayer(): void {
    (global as unknown as Record<symbol, unknown>)[Symbol.for("seedagent.ResourceLayer")] = new ResourceLayer({
        resolve: (agentId: string) => ({
            dataRoot: state.dataRoot,
            codeRoot: join(state.dataRoot, "code"),
            agentDir: join(state.dataRoot, "agents", agentId),
            workspaceDir: join(state.dataRoot, "agents", agentId, "ws"),
        }),
    });
}

async function openHarness(storage: Storage) {
    const models = createModels();
    const faux = fauxProvider();
    models.setProvider(faux.provider);
    faux.setResponses(Array.from({ length: 80 }, () => route));
    const registry = createRegistry();
    registry.install(extension);
    const harness = await Harness.open(storage, {
        models,
        registry,
        // 崩溃/中止路径的被测面是 durable 续排，不是重试策略（resume.test 同款）
        settings: { retry: { enabled: false } },
        conversationCreated: seedConversationSetup,
    }, CTX);
    state.harness = harness;
    harness.resume();
    return harness;
}

const app = createTeamChatRoutes();

async function postJson(path: string, body: unknown, method = "POST") {
    const res = await app.request(path, {
        method,
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
    });
    return res.json() as Promise<{ ok: boolean; payload?: any; error?: string }>;
}

async function createGroup(memberMemory: boolean): Promise<string> {
    const { ok, payload, error } = await postJson("/groups", {
        name: "测试群",
        members: [{ name: "Owner", source: { type: "inline", systemPrompt: "你是群主，简短应答" }, persistent: memberMemory }],
        defaultProvider: "faux",
        defaultModel: "faux-1",
        defaultThinkingLevel: "low",
    });
    if (!ok || !payload?.shellSessionId) throw new Error(`create group failed: ${error ?? JSON.stringify(payload)}`);
    return payload.shellSessionId as string;
}

const send = (sid: string, text: string, requestId?: string) =>
    postJson(`/groups/${sid}/messages`, { text, requestId });

async function until(check: () => Promise<boolean>, ms = 15_000): Promise<boolean> {
    for (let i = 0; i < ms / 100; i += 1) {
        if (await check()) return true;
        await new Promise((resolve) => setTimeout(resolve, 100));
    }
    return await check();
}

const convIdOf = (sid: string) => Number(/-(\d+)$/.exec(sid)![1]);

/** 壳会话 team.* 条目投影（kind+data；ascending——entries 缺省 newest-first）。 */
async function teamEntries(sid: string) {
    const conv = await state.harness.conversation(convIdOf(sid), CTX);
    const page = await conv.entries({ order: "ascending" }, 200, undefined, CTX);
    return page.items
        .filter((entry: any) => entry.kind === "seed.message")
        .map((entry: any) => ({ kind: entry.kind as string, data: entry.data as any }));
}

const userTexts = async (sid: string) =>
    (await teamEntries(sid)).filter((e) => e.data?.role === "user").map((e) => e.data?.content);
const botTexts = async (sid: string) =>
    (await teamEntries(sid)).filter((e) => e.data?.role === "assistant").map((e) => e.data?.content);
const abortedCount = async (sid: string) =>
    (await teamEntries(sid)).filter((e) => e.data?.role === "system" && e.data?.meta?.aborted).length;

async function queueOf(sid: string) {
    const doc = await state.harness.snapshot(TeamGroupDoc, convIdOf(sid), CTX);
    return doc?.queue ?? [];
}

const teamStateEvents = () => wsBroadcastMock.mock.calls
    .map((call: any[]) => (call[0]?.event === "ext.team_state" ? call[0] : call[1]?.event === "ext.team_state" ? call[1] : undefined))
    .filter((evt: any) => evt !== undefined)
    .map((evt: any) => evt.data?.busy as boolean);

describe("team-chat durable 链路（真 Harness + MemoryStorage）", () => {
    let dataRoot = "";
    let openHarnesses: any[] = [];

    beforeEach(() => {
        wsBroadcastMock.mockClear();
        state.runs = [];
        state.gateFor = null;
        state.harness = null;
        dataRoot = mkdtempSync(join(tmpdir(), "seedagent-tc-durable-"));
        state.dataRoot = dataRoot;
        // hub 标记文件（ensureHubAgent 复用路径：has=true + 标记在 → 不重建）
        const hubDir = join(dataRoot, "agents", HUB_AGENT_ID);
        mkdirSync(hubDir, { recursive: true });
        writeFileSync(join(hubDir, "team-chat-hub.json"), JSON.stringify({ managedBy: "team-chat", createdAt: 1 }), "utf-8");
        pinResourceLayer();
        openHarnesses = [];
   });

    afterEach(async () => {
        for (const harness of openHarnesses.splice(0)) {
            await harness.close(CTX).catch(() => { /* 已 close/失败句柄兜底 */ });
        }
        state.harness = null;
        if (dataRoot.startsWith(join(tmpdir(), "seedagent-tc-durable-"))) {
            rmSync(dataRoot, { recursive: true, force: true });
        }
    });

    it("连发串行：三条人消息按 waiting 链排队，回复按序落位、无交错无双跑", async () => {
        const harness = openHarnesses[0] = await openHarness(new MemoryStorage());
        const sid = await createGroup(true); // persistent:true——长活锚+登记+复用全链
        await send(sid, "msg-1");
        await send(sid, "msg-2");
        await send(sid, "msg-3");

        expect(await until(async () => (await botTexts(sid)).join("|") === "回-1|回-2|回-3")).toBe(true);
        expect(await userTexts(sid)).toEqual(["msg-1", "msg-2", "msg-3"]);
        // 成员 run 恰三次、按序（t2 的 run 必在 t1 终态后——waiting 链串行）
        expect(state.runs).toEqual(["run:1", "run:2", "run:3"]);
        expect(await queueOf(sid)).toHaveLength(0);
        expect(teamStateEvents().at(-1)).toBe(false);
        // 终态携带 childSessions（v7.3 任务历史/轨迹数据面）：persistent 成员的
        // 长活会话映射留在 outcome——历史任务可追执行轨迹
        const taskPage = await harness.commit(
            (tx) => tx.scanTasks({ conversationId: convIdOf(sid) as never, kind: "seed.team-chat.turn" }, 10, undefined),
            CTX,
        );
        const first = taskPage.items[0] as any;
        expect(first.state.outcome.result?.childSessions).toMatchObject({
            [first.input.picks[0]]: expect.stringMatching(/^team-chat-hub-\d+$/),
        });
        // TeamGroupDoc 单一真相源直证：persistent 成员子会话模型=群默认（faux/faux-1+low），
        // 不是壳定格值（shell-only/off）——权威回刷每回合从 TeamGroupDoc 下发
        const childSid = first.state.outcome.result.childSessions[first.input.picks[0]] as string;
        const childConv = await harness.conversation(Number(childSid.split("-").pop()), CTX);
        const childAgent = childConv && await (childConv as any).agent(CTX);
        expect(childAgent?.model).toEqual({ provider: "faux", modelId: "faux-1" });
        expect(childAgent?.thinkingLevel).toBe("low");
        await harness.close(CTX);
    }, 30_000);

    it("requestId 幂等：同键重发 deduped，不双跑不双投", async () => {
        const harness = openHarnesses[0] = await openHarness(new MemoryStorage());
        const sid = await createGroup(false);
        expect((await send(sid, "msg-1", "dup-1")).payload).toMatchObject({ dispatched: true });
        expect((await send(sid, "msg-1", "dup-1")).payload).toMatchObject({ dispatched: true, deduped: true });

        expect(await until(async () => (await botTexts(sid)).length === 1)).toBe(true);
        expect(await userTexts(sid)).toEqual(["msg-1"]); // 第二发不落历史
        expect(state.runs).toEqual(["run:1"]);           // 不双跑
        await harness.close(CTX);
    }, 30_000);

    it("crash resume：在飞回合 close 中断 → 重开自动续排，双回合照常完成且不双投", async () => {
        // JsonlStorage（文件态）：MemoryStorage.close 永久封存不可重开；crash
        // 语义需要「关柄后状态仍在」的存储（生产 SQLite 同性质）
        const storage = await openNodeJsonlStorage(join(dataRoot, "db"), CTX);
        let harness = await openHarness(storage);
        const sid = await createGroup(false);
        state.gateFor = "1"; // msg-1 的成员 run 挂起（在飞窗口）
        await send(sid, "msg-1");
        await send(sid, "msg-2");
        expect(await until(() => state.runs.includes("run:1"))).toBe(true);
        expect(await queueOf(sid)).toHaveLength(2);

        // crash：close 信号中断在飞调用（任务回写 pending+checkpoint，非优雅收尾）。
        // 重开 = 新 storage 句柄重读同一目录（磁盘态持续；生产 SQLite 重启同性质）
        await harness.close(CTX);
        state.gateFor = null;

        // 重开：换柄（sessionOps 替身跟随 state.harness），队列自动续排
        harness = openHarnesses[0] = await openHarness(await openNodeJsonlStorage(join(dataRoot, "db"), CTX));
        expect(await until(async () => (await botTexts(sid)).join("|") === "回-1|回-2", 30_000)).toBe(true);
        // 不双投：人消息两条、每回合恰一条回复（postedKeys/childIdByKey 幂等）；等待任务收尾出队
        expect(await userTexts(sid)).toEqual(["msg-1", "msg-2"]);
        expect(await until(async () => (await queueOf(sid)).length === 0, 5_000)).toBe(true);
        await harness.close(CTX);
    }, 60_000);

    it("stop 推进：abort 队首在飞回合，waiting 后继照常执行（不挂死）", async () => {
        const harness = openHarnesses[0] = await openHarness(new MemoryStorage());
        const sid = await createGroup(false);
        state.gateFor = "1";
        await send(sid, "msg-1");
        await send(sid, "msg-2");
        expect(await until(() => state.runs.includes("run:1"))).toBe(true);

        expect((await postJson(`/groups/${sid}/stop`, {})).payload).toMatchObject({ stopped: true });

        // 后继回合照常完成；被停回合无成功回复，只有一条中止对账行
        expect(await until(async () => (await botTexts(sid)).join("|") === "回-2", 20_000)).toBe(true);
        expect(await abortedCount(sid)).toBe(1);
        expect(await userTexts(sid)).toEqual(["msg-1", "msg-2"]);
        expect(await queueOf(sid)).toHaveLength(0);
        // 广播线：abort 后 busy=true（后继在队）→ 收尾 busy=false
        const events = teamStateEvents();
        expect(events).toContain(true);
        expect(events.at(-1)).toBe(false);
        await harness.close(CTX);
    }, 45_000);

    it("任务历史 GET 面：列表新→旧 + limit 分页 cursor 真回传 + 成员轨迹 + 非群会话 404 零写入", async () => {
        const harness = openHarnesses[0] = await openHarness(new MemoryStorage());
        const sid = await createGroup(false);
        await send(sid, "msg-1");
        await send(sid, "msg-2");
        expect(await until(async () => (await botTexts(sid)).join("|") === "回-1|回-2")).toBe(true);

        // 列表：新→旧（msg-2 在前）；活/终态投影字段在场
        const list1 = (await postJson(`/groups/${sid}/tasks`, undefined, "GET")).payload;
        expect(list1.tasks.map((t: any) => t.message)).toEqual(["msg-2", "msg-1"]);
        expect(list1.tasks[0]).toMatchObject({ status: "terminal", outcome: "completed" });
        expect(list1.tasks.every((t: any) => Array.isArray(t.picks) && t.picks.length === 1)).toBe(true);

        // 分页：limit=1 + nextCursor 真回传续页
        const page1 = (await postJson(`/groups/${sid}/tasks?limit=1`, undefined, "GET")).payload;
        expect(page1.tasks).toHaveLength(1);
        expect(page1.nextCursor).toBeDefined();
        const page2 = (await postJson(
            `/groups/${sid}/tasks?limit=1&cursor=${encodeURIComponent(JSON.stringify(page1.nextCursor))}`,
            undefined, "GET")).payload;
        expect(page2.tasks[0].message).toBe("msg-1");

        // 详情 + 成员轨迹：终态 outcome.childSessions 寻址，摄平侧车形状
        const detail = (await postJson(`/groups/${sid}/tasks/${page1.tasks[0].taskId}`, undefined, "GET")).payload;
        const member = detail.members.find((m: any) => m.childSession);
        expect(member).toBeDefined();
        const memberKey = member.key;
        const trace = (await postJson(
            `/groups/${sid}/tasks/${page1.tasks[0].taskId}/trace/${memberKey}`, undefined, "GET")).payload;
        expect(trace.total).toBeGreaterThanOrEqual(2);
        expect(trace.entries.every((e: any) => e.kind === "entry" && e.type === "message")).toBe(true);

        // 非群 hub 会话：GET 404 且不凭空建群 doc（评审 I-1 回归——真 Harness）
        const plainConvRec = await harness.createConversation({ ownership: { kind: "ownerless" } }, CTX);
        const plainSid = encodeSessionId(HUB_AGENT_ID, plainConvRec.id);
        expect((await postJson(`/groups/${plainSid}/tasks`, undefined, "GET")).ok).toBe(false);
        expect(await harness.snapshot(TeamGroupDoc, plainConvRec.id, CTX)).toBeUndefined();
        await harness.close(CTX);
    }, 45_000);
});
