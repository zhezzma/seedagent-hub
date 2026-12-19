/**
 * goal 扩展契约测试（pi-durable 契约形态，Wave2 Task 10 复活重写）。
 *
 * 钉住的布线（新契约，机制映射「GenerationTask.onYield 续跑 + seed.goal 文档」）：
 * - /goal start/restart/resume → 会话 followUp 发起任务 run（旧 sendUserMessage 排队语义）；
 * - onYield 正常完成 → 返回 { kind: "continue", continue }（引擎收尾边界原子续跑）；
 * - 交互等待 turn（ask_question/show_questionnaire）→ terminate 工具路径引擎不走
 *   answer()/onYield（generation.js 结构保证），旧 isInteractiveHangTurn 分支结构性
 *   不可达——由 question/terminate.integration.test.ts 的真 harness 用例钉住端到端；
 * - maxTurns 封顶 / 裁判停止 → goal_state(enabled=false, resumable=false) 推送 + 清除 resume；
 *   judge 失败 → goal_state(enabled=false, resumable=true) + 保留
 *   resume，且裁判失败轮次不消耗轮数预算；
 * - 运行状态落 seed.goal 自有会话文档（进程重启不丢——durable 升级语义）；
 * - 多会话按 conversationId 隔离。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
    followUp: vi.fn(async (_text: string) => {}),
    postCustomMessage: vi.fn(async (_type: string, _data?: unknown) => {}),
    runJudge: vi.fn(),
}));

const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };

vi.mock("@/extensions/goal/judge.js", () => ({
    configureGoalJudge: vi.fn(),
    runJudge: state.runJudge,
}));

import { createRegistry, defineExtension, GenerationTask, hook, Harness, MemoryStorage, AgentDoc, type HookApi, type Registry } from "@earendil-works/pi-durable";
import { encodeSessionId, type ExtensionContext } from "@seedagent/sdk";
import { activate, commands as goalCommands, extension as goalExtension, goalOff } from "@/extensions/goal/index.js";
import { GoalDoc } from "@/extensions/goal/goal-doc.js";
import type { GoalStore } from "@/extensions/goal/types.js";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";

const mockCtx = {
    onDispose: vi.fn(() => () => {}),
    config: { get: () => ({}), update: (fn: (c: Record<string, unknown>) => Record<string, unknown>) => fn({}) },
    log: logger,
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
    sessions: {
        ensure: vi.fn(async (sessionId: string) => fakeSession(sessionId)),
        followUp: (_sessionId: string, msg: string) => state.followUp(msg),
        withSessionDocs: async (
            sessionId: string,
            fn: (harness: unknown, conversationId: number) => Promise<unknown>,
        ) => {
            const universe = universes.get(sessionId) ?? createUniverse(sessionId);
            const harness = {
                snapshot: async (token: unknown) =>
                    token === GoalDoc ? JSON.parse(JSON.stringify(universe.doc)) : {},
                commit: (change: (tx: { doc(token: unknown, id: number): Promise<object> }) => unknown) =>
                    universe.conversation.commit(change),
            };
            return fn(harness, universe.conversationId);
        },
        postCustomEntry: async (_agentId: string, _conversationId: unknown, type: string, content: unknown) => {
            await state.postCustomMessage(type, content);
        },
        readAgentId: async (api: { snapshot: (token: unknown) => Promise<{ agentId?: string } | undefined> }) =>
            (await api.snapshot("identity"))?.agentId,
        resolveSessionScopeId: async (_api: unknown, convId: number) => convId,
        getSessionId: (agentId: string, convId: number | string) => encodeSessionId(agentId, convId),
    },
} as unknown as ExtensionContext;

activate(mockCtx);

/** 每用例的会话宇宙：GoalDoc 文档（文档状态即 GoalStore）+ 会话句柄 mock。 */
interface Universe {
    sessionId: string;
    conversationId: number;
    /** seed.goal 文档（文档状态即 GoalStore）。 */
    doc: GoalStore;
    /** 会话提交事务（读改写直达同一份 doc）。 */
    conversation: {
        id: number;
        commit<T>(change: (tx: { doc(token: unknown, id: number): Promise<object> }) => T): Promise<T>;
    };
}

const universes = new Map<string, Universe>();
let nextConversationId = 1;

function fakeSession(sessionId: string) {
    const universe = universes.get(sessionId) ?? createUniverse(sessionId);
    return {
        id: sessionId,
        agentId: "agent-1",
        get currentConversation() {
            return universe.conversation;
        },
        followUp: state.followUp,
        postCustomMessage: state.postCustomMessage,
    };
}

