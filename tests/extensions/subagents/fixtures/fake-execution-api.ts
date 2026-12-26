/**
 * fake-execution-api：durable 前台模式的 ToolExecutionApi/Tx 测试替身。
 *
 * executor（runSingleAgent）的单元测试面：幂等找/建子会话事务、子会话提交等待、
 * 条目收集、看门狗探测全部落在 api.commit/tx/conversation 上——本夹具按脚本驱动：
 * - tx.scanConversations：可编程返回已存在子会话（rerun 幂等路径）或空（创建路径）；
 * - tx.createConversation：返回自增 child id；
 * - tx.doc：每个 (token.kind, conversationId) 一个可变对象（SubagentProfile 草稿面）；
 * - tx.scanEntries：从 childEntries 表按 conversationId 取页（看门狗进度探测 +
 *   终态消息收集的数据源；测试可动态追加模拟「子会话推进」）；
 * - api.conversation(id)：句柄 submit→wait 由 settlement 脚本给出，abort 记录调用；
 * - api.agent()：父会话解析 agent（含 subagent 工具，供 tools remove 计算面）。
 * configure 被 vi.mock("@earendil-works/pi-durable") 替换为 spy（真实 configure
 * 操作 AgentDoc，超出本夹具的 tx 面）。
 */
import { vi } from "vitest";
import type { Context } from "@earendil-works/chord/context";
import { LiveDoc, type LiveState, type ToolExecutionApi } from "@earendil-works/pi-durable";
import { SubagentProfile, type SubagentProfileState } from "@/extensions/subagents/subagent-docs.js";
import type { Message } from "@earendil-works/pi-ai";

export type FakeSettlement = { status: "done" } | { status: "unanswered"; reason: string; detail?: string } | { pending: true };

export interface FakeChild {
    id: string;
    /** 子会话条目（record.model 数组按 EntryRecord 语义）；测试可动态 push 模拟推进。 */
    entries: Array<{ id: string; model?: Message[] }>;
    live?: LiveState;
    /** submit(...).wait() 的 settle 结果；pending=true 时 wait 永不自行 settle。 */
    settlement: FakeSettlement;
    aborted: boolean;
    submissions: Array<{ type: string; content: string; requestId?: string }>;
    /** 手动 settle 挂起中的 wait（卡死场景的解门；abort 后自动按 aborted settle）。 */
    settle: (s: FakeSettlement) => void;
    /** 身份文档投影（预置子会话的 rerun 匹配键；缺省 single/reviewer）。 */
    slot?: string;
    subagentId?: string;
}

export interface FakeApiOptions {
    taskId?: string;
    conversationId?: string;
    agentId?: string;
    /** 预置子会话（rerun 幂等路径）；缺省首次 createConversation 新建。 */
    children?: Array<Partial<FakeChild> & Pick<FakeChild, "id">>;
    /** tx.scanConversations 首轮即命中（模拟 rerun：scan 找回已建子会话）。 */
    scanFindsExisting?: boolean;
}

export interface FakeApi {
    api: ToolExecutionApi;
    context: Context;
    children: FakeChild[];
    detailsSpy: ReturnType<typeof vi.fn>;
    outputSpy: ReturnType<typeof vi.fn>;
    profiles: Map<string, SubagentProfileState>;
}

