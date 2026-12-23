/**
 * goal 控制路由契约测试（/api/extensions/goal/:sessionId/stop|resume|restart）。
 *
 * 工具条停止/恢复/重新开始按钮的唯一服务端入口（绕过 /chat 命令路径的 busy 门禁）：
 * - stop：busy 期可用（停止运行中的 goal 是 busy 期的正当操作），逻辑同 /goal off；
 * - resume：busy → 409（恢复会覆写 active，在途 run 的 onYield 会读到错误配置）；
 *   无可恢复状态 → 400；idle 正常 → 200 + followUp 续跑；
 * - restart：busy → 409（同 resume，重开会覆写 active）；无最近任务配置 → 400；
 *   idle 正常 → 200 + followUp 重发起始消息（全新运行 turnCount=0）；
 * - clear：busy → 409（同 resume，清除会覆写 store）；全清 active/resume/lastConfig，
 *   统一经 ext.goal_state 推送 { cleared: true }，无 goal 幂等 200。
 *
 * 复用 agent-end.test.ts 的 mock 拓扑（goalOff/goalResume 共享逻辑已在彼处覆盖），
 * 本文件钉 HTTP 层：路由形状、状态码、busy 门禁与 fail 信封。
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
    followUp: vi.fn(async (_text: string) => {}),
    postCustomMessage: vi.fn(async (_type: string, _data?: unknown) => {}),
    /** 当前 fake 会话的 busy 态（resume 门禁读取面） */
    busy: false,
}));

vi.mock("@/extensions/goal/judge.js", () => ({
    configureGoalJudge: vi.fn(),
    runJudge: vi.fn(),
}));

/** 当前测试的会话宇宙（ensure 返回它；doc 直达同一份对象）。 */
let current: { session: unknown; doc: Record<string, unknown> } | undefined;

import { Hono } from "hono";
import type { ExtensionContext } from "@seedagent/sdk";
import { activate, goalOff, goalResume, goalRestart, goalClear } from "@/extensions/goal/index.js";
import { createGoalControlRoutes } from "@/extensions/goal/server-routes.js";
import { GoalDoc } from "@/extensions/goal/goal-doc.js";
import type { GoalStore } from "@/extensions/goal/types.js";

const mockSessions = {
    ensure: vi.fn(async () => current!.session),
    followUp: (_sessionId: string, msg: string) => state.followUp(msg),
    withSessionDocs: async (
        _sessionId: string,
        fn: (harness: unknown, conversationId: number) => Promise<unknown>,
    ) => {
        const doc = current!.doc;
        const harness = {
            snapshot: async (token: unknown) =>
                token === GoalDoc ? JSON.parse(JSON.stringify(doc)) : {},
            commit: (change: (tx: { doc(token: unknown, id: number): Promise<object> }) => unknown) =>
                change({ doc: async (token) => (token === GoalDoc ? doc : {}) }),
        };
        return fn(harness, 1);
    },
    postCustomEntry: vi.fn(async () => {}),
    resolveSessionScopeId: async (_reader: unknown, convId: number) => convId,
};

activate({
    onDispose: vi.fn(() => () => {}),
    config: { get: () => ({}), update: (fn: (c: Record<string, unknown>) => Record<string, unknown>) => fn({}) },
    log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    models: {
        resolveModel: vi.fn(),
        resolveDefaultThinkingLevel: () => "off",
        resolveDirectCallModel: () => undefined,
        listCatalog: async () => [],
        listAuthorizedCatalog: async () => [],
    },
    events: {
        emit: (_sessionId: string, event: string, data: unknown) => {
            void state.postCustomMessage(event, data);
        },
    },
    sessions: mockSessions,
} as unknown as ExtensionContext);

function makeSession(): { session: unknown; doc: GoalStore } {
    const doc: GoalStore = {};
    const session = {
        id: "session-route",
        agentId: "agent-1",
        snapshot: () => ({ busy: state.busy }),
        get currentConversation() {
            return {
                id: 1,
                async commit<T>(change: (tx: { doc(token: unknown, id: number): Promise<object> }) => T): Promise<T> {
                    return change({ doc: async (token) => (token === GoalDoc ? doc : {}) });
                },
            };
        },
        followUp: state.followUp,
        postCustomMessage: state.postCustomMessage,
    };
    return { session, doc };
}

