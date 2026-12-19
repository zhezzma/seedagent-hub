import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import type { AssistantMessage, TextContent } from "@earendil-works/pi-ai";
import {
    AgentDoc,
    defineExtension,
    GenerationTask,
    hook,
    type DocumentReader,
    type Extension,
    type HookApi,
} from "@earendil-works/pi-durable";
import {
    definePlugin,
    encodeSessionId,
    type ExtensionActivation,
    type ExtensionCommandDeclaration,
    type ExtensionContext,
    type ExtensionEventSource,
    type SessionObserverHandle,
} from "@seedagent/sdk";
import { parseGoalCommand, STATUS_REPORT_REQUIREMENT } from "./parser.js";
import { configureGoalConfig, loadGoalDefaults } from "./config.js";
import type {
    GoalState,
    GoalStatePayload,
    GoalStoredConfig,
    GoalStore,
    JudgeDecision,
    SessionModelRef,
} from "./types.js";
export type { GoalStore } from "./types.js";
import { GoalDoc } from "./goal-doc.js";
import { configureGoalJudge, runJudge } from "./judge.js";
import { createGoalControlRoutes } from "./server-routes.js";
import { createGoalSettingsRoutes } from "./settings-routes.js";

const GOAL_BASE_PATH = "/api/extensions/goal";
const GOAL_STATE_EVENT = "ext.goal_state";

let configuredCtx: ExtensionContext | undefined;

const goalStateEventSource: ExtensionEventSource = {
    ownerExtensionId: "goal",
    events: [GOAL_STATE_EVENT],
    snapshot: async (_agentId, sessionId) => {
        if (!sessionId) return undefined;
        try {
            const store = await readSessionStore(sessionId);
            const state = store?.active ?? store?.resume;
            if (!state) return [{ event: GOAL_STATE_EVENT, data: { cleared: true } }];
            return [{ event: GOAL_STATE_EVENT, data: buildGoalStatePayload(state, Boolean(store?.active), true) }];
        } catch (error) {
            (configuredCtx?.log.warn ?? console.warn)(
                `[goal] ui-event snapshot 失败: ${error instanceof Error ? error.message : String(error)}`,
            );
            return undefined;
        }
    },
};

const GOAL_HELP_TEXT = [
    "/goal - 自动在每轮回复后继续发送消息",
    "",
    "用法:",
    "  /goal <开始消息> [--turns N] [--turn-prompt 文本] [--judge-model provider/model] [--judge-prompt 文本]",
    "",
    "控制命令:",
    "  /goal restart",
    "  /goal resume",
    "  /goal help",
    "",
    "参数:",
    '  --turns         最大自动轮数；不传则不限轮数（仅由裁判/中止/异常停止）',
    '  --turn-prompt   每轮自动发送给主 agent 的消息；缺省为一段「完成核对」纪律。裁判模式下作为裁判 continueMessage 为空/缺失时的 fallback',
    "  --judge-model   指定裁判模型并启用裁判，格式 provider/model",
    "  --judge-prompt  自定义裁判业务规则并启用裁判（session 模型）",
    "",
    "说明:",
    "  - 未显式传入的参数可由扩展设置（设置面板中配置）提供默认值：默认轮数 / 默认裁判模型 / 默认续跑消息；命令行显式参数永远优先",
    "  - 裸 /goal（不带 --turns 与裁判参数）默认启用裁判，由裁判判断何时停止",
    "  - 单独传 --turn-prompt（不带 --turns）仍为默认裁判模式；turn-prompt 仅在裁判 continueMessage 为空/缺失时作为 fallback。需固定轮数驱动请配合 --turns",
    "  - 传 --turns 但不带裁判参数：进入固定轮数模式，每轮发送 --turn-prompt/默认消息",
    "  - 同时传 --turns 与裁判参数：裁判可提前停止，--turns 作为硬上限兜底",
    "  - 遇到需要用户选择的场景时，自动继续只会发送继续消息，不会代替用户做选择",
    "  - 裁判模式下优先使用裁判返回的 continueMessage；为空/缺失时使用 --turn-prompt/默认消息",
    "  - 停止：状态条 ⏹ 按钮（busy 期也可用）；停止后可使用 resume 继续",
    "  - restart 会重新发送最近任务的开始消息",
    "  - resume 会继续最近一次中断的运行状态，并发送继续消息",
    "  - 运行状态随会话持久化（durable 会话文档）；仅会话被删除时丢失",
].join("\n");

