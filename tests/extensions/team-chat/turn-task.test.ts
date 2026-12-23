/**
 * GroupTurnTask 相逻辑单测（mock runtime/tx/sessionOps，直测 deliver/report/abort）。
 *
 * 断言面（v7 单 adapter）：waiting 链首进 park、成员完整回合（configure+submit+
 * wait+回投）、(pass) 沉默、@ 回环 spoken 去重与深度熔断、agent 引用成员 hub 库
 * 投递、abort 对账（queue 摘除+中止行回投+persistent 显式 abort）；v7.4.3 补：权威
 * 回刷 payload（hub 配置直发/缺省 null 清除）、v6 旧登记守卫重建。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { decodeSessionId, encodeSessionId, type ExtensionContext } from "@seedagent/sdk";
import { setTeamChatContext } from "@/extensions/team-chat/ctx.js";

const { readBranchEntries, postCustomEntry, abortSession, sharedToolsNames, getSessionInfo } = vi.hoisted(() => ({
    readBranchEntries: vi.fn(),
    postCustomEntry: vi.fn(),
    abortSession: vi.fn(),
    sharedToolsNames: vi.fn(),
    getSessionInfo: vi.fn(),
}));

const { notifyEnabled, notifySendMock } = vi.hoisted(() => ({
    notifyEnabled: { value: true },
    notifySendMock: vi.fn(async () => undefined),
}));

const hubConfigState = vi.hoisted(() => ({ provider: undefined as string | undefined, model: undefined as string | undefined, thinkingLevel: undefined as string | undefined }));
const wsBroadcastMock = vi.fn();

beforeEach(() => {
    setTeamChatContext({
        id: "team-chat",
        log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
        paths: { agentDir: (id: string) => `/agents/${id}`, dataDir: "/data/team-chat" },
        config: {
            get: () => ({}),
            update: vi.fn(),
            host: () => ({ serverPort: 18777, disabledExtensions: [] }),
        },
        agents: {
            has: (agentId: string) => agentId === "team-chat-hub",
            load: (agentId: string) => agentId === "team-chat-hub"
                ? { id: agentId, name: agentId, defaultProvider: hubConfigState.provider, defaultModel: hubConfigState.model, defaultThinkingLevel: hubConfigState.thinkingLevel }
                : { id: agentId, name: agentId },
            list: () => ["team-chat-hub"],
            save: vi.fn(),
            getSkills: async () => [],
            getExtensionCatalogGlobal: () => [
                { id: "subagents", name: "subagents", tags: ["no-subsession"] },
                { id: "team-chat", name: "team-chat", tags: ["no-subsession"] },
            ],
            getGlobalCatalogSnapshot: async () => ({
                tools: [],
                skills: [],
            }),
        },
        sessions: {
            branchEntries: readBranchEntries,
            postCustomEntry,
            abort: abortSession,
            deleteMany: vi.fn(),
            info: getSessionInfo,
            readMeta: () => undefined,
        },
        events: {
            broadcast: wsBroadcastMock,
            shouldAutoNotify: () => notifyEnabled.value,
            dispatchNotification: notifySendMock,
        },
        host: {
            contracts: {
                getNoSubsessionExtensionIds: () => ["subagents", "team-chat"],
                getInteractiveTools: async () => {
                    const out: Record<string, string> = {};
                    for (const name of (sharedToolsNames() ?? [])) out[name] = name;
                    return out;
                },
            },
        },
        models: {
            resolveModel: async () => undefined,
            directCall: async () => ({ text: "" }),
        },
    } as unknown as ExtensionContext);
});

vi.mock("@earendil-works/pi-durable", async (importOriginal) => {
    const actual = await importOriginal<typeof import("@earendil-works/pi-durable")>();
    return { ...actual, configure: vi.fn() };
});

import { configure } from "@earendil-works/pi-durable";

import { broadcastGroupState, GroupTurnTask, MAX_RELAY_DEPTH, parsePositiveConvId } from "@/extensions/team-chat/turn-task.js";
import type { TurnInput } from "@/extensions/team-chat/types.js";
import { memberConfigureChange } from "@/extensions/team-chat/member-config.js";
import type { GroupMemberDoc } from "@/extensions/team-chat/types.js";

// ─── 测试脚手架 ──────────────────────────────────────────────────────────

interface DocState {
    members: GroupMemberDoc[];
    bulletin: string;
    defaultResponder?: { kind: "member" | "everyone" | "mentions" | "auto"; memberKey?: string };
    executionMode?: "sequential" | "parallel";
    defaultProvider?: string;
    defaultModel?: string;
    defaultThinkingLevel?: string;
    persistentSessions: Record<string, string>;
    persistentWatermarks?: Record<string, number>;
    queue: { taskId: string; message: string; picks: string[]; enqueuedAt: number }[];
}

function inlineMember(key: string, name: string, persistent = false): GroupMemberDoc {
    return { key, name, source: { type: "inline", systemPrompt: `你是 ${name}` }, persistent };
}

function agentMember(key: string, name: string, agentId: string, persistent = false): GroupMemberDoc {
    return { key, name, source: { type: "agent", agentId }, persistent };
}

let docState: DocState;
let committedStates: unknown[];
let createdTasks: { input: TurnInput; options: unknown }[];
let txTaskSeq = 1000;
let convSeq = 5000;

function makeInput(overrides: Partial<TurnInput> = {}): TurnInput {
    return {
        shellConversationId: 42,
        speakerName: "主人",
        message: "@Bob 干活",
        picks: ["in-bob"],
        relayDepth: 0,
        answered: [],
        ...overrides,
    };
}

/** runtime/tx mock：commit 收集状态；tx.doc 返回真 docState；conversation 返回 handle。 */
function makeRuntime(handles: Map<number, { submit: ReturnType<typeof vi.fn>; wait: ReturnType<typeof vi.fn> }>) {
    const tx = {
        doc: async () => docState,
        createTask: async (_task: unknown, input: TurnInput, options: unknown) => {
            txTaskSeq += 1;
            createdTasks.push({ input, options });
            return txTaskSeq;
        },
        createConversation: async () => {
            convSeq += 1;
            return { id: convSeq };
        },
    };
    return {
        taskId: 100,
        now: () => Date.now(),
        // RegistrySnapshot 形状（TaskRuntime.registry 的真面——installed() 在
        // snapshot 上而非 Registry 上，第 3 轮审核 P1-1 的 mock 修正）
        registry: { installed: () => [{ name: "subagents" }, { name: "coding-tools" }] },
        commit: async (change: (t: unknown) => unknown) => {
            const state = await change(tx);
            committedStates.push(state);
            return undefined; // runtime.commit 返回 void（闭包捕获语义）
        },
        conversation: async (id: number) => handles.get(id),
    };
}

