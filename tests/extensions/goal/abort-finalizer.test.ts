/**
 * goal 扩展的 abort 收线钩子（sessionObserver → ActiveSession.registerAbortFinalizer）。
 *
 * 背景：durable 的 abort 路径不进 onYield（唯一 dispatch 点在成功完成边界 answer()），
 * 运行被中止时 armed goal 会静默存活（active 保留、状态条停「运行中」、下次手动 run
 * 完成才隐性复活）。sessionObserver 在接线期注册 abort 收线 finalizer：快照读预门之后
 * off 语义停掉（清 active、保留 resume）+ 推送线扇出 ext.goal_state(enabled=false,
 * resumable=true)；发起 abort 的客户端 SSE 已关（推送线不可达），由客户端 abort 后的
 * attach 快照线兜底（extension-events collect 本扩展注册的 snapshot source 现态）。
 *
 * 接线发现机制（host.attachSession 收集 mod.sessionObserver）由 agent-end.test.ts 同
 * 层级覆盖先例背书；本文件钉 finalizer 语义：预门零事务、停什么、留什么、发什么、失败吞错。
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
    followUp: vi.fn(async (_text: string) => {}),
    postCustomMessage: vi.fn(async (_type: string, _data?: unknown) => {}),
    /** 预门（readSessionStore → withSessionDocs）读到的当前 goal doc；makeSession 注入 */
    harnessDoc: {} as Record<string, unknown>,
}));

import { GoalDoc } from "@/extensions/goal/goal-doc.js";
import { activate } from "@/extensions/goal/index.js";
import type { GoalStore } from "@/extensions/goal/types.js";
import type { ExtensionContext } from "@seedagent/sdk";

/** emitGoalState 扇出面（events.emit）。 */
const emitted: Array<{ sessionId: string; event: string; data: any }> = [];

const mockCtx = {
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
        emit: (sessionId: string, event: string, data: unknown) => {
            emitted.push({ sessionId, event, data });
        },
    },
    sessions: {
        ensure: vi.fn(),
        postCustomEntry: vi.fn(async () => {}),
        resolveSessionScopeId: async (_reader: unknown, convId: number) => convId,
        withSessionDocs: async (
            _sessionId: string,
            fn: (harness: unknown, conversationId: number) => Promise<unknown>,
        ) => {
            const harness = {
                snapshot: async (token: unknown) => {
                    if (token === GoalDoc) return state.harnessDoc;
                    return {};
                },
            };
            return fn(harness, 1);
        },
    },
} as unknown as ExtensionContext;

const sessionObserver = activate(mockCtx).sessionObserver!;

type Finalizer = () => void | Promise<void>;

/** ActiveSession 假件：捕获 registerAbortFinalizer 注册；doc 直达同一份对象。 */
function makeSession(doc: GoalStore) {
    state.harnessDoc = doc as Record<string, unknown>;
    const finalizers: Finalizer[] = [];
    const session = {
        id: "session-abort",
        agentId: "agent-1",
        sessionDocId: 1,
        registerAbortFinalizer: (f: Finalizer) => finalizers.push(f),
        snapshot: () => ({ busy: false }),
        readDoc: async (token: unknown) => (token === GoalDoc ? doc : {}),
        commit: async <T>(change: (tx: { doc(token: unknown, id: number): Promise<object> }) => T): Promise<T> =>
            change({ doc: async (token) => (token === GoalDoc ? doc : {}) }),
        followUp: state.followUp,
        postCustomMessage: state.postCustomMessage,
    };
    return { session, doc, finalizers };
}

function seedRunningGoal(doc: GoalStore): void {
    doc.lastConfig = {
        startMessage: "开始",
        turnMessage: "继续",
        maxTurns: 5,
        llmJudge: { enabled: false },
    };
    doc.active = { ...doc.lastConfig, enabled: true, turnCount: 2, startedAt: 1000 };
    doc.resume = { ...doc.lastConfig, enabled: true, turnCount: 2, startedAt: 1000 };
}

beforeEach(() => {
    emitted.length = 0;
    state.harnessDoc = {};
});

describe("goal sessionObserver：abort 收线停 goal", () => {
    it("注册期接线：sessionObserver 向 ActiveSession 注册 finalizer，返回撤销函数", () => {
        const { session, finalizers } = makeSession({});
        const dispose = sessionObserver("agent-1", session as any);
        expect(finalizers).toHaveLength(1);
        expect(typeof dispose).toBe("function");
    });

    it("armed goal 被 abort → off 语义：active 清除、resume 保留、推送 ext.goal_state(enabled=false, resumable=true)", async () => {
        const { session, doc, finalizers } = makeSession({});
        seedRunningGoal(doc);
        sessionObserver("agent-1", session as any);

        await finalizers[0]!();

        expect(doc.active).toBeUndefined();
        expect(doc.resume).toMatchObject({ enabled: true, turnCount: 2 });
        expect(emitted).toHaveLength(1);
        expect(emitted[0]!.sessionId).toBe("session-abort");
        expect(emitted[0]!.event).toBe("ext.goal_state");
        expect(emitted[0]!.data).toMatchObject({ enabled: false, resumable: true, turnCount: 2 });
    });

    it("无 goal（从未启动/已停）→ 快照读预门拦在写事务之前：commit 不被调用、不动 doc、不推送", async () => {
        const { session, doc, finalizers } = makeSession({});
        // 预门零事务纪律：空 store 时 commit 不得被触达（abort 是全局路径，
        // goal 扩展启用即全体 abort 付费，冗余写事务直接加在 /abort 延迟上）
        const commitSpy = vi.fn();
        session.commit = commitSpy as any;
        sessionObserver("agent-1", session as any);

        await finalizers[0]!();

        expect(commitSpy).not.toHaveBeenCalled();
        expect(doc.active).toBeUndefined();
        expect(emitted).toHaveLength(0);
    });

    it("commit 失败 → 吞错记日志（finalizer 链内其他扩展不被饿死，不向 abort 收线冒泡）", async () => {
        const { session, doc, finalizers } = makeSession({});
        seedRunningGoal(doc);
        // 破坏 commit：currentConversation 置为抛错形态
        session.commit = async () => {
            throw new Error("commit unavailable");
        };
        sessionObserver("agent-1", session as any);

        await expect(finalizers[0]!()).resolves.toBeUndefined();
        expect(emitted).toHaveLength(0);
    });
});
