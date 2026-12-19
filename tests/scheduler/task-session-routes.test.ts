/**
 * 任务会话列表端点（原 GET /api/sessions/tasks 收束至
 * /api/extensions/scheduler/tasks）：直接从 listSessions 返回的
 * SessionSummary.origin 纯内存读取本扩展溯源，零逐会话 withSessionDocs 锁竞争。
 * 回归面：收录过滤（无溯源/软删不进列表）、executedAt 排序 desc、
 * 空串 executedAt 排最后（原 provider 缺省 0 同行为）、分页、跨 agent 去重、
 * 响应形状（buildSessionDetail 字段 + sessionId + timestamp）。
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ExtensionContext } from "@seedagent/sdk";
import { setSchedulerContext } from "@/extensions/scheduler/ctx.js";

const { state } = vi.hoisted(() => ({
    state: {
        agents: new Map<string, any>(),
        sessionsByAgent: new Map<string, any[]>(),
        withSessionDocs: vi.fn(),
        disabledAgents: new Set<string>(),
    },
}));

import { createTaskSessionRoutes } from "@/extensions/scheduler/server-routes.js";

beforeEach(() => {
    setSchedulerContext({
        id: "scheduler",
        log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), task: vi.fn() },
        agents: {
            has: (id: string) => state.agents.has(id),
            load: (id: string) => state.agents.get(id),
            list: () => Array.from(state.agents.keys()),
            isExtensionDisabled: (_extId: string, agentId?: string) => Boolean(agentId && state.disabledAgents.has(agentId)),
        },
        sessions: {
            list: async (agentId: string) => state.sessionsByAgent.get(agentId) ?? [],
            getSessionDetail: async (id: string) => {
                for (const sessions of state.sessionsByAgent.values()) {
                    const found = sessions.find((s) => s.id === id);
                    if (found) {
                        const agent = state.agents.get(found.agentId);
                        return {
                            ...found,
                            sessionCategory: "task",
                            archived: Boolean(found.archivedAt),
                            agentName: agent?.name,
                            model: agent?.defaultModel,
                        };
                    }
                }
                return undefined;
            },
            withSessionDocs: state.withSessionDocs,
        },
    } as unknown as ExtensionContext);
});

function makeAgent(id: string, name: string) {
    return { id, name, defaultModel: "model-x", defaultProvider: "provider-x", defaultThinkingLevel: "off" };
}

/** 任务会话：SessionSummary.origin.scheduler 镜像携带溯源 */
function makeTaskSession(agentId: string, id: string, executedAt: string, extra: Record<string, unknown> = {}) {
    return {
        id,
        agentId,
        modified: new Date("2024-06-01T00:00:00Z"),
        archivedAt: undefined,
        pinnedAt: undefined,
        origin: {
            scheduler: {
                source: "task",
                sourceId: `t-${id}`,
                sourceName: "T",
                scheduleKind: "cron",
                payloadText: "",
                executedAt,
            },
        },
        ...extra,
    };
}

/** 普通会话：无溯源镜像 */
function makePlainSession(agentId: string, id: string) {
    return {
        id,
        agentId,
        modified: new Date("2024-05-01T00:00:00Z"),
        archivedAt: undefined,
        pinnedAt: undefined,
        origin: {},
    };
}

function setup() {
    state.agents.clear();
    state.sessionsByAgent.clear();
    state.withSessionDocs.mockClear();
    state.disabledAgents.clear();
    state.agents.set("a1", makeAgent("a1", "Agent One"));
    state.agents.set("a2", makeAgent("a2", "Agent Two"));
}

async function listTasks(query = "") {
    const res = await createTaskSessionRoutes().request(`http://localhost/tasks${query}`);
    return { status: res.status, body: await res.json() };
}