function makeHandle(text = "") {
    const settled = { status: text === "" ? "done" : "done" };
    return {
        submit: vi.fn(async () => ({ wait: vi.fn(async () => settled) })),
    } as { submit: ReturnType<typeof vi.fn>; wait: ReturnType<typeof vi.fn> };
}

/** 动态 import + .then 链落定（通知调用是 fire-and-forget 微任务）。 */
const flushNotifyImport = () => new Promise((resolve) => setTimeout(resolve, 10));

/** 一步跑完 deliver+report（等价两相顺序执行）。 */
async function runTurn(
    input: TurnInput,
    handles: Map<number, { submit: ReturnType<typeof vi.fn>; wait: ReturnType<typeof vi.fn> }>,
): Promise<void> {
    const runtime = makeRuntime(handles);
    await (GroupTurnTask.definition.phases as Record<string, (reporter: unknown, runtime: unknown, ctx: unknown) => Promise<void>>).deliver!(
        { input, state: { checkpoint: { phase: "deliver", memberIndex: 0, results: [] } } },
        runtime,
        {},
    );
    // deliver 相推进后的 checkpoint：从 committed 状态里找最后一个 running 的
    const lastRunning = [...committedStates].reverse().find((s) => (s as { status?: string })?.status === "running") as
        | { checkpoint: { phase: string; memberIndex: number; results: unknown[]; waitedOn?: string } }
        | undefined;
    await (GroupTurnTask.definition.phases as Record<string, (reporter: unknown, runtime: unknown, ctx: unknown) => Promise<void>>).report!(
        { input, state: { checkpoint: lastRunning?.checkpoint ?? { phase: "report", memberIndex: 0, results: [] } } },
        runtime,
        {},
    );
}

beforeEach(() => {
    vi.clearAllMocks();
    txTaskSeq = 1000;
    convSeq = 5000;
    docState = { members: [inlineMember("in-bob", "Bob")], bulletin: "", persistentSessions: {}, queue: [] };
    committedStates = [];
    createdTasks = [];
    // 壳会话窗口（免锁缝读）：默认一条历史
    readBranchEntries.mockImplementation(async (_groupId: string, convId: number) => {
        if (convId === 42) {
            return [{ kind: "team.user_message", data: { speaker: "主人", text: "历史", ts: 1 } }];
        }
        // 子会话/成员会话的提取面：一条 user + 一条 assistant
        return [
            { kind: "pi.user", model: [{ role: "user", content: "input" }] },
            { kind: "pi.assistant", model: [{ role: "assistant", content: "完成了" }] },
        ];
    });
    postCustomEntry.mockResolvedValue(undefined);
    getSessionInfo.mockResolvedValue({ deleted: false });
});

afterEach(() => {
    // context broadcast mock cleared by beforeEach
});

// ─── 用例 ────────────────────────────────────────────────────────────────

describe("deliver 相：waiting 链", () => {
    it("prevTaskId 在场 → 首进 commit waiting on:[prev] 并 return（park）", async () => {
        const input = makeInput({ prevTaskId: "77" });
        const runtime = makeRuntime(new Map());
        await (GroupTurnTask.definition.phases as Record<string, (r: unknown, rt: unknown, c: unknown) => Promise<void>>).deliver!(
            { input, state: { checkpoint: { phase: "deliver", memberIndex: 0, results: [] } } },
            runtime,
            {},
        );
        const waitingState = committedStates.find((s) => (s as { status?: string })?.status === "waiting");
        expect(waitingState).toMatchObject({ status: "waiting", on: [77], policy: "allSettled" });
        // 未投递任何成员
        expect(readBranchEntries).not.toHaveBeenCalled();
    });

    it("waitedOn 已设（resume 重进）→ 不再 waiting，直接投递", async () => {
        const handles = new Map([[5001, makeHandle()]]);
        const input = makeInput({ prevTaskId: "77" });
        const runtime = makeRuntime(handles);
        await (GroupTurnTask.definition.phases as Record<string, (r: unknown, rt: unknown, c: unknown) => Promise<void>>).deliver!(
            { input, state: { checkpoint: { phase: "deliver", memberIndex: 0, results: [], waitedOn: "77" } } },
            runtime,
            {},
        );
        expect(committedStates.some((s) => (s as { status?: string })?.status === "waiting")).toBe(false);
        // 推进到 report 相
        const last = committedStates[committedStates.length - 1] as { checkpoint?: { phase: string } };
        expect(last?.checkpoint?.phase).toBe("report");
    });
});