export type StopKind = "off" | "max" | "judge-stop" | "judge-error";

/** 停止/恢复操作结果（命令路径 + 扩展路由共用）。ok=false 时 message 供 HTTP 400；
 *  state 为变更后的状态条载荷（stop/resume 路由回传给客户端，idle 无流时是唯一到达线）。 */
export interface GoalControlResult {
    ok: boolean;
    message?: string;
    state?: GoalStatePayload;
}

interface TurnDecision {
    stop: boolean;
    kind?: Extract<StopKind, "max">;
    reason?: string;
    nextTurnCount: number;
}

/** seed.goal 文档的存储形状（全部 JSON 值；导出供测试/诊断消费，见 types.ts）。 */

function cloneState(state: GoalState): GoalState {
    return { ...state };
}

function buildFreshState(config: GoalStoredConfig, now = Date.now()): GoalState {
    return {
        ...config,
        enabled: true,
        turnCount: 0,
        startedAt: now,
    };
}

function buildResumedState(state: GoalState, now = Date.now()): GoalState {
    // resume = 新运行周期：新 startedAt 使客户端状态条无条件重现（即使已被关闭），
    // 并与「同一运行内轮数推进」区分（后者 startedAt 不变、不复活已关面板）
    return {
        ...state,
        enabled: true,
        startedAt: now,
    };
}

/** GoalState → 客户端状态条载荷（扁平化裁判配置）。enabled 由调用方决定
 *  （停止时传 false，用变更前的 state 构造，使客户端能看到最终轮数）。
 *  resumable：停止后是否可恢复（off/judge-error=true；max/judge-stop=false）；
 *  运行中恒 true——客户端仅在停止态据此决定是否显示恢复按钮。 */
function buildGoalStatePayload(state: GoalState, enabled: boolean, resumable: boolean): GoalStatePayload {
    return {
        enabled,
        turnCount: state.turnCount,
        maxTurns: state.maxTurns,
        startMessage: state.startMessage,
        turnMessage: state.turnMessage,
        judgeEnabled: state.llmJudge.enabled,
        judgeModel: state.llmJudge.enabled && state.llmJudge.mode === "explicit"
            ? `${state.llmJudge.provider}/${state.llmJudge.model}`
            : undefined,
        judgePrompt: state.llmJudge.enabled ? state.llmJudge.judgePrompt : undefined,
        startedAt: state.startedAt,
        resumable,
    };
}

function createRestartErrorMessage(): string {
    return [
        "无法重新开始 goal：当前 session 没有最近一次任务配置。",
        "可能原因：你还没有启动过 goal，或会话历史已被删除。",
    ].join("\n");
}

function createResumeErrorMessage(): string {
    return [
        "无法继续 goal：当前 session 没有可恢复的运行状态。",
        "可能原因：任务尚未启动、已正常结束，或会话历史已被删除。",
        "你可以尝试使用 /goal restart 重新开始。",
    ].join("\n");
}

/** 哪些停止原因保留 resume 状态（可续跑）；max/judge-stop 是任务终态，清除。 */
function shouldKeepResumeState(reason: StopKind): boolean {
    switch (reason) {
        case "off":
        case "judge-error":
            return true;
        case "max":
        case "judge-stop":
            return false;
        default: {
            const _exhaustive: never = reason;
            return _exhaustive;
        }
    }
}