function createUniverse(sessionId: string): Universe {
    const conversationId = nextConversationId++;
    const doc: GoalStore = {};
    const universe: Universe = {
        sessionId,
        conversationId,
        doc,
        conversation: {
            id: conversationId,
            async commit<T>(change: (tx: { doc(token: unknown, id: number): Promise<object> }) => T): Promise<T> {
                return change({
                    doc: async (token, _id) => (token === GoalDoc ? doc : {}),
                });
            },
        },
    };
    universes.set(sessionId, universe);
    return universe;
}

/** HookApi 形状的 fake：GoalDoc/AgentDoc 快照 + commit（TaskRuntime cast 面）。
 *  options：signal（运行期 abort 信号注入）/ rejectCommit（模拟 scheduler #gated
 *  在 abort 标记后拒绝 runtime.commit）。 */
function makeHookApi(universe: Universe, options?: { signal?: AbortSignal; rejectCommit?: Error }): HookApi {
    const api = {
        taskId: 1,
        conversationId: universe.conversationId,
        signal: options?.signal,
        async snapshot(token: unknown, _id: unknown) {
            // GoalDoc 快照返深拷贝（对位生产 snapshot 语义：钩子内存推进不直写存储面，
            // 只有 commit 落账才可见——abort 用例据此断言「写被拒后状态不入账」）
            if (token === GoalDoc) return universe.doc === undefined ? undefined : JSON.parse(JSON.stringify(universe.doc));
            if (token === AgentDoc) return { model: { provider: "p", modelId: "m" } };
            if (token === "identity" || (token as any)?.definition?.kind === "seed.agentIdentity") return { agentId: "goal-agent" };
            return undefined;
        },
        async commit(change: (tx: { doc(token: unknown, id: unknown): Promise<object> }) => unknown) {
            if (options?.rejectCommit) throw options.rejectCommit;
            return change({
                doc: async (token, _id) => (token === GoalDoc ? universe.doc : {}),
            });
        },
    };
    return api as unknown as HookApi;
}

function makeRegistry(): Registry {
    const registry = createRegistry();
    registry.install(goalExtension);
    return registry;
}

async function runCommand(sessionId: string, args: string) {
    const entry = goalCommands.find((c) => c.name === "goal");
    if (!entry) throw new Error("goal command not exported");
    return entry.handler(sessionId, args);
}

/** 直驱 onYield：返回钩子结果（{ kind: "continue", continue } / undefined）。api 可注入（abort 场景）。 */
function onYieldHandler() {
    const registration = goalExtension.hooks.find((h) => h.task === "pi.generation");
    expect(registration).toBeDefined();
    return registration!.handlers.onYield as ((a: unknown, api: unknown, c: unknown) => Promise<unknown>) | undefined;
}

async function fireOnYield(universe: Universe, answer: unknown, api?: HookApi, context: unknown = BACKGROUND_CONTEXT) {
    const handler = onYieldHandler();
    if (!handler) return undefined;
    return handler(answer, api ?? makeHookApi(universe), context);
}

function assistant(text: string, stopReason = "stop"): unknown {
    return {
        role: "assistant",
        content: text ? [{ type: "text", text }] : [],
        stopReason,
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    };
}

/** 可见展示卡收集（customType -> [content...]）。 */
function visibleByType(): Map<string, string[]> {
    const map = new Map<string, string[]>();
    for (const call of state.postCustomMessage.mock.calls) {
        const type = String(call[0]);
        const list = map.get(type) ?? [];
        list.push(String(call[1] ?? ""));
        map.set(type, list);
    }
    return map;
}

/** 便捷：start 一个 goal 并消费一次 onYield 前置状态。 */
async function startGoal(sessionId: string, args = "开始 --turns 5 --turn-prompt 继续") {
    await runCommand(sessionId, args);
    return universes.get(sessionId)!;
}

beforeEach(() => {
    universes.clear();
    nextConversationId = 1;
    state.followUp.mockClear().mockImplementation(async () => {});
    state.postCustomMessage.mockClear().mockImplementation(async () => {});
    state.runJudge.mockReset();
    logger.warn.mockClear();
    logger.error.mockClear();
});