describe("inline 完整回合", () => {
    it("per-turn：configure 收到人格+剔 subagents；submit 带 requestId；回投 team.bot_message", async () => {
        const handles = new Map([[5001, makeHandle()]]);
        await runTurn(makeInput(), handles);

        // configure：instructions=人格，extensions.remove=对象数组剔 subagents（P1-1：字符串数组静默失效）
        expect(configure).toHaveBeenCalledWith(
            expect.anything(),
            5001,
            expect.objectContaining({ extensions: { remove: [{ name: "subagents" }] } }),
        );
        // submit requestId = team:<taskId>:<memberKey>
        expect(handles.get(5001)!.submit).toHaveBeenCalledWith(
            expect.objectContaining({ type: "input", requestId: "team:100:in-bob" }),
            expect.anything(),
        );
        // 回投（标准 seed.message 协议）
        expect(postCustomEntry).toHaveBeenCalledWith(
            "team-chat-hub", 42, "seed.message",
            expect.objectContaining({
                role: "assistant",
                content: "完成了",
                sender: expect.objectContaining({ key: "in-bob", name: "Bob" }),
            }),
        );
    });

    it("persistent:true：长活锚 + child 挂锚 + doc 登记；再次回合复用同一 child", async () => {
        docState.members = [inlineMember("in-bob", "Bob", true)];
        const handles = new Map([[5001, makeHandle()]]);
        await runTurn(makeInput(), handles);

        expect(docState.persistentSessions["in-bob"]).toBe("5001");
        // 第二回合：不再建锚（readBranchEntries 第二次仍读 doc 已有记录）
        const handles2 = new Map([[5001, makeHandle()]]);
        committedStates = [];
        createdTasks = [];
        await runTurn(makeInput(), handles2);
        expect(docState.persistentSessions["in-bob"]).toBe("5001");
        // 权威回刷（v7.4）：hub 配置缺省 → model/thinkingLevel 显式 null 清除
        //（回退链终点，防首回合值永久定格）；instructions/tools 照发
        const cfgCalls = (configure as ReturnType<typeof vi.fn>).mock.calls;
        expect(cfgCalls.length).toBeGreaterThanOrEqual(2);
        const refresh = cfgCalls[cfgCalls.length - 1][2] as { model: unknown; thinkingLevel: unknown };
        expect(refresh.model).toBeNull();
        expect(refresh.thinkingLevel).toBeNull();
    });

    it("persistent 复用：TeamGroupDoc 默认三件 → 权威回刷直发群默认模型/思考（单一真相源）", async () => {
        docState.defaultProvider = "hp";
        docState.defaultModel = "hm";
        docState.defaultThinkingLevel = "high";
        docState.members = [inlineMember("in-bob", "Bob", true)];
        await runTurn(makeInput(), new Map([[5001, makeHandle()]]));
        const handles2 = new Map([[5001, makeHandle()]]);
        await runTurn(makeInput(), handles2);
        const cfgCalls = (configure as ReturnType<typeof vi.fn>).mock.calls;
        const refresh = cfgCalls[cfgCalls.length - 1][2] as { model: unknown; thinkingLevel: unknown };
        expect(refresh.model).toEqual({ provider: "hp", modelId: "hm" });
        expect(refresh.thinkingLevel).toBe("high");
    });

    it("(pass) 沉默：不回投、无接力", async () => {
        readBranchEntries.mockImplementation(async (_g: string, convId: number) => {
            if (convId === 42) return [];
            return [
                { kind: "pi.user", model: [{ role: "user", content: "x" }] },
                { kind: "pi.assistant", model: [{ role: "assistant", content: "(pass)" }] },
            ];
        });
        await runTurn(makeInput(), new Map([[5001, makeHandle()]]));
        expect(postCustomEntry).not.toHaveBeenCalled();
        expect(createdTasks).toHaveLength(0);
    });
});

describe("群主委派说明", () => {
    // inline 成员 prompt 文本经 handle.submit({content}) 下发；childId=convSeq 自增（5001 起）
    const ownerPromptOf = (handles: Map<number, { submit: ReturnType<typeof vi.fn> }>) =>
        handles.get(5001)!.submit.mock.calls[0]![0]!.content as string;

    it("多成员群：群主 prompt 含成员实名单+能力摘要（inline 人格截断/agent 引用 id），按能力派活提示", async () => {
        docState.members = [
            inlineMember("in-owner", "Owner"),
            inlineMember("in-bob", "Bob"),
            agentMember("ag-main", "main", "main"),
        ];
        // 无 @ 场景：router 决选群主（members[0]）应答
        const handles = new Map([[5001, makeHandle()]]);
        await runTurn(makeInput({ message: "帮我干活", picks: ["in-owner"] }), handles);

        const promptText = ownerPromptOf(handles);
        expect(promptText).toContain("你是本群群主");
        // inline 成员：人格摘要（压平后首段）
        expect(promptText).toContain("@Bob（你是 Bob）");
        // agent 引用成员：agentId 即能力提示
        expect(promptText).toContain("@main（agent main）");
        expect(promptText).toContain("按成员能力派活");
    });

    it("单成员群不注入委派段；普通成员不注入（避免全员自发调度）", async () => {
        docState.members = [inlineMember("in-owner", "Owner")];
        let handles = new Map([[5001, makeHandle()]]);
        await runTurn(makeInput({ picks: ["in-owner"] }), handles);
        expect(ownerPromptOf(handles)).not.toContain("你是本群群主");

        // 双成员但应答者是普通成员：无委派段（childId 随 convSeq 递增）
        docState.members = [inlineMember("in-owner", "Owner"), inlineMember("in-bob", "Bob")];
        handles = new Map([[5002, makeHandle()]]);
        await runTurn(makeInput({ picks: ["in-bob"] }), handles);
        expect(handles.get(5002)!.submit.mock.calls[0]![0]!.content as string).not.toContain("你是本群群主");
    });

    it("超长人格截断（MEMBER_BRIEF_MAX）：不把多成员人格堆爆群主 prompt", async () => {
        const long = "专精前端" + "细".repeat(200);
        docState.members = [
            inlineMember("in-owner", "Owner"),
            { key: "in-bob", name: "Bob", source: { type: "inline", systemPrompt: long }, persistent: false },
        ];
        const handles = new Map([[5001, makeHandle()]]);
        await runTurn(makeInput({ picks: ["in-owner"] }), handles);
        const promptText = ownerPromptOf(handles);
        const brief = promptText.match(/@Bob（[^）]*）/)?.[0] ?? "";
        // 摘要段截到 60 字+省略号，不含全文
        expect(brief.length).toBeLessThanOrEqual("@Bob（）".length + 61);
        expect(promptText).not.toContain("细".repeat(100));
    });
});

describe("agent 引用成员（后台子代理统一）", () => {
    it("非 persistent：hub 库 per-turn child 提交 → 文本回投", async () => {
        docState.members = [agentMember("ag-main", "Main", "main")];
        const handles = new Map([[5001, makeHandle()]]);
        await runTurn(makeInput({ message: "@Main 干活", picks: ["ag-main"] }), handles);

        // v7 单 adapter：与 inline 同构——hub child submit（跨库 newSession/prompt 已删）
        expect(handles.get(5001)!.submit).toHaveBeenCalledWith(
            expect.objectContaining({ requestId: "team:100:ag-main" }),
            expect.anything(),
        );
        expect(postCustomEntry).toHaveBeenCalledWith(
            "team-chat-hub", 42, "seed.message",
            expect.objectContaining({
                role: "assistant",
                content: "完成了",
                sender: expect.objectContaining({ name: "Main" }),
            }),
        );
    });

    it("persistent：登记 hub 库 child convId（纯数字），第二回合复用同 child", async () => {
        docState.members = [agentMember("ag-main", "Main", "main", true)];
        const handles = new Map([[5001, makeHandle()]]);
        await runTurn(makeInput({ picks: ["ag-main"] }), handles);
        expect(docState.persistentSessions["ag-main"]).toBe("5001");

        // 第二回合：登记命中 → 同 child 再提交，无新 child（convSeq 不推进）
        await runTurn(makeInput({ picks: ["ag-main"] }), new Map([[5001, makeHandle()]]));
        expect(handles.get(5001)!.submit).toHaveBeenCalledTimes(1);
        expect(docState.persistentSessions["ag-main"]).toBe("5001");
    });
});

