import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ExtensionContext } from "@seedagent/sdk";
import { setSubagentContext } from "@/extensions/subagents/ctx.js";

const mockAgentLoad = vi.fn(() => {
    throw new Error("Agent config not found");
});

import { buildSubagentConfig, listResumableSubagents, mapWithConcurrency } from "@/extensions/subagents/executor.js";
import { BackgroundAgents, SubagentProfile } from "@/extensions/subagents/subagent-docs.js";
import { LiveDoc } from "@earendil-works/pi-durable";

const agentConfigLoader = { load: mockAgentLoad };
const DEFAULT_AGENT_CONFIG = { workspaceDir: undefined, defaultProvider: "", defaultModel: "", defaultThinkingLevel: undefined };

beforeEach(() => {
    setSubagentContext({
        id: "subagents",
        log: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
        paths: {
            rootDir: "/data",
            agentWorkspaceDir: (agentId: string) => `/workspace/${agentId}`,
            agentDir: (agentId: string) => `/agents/${agentId}`,
            resolveWorkspaceDir: (agentId: string, cfg?: { workspaceDir?: string }) =>
                cfg?.workspaceDir || `/workspace/${agentId}`,
        },
        agents: {
            renderRuntime: (sessionId: string) => `## 运行时\n会话: ${sessionId}\n数据目录: /data`,
            load: (id: string) => mockAgentLoad(id),
            has: () => true,
        },
        config: { get: () => ({}), update: vi.fn(), host: () => ({ disabledExtensions: [] }) },
    } as unknown as ExtensionContext);
});

// T8 换轨 skip：依赖已删除的旧 harness 装配面/嵌套会话工厂；Task 9-11 以
// durable extension 形态复活后恢复（断言语义保留在用例内不动）。
describe("buildSubagentConfig workspaceDir inheritance (spec §3 三形态)", () => {
    beforeEach(() => {
        // resetAllMocks（而非 clearAllMocks）：clear 只清调用记录、不清实现，
        // 测试内 mockReturnValue/mockImplementation 会跨用例泄漏（如上个用例的
        // load 覆盖让下个用例静默拿到旧 workspaceDir）。reset 后重播种默认实现。
        vi.resetAllMocks();
        vi.mocked(agentConfigLoader.load).mockImplementation(() => {
            throw new Error("Agent config not found");
        });
    });

    const subagent = () => ({
        id: "reviewer",
        name: "Reviewer",
        description: "Reviews code",
        tools: { type: "inherit" },
        skills: { type: "none" },
        systemPrompt: "Review code carefully.",
        filePath: "/agents/coder/subagents/reviewer.md",
    } as any);

    it("父 workspaceDir 为绑定（绝对路径）形态 → 子代理原样继承", () => {
        vi.mocked(agentConfigLoader.load).mockReturnValue({ workspaceDir: "/tmp/ws" } as any);
        const config = buildSubagentConfig("coder", subagent());
        expect(config.workspaceDir).toBe("/tmp/ws");
    });

    it("mock 实现不跨用例泄漏：未显式设置 load 时回到默认抛错回退（beforeEach 重播种）", () => {
        // 紧跟在上个 mockReturnValue({workspaceDir:"/tmp/ws"}) 之后：若 beforeEach
        // 只 clearAllMocks（不清实现），本用例会静默继承 "/tmp/ws" 而非默认回退
        const config = buildSubagentConfig("coder", subagent());
        expect(config.workspaceDir).toBe("/workspace/coder");
    });

    it("父 workspaceDir 为 legacy 相对形态 '.' → 回退父 agent 默认 workspace，不相对子代理 agentDir 重锚", () => {
        vi.mocked(agentConfigLoader.load).mockReturnValue({ workspaceDir: "." } as any);
        const config = buildSubagentConfig("coder", subagent());
        expect(config.workspaceDir).toBe("/workspace/coder");
    });

    it("父 workspaceDir 为 legacy 相对子路径 → 同样回退父 agent 默认 workspace", () => {
        vi.mocked(agentConfigLoader.load).mockReturnValue({ workspaceDir: "sub" } as any);
        const config = buildSubagentConfig("coder", subagent());
        expect(config.workspaceDir).toBe("/workspace/coder");
    });

    it("父配置加载失败 → 回退父 agent 默认 workspace（保持旧行为）", () => {
        vi.mocked(agentConfigLoader.load).mockImplementation(() => {
            throw new Error("Agent config not found");
        });
        const config = buildSubagentConfig("coder", subagent());
        expect(config.workspaceDir).toBe("/workspace/coder");
    });
});