/** 预置一个已启动的 goal（对位 /goal start 落账后的 store 形状）。 */
function seedActiveGoal(doc: GoalStore): void {
    doc.lastConfig = {
        startMessage: "开始",
        turnMessage: "继续",
        maxTurns: 5,
        llmJudge: { enabled: false, mode: "explicit", provider: "p", model: "m", prompt: "规则" },
    };
    doc.active = { ...doc.lastConfig, enabled: true, turnCount: 1, startedAt: 1000 };
    doc.resume = { ...doc.lastConfig, enabled: true, turnCount: 1, startedAt: 1000 };
}

const app = new Hono().route("/", createGoalControlRoutes({ goalOff, goalResume, goalRestart, goalClear }, mockSessions as never));

beforeEach(() => {
    state.followUp.mockClear().mockImplementation(async () => {});
    state.postCustomMessage.mockClear().mockImplementation(async () => {});
    state.busy = false;
    current = makeSession();
});

describe("POST /:sessionId/stop", () => {
    it("idle → 200，active 清除、resume 保留、响应带回 goal_state(enabled=false, resumable=true) 载荷", async () => {
        seedActiveGoal(current!.doc as GoalStore);

        const res = await app.request("/session-route/stop", { method: "POST" });
        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body.ok).toBe(true);
        expect(body.payload.state).toMatchObject({ enabled: false, resumable: true });

        const doc = current!.doc;
        expect(doc.active).toBeUndefined();
        expect(doc.resume).toBeDefined();
        const goalState = state.postCustomMessage.mock.calls.find((c) => c[0] === "ext.goal_state")?.[1];
        expect(goalState).toMatchObject({ enabled: false, resumable: true });
    });

    it("busy → 照常 200（busy 期停止是正当操作，不走 /chat 门禁）", async () => {
        seedActiveGoal(current!.doc as GoalStore);
        state.busy = true;

        const res = await app.request("/session-route/stop", { method: "POST" });
        expect(res.status).toBe(200);
        expect(current!.doc.active).toBeUndefined();
    });

    it("无运行中 goal → 200 幂等（响应 state 为 null）", async () => {
        const res = await app.request("/session-route/stop", { method: "POST" });
        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body.payload.state).toBeNull();
    });

    it("二次 stop（active 已空：HTTP 重试/另一窗口重复点击）严格 no-op，resume 不被抹掉", async () => {
        seedActiveGoal(current!.doc as GoalStore);

        await app.request("/session-route/stop", { method: "POST" });
        expect(current!.doc.active).toBeUndefined();
        expect(current!.doc.resume).toBeDefined();

        const res2 = await app.request("/session-route/stop", { method: "POST" });
        expect(res2.status).toBe(200);
        const body2 = await res2.json();
        expect(body2.payload.state).toBeNull();
        // 可恢复状态必须在重复 stop 下存活（否则恢复按钮消失、/goal resume 400）
        expect(current!.doc.resume).toBeDefined();
    });
});

describe("POST /:sessionId/resume", () => {
    it("idle 且有 resume → 200，active 恢复 + followUp 续跑 + 响应带回 goal_state(enabled=true)", async () => {
        seedActiveGoal(current!.doc as GoalStore);
        // 对位已停止：active 清、resume 保留（off 语义）
        delete (current!.doc as GoalStore).active;

        const res = await app.request("/session-route/resume", { method: "POST" });
        expect(res.status).toBe(200);
        expect(state.followUp).toHaveBeenCalledWith("继续");
        expect((current!.doc as GoalStore).active).toMatchObject({ enabled: true, turnCount: 1 });
        const body = await res.json();
        expect(body.payload.state).toMatchObject({ enabled: true, resumable: true });
    });

    it("busy → 409，doc 不动、不驱动新 run", async () => {
        seedActiveGoal(current!.doc as GoalStore);
        delete (current!.doc as GoalStore).active;
        state.busy = true;

        const res = await app.request("/session-route/resume", { method: "POST" });
        expect(res.status).toBe(409);
        const body = await res.json();
        expect(body.ok).toBe(false);
        expect(body.error).toContain("busy");
        expect(state.followUp).not.toHaveBeenCalled();
        expect((current!.doc as GoalStore).active).toBeUndefined();
    });

    it("无可恢复状态 → 400 + fail 信封错误信息", async () => {
        const res = await app.request("/session-route/resume", { method: "POST" });
        expect(res.status).toBe(400);
        const body = await res.json();
        expect(body.ok).toBe(false);
        expect(body.error).toContain("无法继续");
        expect(state.followUp).not.toHaveBeenCalled();
    });
});