export function makeFakeApi(options: FakeApiOptions = {}): FakeApi {
    const taskId = options.taskId ?? "task-1";
    const conversationId = options.conversationId ?? "parent-1";
    const agentId = options.agentId ?? "coder";
    const mkChild = (id: string): FakeChild => {
        const resolvers: Array<(s: FakeSettlement) => void> = [];
        const child: FakeChild = {
            id,
            entries: [],
            settlement: { status: "done" },
            aborted: false,
            submissions: [],
            settle: (s) => { for (const r of resolvers.splice(0)) r(s); },
        };
        (child as FakeChild & { __resolvers: typeof resolvers }).__resolvers = resolvers;
        return child;
    };

    const children: FakeChild[] = options.children
        ? options.children.map((c) => Object.assign(mkChild(c.id), c))
        : [];
    // 预置子会话的身份文档（rerun 幂等路径：scan 按 profile.slot 命中已有子会话）
    const profiles = new Map<string, SubagentProfileState>();
    for (const child of children) {
        profiles.set(child.id, {
            parentSessionId: conversationId,
            parentAgentId: agentId,
            subagentId: child.subagentId ?? "reviewer",
            slot: child.slot ?? "single",
            name: "",
            systemPrompt: "",
            skills: { type: "inherit" },
        });
    }
    const detailsSpy = vi.fn(async () => { });
    const outputSpy = vi.fn();

    let childSeq = 0;

    const tx = {
        scanConversations: vi.fn(async () => {
            // 只在明确模拟 rerun 时返回已有子会话；默认创建路径返回空页
            if (options.scanFindsExisting && children.length > 0) {
                return {
                    items: children.map((child) => ({
                        id: child.id,
                        owner: { kind: "task", taskId },
                    })),
                    next: undefined,
                };
            }
            return { items: [], next: undefined };
        }),
        createConversation: vi.fn(async () => {
            childSeq += 1;
            const id = `child-${childSeq}`;
            children.push(mkChild(id));
            return { id, owner: { kind: "task", taskId } };
        }),
        doc: vi.fn(async (token: { definition: { kind: string } }, id: string) => {
            if (token.definition.kind === SubagentProfile.definition.kind) {
                let profile = profiles.get(id);
                if (!profile) {
                    profile = {
                        parentSessionId: "",
                        parentAgentId: "",
                        subagentId: "",
                        slot: "",
                        name: "",
                        systemPrompt: "",
                        skills: { type: "inherit" },
                    };
                    profiles.set(id, profile);
                }
                return profile;
            }
            if (token.definition.kind === LiveDoc.definition.kind) {
                return children.find(child => child.id === id)?.live ?? {};
            }
            // AgentDoc（configure 被 mock，不会真正走到）；其余文档给可变空对象
            return {};
        }),
        scanEntries: vi.fn(async (query: { conversationId: string }) => {
            const child = children.find((c) => c.id === query.conversationId);
            return { items: child ? [...child.entries].reverse().map((e) => ({ id: e.id, kind: "pi.assistant", ...e })) : [], next: undefined };
        }),
    };

    const api = {
        taskId,
        conversationId,
        callId: "call-1",
        registry: {},
        env: undefined,
        agent: vi.fn(async () => ({
            model: { provider: "anthropic", modelId: "parent-model" },
            thinkingLevel: "medium",
            extensions: [],
            tools: [
                { name: "read" },
                { name: "subagent" },
                { name: "bash" },
            ],
        })),
        snapshot: vi.fn(async (token: { definition: { kind: string } }) => {
            if (token.definition.kind === "seed.agentIdentity") return { agentId };
            return undefined;
        }),
        output: outputSpy,
        diagnostic: vi.fn(),
        details: detailsSpy,
        commit: vi.fn(async (fn: (tx: unknown) => unknown) => {
            const result = await fn(tx);
            // configure spy 桥：真实 configure 已被 vi.mock 替换， executor 直接 import
            return result;
        }),
        memo: vi.fn(async () => undefined),
        createTask: vi.fn(),
        getTask: vi.fn(),
        waitForTask: vi.fn(),
        conversation: vi.fn(async (id: string) => {
            const child = children.find((c) => c.id === id);
            if (!child) return undefined;
            return {
                id,
                submit: vi.fn(async (submission: { type: string; content: string; requestId?: string }) => {
                    child.submissions.push(submission);
                    const resolvers = (child as FakeChild & { __resolvers: Array<(s: FakeSettlement) => void> }).__resolvers;
                    return {
                        wait: () => new Promise((resolve) => {
                            const settle = (s: FakeSettlement) => {
                                if (s.status === "done") {
                                    resolve({ status: "done", type: "input", entry: "e1", answer: "e1" });
                                } else {
                                    resolve({
                                        status: "unanswered",
                                        type: "input",
                                        reason: s.reason,
                                        ...(s.detail !== undefined ? { detail: s.detail } : {}),
                                    });
                                }
                            };
                            if (child.settlement.pending) {
                                resolvers.push(settle); // 卡死：挂起至 settle() / abort
                                return;
                            }
                            settle(child.settlement);
                        }),
                        abort: vi.fn(),
                    };
                }),
                abort: vi.fn(async () => {
                    child.aborted = true;
                    // 真实语义近似：abort 使挂起中的 submission 以 unanswered(aborted) settle
                    child.settle({ status: "unanswered", reason: "aborted" });
                }),
                waitForIdle: vi.fn(async () => { }),
            };
        }),
    } as unknown as ToolExecutionApi;

    const context = { abortSignal: undefined } as Context;

    return { api, context, children, detailsSpy, outputSpy, profiles };
}

/** 构造 assistant 消息条目（executor 消息/usage 收集面的数据形状）。 */
export function assistantEntry(id: string, message: Partial<Message> & { role: "assistant" }): { id: string; model: Message[] } {
    return { id, model: [message as Message] };
}