describe("goal 命令（/goal start/restart/resume）", () => {
    it("/goal start 以会话 followUp 发起任务 run，状态落 seed.state.goal", async () => {
        const sessionId = "session-start";
        await runCommand(sessionId, "做点什么 --turns 3 --turn-prompt 继续");

        expect(state.followUp).toHaveBeenCalledTimes(1);
        expect(state.followUp).toHaveBeenCalledWith(expect.stringContaining("做点什么"));
        const store = universes.get(sessionId)!.doc;
        expect(store?.active).toMatchObject({ enabled: true, turnCount: 0, maxTurns: 3, turnMessage: expect.stringContaining("继续") });
        expect(store?.lastConfig).toMatchObject({ startMessage: "做点什么" });
        expect(store?.resume).toMatchObject({ turnCount: 0 });
    });

    it("/goal start 在 followUp 之前推送 goal_state（对齐 goalResume/goalRestart，防 clear 竞态复活幽灵状态条）", async () => {
        const order: string[] = [];
        state.postCustomMessage.mockImplementation(async (type: string) => {
            if (type === "ext.goal_state") order.push("emit");
        });
        state.followUp.mockImplementation(async () => {
            order.push("followUp");
        });

        await runCommand("session-start-order", "开始 --turns 3");
        expect(order).toEqual(["emit", "followUp"]);
    });

    it("参数解析错误 → 回执带参数错误信息（不走 transcript 卡），不发起 run", async () => {
        const result = await runCommand("session-bad", "--turns not-a-number");
        expect(result).toMatchObject({ handled: true, message: expect.stringContaining("参数错误") });
        expect(state.followUp).not.toHaveBeenCalled();
    });

    it("followUp 失败（如会话已删）→ 回执带错误信息（不走 transcript 卡）", async () => {
        state.followUp.mockRejectedValueOnce(new Error("session gone"));
        const result = await runCommand("session-fail", "开始");
        expect(result).toMatchObject({ handled: true, message: expect.stringContaining("session gone") });
    });

    it("停止（goalOff，按钮线）推送 goal_state(enabled=false, resumable=true)；后续 onYield 不再续跑", async () => {
        const registry = makeRegistry();
        const universe = await startGoal("session-off");
        await goalOff("session-off");

        // 停止推送 goal_state(false)：停止态可恢复（off 语义保留 resume）
        const goalState = state.postCustomMessage.mock.calls.filter((c) => c[0] === "ext.goal_state").map((c) => c[1]);
        expect(goalState[goalState.length - 1]).toMatchObject({ enabled: false, resumable: true });
        // 停止后 onYield 不续跑（active 清除、resume 保留）
        expect(await fireOnYield( universe, assistant("收尾"))).toBeUndefined();
        expect(universe.doc?.active).toBeUndefined();
        expect(universe.doc?.resume).toBeDefined();
    });

    it("/goal restart 重发最近任务的开始消息", async () => {
        await startGoal("session-restart", "第一任务");
        state.followUp.mockClear();
        await runCommand("session-restart", "restart");

        expect(state.followUp).toHaveBeenCalledWith(expect.stringContaining("第一任务"));
    });

    it("restart 无历史配置 → 回执带错误信息（不走 transcript 卡）", async () => {
        const result = await runCommand("session-noconfig", "restart");
        expect(result).toMatchObject({ handled: true, message: expect.stringContaining("无法重新开始") });
    });

    it("/goal resume 用 turnMessage 续跑（max 停止后 resume 已清除 → 回执报错；judge-error 后可 resume）", async () => {
        const registry = makeRegistry();
        // max 停止（maxTurns=1：首答即达上限）
        const universe = await startGoal("session-resume", "任务 --turns 1 --turn-prompt 继续消息");
        await fireOnYield( universe, assistant("第一轮答复"));
        expect(universe.doc?.resume).toBeUndefined();

        state.followUp.mockClear();
        const failed = await runCommand("session-resume", "resume");
        expect(failed).toMatchObject({ handled: true, message: expect.stringContaining("无法继续") });
        expect(state.followUp).not.toHaveBeenCalled();

        // judge-error 保留 resume：可 resume 并以 turnMessage 续跑
        const universe2 = await startGoal("session-resume2", "任务 --judge-prompt 规则 --turn-prompt 继续消息");
        state.runJudge.mockRejectedValueOnce(new Error("judge boom"));
        await fireOnYield( universe2, assistant("有文本"));
        expect(universe2.doc?.resume).toBeDefined();
        state.followUp.mockClear();
        await runCommand("session-resume2", "resume");
        expect(state.followUp).toHaveBeenCalledWith(expect.stringContaining("继续消息"));
    });
});