describe("POST /:sessionId/restart", () => {
    it("idle 且有 lastConfig → 200，全新运行（turnCount=0）+ followUp 重发起始消息 + 响应带回 goal_state(enabled=true)", async () => {
        seedActiveGoal(current!.doc as GoalStore);
        // 对位已停止：active 清、resume 保留（off 语义）
        delete (current!.doc as GoalStore).active;

        const res = await app.request("/session-route/restart", { method: "POST" });
        expect(res.status).toBe(200);
        // 重开 = 重发起始消息（发送点统一追加状态汇报要求，存储值保持原文）
        expect(state.followUp).toHaveBeenCalledWith(expect.stringContaining("开始"));
        // restart = 全新运行：turnCount 归零（对位 resume 沿用原 turnCount）
        expect((current!.doc as GoalStore).active).toMatchObject({ enabled: true, turnCount: 0 });
        const body = await res.json();
        expect(body.payload.state).toMatchObject({ enabled: true, resumable: true, turnCount: 0 });
    });

    it("busy → 409，doc 不动、不驱动新 run", async () => {
        seedActiveGoal(current!.doc as GoalStore);
        delete (current!.doc as GoalStore).active;
        state.busy = true;

        const res = await app.request("/session-route/restart", { method: "POST" });
        expect(res.status).toBe(409);
        const body = await res.json();
        expect(body.ok).toBe(false);
        expect(body.error).toContain("busy");
        expect(state.followUp).not.toHaveBeenCalled();
        expect((current!.doc as GoalStore).active).toBeUndefined();
    });

    it("从未启动（无 lastConfig）→ 400 + fail 信封错误信息", async () => {
        const res = await app.request("/session-route/restart", { method: "POST" });
        expect(res.status).toBe(400);
        const body = await res.json();
        expect(body.ok).toBe(false);
        expect(body.error).toContain("无法重新开始");
        expect(state.followUp).not.toHaveBeenCalled();
    });
});

describe("POST /:sessionId/clear", () => {
    it("idle → 200，全清 active/resume/lastConfig + 推送 ext.goal_state ({ cleared: true })", async () => {
        seedActiveGoal(current!.doc as GoalStore);
        // 对位已停止：active 清、resume/lastConfig 保留
        delete (current!.doc as GoalStore).active;

        const res = await app.request("/session-route/clear", { method: "POST" });
        expect(res.status).toBe(200);
        const doc = current!.doc;
        expect(doc.active).toBeUndefined();
        expect(doc.resume).toBeUndefined();
        expect(doc.lastConfig).toBeUndefined();
        const cleared = state.postCustomMessage.mock.calls.find((c) => c[0] === "ext.goal_state");
        expect(cleared).toBeDefined();
        expect(cleared![1]).toEqual({ cleared: true });
    });

    it("busy → 409，store 不动", async () => {
        seedActiveGoal(current!.doc as GoalStore);
        state.busy = true;

        const res = await app.request("/session-route/clear", { method: "POST" });
        expect(res.status).toBe(409);
        expect(current!.doc.active).toBeDefined();
        expect(current!.doc.resume).toBeDefined();
    });

    it("无 goal → 200 幂等（照常推送 cleared，applyState(null) 对已空客户端 no-op）", async () => {
        const res = await app.request("/session-route/clear", { method: "POST" });
        expect(res.status).toBe(200);
        const cleared = state.postCustomMessage.mock.calls.find((c) => c[0] === "ext.goal_state");
        expect(cleared).toBeDefined();
        expect(cleared![1]).toEqual({ cleared: true });
    });
});

describe("goal_state payload judgePrompt 透出", () => {
    it("裁判启用（session 模式带规则）→ 载荷带 judgePrompt；裁判未启用 → undefined（JSON 丢键）", async () => {
        const doc = current!.doc as GoalStore;
        doc.lastConfig = {
            startMessage: "开始",
            turnMessage: "继续",
            maxTurns: 5,
            llmJudge: { enabled: true, mode: "session", judgePrompt: "只允许正数" },
        };
        doc.active = { ...doc.lastConfig, enabled: true, turnCount: 1, startedAt: 1000 };

        const res = await app.request("/session-route/stop", { method: "POST" });
        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body.payload.state).toMatchObject({ judgeEnabled: true, judgePrompt: "只允许正数" });

        // 裁判未启用 → judgePrompt 缺席
        seedActiveGoal(current!.doc as GoalStore);
        const res2 = await app.request("/session-route/stop", { method: "POST" });
        expect(res2.status).toBe(200);
        const body2 = await res2.json();
        expect(body2.payload.state.judgeEnabled).toBe(false);
        expect(body2.payload.state.judgePrompt).toBeUndefined();
    });
});