function getTextParts(content: unknown): string[] {
    if (typeof content === "string") {
        return [content];
    }

    if (!Array.isArray(content)) {
        return [];
    }

    return content
        .filter((block): block is TextContent => block?.type === "text")
        .map((block) => block.text)
        .filter((text) => typeof text === "string" && text.trim().length > 0);
}

/** onYield 的 answer（AssistantMessage）→ 文本；无文本不回退（同旧不变量）。 */
function answerTextOf(answer: AssistantMessage): string | undefined {
    const text = getTextParts(answer.content).join("\n").trim();
    return text || undefined;
}

export function evaluateGoalTurn(state: GoalState): TurnDecision {
    const nextTurnCount = state.turnCount + 1;
    // maxTurns=0 表示不启用轮数上限；仅在 >0 时做封顶判断。
    if (state.maxTurns > 0 && nextTurnCount >= state.maxTurns) {
        return {
            stop: true,
            kind: "max",
            reason: `已达到最大自动轮数 ${state.maxTurns}。`,
            nextTurnCount,
        };
    }

    return { stop: false, nextTurnCount };
}

// ─── seed.goal 文档读写（HookApi / Conversation 两路访问） ────────

/** HookApi 侧读取（DocumentReader.snapshot；形状不匹配时空表防御）。会话级语义：
 *  锚定源会话（ownerSessionId 归属章反查）。 */
async function readStoreFromHook(api: HookApi, context: Context): Promise<GoalStore> {
    if (!configuredCtx) return {};
    try {
        const scopeId = await configuredCtx.sessions.resolveSessionScopeId(api, api.conversationId, context);
        const doc = await api.snapshot(GoalDoc, scopeId, context);
        return doc && typeof doc === "object" ? JSON.parse(JSON.stringify(doc)) : {};
    } catch (error) {
        configuredCtx.log.warn(`[goal] seed.goal 读取失败，按空状态处理: ${error instanceof Error ? error.message : String(error)}`);
        return {};
    }
}

function applyGoalStoreToDoc(doc: GoalStore, next: GoalStore): void {
    if (next.active === undefined) {
        delete doc.active;
    } else {
        doc.active = next.active;
    }
    if (next.resume === undefined) {
        delete doc.resume;
    } else {
        doc.resume = next.resume;
    }
    if (next.lastConfig === undefined) {
        delete doc.lastConfig;
    } else {
        doc.lastConfig = next.lastConfig;
    }
}

async function mutateStoreInHook(
    api: HookApi,
    context: Context,
    mutate: (doc: GoalStore) => boolean,
): Promise<boolean> {
    if (!configuredCtx) throw new Error("[goal] ExtensionContext not configured");
    const runtime = api as unknown as {
        conversationId: HookApi["conversationId"];
        snapshot(token: unknown, id: unknown, context: Context): Promise<unknown>;
        commit(change: (tx: { doc(token: unknown, id: unknown): Promise<object> }) => unknown, context: Context): Promise<unknown>;
    };
    const scopeId = await configuredCtx.sessions.resolveSessionScopeId(runtime as unknown as DocumentReader, api.conversationId, context);
    let committed = false;
    await runtime.commit(async (tx) => {
        const doc = (await tx.doc(GoalDoc, scopeId)) as GoalStore;
        committed = mutate(doc);
    }, context);
    return committed;
}

/** abort 标记写守卫：run 带 abort 标记后 runtime.commit 直接拒绝（scheduler
 *  #gated）。引擎对中止轮的 step 拒绝本就有统一过滤（hooks.each 对 signal
 *  aborted 的钩子异常只 rethrow 不上报；#decide 规则 3 abortRequested 优先于
 *  failure→fault）——本守卫的价值是语义自文档与防御性：裁判 LLM 调用（秒级）
 *  期间用户点停时，明确「abort 后状态不入账、不发卡、不消耗轮数」（goal 既定
 *  中止语义），不依赖上层过滤链的隐式行为。写失败非 abort（如存储异常）照常上抛。 */
