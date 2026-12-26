/**
 * 子代理轨迹只读路由：经 sessionOps.withSessionDocs 直读 durable SQLite
 * （SubagentProfile + conversation.entries() + LiveDoc），增量游标 offset/total
 * 与实时 SSE 推送（ext.subagent_trace）同源。
 */
import { Hono } from "hono";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { CompactionEntry, defineDoc, InboxDoc, LiveDoc, type ConversationId, type EntryRecord, type RunFailure } from "@earendil-works/pi-durable";
import type { ExtensionContext } from "@seedagent/sdk";
import { setSubagentContext } from "@/extensions/subagents/ctx.js";
import { SubagentProfile, type SubagentProfileState } from "@/extensions/subagents/subagent-docs.js";

const SeedMeta = defineDoc<{ title?: string; ownerSessionId?: string | number }>({
    kind: "seed.meta",
    version: 1,
    scope: "conversation",
    history: "latest",
    initial: () => ({}),
    checkpointWhen: () => false,
});

interface FakeSubagentConv {
    id: number;
    profile?: SubagentProfileState;
    live?: { run?: unknown; runFailure?: Pick<RunFailure, "reason"> };
    inbox?: { items: { mode: "followUp" }[] };
    promoteOnSnapshot?: boolean;
    /** 时间正序（模拟真实对话顺序）；entries() 按 pi-durable 约定倒序翻页返回 */
    entries: EntryRecord[];
}

const { state } = vi.hoisted(() => ({
    state: {
        validSessions: new Set<string>(),
        missingAgentSessions: new Map<string, string>(),
        parentMetas: new Map<number, Record<string, unknown>>(),
        conversations: new Map<number, FakeSubagentConv>(),
        conversationCalls: 0,
        entriesCalls: 0,
    },
}));

beforeEach(() => {
    setSubagentContext({
        id: "subagents",
        log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
        sessions: {
            readMeta: (tx: unknown, id: ConversationId) => state.parentMetas.get(Number(id)),
            withSessionDocs: vi.fn(async (sessionId: string, fn: (harness: unknown, rootId: ConversationId) => Promise<unknown>) => {
                const missingPath = state.missingAgentSessions.get(sessionId);
                if (missingPath !== undefined) {
                    throw new Error(`Agent config not found: ${missingPath}`);
                }
                if (!state.validSessions.has(sessionId)) return undefined;
                const harness = {
                    commit: async (txFn: (tx: unknown) => Promise<unknown>) => {
                        const all = [...state.conversations.values()].map((c) => ({
                            id: c.id as ConversationId,
                            ...(c.profile ? { owner: { conversationId: 1 as ConversationId, taskId: 1 } } : {}),
                        }));
                        return txFn({
                            scanConversations: async (_q: unknown, _limit: number, _cursor: unknown) => ({
                                items: all,
                                next: undefined,
                            }),
                        });
                    },
                    snapshot: async (token: unknown, id: ConversationId) => {
                        if (token === SeedMeta || (token as { definition?: { kind?: string } })?.definition?.kind === "seed.meta") {
                            return state.parentMetas.get(Number(id));
                        }
                        const conv = state.conversations.get(Number(id));
                        if (!conv) return undefined;
                        if (token === SubagentProfile) return conv.profile;
                        if (token === LiveDoc || token === InboxDoc) {
                            const value = token === LiveDoc ? conv.live : conv.inbox;
                            if (conv.promoteOnSnapshot) {
                                conv.promoteOnSnapshot = false;
                                // Simulate the native atomic queue -> run commit between HTTP snapshots.
                                conv.inbox = { items: [] };
                                conv.live = { run: { id: "promoted" } };
                            }
                            return value;
                        }
                        return undefined;
                    },
                    conversation: async (id: ConversationId) => {
                        state.conversationCalls += 1;
                        const conv = state.conversations.get(Number(id));
                        if (!conv) return undefined;
                        return {
                            entries: async (_q: unknown, _limit: number, _cursor: unknown) => {
                                state.entriesCalls += 1;
                                return {
                                    items: [...conv.entries].reverse(),
                                    next: undefined,
                                };
                            },
                        };
                    },
                };
                return fn(harness, 1 as ConversationId);
            }),
        },
        config: { get: () => ({}), update: vi.fn() },
    } as unknown as ExtensionContext);
});