describe("ext.team_state 广播（在飞进度 + 终态）", () => {
    it("普通回合：deliver 广播在飞进度（activeMemberNames），终态广播 busy=false", async () => {
        docState.members = [inlineMember("in-bob", "Bob")];
        await runTurn(makeInput(), new Map([[5001, makeHandle()]]));
        const stateCalls = wsBroadcastMock.mock.calls.filter((c: unknown[]) => (c[0] as { event?: string })?.event === "ext.team_state");
        expect(stateCalls).toHaveLength(2);
        expect(stateCalls[0]![0].data).toMatchObject({
            busy: true,
            activeMemberKeys: ["in-bob"],
            activeMemberNames: ["Bob"],
            completedMemberKeys: [],
            picks: ["in-bob"],
        });
        expect(stateCalls[1]![0].data).toMatchObject({ busy: false, queueLength: 0, queue: [] });
        expect(stateCalls[1]![0].sessionId).toBe("team-chat-hub-42");
    });

    it("接力回合终态 → queue 残留 → 末条状态广播 busy=true（客户端等待态不熄灭）", async () => {
        docState.members = [inlineMember("in-bob", "Bob"), inlineMember("in-carol", "Carol")];
        readBranchEntries.mockImplementation(async (_g: string, convId: number) => {
            if (convId === 42) return [];
            return [
                { kind: "pi.user", model: [{ role: "user", content: "x" }] },
                { kind: "pi.assistant", model: [{ role: "assistant", content: "@Carol 你来" }] },
            ];
        });
        await runTurn(makeInput(), new Map([[5001, makeHandle()]]));
        const stateCalls = wsBroadcastMock.mock.calls.filter((c: unknown[]) => (c[0] as { event?: string })?.event === "ext.team_state");
        expect(stateCalls.length).toBeGreaterThanOrEqual(2);
        expect(stateCalls[stateCalls.length - 1]![0].data).toMatchObject({
            busy: true,
            queueLength: 1,
            headTaskId: "1001",
            queue: [expect.objectContaining({ taskId: "1001", picks: ["in-carol"] })],
        });
    });
});

describe("@ 回环", () => {
    it("回复 @ 未应答成员 → 终态 commit 同事务建接力任务（answered 仅记已发言历史）", async () => {
        docState.members = [inlineMember("in-bob", "Bob"), inlineMember("in-carol", "Carol")];
        readBranchEntries.mockImplementation(async (_g: string, convId: number) => {
            if (convId === 42) return [];
            return [
                { kind: "pi.user", model: [{ role: "user", content: "x" }] },
                { kind: "pi.assistant", model: [{ role: "assistant", content: "@Carol 你来" }] },
            ];
        });
        await runTurn(makeInput(), new Map([[5001, makeHandle()]]));

        expect(createdTasks).toHaveLength(1);
        expect(createdTasks[0]!.input).toMatchObject({
            picks: ["in-carol"],
            relayDepth: 1,
            speakerName: "Bob",
            answered: ["in-bob"],
        });
        expect(createdTasks[0]!.input.prevTaskId).toBeUndefined();
        expect(docState.queue.map((q) => q.taskId)).toContain(String(txTaskSeq));
    });

    it("多成员回合收集全部成员的 @（不再只看最后一位）", async () => {
        docState.members = [
            inlineMember("in-pm", "产品"),
            inlineMember("in-arch", "架构"),
            inlineMember("in-fe", "前端"),
        ];
        readBranchEntries.mockImplementation(async (_g: string, convId: number) => {
            if (convId === 42) return [];
            if (convId === 5001) {
                return [
                    { kind: "pi.user", model: [{ role: "user", content: "x" }] },
                    { kind: "pi.assistant", model: [{ role: "assistant", content: "@前端：请画一下原型" }] },
                ];
            }
            return [
                { kind: "pi.user", model: [{ role: "user", content: "x" }] },
                { kind: "pi.assistant", model: [{ role: "assistant", content: "后端接口没问题" }] },
            ];
        });
        const handles = new Map([[5001, makeHandle()], [5002, makeHandle()]]);
        await runTurn(makeInput({ picks: ["in-pm", "in-arch"] }), handles);

        expect(createdTasks).toHaveLength(1);
        expect(createdTasks[0]!.input).toMatchObject({
            picks: ["in-fe"],
            speakerName: "产品",
            message: "@前端：请画一下原型",
        });
    });

    it("群主派活 → 成员做完回报 @群主 验收汇总（松绑 spoken 上限 2 次）", async () => {
        docState.members = [inlineMember("in-owner", "群主"), inlineMember("in-dev", "开发")];
        readBranchEntries.mockImplementation(async (_g: string, convId: number) => {
            if (convId === 42) return [];
            return [
                { kind: "pi.user", model: [{ role: "user", content: "x" }] },
                { kind: "pi.assistant", model: [{ role: "assistant", content: "@群主：代码改完了，请验收" }] },
            ];
        });
        await runTurn(makeInput({ picks: ["in-dev"], relayDepth: 1, answered: ["in-owner"] }), new Map([[5001, makeHandle()]]));

        expect(createdTasks).toHaveLength(1);
        expect(createdTasks[0]!.input).toMatchObject({
            picks: ["in-owner"],
            relayDepth: 2,
            speakerName: "开发",
            answered: ["in-owner", "in-dev"],
        });
    });

    it("spoken 去重：@ 已应答成员（answered 链上）→ 不接力", async () => {
        docState.members = [inlineMember("in-bob", "Bob")];
        readBranchEntries.mockImplementation(async (_g: string, convId: number) => {
            if (convId === 42) return [];
            return [
                { kind: "pi.user", model: [{ role: "user", content: "x" }] },
                { kind: "pi.assistant", model: [{ role: "assistant", content: "@Bob 自己" }] },
            ];
        });
        await runTurn(makeInput({ answered: ["in-bob"] }), new Map([[5001, makeHandle()]]));
        expect(createdTasks).toHaveLength(0);
    });

    it("深度熔断：relayDepth=MAX → 不接力", async () => {
        readBranchEntries.mockImplementation(async (_g: string, convId: number) => {
            if (convId === 42) return [];
            return [
                { kind: "pi.user", model: [{ role: "user", content: "x" }] },
                { kind: "pi.assistant", model: [{ role: "assistant", content: "@Carol" }] },
            ];
        });
        docState.members = [inlineMember("in-bob", "Bob"), inlineMember("in-carol", "Carol")];
        // 契约钉：熔断深度是 spec 值 3（A→B→C 三级接力；常量被动改会让本用例
        // 随之漂移而非变红）
        expect(MAX_RELAY_DEPTH).toBe(3);
        await runTurn(makeInput({ relayDepth: MAX_RELAY_DEPTH }), new Map([[5001, makeHandle()]]));
        expect(createdTasks).toHaveLength(0);
    });
});