async function mutateStoreGuarded(
    api: HookApi,
    context: Context,
    mutate: (doc: GoalStore) => boolean,
): Promise<boolean> {
    try {
        return await mutateStoreInHook(api, context, mutate);
    } catch (error) {
        if ((api as unknown as { signal?: AbortSignal }).signal?.aborted || context.abortSignal?.aborted) return false;
        throw error;
    }
}

async function updateStoreInSession(
    sessionId: string,
    mutate: (store: GoalStore) => GoalStore | void | Promise<GoalStore | void>,
): Promise<GoalStore> {
    if (!configuredCtx) throw new Error("[goal] ExtensionContext not configured");
    const result = await configuredCtx.sessions.withSessionDocs(sessionId, async (harness, convId) => {
        const scopeId = await configuredCtx!.sessions.resolveSessionScopeId(harness, convId, BACKGROUND_CONTEXT);
        return harness.commit(async (tx) => {
            const doc = (await tx.doc(GoalDoc, scopeId)) as GoalStore;
            const store: GoalStore = JSON.parse(JSON.stringify(doc ?? {}));
            const next = (await mutate(store)) ?? store;
            applyGoalStoreToDoc(doc, next);
            return JSON.parse(JSON.stringify(next));
        }, BACKGROUND_CONTEXT);
    });
    return result ?? {};
}

async function readSessionStore(sessionId: string): Promise<GoalStore | undefined> {
    if (!configuredCtx) return {};
    const store = await configuredCtx.sessions.withSessionDocs(sessionId, async (harness, conversationId) => {
        const scopeId = await configuredCtx!.sessions.resolveSessionScopeId(harness, conversationId, BACKGROUND_CONTEXT);
        const doc = await harness.snapshot(GoalDoc, scopeId, BACKGROUND_CONTEXT);
        return doc && typeof doc === "object" ? JSON.parse(JSON.stringify(doc)) : {};
    });
    return store ?? {};
}

function emitGoalState(sessionId: string, payload: GoalStatePayload | { cleared: true }): void {
    if (!sessionId) return;
    configuredCtx?.events.emit(sessionId, GOAL_STATE_EVENT, payload);
}

async function startRun(sessionId: string, message: string): Promise<void> {
    if (!configuredCtx) throw new Error("[goal] ExtensionContext not configured");
    await configuredCtx.sessions.followUp(sessionId, message);
}

/** 会话当前模型（裁判 session 模式用）：ConversationConfig 文档 → SessionModelRef。 */
async function sessionModelRef(api: HookApi, context: Context): Promise<SessionModelRef | undefined> {
    try {
        const agent = await api.snapshot(AgentDoc, api.conversationId, context) as
            | { model?: { provider: string; modelId: string } }
            | undefined;
        if (!agent?.model) return undefined;
        return { provider: agent.model.provider, model: agent.model.modelId };
    } catch {
        return undefined;
    }
}

/** 停止语义（对位旧 stopActiveState）：清 active；按 StopKind 决定 resume 保留/清除。 */
function applyStop(store: GoalStore, stopKind: StopKind, state: GoalState | undefined): void {
    delete store.active;
    if (state && shouldKeepResumeState(stopKind)) {
        store.resume = cloneState(state);
        return;
    }
    delete store.resume;
}

/** 停止 goal 的共享逻辑（扩展路由 stop 专用；原 /goal off 命令已移除，
 *  停止唯一入口 = GoalBar ⏹ 按钮 → POST /api/extensions/goal/:sessionId/stop）。
 *  清 active、保留 resume（off 可恢复），推送 goal_state(enabled=false)。 */
export async function goalOff(sessionId: string): Promise<GoalControlResult> {
    let previousState: GoalState | undefined;
    await updateStoreInSession(sessionId, (store) => {
        previousState = store.active;
        if (!previousState) return;
        applyStop(store, "off", store.active);
    });
    let state: GoalStatePayload | undefined;
    if (previousState) {
        state = buildGoalStatePayload(previousState, false, shouldKeepResumeState("off"));
        emitGoalState(sessionId, state);
    }
    return { ok: true, state };
}