vi.mock("@/extensions/subagents/executor.js", async (importOriginal) => {
    const actual = await importOriginal<typeof import("@/extensions/subagents/executor.js")>();
    return {
        ...actual,
        getLiveSubagentTraceStatus: vi.fn(() => undefined),
    };
});
vi.mock("@/extensions/subagents/background.js", () => ({
    listBackgroundAgents: vi.fn(),
    stopBackgroundAgent: vi.fn(),
}));
vi.mock("@/extensions/subagents/child-config.js", () => ({
    getSubagentConfig: vi.fn(),
    putSubagentConfig: vi.fn(),
}));

import { createSubagentTraceRoutes } from "@/extensions/subagents/server-routes.js";
import { getSubagentConfig, putSubagentConfig } from "@/extensions/subagents/child-config.js";

const PARENT = "coder-1";
const OTHER_PARENT = "coder-2";
const SUB_ID = 42;
const SUB = String(SUB_ID);

function request(app: Hono, path: string, init?: RequestInit): Promise<Response> {
    return app.request(path, init);
}

function makeProfile(parentSessionId: string, subagentId = "researcher"): SubagentProfileState {
    return {
        parentSessionId,
        parentAgentId: "coder",
        subagentId,
        slot: "single",
        name: "Researcher",
        systemPrompt: "",
        skills: { type: "none" },
    };
}

function makeEntry(id: number, message: Record<string, unknown>): EntryRecord {
    return { id: id as never, conversationId: SUB_ID as never, kind: "pi.message", model: [message as never] };
}

beforeEach(() => {
    state.validSessions.clear();
    state.validSessions.add(PARENT);
    state.missingAgentSessions.clear();
    state.parentMetas.clear();
    state.parentMetas.set(1, { createdAt: 1000 });
    state.conversations.clear();
    state.conversationCalls = 0;
    state.entriesCalls = 0;
});