describe("goal onYield（continue 续跑决策）", () => {
    it("正常完成 → 返回 { kind: continue, continue: turnMessage }，turnCount 提交", async () => {
        const registry = makeRegistry();
        const universe = await startGoal("session-yield");

        const result = await fireOnYield( universe, assistant("完成了部分"));
        expect(result).toEqual({ kind: "continue", continue: expect.stringContaining("继续") });
        expect(universe.doc?.active).toMatchObject({ turnCount: 1 });
        expect(universe.doc?.resume).toMatchObject({ turnCount: 1 });
    });

    it("未传 --turn-prompt 时发送带「完成核对」纪律的多行默认续跑消息", async () => {
        const registry = makeRegistry();
        const universe = await startGoal("session-default", "任务 --turns 5");

        const result = await fireOnYield( universe, assistant("答复"));
        const message = (result as { kind: "continue"; continue: string }).continue;
        expect(message).toContain("完成核对");
        expect(message.split("\n").length).toBeGreaterThan(1);
    });

    it("交互等待 turn 由 terminate 工具路径结构承载：onYield 不触发（此处钉住非文本答复照常续跑的旧分支）", async () => {
        const registry = makeRegistry();
        const universe = await startGoal("session-notext", "任务 --turns 5");

        // 旧「最后一条 assistant 仅含工具调用（无文本）时照常续跑」分支：onYield
        // 路径 answer 无文本也不裁判、直接继续
        const result = await fireOnYield( universe, assistant(""));
        expect(result).toEqual({ kind: "continue", continue: expect.any(String) });
        expect(state.runJudge).not.toHaveBeenCalled();
    });

    it("run 带 abort 标记：commit 被拒后静默返回（不 throw、不发卡、状态保留不消耗轮数）", async () => {
        const registry = makeRegistry();
        const universe = await startGoal("session-abort", "任务 --turns 5 --turn-prompt 继续消息");
        // startGoal 发了 goal-state 卡；清 mock 隔离 abort 路径的发射量
        state.postCustomMessage.mockClear();
        const before = JSON.parse(JSON.stringify(universe.doc));

        // 对位 scheduler #gated：abort 标记后 runtime.commit 直接拒绝——对位
        // 「裁判/长钩子执行期间用户点停」的自然操作序列
        const controller = new AbortController();
        controller.abort();
        const abortingApi = makeHookApi(universe, {
            signal: controller.signal,
            rejectCommit: new Error("Task 1 has a durable abort mark"),
        });

        // 守卫吞掉 abort 类拒绝：钩子静默返回 undefined（非 { kind: "continue", continue }）
        await expect(fireOnYield(universe, assistant("第 1 轮"), abortingApi)).resolves.toBeUndefined();
        // 无展示卡；文档未被写（内存推进不入账，轮数不消耗 = 中止语义）
        expect(visibleByType().size).toBe(0);
        expect(universe.doc).toEqual(before);
    });

    it("context.abortSignal 已中止时 writeStoreGuarded 同样静默返回 undefined（不抛错、不入账）", async () => {
        const universe = await startGoal("session-ctx-abort-write", "任务 --turns 5 --turn-prompt 继续消息");
        state.postCustomMessage.mockClear();
        const before = JSON.parse(JSON.stringify(universe.doc));

        const controller = new AbortController();
        controller.abort();
        const rejectingApi = makeHookApi(universe, {
            rejectCommit: new Error("aborted via context"),
        });
        const abortedContext = { ...BACKGROUND_CONTEXT, abortSignal: controller.signal };

        await expect(fireOnYield(universe, assistant("第 1 轮"), rejectingApi, abortedContext)).resolves.toBeUndefined();
        expect(visibleByType().size).toBe(0);
        expect(universe.doc).toEqual(before);
    });

    it("写失败非 abort（存储异常）：守卫不吞，照常上抛", async () => {
        const registry = makeRegistry();
        const universe = await startGoal("session-storefail", "任务 --turns 5 --turn-prompt 继续消息");

        const failingApi = makeHookApi(universe, { rejectCommit: new Error("storage down") });
        await expect(fireOnYield(universe, assistant("第 1 轮"), failingApi)).rejects.toThrow("storage down");
    });

    it("maxTurns 达上限 → goal_state(enabled=false, resumable=false)、无 continue、resume 清除", async () => {
        const registry = makeRegistry();
        const universe = await startGoal("session-max", "任务 --turns 1 --turn-prompt 继续消息");

        const result = await fireOnYield( universe, assistant("唯一一轮"));
        expect(result).toBeUndefined();
        const goalState = state.postCustomMessage.mock.calls.filter((c) => c[0] === "ext.goal_state").map((c) => c[1]);
        expect(goalState[goalState.length - 1]).toMatchObject({ enabled: false, resumable: false });
        expect(universe.doc?.active).toBeUndefined();
        expect(universe.doc?.resume).toBeUndefined();
    });

    it("不传 --turns（maxTurns=0）+ 裁判 continue → 持续续跑不触达 max", async () => {
        const registry = makeRegistry();
        const universe = await startGoal("session-nomax", "任务 --judge-prompt 规则 --turn-prompt 继续消息");
        state.runJudge.mockResolvedValue({ continue: true });

        for (let i = 0; i < 5; i++) {
            expect(await fireOnYield( universe, assistant(`第 ${i + 1} 轮`))).toEqual({ kind: "continue", continue: expect.stringContaining("继续消息") });
        }
        expect(universe.doc?.active).toMatchObject({ turnCount: 5 });
    });
});