export async function goalResume(sessionId: string): Promise<GoalControlResult> {
    const store = await updateStoreInSession(sessionId, (current) => {
        if (!current.resume) return;
        const resumed = buildResumedState(current.resume);
        current.active = resumed;
        current.resume = cloneState(resumed);
        return current;
    });
    if (!store.resume) {
        return { ok: false, message: createResumeErrorMessage() };
    }
    let state: GoalStatePayload | undefined;
    if (store.active) {
        state = buildGoalStatePayload(store.active, true, true);
        emitGoalState(sessionId, state);
    }
    await startRun(sessionId, store.resume.turnMessage);
    return { ok: true, state };
}

export async function goalRestart(sessionId: string): Promise<GoalControlResult> {
    const store = await updateStoreInSession(sessionId, (current) => {
        if (!current.lastConfig) return;
        const fresh = buildFreshState(current.lastConfig);
        current.active = fresh;
        current.resume = cloneState(fresh);
        return current;
    });
    if (!store.lastConfig) {
        return { ok: false, message: createRestartErrorMessage() };
    }
    let state: GoalStatePayload | undefined;
    if (store.active) {
        state = buildGoalStatePayload(store.active, true, true);
        emitGoalState(sessionId, state);
    }
    await startRun(sessionId, store.lastConfig.startMessage + STATUS_REPORT_REQUIREMENT);
    return { ok: true, state };
}

export async function goalClear(sessionId: string): Promise<GoalControlResult> {
    await updateStoreInSession(sessionId, (store) => {
        store.active = undefined;
        store.resume = undefined;
        store.lastConfig = undefined;
    });
    configuredCtx?.events.emit(sessionId, GOAL_STATE_EVENT, { cleared: true });
    return { ok: true };
}

function createGoalSessionObserver(ctx: ExtensionContext) {
    return (_agentId: string, session: SessionObserverHandle): (() => void) => {
        const disposeAbort = session.registerAbortFinalizer(async () => {
            try {
                // Lock-free doc snapshot read inside abortFinalizer (while holding withAgentLock)
                const existing = await session.readDoc(GoalDoc as any, session.sessionDocId);
                if (!(existing as GoalStore | undefined)?.active) return;
                let previous: GoalState | undefined;
                await session.commit(async (tx) => {
                    const doc = (await tx.doc(GoalDoc as any, session.sessionDocId)) as GoalStore;
                    const store: GoalStore = JSON.parse(JSON.stringify(doc ?? {}));
                    previous = store.active;
                    if (!previous) return;
                    applyStop(store, "off", store.active);
                    applyGoalStoreToDoc(doc, store);
                });
                if (previous) {
                    emitGoalState(session.id, buildGoalStatePayload(previous, false, shouldKeepResumeState("off")));
                }
            } catch (error) {
                ctx.log.warn(`[goal] abort 收线停止失败: ${error instanceof Error ? error.message : String(error)}`);
            }
        });
        return () => {
            disposeAbort();
        };
    };
}

// ─── durable 装配入口 ────────────────────────────────────────────

/**
 * durable 装配（Wave2，Task 10）：GenerationTask.onYield 续跑钩子 + /goal 命令
 * （进程常驻注册表，幂等覆盖写）。
 */
/**
 * /goal 命令（声明式导出，宿主收集盖章——照官方 tools/sections 同风格；
 * 处理器无状态、以 sessionId 为参，多会话共用）。 */