describe("GET /sessions/:sessionId/subagents/:subId", () => {
    it("background status remains running across native queue promotion between snapshots", async () => {
        const fixture = (): FakeSubagentConv => ({
            id: SUB_ID,
            profile: { ...makeProfile(PARENT), slot: "bg:anchor" },
            inbox: { items: [{mode:"followUp"}] },
            promoteOnSnapshot: true,
            entries: [makeEntry(1,{role:"user",content:[{type:"text",text:"q"}]}),
                makeEntry(2,{role:"assistant",content:[{type:"text",text:"a"}],stopReason:"endTurn"})],
        });
        state.conversations.set(SUB_ID,fixture());
        const app=createSubagentTraceRoutes();
        const detail=await request(app,`/sessions/${PARENT}/subagents/${SUB}`);
        expect((await detail.json()).payload).toMatchObject({status:"running",done:false,turns:1});
        state.conversations.set(SUB_ID,fixture());
        const list=await request(app,`/sessions/${PARENT}/subagents`);
        expect((await list.json()).payload.subagents).toEqual(expect.arrayContaining([expect.objectContaining({running:true,status:"running"})]));
    });

    it("直读 durable SQLite：过滤空 model 条目，offset/total 按消息 entry 计数", async () => {
        const userMsg = { role: "user", content: [{ type: "text", text: "hi" }], timestamp: 1000 };
        const assistantMsg = { role: "assistant", content: [{ type: "text", text: "ok" }], stopReason: "endTurn", timestamp: 2000 };
        state.conversations.set(SUB_ID, {
            id: SUB_ID,
            profile: makeProfile(PARENT),
            entries: [
                makeEntry(1, userMsg),
                { id: 2 as never, conversationId: SUB_ID as never, kind: "seed.display", model: [] },
                makeEntry(3, assistantMsg),
            ],
        });

        const res = await request(createSubagentTraceRoutes(), `/sessions/${PARENT}/subagents/${SUB}`);
        const body = await res.json();
        expect(res.status).toBe(200);
        expect(body.ok).toBe(true);
        expect(body.payload.sessionId).toBe(PARENT);
        expect(body.payload.subagentSessionId).toBe(SUB);
        expect(body.payload.total).toBe(2);
        expect(body.payload.entries).toEqual([
            { kind: "entry", type: "message", message: userMsg },
            { kind: "entry", type: "message", message: assistantMsg },
        ]);
        expect(body.payload.status).toBe("completed");
        expect(body.payload.done).toBe(true);
        expect(body.payload.turns).toBe(1);

        // offset=1：跳过首条，返回第二条
        const res2 = await request(createSubagentTraceRoutes(), `/sessions/${PARENT}/subagents/${SUB}?offset=1`);
        const body2 = await res2.json();
        expect(body2.payload.total).toBe(2);
        expect(body2.payload.entries).toEqual([{ kind: "entry", type: "message", message: assistantMsg }]);
    });

    it.each([false, true])("压缩摘要不是用户输入（存在真实未回复输入：%s）", async (pending) => {
        const input = makeEntry(1, { role: "user", content: "task", timestamp: 1000 });
        const answer = makeEntry(2, { role: "assistant", content: [{ type: "text", text: "ok" }], stopReason: "endTurn", timestamp: 2000 });
        const summary = {
            ...makeEntry(4, { role: "user", content: "context summary", timestamp: 4000 }),
            kind: CompactionEntry.kind,
            head: answer.id,
            data: { reason: "threshold" },
        };
        state.conversations.set(SUB_ID, {
            id: SUB_ID,
            profile: makeProfile(PARENT),
            entries: [input, answer, ...(pending ? [makeEntry(3, { role: "user", content: "follow-up", timestamp: 3000 })] : []), summary],
        });
        const res = await request(createSubagentTraceRoutes(), `/sessions/${PARENT}/subagents/${SUB}`);
        expect((await res.json()).payload).toMatchObject({
            status: pending ? "interrupted" : "completed", done: true, turns: 1, total: pending ? 4 : 3,
        });
    });

    it("状态派生：实时内存态优先，缺失时从 LiveDoc 与 durable 条目兜底（running / completed / error / aborted / interrupted）", async () => {
        // running (LiveDoc.run present)
        state.conversations.set(SUB_ID, {
            id: SUB_ID,
            profile: makeProfile(PARENT),
            live: { run: { id: "r1" } },
            entries: [makeEntry(1, { role: "user", content: [{ type: "text", text: "q" }], timestamp: 100 })],
        });
        const resRun = await request(createSubagentTraceRoutes(), `/sessions/${PARENT}/subagents/${SUB}`);
        expect((await resRun.json()).payload).toMatchObject({ status: "running", done: false, turns: 0 });

        // error (stopReason=error)
        state.conversations.set(SUB_ID, {
            id: SUB_ID,
            profile: makeProfile(PARENT),
            entries: [
                makeEntry(1, { role: "user", content: [{ type: "text", text: "q" }], timestamp: 100 }),
                makeEntry(2, { role: "assistant", content: [], stopReason: "error", errorMessage: "boom", timestamp: 200 }),
            ],
        });
        const resErr = await request(createSubagentTraceRoutes(), `/sessions/${PARENT}/subagents/${SUB}`);
        expect((await resErr.json()).payload).toMatchObject({ status: "error", done: true, turns: 1 });

        // aborted (stopReason=aborted)
        state.conversations.set(SUB_ID, {
            id: SUB_ID,
            profile: makeProfile(PARENT),
            entries: [
                makeEntry(1, { role: "user", content: [{ type: "text", text: "q" }], timestamp: 100 }),
                makeEntry(2, { role: "assistant", content: [], stopReason: "aborted", timestamp: 200 }),
            ],
        });
        const resAbort = await request(createSubagentTraceRoutes(), `/sessions/${PARENT}/subagents/${SUB}`);
        expect((await resAbort.json()).payload).toMatchObject({ status: "aborted", done: true, turns: 1 });

        // interrupted (pending user input, no live run)
        state.conversations.set(SUB_ID, {
            id: SUB_ID,
            profile: makeProfile(PARENT),
            entries: [makeEntry(1, { role: "user", content: [{ type: "text", text: "q" }], timestamp: 100 })],
        });
        const resInt = await request(createSubagentTraceRoutes(), `/sessions/${PARENT}/subagents/${SUB}`);
        expect((await resInt.json()).payload).toMatchObject({ status: "interrupted", done: true, turns: 0 });

        // live memory status overrides durable fallback
        const { getLiveSubagentTraceStatus } = await import("@/extensions/subagents/executor.js");
        vi.mocked(getLiveSubagentTraceStatus).mockReturnValueOnce({
            status: "thinking",
            done: false,
            turns: 2,
            updatedAt: Date.now(),
        });
        const fromLive = await request(createSubagentTraceRoutes(), `/sessions/${PARENT}/subagents/${SUB}`);
        expect(fromLive.status).toBe(200);
        expect((await fromLive.json()).payload).toMatchObject({ status: "thinking", done: false, turns: 2 });
    });

    it("离线状态派生：优先消费 LiveDoc.runFailure，且多轮未答 user 优先于上一轮 assistant stopReason", async () => {
        // 1) LiveDoc.runFailure.reason === "aborted" → aborted（即使无新 assistant 条目）
        state.conversations.set(SUB_ID, {
            id: SUB_ID,
            profile: makeProfile(PARENT),
            live: { runFailure: { reason: "aborted" } },
            entries: [
                makeEntry(1, { role: "user", content: [{ type: "text", text: "r1" }], timestamp: 100 }),
                makeEntry(2, { role: "assistant", content: [{ type: "text", text: "ok" }], stopReason: "endTurn", timestamp: 200 }),
                makeEntry(3, { role: "user", content: [{ type: "text", text: "r2" }], timestamp: 300 }),
            ],
        });
        expect((await (await request(createSubagentTraceRoutes(), `/sessions/${PARENT}/subagents/${SUB}`)).json()).payload)
            .toMatchObject({ status: "aborted", done: true, turns: 1 });

        // 2) LiveDoc.runFailure 故障原因（model_error/no_model/faulted/orphaned/restart_limit/turn_limit）→ error
        for (const reason of ["model_error", "no_model", "faulted", "orphaned", "restart_limit", "turn_limit"] as const) {
            state.conversations.set(SUB_ID, {
                id: SUB_ID,
                profile: makeProfile(PARENT),
                live: { runFailure: { reason } },
                entries: [
                    makeEntry(1, { role: "user", content: [{ type: "text", text: "r1" }], timestamp: 100 }),
                    makeEntry(2, { role: "assistant", content: [{ type: "text", text: "ok" }], stopReason: "endTurn", timestamp: 200 }),
                ],
            });
            const res = await request(createSubagentTraceRoutes(), `/sessions/${PARENT}/subagents/${SUB}`);
            expect((await res.json()).payload).toMatchObject({ status: "error", done: true, turns: 1 });
        }

        // 3) LiveDoc.runFailure.reason === "interrupted" → interrupted
        state.conversations.set(SUB_ID, {
            id: SUB_ID,
            profile: makeProfile(PARENT),
            live: { runFailure: { reason: "interrupted" } },
            entries: [
                makeEntry(1, { role: "user", content: [{ type: "text", text: "r1" }], timestamp: 100 }),
                makeEntry(2, { role: "assistant", content: [{ type: "text", text: "ok" }], stopReason: "endTurn", timestamp: 200 }),
            ],
        });
        expect((await (await request(createSubagentTraceRoutes(), `/sessions/${PARENT}/subagents/${SUB}`)).json()).payload)
            .toMatchObject({ status: "interrupted", done: true, turns: 1 });

        // 4) LiveDoc.runFailure.reason === "nothing_to_answer" → 非故障，回落条目派生（completed）
        state.conversations.set(SUB_ID, {
            id: SUB_ID,
            profile: makeProfile(PARENT),
            live: { runFailure: { reason: "nothing_to_answer" } },
            entries: [
                makeEntry(1, { role: "user", content: [{ type: "text", text: "r1" }], timestamp: 100 }),
                makeEntry(2, { role: "assistant", content: [{ type: "text", text: "ok" }], stopReason: "endTurn", timestamp: 200 }),
            ],
        });
        expect((await (await request(createSubagentTraceRoutes(), `/sessions/${PARENT}/subagents/${SUB}`)).json()).payload)
            .toMatchObject({ status: "completed", done: true, turns: 1 });

        // 5) live.run 在场时优先于 runFailure（同提交续跑场景）
        state.conversations.set(SUB_ID, {
            id: SUB_ID,
            profile: makeProfile(PARENT),
            live: { run: { id: "r2" }, runFailure: { reason: "model_error" } },
            entries: [makeEntry(1, { role: "user", content: [{ type: "text", text: "r1" }], timestamp: 100 })],
        });
        expect((await (await request(createSubagentTraceRoutes(), `/sessions/${PARENT}/subagents/${SUB}`)).json()).payload)
            .toMatchObject({ status: "running", done: false, turns: 0 });

        // 6) 多轮优先级修正：无 runFailure 时，上一轮 assistant 为 error/aborted，但末轮 user 未获回复 → interrupted（不误判为上轮 stopReason）
        for (const prevStop of ["error", "aborted", "endTurn"] as const) {
            state.conversations.set(SUB_ID, {
                id: SUB_ID,
                profile: makeProfile(PARENT),
                entries: [
                    makeEntry(1, { role: "user", content: [{ type: "text", text: "r1" }], timestamp: 100 }),
                    makeEntry(2, { role: "assistant", content: [], stopReason: prevStop, timestamp: 200 }),
                    makeEntry(3, { role: "user", content: [{ type: "text", text: "r2-pending" }], timestamp: 300 }),
                ],
            });
            const res = await request(createSubagentTraceRoutes(), `/sessions/${PARENT}/subagents/${SUB}`);
            expect((await res.json()).payload).toMatchObject({ status: "interrupted", done: true, turns: 1 });
        }
    });
});