describe("abort 相：终态对账", () => {
    it("queue 摘除本任务 + 回投中止行 + persistent 会话显式 abort", async () => {
        docState.queue = [{ taskId: "100", message: "m", picks: [], enqueuedAt: 1 }];
        const runtime = makeRuntime(new Map());
        await (GroupTurnTask.definition as unknown as { abort: (r: unknown, rt: unknown, c: unknown) => Promise<void> }).abort(
            {
                input: makeInput(),
                state: {
                    checkpoint: {
                        phase: "deliver", memberIndex: 1,
                        results: [{ key: "in-bob", name: "Bob", text: "", ok: true, drivenPersistentSession: "team-chat-hub-5001" }],
                    },
                },
            },
            runtime,
            {},
        );
        expect(docState.queue).toHaveLength(0);
        expect(postCustomEntry).toHaveBeenCalledWith(
            "team-chat-hub", 42, "seed.message",
            expect.objectContaining({ role: "system", meta: expect.objectContaining({ aborted: true }) }),
        );
        expect(abortSession).toHaveBeenCalledWith("team-chat-hub-5001");
        // abort 不通知（对齐普通会话：用户中止不通知）
        await flushNotifyImport();
        expect(notifySendMock).not.toHaveBeenCalled();
    });

    it("终态 outcome 携带 childSessions（childIdByKey → sessionId 投影）", async () => {
        const runtime = makeRuntime(new Map());
        await (GroupTurnTask.definition as unknown as { abort: (r: unknown, rt: unknown, c: unknown) => Promise<void> }).abort(
            {
                input: makeInput(),
                state: {
                    checkpoint: {
                        phase: "deliver", memberIndex: 1,
                        results: [],
                        childIdByKey: { "in-bob": 5001 },
                    },
                },
            },
            runtime,
            {},
        );
        const terminal = committedStates.find((s) => (s as { status?: string })?.status === "terminal") as
            | { outcome: { status: string; result: { childSessions: Record<string, string> } | null } }
            | undefined;
        expect(terminal?.outcome).toEqual({
            status: "aborted",
            result: { childSessions: { "in-bob": "team-chat-hub-5001" } },
        });
    });
});

describe("deliver 相级异常 → finalizeFailedTurn（S-I2/S-I3 回归钉）", () => {
    /** commit 计数包装：仅第 nth 次抛错（其余透传）——投递路径的 commit 序：
     *  #1 readGroupState 读事务、#2 deliverMember 建子会话+configure、
     *  #3 成员后 commitCheckpoint、#4 相迁移；#3 抛错=2.5 相级兑底入口，
     *  且 cp.childIdByKey 已置（#2 已落）——恰断 S-I2「错误收尾停 per-turn
     *  子会话」的集合面 */
    function throwOnNthCommit(runtime: ReturnType<typeof makeRuntime>, nth: number | "always"): void {
        let calls = 0;
        const base = runtime.commit.bind(runtime);
        runtime.commit = async (change: (t: unknown) => unknown) => {
            calls += 1;
            if (nth === "always" || calls === nth) throw new Error("sqlite boom");
            return base(change);
        };
    }

    it("checkpoint commit 抛错 → 终态 completed+childSessions、queue 摘除、在飞子会话 abort、失败行回投", async () => {
        docState.queue = [
            { taskId: "100", message: "m", picks: ["in-bob"], enqueuedAt: 1 },
            { taskId: "900", message: "m2", picks: [], enqueuedAt: 2 },
        ];
        const runtime = makeRuntime(new Map([[5001, makeHandle()]]));
        throwOnNthCommit(runtime, 3);
        await (GroupTurnTask.definition.phases as Record<string, (r: unknown, rt: unknown, c: unknown) => Promise<void>>).deliver!(
            { input: makeInput(), state: { checkpoint: { phase: "deliver", memberIndex: 0, results: [] } } },
            runtime,
            {},
        );
        // 终态落成（completed + per-turn child 投影）
        const terminal = committedStates.find((s) => (s as { status?: string })?.status === "terminal") as
            | { outcome: { status: string; result: { childSessions: Record<string, string> } | null } }
            | undefined;
        expect(terminal?.outcome).toEqual({
            status: "completed",
            result: { childSessions: { "in-bob": "team-chat-hub-5001" } },
        });
        // queue 摘除本任务（串行链后继不再等死任务）
        expect(docState.queue.map((q) => q.taskId)).toEqual(["900"]);
        // S-I2 对称性：错误收尾同样停 per-turn 子会话（childIdByKey 全集）
        expect(abortSession).toHaveBeenCalledWith("team-chat-hub-5001");
        // 失败行回投（aborted 标记，群历史可诊断）
        expect(postCustomEntry).toHaveBeenCalledWith(
            "team-chat-hub", 42, "seed.message",
            expect.objectContaining({
                role: "system",
                content: expect.stringContaining("回合投递异常终止"),
                meta: expect.objectContaining({ aborted: true }),
            }),
        );
    });

    it("deliver 相任意 commit 持续失败 → best-effort：不上抛（防 faulted 僵尸复活）、不落终态/不回投/不 abort", async () => {
        // throwOnNthCommit "always"：从第一次 commit（含 readGroupState 读）起持续
        // 抩——无论在哪个 commit 位断，相函数都不得重抛（重抛=faulted 僵尸复活，
        // S-I3；交 harness 重试机制兑底）。checkpoint 位单点炸的三相兜底路径由
        // nth:3 用例（上方）覆盖，此处验证持续失败面的整体 best-effort 不变量
        const runtime = makeRuntime(new Map([[5001, makeHandle()]]));
        throwOnNthCommit(runtime, "always");
        // 相函数不重抛（重抛=faulted 僵尸复活，S-I3）；交 harness 重试机制兑底
        await expect(
            (GroupTurnTask.definition.phases as Record<string, (r: unknown, rt: unknown, c: unknown) => Promise<void>>).deliver!(
                { input: makeInput(), state: { checkpoint: { phase: "deliver", memberIndex: 0, results: [] } } },
                runtime,
                {},
            ),
        ).resolves.toBeUndefined();
        expect(committedStates.some((s) => (s as { status?: string })?.status === "terminal")).toBe(false);
        expect(postCustomEntry).not.toHaveBeenCalled();
        expect(abortSession).not.toHaveBeenCalled();
    });
});