describe("goal 裁判（judge）", () => {
    it("裁判携带当前 sessionId 与会话模型引用（ConversationConfig 文档）", async () => {
        const registry = makeRegistry();
        const universe = await startGoal("session-judge", "任务 --judge-prompt 规则 --turn-prompt 继续消息");
        state.runJudge.mockResolvedValue({ continue: true });

        await fireOnYield( universe, assistant("内容"));
        expect(state.runJudge).toHaveBeenCalledWith(
            expect.objectContaining({ enabled: true }),
            "内容",
            { provider: "p", model: "m" },
            `goal-agent-${universe.conversationId}`,
            BACKGROUND_CONTEXT.abortSignal,
        );
    });

    it("裁判停止 → goal_state(enabled=false, resumable=false)、无 continue、resume 清除", async () => {
        const registry = makeRegistry();
        const universe = await startGoal("session-jstop", "任务 --judge-prompt 规则 --turn-prompt 继续消息");
        state.runJudge.mockResolvedValue({ continue: false });

        const result = await fireOnYield( universe, assistant("内容"));
        expect(result).toBeUndefined();
        const goalState = state.postCustomMessage.mock.calls.filter((c) => c[0] === "ext.goal_state").map((c) => c[1]);
        expect(goalState[goalState.length - 1]).toMatchObject({ enabled: false, resumable: false });
        expect(universe.doc?.resume).toBeUndefined();
    });

    // ─── busy 期停止竞态（工具条停止按钮 = busy 期唯一停止途径）───────────────
    // 对位真实时序：onYield 在 T0 快照后调裁判（秒级），用户此刻点停止按钮
    // （goalOff 与扩展路由 stop 共用同一实现），裁决返回后 onYield 写回——
    // 若不复查，T0 陈旧快照会把用户的停止整体覆写（active 复活 / resume 丢失）。
    it("裁判期间用户停止 + 裁决 continue → 裁决作废：不复活 active、保留 resume、不发卡", async () => {
        const registry = makeRegistry();
        const universe = await startGoal("session-stoprace", "任务 --judge-prompt 规则 --turn-prompt 继续消息");
        state.runJudge.mockImplementation(async () => {
            // 裁判调用进行中，用户停止（扩展路由 stop 走 goalOff；原 /goal off 命令已移除）
            await goalOff("session-stoprace");
            // 清掉 goalOff 自身发的 goal_state 事件，隔离 onYield 的发射断言面
            state.postCustomMessage.mockClear();
            return { continue: true };
        });

        const result = await fireOnYield( universe, assistant("内容"));
        expect(result).toBeUndefined();
        expect(universe.doc?.active).toBeUndefined();
        expect(universe.doc?.resume).toBeDefined();
        // 无任何新卡（尤其不得发 goal-state(enabled=true) 把状态条翻回运行态）
        expect(visibleByType().size).toBe(0);
    });

    it("裁判期间用户停止 + 裁决停止 → 用户 off 优先：resume 不被 judge-stop 清除", async () => {
        const registry = makeRegistry();
        const universe = await startGoal("session-stoptop", "任务 --judge-prompt 规则 --turn-prompt 继续消息");
        state.runJudge.mockImplementation(async () => {
            await goalOff("session-stoptop");
            state.postCustomMessage.mockClear();
            return { continue: false };
        });

        const result = await fireOnYield( universe, assistant("内容"));
        expect(result).toBeUndefined();
        expect(universe.doc?.active).toBeUndefined();
        // judge-stop 本应清 resume；用户先停止（off 语义保留 resume）必须胜出
        expect(universe.doc?.resume).toBeDefined();
        expect(visibleByType().size).toBe(0);
    });

    it("裁判期间用户停止 + 裁判抛错 → 放弃错误处理：不重复发卡", async () => {
        const registry = makeRegistry();
        const universe = await startGoal("session-stoperr", "任务 --judge-prompt 规则 --turn-prompt 继续消息");
        state.runJudge.mockImplementation(async () => {
            await goalOff("session-stoperr");
            state.postCustomMessage.mockClear();
            throw new Error("judge boom");
        });

        const result = await fireOnYield( universe, assistant("内容"));
        expect(result).toBeUndefined();
        expect(universe.doc?.active).toBeUndefined();
        expect(universe.doc?.resume).toBeDefined();
        expect(visibleByType().size).toBe(0);
    });

    it("裁判期间 context.abortSignal 中止：直接返回 undefined，不记录 judge-error 也不触发 warn/error 日志", async () => {
        const universe = await startGoal("session-judge-ctx-abort", "任务 --judge-prompt 规则 --turn-prompt 继续消息");
        state.postCustomMessage.mockClear();
        const before = JSON.parse(JSON.stringify(universe.doc));

        const controller = new AbortController();
        const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {});
        const errorSpy = vi.spyOn(logger, "error").mockImplementation(() => {});
        try {
            state.runJudge.mockImplementation(async () => {
                controller.abort();
                throw new Error("judge 调用已中止");
            });

            const abortedContext = { ...BACKGROUND_CONTEXT, abortSignal: controller.signal };
            const result = await fireOnYield(universe, assistant("内容"), undefined, abortedContext);

            expect(result).toBeUndefined();
            // 不落入 judge-error：active 保持原状未清除，无任何状态事件推送，无 warn/error 日志
            expect(universe.doc).toEqual(before);
            expect(visibleByType().size).toBe(0);
            expect(warnSpy).not.toHaveBeenCalled();
            expect(errorSpy).not.toHaveBeenCalled();
        } finally {
            warnSpy.mockRestore();
            errorSpy.mockRestore();
        }
    });

    it("裁判抛错 → goal_state(enabled=false, resumable=true) 保留 resume；resume 后可恢复续跑", async () => {
        const registry = makeRegistry();
        const universe = await startGoal("session-jerr", "任务 --judge-prompt 规则 --turn-prompt 继续消息");
        state.runJudge.mockRejectedValueOnce(new Error("网络错误"));

        const result = await fireOnYield( universe, assistant("内容"));
        expect(result).toBeUndefined();
        const goalState = state.postCustomMessage.mock.calls.filter((c) => c[0] === "ext.goal_state").map((c) => c[1]);
        expect(goalState[goalState.length - 1]).toMatchObject({ enabled: false, resumable: true });
        expect(universe.doc?.resume).toMatchObject({ turnCount: 0 });

        // resume 恢复后正常续跑
        await runCommand("session-jerr", "resume");
        state.runJudge.mockResolvedValue({ continue: true });
        expect(await fireOnYield( universe, assistant("再试"))).toEqual({ kind: "continue", continue: expect.stringContaining("继续消息") });
    });

    it("裁判反复失败 + resume 不消耗轮数预算，不会被推到 max 而丢失 resume", async () => {
        const registry = makeRegistry();
        const universe = await startGoal("session-jbudget", "任务 --turns 2 --judge-prompt 规则 --turn-prompt 继续消息");

        for (let i = 0; i < 3; i++) {
            state.runJudge.mockRejectedValueOnce(new Error("失败"));
            expect(await fireOnYield( universe, assistant(`第 ${i + 1} 次`))).toBeUndefined();
            await runCommand("session-jbudget", "resume");
        }
        // 裁判失败轮次 turnCount 不推进（仍为 0）——预算未被消耗
        expect(universe.doc?.resume).toMatchObject({ turnCount: 0 });
        // 恢复后仍可正常续跑一次（预算 2 可用）
        state.runJudge.mockResolvedValue({ continue: true });
        expect(await fireOnYield( universe, assistant("恢复"))).toEqual({ kind: "continue", continue: expect.stringContaining("继续消息") });
        expect(universe.doc?.active).toMatchObject({ turnCount: 1 });
    });

    it("裁判 continueMessage 优先于 turnMessage；纯空白 continueMessage 回退 turnMessage", async () => {
        const registry = makeRegistry();
        const universe = await startGoal("session-jmsg", "任务 --judge-prompt 规则 --turn-prompt 继续消息");

        state.runJudge.mockResolvedValueOnce({ continue: true, continueMessage: "裁判的消息" });
        expect(await fireOnYield( universe, assistant("内容"))).toEqual({ kind: "continue", continue: "裁判的消息" });

        state.runJudge.mockResolvedValueOnce({ continue: true, continueMessage: "   " });
        expect(await fireOnYield( universe, assistant("内容"))).toEqual({ kind: "continue", continue: expect.stringContaining("继续消息") });
    });

    it("最后 assistant 无文本时不裁判（不回退历史文本），直接继续", async () => {
        const registry = makeRegistry();
        const universe = await startGoal("session-jnotext", "任务 --judge-prompt 规则 --turn-prompt 继续消息");
        state.runJudge.mockResolvedValue({ continue: true });

        const result = await fireOnYield( universe, assistant(""));
        expect(result).toEqual({ kind: "continue", continue: expect.stringContaining("继续消息") });
        expect(state.runJudge).not.toHaveBeenCalled();
    });
});