describe("GET /sessions/:sessionId/subagents", () => {
    it("Q15: 只列出归属当前 parentSessionId 的轻量元数据（SubagentProfile + LiveDoc），按 id 升序且绝不翻页读取消息条目", async () => {
        state.conversations.set(11, {
            id: 11,
            profile: {
                ...makeProfile(PARENT, "second"),
                name: "Second Agent",
                slot: "slot-2",
                parentConversationId: "1",
                resumedFrom: "10",
            },
            live: { run: { id: "r-live" } },
            entries: [makeEntry(2, { role: "user", content: "b", timestamp: 2000 })],
        });
        state.conversations.set(10, {
            id: 10,
            profile: {
                ...makeProfile(PARENT, "first"),
                name: "First Agent",
                slot: "slot-1",
            },
            entries: [makeEntry(1, { role: "user", content: "a", timestamp: 5000 })],
        });
        // 其他主会话的子代理与非子代理会话不得混入
        state.conversations.set(12, {
            id: 12,
            profile: makeProfile(OTHER_PARENT, "foreign"),
            entries: [makeEntry(3, { role: "user", content: "c", timestamp: 3000 })],
        });
        state.conversations.set(13, {
            id: 13,
            entries: [makeEntry(4, { role: "user", content: "root", timestamp: 1000 })],
        });

        const res = await request(createSubagentTraceRoutes(), `/sessions/${PARENT}/subagents`);
        const body = await res.json();
        expect(res.status).toBe(200);
        expect(body.payload.subagents).toEqual([
            {
                subagentSessionId: "10",
                file: "durable:10",
                subagentId: "first",
                name: "First Agent",
                slot: "slot-1",
                running: false,
            },
            {
                subagentSessionId: "11",
                file: "durable:11",
                subagentId: "second",
                name: "Second Agent",
                slot: "slot-2",
                running: true,
                status: "running",
                parentConversationId: "1",
                resumedFrom: "10",
            },
        ]);
        // Q15 核心不变量：列表端点不得触达 conversation.entries 翻页扫描
        expect(state.conversationCalls).toBe(0);
        expect(state.entriesCalls).toBe(0);
    });

    it("Q15: 轻量状态派生支持内存 liveStatus 与 LiveDoc.runFailure，且不触发条目翻页", async () => {
        state.conversations.set(20, {
            id: 20,
            profile: makeProfile(PARENT, "aborted-agent"),
            live: { runFailure: { reason: "aborted" } },
            entries: [],
        });
        state.conversations.set(21, {
            id: 21,
            profile: makeProfile(PARENT, "failed-agent"),
            live: { runFailure: { reason: "model_error" } },
            entries: [],
        });
        state.conversations.set(22, {
            id: 22,
            profile: makeProfile(PARENT, "interrupted-agent"),
            live: { runFailure: { reason: "interrupted" } },
            entries: [],
        });
        state.conversations.set(23, {
            id: 23,
            profile: makeProfile(PARENT, "mem-live-agent"),
            entries: [],
        });

        const { getLiveSubagentTraceStatus } = await import("@/extensions/subagents/executor.js");
        vi.mocked(getLiveSubagentTraceStatus).mockImplementation((_sid, subId) =>
            subId === "23"
                ? { status: "thinking", done: false, turns: 2, updatedAt: Date.now() }
                : undefined,
        );

        try {
            const res = await request(createSubagentTraceRoutes(), `/sessions/${PARENT}/subagents`);
            const body = await res.json();
            expect(res.status).toBe(200);
            expect(body.payload.subagents).toEqual([
                expect.objectContaining({ subagentSessionId: "20", running: false, status: "aborted" }),
                expect.objectContaining({ subagentSessionId: "21", running: false, status: "error" }),
                expect.objectContaining({ subagentSessionId: "22", running: false, status: "interrupted" }),
                expect.objectContaining({ subagentSessionId: "23", running: true, status: "thinking" }),
            ]);
            expect(state.conversationCalls).toBe(0);
            expect(state.entriesCalls).toBe(0);
        } finally {
            vi.mocked(getLiveSubagentTraceStatus).mockImplementation(() => undefined);
        }
    });
});