describe("群回合收尾通知（通用 NotificationSink 契约）", () => {
    beforeEach(() => {
        notifyEnabled.value = true;
        notifySendMock.mockClear();
        getSessionInfo.mockResolvedValue({ deleted: false, name: "测试群名超长截断用的群名啊呀" });
    });

    it("整链收尾（无接力/无排队残留，busyAfter=false）→ 契约判开时派发通知", async () => {
        await runTurn(makeInput(), new Map([[5001, makeHandle()]]));
        await vi.waitFor(() => expect(notifySendMock).toHaveBeenCalled());
        expect(notifySendMock).toHaveBeenCalledTimes(1);
        const [payload, agentId] = notifySendMock.mock.calls[0] as [Record<string, unknown>, string];
        expect(agentId).toBe("team-chat-hub");
        expect(payload.sessionId).toBe("team-chat-hub-42");
        expect(payload.title).toBe("测试群名超长截断用的群名… 回复完成");
        expect(payload.message).toBe("任务: 测试群名超长截断用的群名…");
        expect(payload.type).toBe("info");
    });

    it("通知契约判关 → 不派发", async () => {
        notifyEnabled.value = false;
        await runTurn(makeInput(), new Map([[5001, makeHandle()]]));
        await flushNotifyImport();
        expect(notifySendMock).not.toHaveBeenCalled();
    });

    it("relay 接力续链（终态同事务建接力任务，busyAfter=true）→ 不通知", async () => {
        docState.members = [inlineMember("in-bob", "Bob"), inlineMember("in-carol", "Carol")];
        readBranchEntries.mockImplementation(async (_g: string, convId: number) => {
            if (convId === 42) return [];
            return [
                { kind: "pi.user", model: [{ role: "user", content: "x" }] },
                { kind: "pi.assistant", model: [{ role: "assistant", content: "@Carol 你来" }] },
            ];
        });
        await runTurn(makeInput(), new Map([[5001, makeHandle()]]));
        expect(createdTasks).toHaveLength(1);
        await flushNotifyImport();
        expect(notifySendMock).not.toHaveBeenCalled();
    });

    it("排队中消息残留（busyAfter=true）→ 不通知（链未收尾，后续回合收尾时再通知）", async () => {
        docState.queue = [{ taskId: "999", message: "排队中", picks: [], enqueuedAt: 1 }];
        await runTurn(makeInput(), new Map([[5001, makeHandle()]]));
        await flushNotifyImport();
        expect(notifySendMock).not.toHaveBeenCalled();
    });

    it("空回合（全员 (pass) 沉默无文本）→ 不通知（对齐普通会话无 assistant 文本不通知）", async () => {
        readBranchEntries.mockImplementation(async (_g: string, convId: number) => {
            if (convId === 42) return [];
            return [
                { kind: "pi.user", model: [{ role: "user", content: "x" }] },
                { kind: "pi.assistant", model: [{ role: "assistant", content: "(pass)" }] },
            ];
        });
        await runTurn(makeInput(), new Map([[5001, makeHandle()]]));
        expect(postCustomEntry).not.toHaveBeenCalled();
        await flushNotifyImport();
        expect(notifySendMock).not.toHaveBeenCalled();
    });
});

// ─── memberConfigureChange（inline 成员子代理级配置面）─────────────────────