export const commands: ExtensionCommandDeclaration[] = [
    {
        name: "goal",
        description: "自动在每轮回复后继续发送消息",
        handler: async (sessionId, args) => {
            try {
                const parsed = parseGoalCommand(args, loadGoalDefaults());

                switch (parsed.kind) {
                    case "help":
                        // 帮助文本走命令回执（command-response 可见）；不再写 transcript 卡片
                        return { handled: true, message: GOAL_HELP_TEXT };
                    case "restart": {
                        const result = await goalRestart(sessionId);
                        // 失败信息（无最近任务配置）走命令回执可见；成功时 message 为 undefined
                        return { handled: true, message: result.message };
                    }
                    case "resume": {
                        const result = await goalResume(sessionId);
                        // 失败信息（无可恢复状态）走命令回执可见；成功时 message 为 undefined
                        return { handled: true, message: result.message };
                    }
                    case "start": {
                        const config: GoalStoredConfig = {
                            startMessage: parsed.startMessage,
                            turnMessage: parsed.turnMessage,
                            maxTurns: parsed.maxTurns,
                            llmJudge: parsed.llmJudge,
                        };
                        const fresh = buildFreshState(config);
                        await updateStoreInSession(sessionId, (current) => {
                            current.lastConfig = config;
                            current.active = fresh;
                            current.resume = cloneState(fresh);
                        });
                        // emit 先于 startRun：对齐 goalResume/goalRestart，防 clear 落在
                        // startRun await 窗口内时迟到的 enabled=true 推送复活幽灵状态条
                        emitGoalState(sessionId, buildGoalStatePayload(fresh, true, true));
                        await startRun(sessionId, config.startMessage + STATUS_REPORT_REQUIREMENT);
                        return { handled: true };
                    }
                }
            } catch (error) {
                const message = error instanceof Error ? error.message : String(error);
                return { handled: true, message: `参数错误: ${message}` };
            }
        },
    },
];

/**
 * Extension（1.0.0 官方形态，Task 10.5）：模块级 const——自动续跑决策点
 * （旧 before_run_end → GenerationTask.onYield）：
 * - 交互等待 turn：terminate 工具路径不触发 onYield——状态保留、不消耗轮数；
 * - maxTurns 达上限 / 裁判停止 / 裁判失败：停止，状态经 ext.goal_state 扩展事件推送
 *   （零落盘，不写展示卡；judge-error 保留 resume）；
 * - 其余：返回 { kind: "continue", continue }——引擎在收尾边界原子提交续跑用户条目
 *   并交给后继 generation（旧 { followUp } 返回值提交语义的对位；1.6.1 起
 *   onYield 钩子结果 tagged 化，判别字段 kind）。
 */