describe("边界与防御（轨迹路由）", () => {
    it("非法/不存在 sessionId → 404；非正整数 subId 或跨主会话 subId → 404", async () => {
        for (const bad of ["..%2F..%2Fetc", "a/b", "no-such-session"]) {
            const res = await request(createSubagentTraceRoutes(), `/sessions/${encodeURIComponent(bad)}/subagents`);
            expect(res.status).toBe(404);
        }
        for (const badSub of ["unknown-child", "0", "-1", "042", "1.5"]) {
            const res = await request(createSubagentTraceRoutes(), `/sessions/${PARENT}/subagents/${badSub}`);
            expect(res.status).toBe(404);
        }
        // 属于其他主会话的 subId：跨主会话隔离 → 404
        state.conversations.set(99, { id: 99, profile: makeProfile(OTHER_PARENT), entries: [] });
        const cross = await request(createSubagentTraceRoutes(), `/sessions/${PARENT}/subagents/99`);
        expect(cross.status).toBe(404);
    });

    it("缺失 Agent（Agent config not found）折叠为 404 且绝不泄露服务端绝对路径", async () => {
        const ghostSession = "ghost-1";
        const secretPath = "/root/.seedagent/agents/ghost/settings.json";
        state.missingAgentSessions.set(ghostSession, secretPath);

        const listRes = await request(createSubagentTraceRoutes(), `/sessions/${ghostSession}/subagents`);
        expect(listRes.status).toBe(404);
        const listText = await listRes.text();
        expect(listText).not.toContain(secretPath);
        expect(listText).not.toContain("Agent config not found");

        const traceRes = await request(createSubagentTraceRoutes(), `/sessions/${ghostSession}/subagents/${SUB}`);
        expect(traceRes.status).toBe(404);
        const traceText = await traceRes.text();
        expect(traceText).not.toContain(secretPath);
        expect(traceText).not.toContain("Agent config not found");
    });

    it("GET /sessions/:sessionId/subagents：父会话 SeedMeta 不存在时返回 404（绝不返回 200 空列表）", async () => {
        // PARENT 在 validSessions 中（agent 存在、sessionId 编码合法），但 rootId 无 SeedMeta
        state.parentMetas.clear();
        const res = await request(createSubagentTraceRoutes(), `/sessions/${PARENT}/subagents`);
        expect(res.status).toBe(404);
        const body = await res.json();
        expect(body.ok).toBe(false);
    });

    it("offset 边界：负数/NaN 钳 0；超大 offset 空 entries 但 total 全量", async () => {
        state.conversations.set(SUB_ID, {
            id: SUB_ID,
            profile: makeProfile(PARENT),
            entries: [
                makeEntry(1, { role: "user", content: "e1", timestamp: 10 }),
                makeEntry(2, { role: "assistant", content: [], stopReason: "endTurn", timestamp: 20 }),
            ],
        });
        for (const q of ["-5", "abc", ""]) {
            const res = await request(createSubagentTraceRoutes(), `/sessions/${PARENT}/subagents/${SUB}?offset=${q}`);
            const body = await res.json();
            expect(body.payload.total).toBe(2);
            expect(body.payload.entries).toHaveLength(2);
        }
        const res = await request(createSubagentTraceRoutes(), `/sessions/${PARENT}/subagents/${SUB}?offset=99`);
        const body = await res.json();
        expect(body.payload.total).toBe(2);
        expect(body.payload.entries).toEqual([]);
    });
});