describe("memberConfigureChange（子代理级配置）", () => {
    const member = (source: Record<string, unknown>): GroupMemberDoc =>
        ({ key: "in-x", name: "Bot", source: source as GroupMemberDoc["source"], persistent: false });
    const installed = [
        { name: "coding-tools" }, { name: "custom-tools" },
        { name: "subagents" }, { name: "music" }, { name: "diagram-design" },
    ];
    const tools = [
        { tool: { name: "read" } }, { tool: { name: "bash" } }, { tool: { name: "generate_image" } },
    ] as unknown as Array<{ tool: Parameters<typeof memberConfigureChange>[2][number]["tool"] }>;

    it("无白名单配置：仅剔除 no-subsession 标记扩展 + instructions 直写人格", () => {
        const change = memberConfigureChange(
            member({ type: "inline", systemPrompt: "P" }),
            installed,
            tools,
            {},
            "P",
            { excludedExtensions: new Set(["subagents"]) },
        );
        expect(change.instructions).toBe("P");
        expect(change.model).toBeUndefined();
        expect(change.thinkingLevel).toBeUndefined();
        expect(change.tools).toBeUndefined();
        expect(change.extensions).toEqual({ remove: [{ name: "subagents" }] });
    });

    it("成员显式覆盖模型/思考（优先于 hub 配置 defaults）", () => {
        const change = memberConfigureChange(
            member({ type: "inline", systemPrompt: "P", provider: "p1", model: "m1", thinkingLevel: "high" }),
            [], [], { provider: "p0", model: "m0", thinkingLevel: "low" }, "P",
        );
        expect(change.model).toEqual({ provider: "p1", modelId: "m1" });
        expect(change.thinkingLevel).toBe("high");
    });

    it("defaults 兜底（成员未配时生效——v7.4 起传 hub agent 配置）", () => {
        const change = memberConfigureChange(
            member({ type: "inline", systemPrompt: "P" }),
            [], [], { provider: "p0", model: "m0", thinkingLevel: "low" }, "P",
        );
        expect(change.model).toEqual({ provider: "p0", modelId: "m0" });
        expect(change.thinkingLevel).toBe("low");
    });

    it("工具黑名单 → tools.remove（名字命中）", () => {
        const change = memberConfigureChange(
            member({ type: "inline", systemPrompt: "P", disabledTools: ["bash"] }),
            [], tools, {}, "P",
        );
        expect(change.tools).toEqual({ remove: [{ name: "bash" }] });
    });

    it("扩展白名单：基线两件+白名单保留，其余（含 no-subsession 扩展）剔除", () => {
        const change = memberConfigureChange(
            member({ type: "inline", systemPrompt: "P", extensions: ["music"] }),
            installed, [], {}, "P",
            { excludedExtensions: new Set(["subagents"]) },
        );
        const removed = (change.extensions as { remove: Array<{ name: string }> }).remove.map((e) => e.name).sort();
        expect(removed).toEqual(["diagram-design", "subagents"]);
    });

    // ── 权威回刷模式（记忆成员复用路径）：applyChange 的 set(undefined) 是 no-op，
    //    条件展开会让「成员清空/切回默认」永不生效——权威模式恒发字段，
    //    null = 显式清除。v7.4.3 收参后终点从 defaults（=hub agent 配置）内部
    //    推导：defaults 有成对值→下发该值；缺→null ──

    it("权威模式：成员无配置+defaults 有三件 → 回退 defaults（hub 配置，不定格首回合）", () => {
        const change = memberConfigureChange(
            member({ type: "inline", systemPrompt: "P" }), [], [],
            { provider: "shell-p", model: "shell-m", thinkingLevel: "high" }, "P",
            { authoritative: true },
        );
        expect(change.model).toEqual({ provider: "shell-p", modelId: "shell-m" });
        expect(change.thinkingLevel).toBe("high");
    });

    it("权威模式：思考独立投影——defaults 仅 thinking 有值（无成对模型）时 model=null、thinking 照发（不被成对门槛连带丢弃）", () => {
        const change = memberConfigureChange(
            member({ type: "inline", systemPrompt: "P" }), [], [],
            { thinkingLevel: "high" }, "P",
            { authoritative: true },
        );
        expect(change.model).toBeNull();
        expect(change.thinkingLevel).toBe("high");
    });

    it("创建路径：defaults 半对（仅 provider 无 model）→ 整体不发 model；thinking 仍独立生效", () => {
        const change = memberConfigureChange(
            member({ type: "inline", systemPrompt: "P" }), [], [],
            { provider: "p0", thinkingLevel: "low" }, "P",
        );
        expect(change.model).toBeUndefined();
        expect(change.thinkingLevel).toBe("low");
    });

    it("权威模式：成员显式清空+defaults 缺 → null 显式清除（回落 pi 层活解析）", () => {
        const change = memberConfigureChange(
            member({ type: "inline", systemPrompt: "P", provider: "", model: "" }), [], [], {}, "P",
            { authoritative: true },
        );
        expect(change.model).toBeNull();
        expect(change.thinkingLevel).toBeNull();
    });

    it("权威模式：tools/extensions 恒发（空 remove = 清除既有黑名单/白名单变更）", () => {
        const change = memberConfigureChange(
            member({ type: "inline", systemPrompt: "P" }), [], [], {}, "P",
            { authoritative: true },
        );
        expect(change.tools).toEqual({ remove: [] });
        expect(change.extensions).toEqual({ remove: [] });
    });

    it("权威模式：成员显式配置仍最优先（回退链 = 成员 → hub 配置 → null）", () => {
        const change = memberConfigureChange(
            member({ type: "inline", systemPrompt: "P", provider: "p1", model: "m1", thinkingLevel: "max" }),
            [], [], { provider: "p0", model: "m0", thinkingLevel: "low" }, "P",
            { authoritative: true },
        );
        expect(change.model).toEqual({ provider: "p1", modelId: "m1" });
        expect(change.thinkingLevel).toBe("max");
    });

    it("权威模式：成员未配但 defaults 在 → defaults 即回退（同源无两级）", () => {
        const change = memberConfigureChange(
            member({ type: "inline", systemPrompt: "P" }),
            [], [], { provider: "p0", model: "m0", thinkingLevel: "low" }, "P",
            { authoritative: true },
        );
        expect(change.model).toEqual({ provider: "p0", modelId: "m0" });
        expect(change.thinkingLevel).toBe("low");
    });

    it("成对回退防错配：成员仅有 provider 无 model 时整体回退 defaults（不拼跨 provider 组合）", () => {
        const change = memberConfigureChange(
            member({ type: "inline", systemPrompt: "P", provider: "openai" }),
            [], [], { provider: "anthropic", model: "claude-sonnet" }, "P",
        );
        expect(change.model).toEqual({ provider: "anthropic", modelId: "claude-sonnet" });
    });
});