describe("goal 生命周期（durable）", () => {
    it("状态随会话文档持久（无 teardown 清除面）：停止→resume 仍可用", async () => {
        const registry = makeRegistry();
        const universe = await startGoal("session-persist", "任务 --turns 3 --turn-prompt 继续消息");
        await fireOnYield( universe, assistant("第一轮"));
        await goalOff("session-persist");

        // durable 语义：状态在 seed.goal 文档，会话关闭/进程重启不丢
        expect(universe.doc?.resume).toMatchObject({ turnCount: 1 });
        await runCommand("session-persist", "resume");
        expect(state.followUp).toHaveBeenCalledWith(expect.stringContaining("继续消息"));
    });

    it("多会话按 conversationId 隔离：session A 的 off 不影响 session B 续跑", async () => {
        const registry = makeRegistry();
        const a = await startGoal("session-a", "任务A --turns 5 --turn-prompt 继续A");
        const b = await startGoal("session-b", "任务B --turns 5 --turn-prompt 继续B");
        expect(a.conversationId).not.toBe(b.conversationId);

        await goalOff("session-a");
        expect(await fireOnYield( a, assistant("A 答复"))).toBeUndefined();
        expect(await fireOnYield( b, assistant("B 答复"))).toEqual({ kind: "continue", continue: expect.stringContaining("继续B") });
    });
});