describe("HTTP 控制面（GET /background / POST stop）", () => {
    it("GET /background：非法会话 id → 404；正常 → 透传 mock 清单", async () => {
        const { listBackgroundAgents } = await import("@/extensions/subagents/background.js");
        const mocked = vi.mocked(listBackgroundAgents);
        mocked.mockResolvedValueOnce(undefined);
        const bad = await request(createSubagentTraceRoutes(), `/sessions/bad..id../background`);
        expect(bad.status).toBe(404);

        mocked.mockResolvedValueOnce([
            { name: "bg-1", subagentId: "researcher", conversationId: "42", status: "completed", task: "t", lastActivityAt: 1 },
        ] as any);
        const ok = await request(createSubagentTraceRoutes(), `/sessions/${PARENT}/background`);
        const body = await ok.json();
        expect(ok.status).toBe(200);
        expect(body.payload.agents).toHaveLength(1);
        expect(body.payload.agents[0].name).toBe("bg-1");
    });

    it("POST /background/:name/stop：ok:false → 404；ok:true → 回带停止后清单", async () => {
        const { stopBackgroundAgent } = await import("@/extensions/subagents/background.js");
        const mocked = vi.mocked(stopBackgroundAgent);
        mocked.mockResolvedValueOnce({ ok: false, message: "没有名为 x 的后台子代理" });
        const bad = await request(createSubagentTraceRoutes(), `/sessions/${PARENT}/background/x/stop`, { method: "POST" });
        expect(bad.status).toBe(404);

        mocked.mockResolvedValueOnce({ ok: true, agents: [{ name: "bg-1", subagentId: "r", conversationId: "42", status: "aborted", task: "t", lastActivityAt: 1 }] });
        const ok = await request(createSubagentTraceRoutes(), `/sessions/${PARENT}/background/bg-1/stop`, { method: "POST" });
        const body = await ok.json();
        expect(ok.status).toBe(200);
        expect(body.payload.ok).toBe(true);
        expect(body.payload.agents[0].status).toBe("aborted");
    });
});