describe("GET /tasks (scheduler 扩展任务会话列表)", () => {
    it("收录带溯源的会话（跨 agent），按 executedAt desc 排序；无溯源普通会话不收录，零 withSessionDocs", async () => {
        setup();
        const older = makeTaskSession("a1", "s-old", "2024-01-01T00:00:00Z");
        const newer = makeTaskSession("a2", "s-new", "2024-03-01T00:00:00Z");
        const plain = makePlainSession("a1", "s-plain");
        state.sessionsByAgent.set("a1", [older, plain]);
        state.sessionsByAgent.set("a2", [newer]);

        const { status, body } = await listTasks();
        expect(status).toBe(200);
        const sessions = body.payload.sessions;
        expect(sessions.map((s: any) => s.id)).toEqual(["s-new", "s-old"]);
        expect(state.withSessionDocs).not.toHaveBeenCalled();
        // 响应形状：buildSessionDetail 字段 + sessionId + timestamp
        const first = sessions[0];
        expect(first.sessionId).toBe("s-new");
        expect(first.timestamp).toBe(new Date("2024-03-01T00:00:00Z").getTime());
        expect(first.sessionCategory).toBe("task");
        expect(first.archived).toBe(false);
        expect(first.agentId).toBe("a2");
        expect(first.agentName).toBe("Agent Two");
        expect(first.model).toBe("model-x");
        expect(body.payload.total).toBe(2);
    });

    it("软删会话与无镜像会话均不收录（纯镜像判定，无旧 doc 兜底）", async () => {
        setup();
        const deleted = makeTaskSession("a1", "s-del", "2024-02-01T00:00:00Z", { deleted: true });
        const noMirror = makePlainSession("a2", "s-no-mirror");
        const valid = makeTaskSession("a2", "s-valid", "2024-04-01T00:00:00Z");
        state.sessionsByAgent.set("a1", [deleted]);
        state.sessionsByAgent.set("a2", [noMirror, valid]);

        const { body } = await listTasks();
        expect(body.payload.sessions.map((s: any) => s.id)).toEqual(["s-valid"]);
        expect(state.withSessionDocs).not.toHaveBeenCalled();
    });

    it("executedAt 空串 → timestamp 0 排最后（原 taskSortTimestamp 缺省 0 同行为）", async () => {
        setup();
        const empty = makeTaskSession("a1", "s-empty", "");
        const dated = makeTaskSession("a2", "s-dated", "2024-01-01T00:00:00Z");
        state.sessionsByAgent.set("a1", [empty]);
        state.sessionsByAgent.set("a2", [dated]);

        const { body } = await listTasks();
        expect(body.payload.sessions.map((s: any) => s.id)).toEqual(["s-dated", "s-empty"]);
        expect(body.payload.sessions[1].timestamp).toBe(0);
    });

    it("分页：page/pageSize 切片 + total 全量", async () => {
        setup();
        const items = ["s-1", "s-2", "s-3"].map((id, i) => makeTaskSession("a1", id, `2024-01-0${i + 1}T00:00:00Z`));
        state.sessionsByAgent.set("a1", items);

        const { body } = await listTasks("?page=2&pageSize=2");
        expect(body.payload.total).toBe(3);
        expect(body.payload.page).toBe(2);
        expect(body.payload.sessions.map((s: any) => s.id)).toEqual(["s-1"]);
    });

    it("跨 agent 重复 sessionId 只收录一次", async () => {
        setup();
        const dup = makeTaskSession("a1", "s-dup", "2024-01-01T00:00:00Z");
        state.sessionsByAgent.set("a1", [dup]);
        state.sessionsByAgent.set("a2", [dup]); // 同一会话在两 agent 名下重复列出

        const { body } = await listTasks();
        expect(body.payload.total).toBe(1);
    });

    it("过滤已禁用 scheduler 扩展的 agent 任务会话", async () => {
        setup();
        const s1 = makeTaskSession("a1", "s-enabled", "2024-02-01T00:00:00Z");
        const s2 = makeTaskSession("a2", "s-disabled", "2024-03-01T00:00:00Z");
        state.sessionsByAgent.set("a1", [s1]);
        state.sessionsByAgent.set("a2", [s2]);
        state.disabledAgents.add("a2");

        const { status, body } = await listTasks();
        expect(status).toBe(200);
        expect(body.payload.sessions.map((s: any) => s.id)).toEqual(["s-enabled"]);
        expect(body.payload.total).toBe(1);
    });
});