describe("goal_state 载荷（客户端状态条契约：enabled/resumable）", () => {
    /** 按发射序收集 goal_state 载荷（推送线 mock 转发到同一收集面）。 */
    const goalStatePayloads = (): Array<Record<string, unknown>> =>
        state.postCustomMessage.mock.calls
            .filter((c) => c[0] === "ext.goal_state")
            .map((c) => c[1] as Record<string, unknown>);
    const last = () => {
        const payloads = goalStatePayloads();
        expect(payloads.length).toBeGreaterThan(0);
        return payloads[payloads.length - 1];
    };

    it("start → enabled=true, resumable=true", async () => {
        await startGoal("ps-start", "任务 --turns 5 --turn-prompt 继续");
        expect(last()).toMatchObject({ enabled: true, resumable: true, turnCount: 0, maxTurns: 5 });
    });

    it("off → enabled=false, resumable=true（可恢复）", async () => {
        await startGoal("ps-off", "任务 --turns 5 --turn-prompt 继续");
        await goalOff("ps-off");
        expect(last()).toMatchObject({ enabled: false, resumable: true });
    });

    it("onYield max 停止 → enabled=false, resumable=false（终态）", async () => {
        const universe = await startGoal("ps-max", "任务 --turns 1 --turn-prompt 继续");
        await fireOnYield( universe, assistant("唯一一轮"));
        expect(last()).toMatchObject({ enabled: false, resumable: false });
    });

    it("onYield judge-stop → enabled=false, resumable=false（终态）", async () => {
        const universe = await startGoal("ps-jstop", "任务 --judge-prompt 规则 --turn-prompt 继续");
        state.runJudge.mockResolvedValue({ continue: false });
        await fireOnYield( universe, assistant("内容"));
        expect(last()).toMatchObject({ enabled: false, resumable: false });
    });

    it("onYield judge-error → enabled=false, resumable=true（可恢复）", async () => {
        const universe = await startGoal("ps-jerr", "任务 --judge-prompt 规则 --turn-prompt 继续");
        state.runJudge.mockRejectedValueOnce(new Error("boom"));
        await fireOnYield( universe, assistant("内容"));
        expect(last()).toMatchObject({ enabled: false, resumable: true });
    });

    it("onYield continue → enabled=true, resumable=true，turnCount 推进", async () => {
        const universe = await startGoal("ps-cont", "任务 --judge-prompt 规则 --turn-prompt 继续");
        state.runJudge.mockResolvedValue({ continue: true });
        await fireOnYield( universe, assistant("内容"));
        expect(last()).toMatchObject({ enabled: true, resumable: true, turnCount: 1 });
    });

    it("resume → enabled=true, resumable=true，startedAt 换新（新运行周期）", async () => {
        const universe = await startGoal("ps-resume", "任务 --turns 5 --turn-prompt 继续");
        await goalOff("ps-resume");
        const beforeStartedAt = last().startedAt as number;
        // 隔开毫秒时钟：resume 的 startedAt 必须严格大于停止前（同毫秒会让客户端记忆状态机
        // 误判同周期而不重现状态条）
        await new Promise((r) => setTimeout(r, 3));
        await runCommand("ps-resume", "resume");
        const resumed = last();
        expect(resumed).toMatchObject({ enabled: true, resumable: true });
        expect(resumed.startedAt).toBeGreaterThan(beforeStartedAt);
        expect(universe.doc?.active?.startedAt).toBe(resumed.startedAt);
    });
});