describe("运行配置路由（GET/PUT /sessions/:sessionId/subagents/:subId/config）", () => {
    const CONFIG = {
        provider: "faux",
        model: "faux-1",
        thinkingLevel: "low",
        thinkingLevels: ["off", "minimal", "low", "medium", "high"],
    };

    it("GET：ok → 200 payload 为 config；失败 → 透传状态码与 error", async () => {
        const mockedGet = vi.mocked(getSubagentConfig);
        mockedGet.mockReset();
        mockedGet.mockResolvedValueOnce({ ok: true, config: CONFIG });
        const ok = await request(createSubagentTraceRoutes(), `/sessions/${PARENT}/subagents/${SUB}/config`);
        const okBody = await ok.json();
        expect(ok.status).toBe(200);
        expect(mockedGet).toHaveBeenCalledWith(PARENT, SUB);
        expect(okBody.payload).toEqual(CONFIG);

        mockedGet.mockResolvedValueOnce({ ok: false, status: 404, error: "x" });
        const miss = await request(createSubagentTraceRoutes(), `/sessions/${PARENT}/subagents/${SUB}/config`);
        const missBody = await miss.json();
        expect(miss.status).toBe(404);
        expect(missBody).toEqual({ ok: false, error: "x" });
    });

    it("PUT：非法 JSON 请求体 → 400 且不触达配置层", async () => {
        const mockedPut = vi.mocked(putSubagentConfig);
        mockedPut.mockReset();
        const res = await request(createSubagentTraceRoutes(), `/sessions/${PARENT}/subagents/${SUB}/config`, {
            method: "PUT",
            headers: { "content-type": "application/json" },
            body: "not json",
        });
        const body = await res.json();
        expect(res.status).toBe(400);
        expect(body.ok).toBe(false);
        expect(mockedPut).not.toHaveBeenCalled();
    });

    it("PUT：失败状态码透传；成功 → 200 且收到请求体对象", async () => {
        const mockedPut = vi.mocked(putSubagentConfig);
        mockedPut.mockReset();
        mockedPut.mockResolvedValueOnce({ ok: false, status: 400, error: "x" });
        const bad = await request(createSubagentTraceRoutes(), `/sessions/${PARENT}/subagents/${SUB}/config`, {
            method: "PUT",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ thinkingLevel: "xhigh" }),
        });
        const badBody = await bad.json();
        expect(bad.status).toBe(400);
        expect(badBody).toEqual({ ok: false, error: "x" });

        mockedPut.mockResolvedValueOnce({ ok: true, config: CONFIG });
        const ok = await request(createSubagentTraceRoutes(), `/sessions/${PARENT}/subagents/${SUB}/config`, {
            method: "PUT",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ thinkingLevel: "high" }),
        });
        const okBody = await ok.json();
        expect(ok.status).toBe(200);
        expect(okBody.payload).toEqual(CONFIG);
        expect(mockedPut).toHaveBeenLastCalledWith(PARENT, SUB, { thinkingLevel: "high" });
    });
});