describe("串行即时可见 + 并行执行模式", () => {
    it("串行多成员：成员 A 完成后立即回投，且成员 B 的 prompt 包含 A 刚发的回复", async () => {
        docState.members = [inlineMember("in-a", "A"), inlineMember("in-b", "B")];
        readBranchEntries.mockImplementation(async (_g: string, convId: number) => {
            if (convId === 42) return [{ kind: "seed.message", data: { role: "user", sender: { name: "主人" }, content: "讨论一下", ts: 1 } }];
            if (convId === 5001) {
                return [
                    { kind: "pi.user", model: [{ role: "user", content: "x" }] },
                    { kind: "pi.assistant", model: [{ role: "assistant", content: "A 的方案结论" }] },
                ];
            }
            return [
                { kind: "pi.user", model: [{ role: "user", content: "x" }] },
                { kind: "pi.assistant", model: [{ role: "assistant", content: "同意 A" }] },
            ];
        });
        const handles = new Map([[5001, makeHandle()], [5002, makeHandle()]]);
        await runTurn(makeInput({ message: "讨论一下", picks: ["in-a", "in-b"] }), handles);

        // 成员 B 的 prompt 实时包含 A 刚产出的回复
        const promptB = handles.get(5002)!.submit.mock.calls[0]![0]!.content as string;
        expect(promptB).toContain("A 的方案结论");
        // 仅各回投一次（deliver 即投 + report 幂等不重投）
        expect(postCustomEntry).toHaveBeenCalledTimes(2);
    });

    it("并行模式（executionMode=parallel）：两成员同时 submit，谁先完谁先落盘", async () => {
        docState.executionMode = "parallel";
        docState.members = [inlineMember("in-slow", "Slow"), inlineMember("in-fast", "Fast")];
        readBranchEntries.mockImplementation(async (_g: string, convId: number) => {
            if (convId === 42) return [];
            if (convId === 5001) {
                return [
                    { kind: "pi.user", model: [{ role: "user", content: "x" }] },
                    { kind: "pi.assistant", model: [{ role: "assistant", content: "慢的答完了" }] },
                ];
            }
            return [
                { kind: "pi.user", model: [{ role: "user", content: "x" }] },
                { kind: "pi.assistant", model: [{ role: "assistant", content: "快的先答完" }] },
            ];
        });
        let releaseSlow!: () => void;
        const slowDone = new Promise<{ status: string }>((resolve) => {
            releaseSlow = () => resolve({ status: "done" });
        });
        const slowHandle = {
            submit: vi.fn(async () => ({ wait: vi.fn(() => slowDone) })),
        };
        const fastHandle = {
            submit: vi.fn(async () => ({
                wait: vi.fn(async () => {
                    // Fast 启动时 Slow 已经 submit 了（证明真正并发）
                    expect(slowHandle.submit).toHaveBeenCalledTimes(1);
                    setTimeout(() => releaseSlow(), 5);
                    return { status: "done" };
                }),
            })),
        };
        const handles = new Map<number, any>([[5001, slowHandle], [5002, fastHandle]]);
        await runTurn(makeInput({ picks: ["in-slow", "in-fast"] }), handles);

        expect(postCustomEntry).toHaveBeenCalledTimes(2);
        // Fast 先完成，所以 Fast 先回投！
        expect(postCustomEntry.mock.calls[0]![3]).toMatchObject({ role: "assistant", sender: { name: "Fast" }, content: "快的先答完" });
        expect(postCustomEntry.mock.calls[1]![3]).toMatchObject({ role: "assistant", sender: { name: "Slow" }, content: "慢的答完了" });
    });

    it("P0-3 队列断链自动桥接：中间任务被取消提前唤醒时，前方仍有任务 → 重新 waiting 在当前直接前驱", async () => {
        // 队列 [90(在跑), 100(本任务)]，原本 waitedOn="95"（95 已被取消）
        docState.queue = [
            { taskId: "90", message: "m1", picks: ["in-bob"], enqueuedAt: 1 },
            { taskId: "100", message: "m3", picks: ["in-bob"], enqueuedAt: 3 },
        ];
        const runtime = makeRuntime(new Map());
        await (GroupTurnTask.definition.phases as Record<string, (r: unknown, rt: unknown, c: unknown) => Promise<void>>).deliver!(
            { input: makeInput({ prevTaskId: "95" }), state: { checkpoint: { phase: "deliver", memberIndex: 0, results: [], waitedOn: "95" } } },
            runtime,
            {},
        );
        const waitingState = committedStates.find((s) => (s as { status?: string })?.status === "waiting");
        expect(waitingState).toMatchObject({ status: "waiting", on: [90], policy: "allSettled" });
        expect(postCustomEntry).not.toHaveBeenCalled();
    });

    it("P0-2 水位不跨越同回合同伴回复：并行两 persistent 成员水位止于启动前 transcript 最大 ts", async () => {
        docState.executionMode = "parallel";
        docState.members = [inlineMember("in-a", "A", true), inlineMember("in-b", "B", true)];
        readBranchEntries.mockImplementation(async (_g: string, convId: number) => {
            if (convId === 42) return [{ kind: "seed.message", data: { role: "user", sender: { name: "主人" }, content: "hi", ts: 1000 } }];
            return [
                { kind: "pi.user", model: [{ role: "user", content: "x" }] },
                { kind: "pi.assistant", model: [{ role: "assistant", content: "收到" }] },
            ];
        });
        const handles = new Map([[5001, makeHandle()], [5002, makeHandle()]]);
        await runTurn(makeInput({ picks: ["in-a", "in-b"] }), handles);
        // 两位水位均推进到 1000（启动前读到的最大 ts），而非 Date.now()，下回合彼此能看到对方本回合回复
        expect(docState.persistentWatermarks).toEqual({ "in-a": 1000, "in-b": 1000 });
    });

    it("broadcastGroupState 将 refreshMessages 提升到 ext_event 顶层并从 data 中剥离", async () => {
        wsBroadcastMock.mockClear();
        await broadcastGroupState(42 as never, {
            busy: true,
            queueLength: 1,
            headTaskId: "501",
            queue: [{ taskId: "501", message: "hello", picks: ["in-bob"], enqueuedAt: 1 }],
            refreshMessages: "always",
        });
        expect(wsBroadcastMock).toHaveBeenCalledWith(
            expect.objectContaining({
                event: "ext.team_state",
                refreshMessages: "always",
                data: expect.objectContaining({ busy: true, headTaskId: "501", queueLength: 1 }),
            }),
        );
        const callPayload = wsBroadcastMock.mock.calls[0]?.[0] as { data?: Record<string, unknown> };
        expect(callPayload?.data && "refreshMessages" in callPayload.data).toBe(false);
    });

    it("parsePositiveConvId 与 persistentSessions 守卫：空串/空白/0 不折算为 convId=0，而是重建合法子会话", async () => {
        expect(parsePositiveConvId("")).toBeUndefined();
        expect(parsePositiveConvId("   ")).toBeUndefined();
        expect(parsePositiveConvId("0")).toBeUndefined();
        expect(parsePositiveConvId("-5")).toBeUndefined();
        expect(parsePositiveConvId("abc")).toBeUndefined();
        expect(parsePositiveConvId("42")).toBe(42);
        expect(parsePositiveConvId(" 42 ")).toBe(42);

        docState.members = [inlineMember("in-bob", "Bob", true)];
        docState.persistentSessions = { "in-bob": "   " };
        readBranchEntries.mockImplementation(async (_g: string, convId: number) => {
            if (convId === 42) return [];
            return [
                { kind: "pi.user", model: [{ role: "user", content: "x" }] },
                { kind: "pi.assistant", model: [{ role: "assistant", content: "正常答复" }] },
            ];
        });
        const handles = new Map([[5001, makeHandle()]]);
        await runTurn(makeInput({ picks: ["in-bob"] }), handles);
        // 空白脏值未折算为 convId=0，而是新建了 convId=5001 并覆盖写回 persistentSessions
        expect(docState.persistentSessions["in-bob"]).toBe("5001");
        expect(configure).not.toHaveBeenCalledWith(expect.anything(), 0, expect.anything());
    });
});