describe("onYield 端到端（真实 Harness 消费 tagged 续跑决策）", () => {
    it("处理器产出 { kind: continue } → 引擎落账续跑用户条目并再跑一轮；达上限返回 undefined → run 收口", async () => {
        // --turns 2：首答后续跑一轮（turnCount→1），次答时达上限 → 处理器返回 undefined
        const universe = await startGoal("session-e2e", "任务 --turns 2 --turn-prompt 继续消息");
        const handler = onYieldHandler();
        expect(handler).toBeDefined();
        const models = createModels();
        const faux = fauxProvider();
        models.setProvider(faux.provider);
        faux.setResponses([fauxAssistantMessage("第一轮答复"), fauxAssistantMessage("收尾答复")]);
        const registry = createRegistry();
        // 真实钩子 + 测试缝 api：Harness 以真实 TaskRuntime 调用 onYield，这里把处理器的 api
        // 换成直调用例同款的会话文档替身（session 文档面属项目 session 层）。本用例钉的是
        // 第二段链路：处理器产出的 tagged 决策 → 上游 generation.js answer() 消费 →
        // 续跑消息经 concludeAnswer 落账为用户条目 → 下一轮生成真的发生
        registry.install(defineExtension({
            name: "goal-e2e-bridge",
            hooks: [hook(GenerationTask, {
                onYield: ((message: unknown, _runtime: unknown, context: unknown) =>
                    handler(message, makeHookApi(universe), context)) as never,
            })],
        }));
        const harness = await Harness.open(new MemoryStorage(), { models, registry }, BACKGROUND_CONTEXT);
        try {
            const conversation = (await harness.root(BACKGROUND_CONTEXT, { agent: { model: { provider: "faux", modelId: "faux-1" } } }))!;
            const submission = await conversation.submit({ type: "input", content: "go" }, BACKGROUND_CONTEXT);
            expect((await submission.wait(BACKGROUND_CONTEXT)).status).toBe("done");
            await harness.waitForIdle(BACKGROUND_CONTEXT);

            // 续跑不是纸面条目：模型确实被调了两次（首答 + 续跑轮），且恰好两次（达上限即停）
            expect(faux.state.callCount).toBe(2);
            expect(faux.getPendingResponseCount()).toBe(0);
            const { items } = await conversation.entries({}, 100, undefined, BACKGROUND_CONTEXT);
            // 续跑消息由引擎作为用户条目落账（concludeAnswer：takesContinuation 时追加 UserEntry）
            // entries 缺省新→旧，按条目 id 还原时间序
            const chronological = [...items].sort((a, b) => Number(a.id) - Number(b.id));
            const users = chronological.filter((entry) => entry.kind === "pi.user");
            // 续跑消息（goal 的 turnMessage + 完成核对纪律后缀）由引擎作为用户条目落账
            expect(users.map((entry) => entry.model?.[0]?.content)).toEqual(["go", expect.stringContaining("继续消息")]);
            // 全序：首答 → 续跑用户条目 → 次答
            expect(chronological.map((entry) => entry.kind)).toEqual(["pi.user", "pi.assistant", "pi.user", "pi.assistant"]);
            const answers = chronological.filter((entry) => entry.kind === "pi.assistant").map((entry) => JSON.stringify(entry.model));
            expect(answers[0]).toContain("第一轮答复");
            expect(answers[1]).toContain("收尾答复");
            // 真实处理器在引擎内跑完了完整轮次：达上限停止后 resume 清除
            expect(universe.doc?.resume).toBeUndefined();
        } finally {
            await harness.close(BACKGROUND_CONTEXT);
        }
    });
});