describe("buildSubagentConfig thinkingLevel", () => {
    beforeEach(() => {
        // 同上：reset + 重播种，防止前一个 describe 内 mockImplementation 泄漏
        vi.resetAllMocks();
        vi.mocked(agentConfigLoader.load).mockImplementation(() => {
            throw new Error("Agent config not found");
        });
        vi.mocked(agentConfigLoader.load).mockReturnValue({
            defaultProvider: "anthropic",
            defaultModel: "parent-default-model",
            defaultThinkingLevel: "low",
            disabledTools: [],
        } as any);
    });

    it("inherits the parent agent defaultThinkingLevel when the subagent does not specify thinkingLevel", () => {
        const config = buildSubagentConfig("coder", {
            id: "reviewer",
            name: "Reviewer",
            description: "Reviews code",
            tools: { type: "inherit" },
            skills: { type: "none" },
            provider: "anthropic",
            model: "claude-sonnet",
            systemPrompt: "Review code carefully.",
            filePath: "/agents/coder/subagents/reviewer.md",
        } as any);

        expect(config.defaultThinkingLevel).toBe("low");
    });



    it("inherits the parent session thinkingLevel over the parent agent default", () => {
        const config = buildSubagentConfig("coder", {
            id: "reviewer",
            name: "Reviewer",
            description: "Reviews code",
            tools: { type: "inherit" },
            skills: { type: "none" },
            systemPrompt: "Review code carefully.",
            filePath: "/agents/coder/subagents/reviewer.md",
        } as any, { thinkingLevel: "high" } as any);

        expect(config.defaultThinkingLevel).toBe("high");
    });

    it("prefers the subagent thinkingLevel over the parent session thinkingLevel", () => {
        const config = buildSubagentConfig("coder", {
            id: "reviewer",
            name: "Reviewer",
            description: "Reviews code",
            tools: { type: "inherit" },
            skills: { type: "none" },
            thinkingLevel: "xhigh",
            systemPrompt: "Review code carefully.",
            filePath: "/agents/coder/subagents/reviewer.md",
        } as any, { thinkingLevel: "high" } as any);

        expect(config.defaultThinkingLevel).toBe("xhigh");
    });

    it("falls back to the DEFAULT_AGENT_CONFIG thinkingLevel when nothing is set", () => {
        vi.mocked(agentConfigLoader.load).mockReturnValue({
            defaultProvider: "anthropic",
            defaultModel: "parent-default-model",
            disabledTools: [],
        } as any);

        const config = buildSubagentConfig("coder", {
            id: "reviewer",
            name: "Reviewer",
            description: "Reviews code",
            tools: { type: "inherit" },
            skills: { type: "none" },
            systemPrompt: "Review code carefully.",
            filePath: "/agents/coder/subagents/reviewer.md",
        } as any);

        // 跟随 DEFAULT_AGENT_CONFIG.defaultThinkingLevel （上游当前为 "high"）。
        // 不硬编码值，避免上游调整默认时此测试反复漂移。
        expect(config.defaultThinkingLevel).toBe(DEFAULT_AGENT_CONFIG.defaultThinkingLevel);
    });

    it("uses the subagent thinkingLevel as the light session defaultThinkingLevel", () => {
        const config = buildSubagentConfig("coder", {
            id: "reviewer",
            name: "Reviewer",
            description: "Reviews code",
            tools: { type: "inherit" },
            skills: { type: "none" },
            provider: "anthropic",
            model: "claude-sonnet",
            thinkingLevel: "xhigh",
            systemPrompt: "Review code carefully.",
            filePath: "/agents/coder/subagents/reviewer.md",
        } as any);

        expect(config.defaultThinkingLevel).toBe("xhigh");
    });

    // 防止 parentSession.thinkingLevel 被手改 / 上游枚举收窄后非法值直接穿透到 createAgentSession。
    it("normalizes an invalid parentSession.thinkingLevel and falls back to the parent agent default", () => {
        const config = buildSubagentConfig("coder", {
            id: "reviewer",
            name: "Reviewer",
            description: "Reviews code",
            tools: { type: "inherit" },
            skills: { type: "none" },
            systemPrompt: "Review code carefully.",
            filePath: "/agents/coder/subagents/reviewer.md",
        } as any, { thinkingLevel: "garbage_level" } as any);

        // parentAgent.defaultThinkingLevel = "low"。非法的 session level 必须被 drop。
        expect(config.defaultThinkingLevel).toBe("low");
    });

    // 三层同时覆盖：固化整条优先级链贯穿。
    it("applies the full subagent > parentSession > parentAgent priority chain in one call", () => {
        const config = buildSubagentConfig("coder", {
            id: "reviewer",
            name: "Reviewer",
            description: "Reviews code",
            tools: { type: "inherit" },
            skills: { type: "none" },
            thinkingLevel: "xhigh",
            systemPrompt: "Review code carefully.",
            filePath: "/agents/coder/subagents/reviewer.md",
        } as any, { thinkingLevel: "medium" } as any);

        // parentAgent: low, parentSession: medium, subagent: xhigh → 取 subagent
        expect(config.defaultThinkingLevel).toBe("xhigh");
    });
});