export const extension: Extension = defineExtension({
    name: "goal",
    hooks: [
    hook(GenerationTask, {
        onYield: async (answer, api, context) => {
            if (!configuredCtx) return undefined;
            const owner = await configuredCtx.sessions.readAgentId(api, context);
            const scopeId = owner !== undefined
                ? await configuredCtx.sessions.resolveSessionScopeId(api, api.conversationId, context)
                : undefined;
            const sessionId = owner !== undefined && scopeId !== undefined ? encodeSessionId(owner, scopeId) : "";
            const store = await readStoreFromHook(api, context);
            const state = store.active;
            if (!state?.enabled) return undefined;

            const decision = evaluateGoalTurn(state);
            if (decision.stop && decision.kind) {
                const stopKind = decision.kind;
                let stoppedState: GoalState | undefined;
                const applied = await mutateStoreGuarded(api, context, (doc) => {
                    if (doc.active?.startedAt !== state.startedAt) return false;
                    stoppedState = cloneState(doc.active);
                    applyStop(doc, stopKind, stoppedState);
                    return true;
                });
                if (!applied || !stoppedState) return undefined;
                emitGoalState(sessionId, buildGoalStatePayload(stoppedState, false, shouldKeepResumeState(stopKind)));
                return undefined;
            }

            let judgeDecision: JudgeDecision | undefined;
            let judgeError: string | undefined;
            const lastAssistantText = answerTextOf(answer);
            if (state.llmJudge.enabled && lastAssistantText) {
                try {
                    judgeDecision = await runJudge(
                        state.llmJudge,
                        lastAssistantText,
                        await sessionModelRef(api, context),
                        sessionId,
                        context.abortSignal,
                    );
                } catch (error) {
                    judgeError = error instanceof Error ? error.message : String(error);
                }
                if (context.abortSignal?.aborted) return undefined;
                if (judgeError !== undefined) {
                    configuredCtx.log.error(`[goal] judge failed, stopping: ${judgeError}`);
                    let stoppedState: GoalState | undefined;
                    const applied = await mutateStoreGuarded(api, context, (doc) => {
                        if (doc.active?.startedAt !== state.startedAt) return false;
                        stoppedState = cloneState(doc.active);
                        applyStop(doc, "judge-error", stoppedState);
                        return true;
                    });
                    if (!applied || !stoppedState) return undefined;
                    emitGoalState(sessionId, buildGoalStatePayload(stoppedState, false, shouldKeepResumeState("judge-error")));
                    return undefined;
                }
                if (!judgeDecision?.continue) {
                    let stoppedState: GoalState | undefined;
                    const applied = await mutateStoreGuarded(api, context, (doc) => {
                        if (doc.active?.startedAt !== state.startedAt) return false;
                        stoppedState = cloneState(doc.active);
                        applyStop(doc, "judge-stop", stoppedState);
                        return true;
                    });
                    if (!applied || !stoppedState) return undefined;
                    emitGoalState(sessionId, buildGoalStatePayload(stoppedState, false, shouldKeepResumeState("judge-stop")));
                    return undefined;
                }
            }

            // 裁判 continueMessage 优先；空/缺失时回退 --turn-prompt/默认消息。
            const judgeContinueMessage = judgeDecision?.continueMessage;
            const hasJudgeContinueMessage = typeof judgeContinueMessage === "string" && judgeContinueMessage.trim().length > 0;
            const messageToSend = state.llmJudge.enabled && hasJudgeContinueMessage
                ? judgeContinueMessage
                : state.turnMessage;

            // 返回即提交（continue 条目由引擎在收尾边界原子落账），turnCount 同步推进
            //（裁判失败轮次在上方早退，不消耗轮数预算——旧不变量）。
            let updatedState: GoalState | undefined;
            const applied = await mutateStoreGuarded(api, context, (doc) => {
                if (doc.active?.startedAt !== state.startedAt) return false;
                const nextActive = cloneState(doc.active);
                nextActive.turnCount = decision.nextTurnCount;
                doc.active = nextActive;
                doc.resume = cloneState(nextActive);
                updatedState = nextActive;
                return true;
            });
            if (!applied || !updatedState) return undefined;
            emitGoalState(sessionId, buildGoalStatePayload(updatedState, true, true));
            return { kind: "continue", continue: messageToSend };
        },
    }),
    ],
});

export const activate = definePlugin((ctx: ExtensionContext): ExtensionActivation => {
    configuredCtx = ctx;
    ctx.onDispose(() => {
        configuredCtx = undefined;
    });
    configureGoalConfig(ctx.config);
    configureGoalJudge({ models: ctx.models, log: ctx.log });

    return {
        extension,
        commands,
        contributions: {
            eventSources: [goalStateEventSource],
        },
        sessionObserver: createGoalSessionObserver(ctx),
        server: {
            mountRoutes: (app, basePath) => {
                // Mount /settings BEFORE /:sessionId/* control routes
                app.route(basePath, createGoalSettingsRoutes({ config: ctx.config, models: ctx.models }));
                app.route(basePath, createGoalControlRoutes(ctx.sessions));
            },
            resolveScopeTargets: (c) => {
                const subPath = c.req.path.startsWith(GOAL_BASE_PATH)
                    ? c.req.path.slice(GOAL_BASE_PATH.length)
                    : c.req.path;
                const match = /^\/([^/]+)\/(?:stop|resume|restart|clear)$/.exec(subPath);
                if (!match?.[1]) return {};
                try {
                    return { sessionIds: [decodeURIComponent(match[1])] };
                } catch {
                    return {};
                }
            },
        },
    };
});