describe("mapWithConcurrency & listResumableSubagents 并发安全性", () => {
    it("mapWithConcurrency 在某 worker 抛错后置 aborted 早停，其余 worker 不再推进新任务", async () => {
        const started: number[] = [];
        let releaseSlow!: () => void;
        const slowDone = new Promise<void>((resolve) => {
            releaseSlow = resolve;
        });

        await expect(
            mapWithConcurrency([0, 1, 2, 3, 4], 2, async (n) => {
                started.push(n);
                if (n === 0) {
                    await Promise.resolve();
                    throw new Error("worker-0 failed");
                }
                if (n === 1) {
                    await slowDone;
                }
                return n * 10;
            }),
        ).rejects.toThrow("worker-0 failed");

        releaseSlow();
        await new Promise((resolve) => setTimeout(resolve, 10));
        // 仅允许已启动的 0 与 1 执行，2/3/4 绝不启动
        expect(started).toEqual([0, 1]);
    });

    it("mapWithConcurrency 对非有限或非正 concurrency（NaN/Infinity/-Infinity/0/-1）安全降级且保序", async () => {
        for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 0, -3]) {
            const out = await mapWithConcurrency([1, 2, 3], bad, async (x) => x * 2);
            expect(out).toEqual([2, 4, 6]);
        }
    });

    it("listResumableSubagents 同步遍历有序 out 构建 resumedBy，异步乱序返回仍保持确定性顺序", async () => {
        const parentSessionId = "coder:1";
        const profiles: Record<number, Record<string, unknown>> = {
            10: { parentSessionId, parentConversationId: "1", parentAgentId: "coder", subagentId: "r", slot: "s0", name: "R", systemPrompt: "", skills: { type: "inherit" } },
            11: { parentSessionId, parentConversationId: "1", parentAgentId: "coder", subagentId: "r", slot: "s1", name: "R", systemPrompt: "", skills: { type: "inherit" }, resumedFrom: "10" },
            12: { parentSessionId, parentConversationId: "1", parentAgentId: "coder", subagentId: "r", slot: "s2", name: "R", systemPrompt: "", skills: { type: "inherit" }, resumedFrom: "10" },
            13: { parentSessionId, parentConversationId: "1", parentAgentId: "coder", subagentId: "r", slot: "s3", name: "R", systemPrompt: "", skills: { type: "inherit" }, resumedFrom: "10" },
        };
        // 故意让后序会话（13）先完成、前序会话（11）最晚完成，验证异步乱序不影响 resumedBy 排序
        const delays: Record<number, number> = { 10: 5, 11: 30, 12: 15, 13: 1 };

        const api = {
            conversationId: 1 as any,
            commit: vi.fn(async (fn: (tx: any) => Promise<any>) => {
                const tx = {
                    scanEntries: vi.fn(async ({ conversationId }: { conversationId: number }) => {
                        if (conversationId === 1) return { items: [], next: undefined };
                        await new Promise((resolve) => setTimeout(resolve, delays[conversationId] ?? 0));
                        return {
                            items: [
                                {
                                    id: conversationId * 100 + 2,
                                    conversationId,
                                    kind: "pi.assistant",
                                    model: [{ role: "assistant", content: [{ type: "text", text: `ans-${conversationId}` }], stopReason: "stop", timestamp: 1000 + conversationId }],
                                },
                                {
                                    id: conversationId * 100 + 1,
                                    conversationId,
                                    kind: "pi.user",
                                    model: [{ role: "user", content: `Task: task-${conversationId}`, timestamp: 900 + conversationId }],
                                },
                            ],
                            next: undefined,
                        };
                    }),
                    scanConversations: vi.fn(async () => ({
                        items: [10, 11, 12, 13].map((id) => ({ id, owner: { kind: "task", taskId: id } })),
                        next: undefined,
                    })),
                };
                return fn(tx);
            }),
            snapshot: vi.fn(async (doc: unknown, id: number) => {
                if (doc === BackgroundAgents) return { agents: {} };
                if (doc === SubagentProfile) return profiles[id];
                if (doc === LiveDoc) return { run: undefined };
                return undefined;
            }),
        } as any;

        const list = await listResumableSubagents({ api, context: {} as any }, "coder", parentSessionId);
        const parentItem = list.find((item) => item.conversationId === "10");
        expect(parentItem?.resumedBy).toEqual(["11", "12", "13"]);
    });
});
