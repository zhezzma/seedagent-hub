import { installTestPool } from "./model-pool-fixture.js";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { loadSubagentsForAgentMock, runSingleAgentMock, loadDefaultExtensionsMock } = vi.hoisted(() => ({
    loadSubagentsForAgentMock: vi.fn(() => []),
    runSingleAgentMock: vi.fn(),
    loadDefaultExtensionsMock: vi.fn(() => [] as string[]),
}));

vi.mock("@/extensions/subagents/subagent-config-loader.js", () => ({
    loadSubagentsForAgent: loadSubagentsForAgentMock,
    normalizeThinkingLevel: vi.fn((value: unknown) => value),
}));

vi.mock("@/extensions/subagents/extension-mounts.js", () => ({
    getSubagentDefaultExtensions: loadDefaultExtensionsMock,
}));

vi.mock("@/extensions/subagents/executor.js", () => ({
    runSingleAgent: runSingleAgentMock,
}));

import { defineDoc } from "@earendil-works/pi-durable";
import type { ExtensionContext } from "@seedagent/sdk";
import { setSubagentContext } from "@/extensions/subagents/ctx.js";
import { createSubagentTool } from "@/extensions/subagents/index.js";
import type { ToolExecutionApi } from "@earendil-works/pi-durable";
import type { Context } from "@earendil-works/chord/context";

const SeedAgentIdentity = defineDoc<{ agentId?: string }>({
    kind: "seed.agentIdentity",
    version: 1,
    scope: "conversation",
    history: "latest",
    initial: () => ({}),
    checkpointWhen: () => false,
});

beforeEach(() => {
    setSubagentContext({
        id: "subagents",
        log: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
        sessions: {
            readAgentId: async (api: { snapshot: (t: unknown) => Promise<{ agentId?: string } | undefined> }) =>
                (await api.snapshot(SeedAgentIdentity))?.agentId,
            resolveSessionScopeId: async (_a: unknown, id: unknown) => id,
        },
        events: { emit: vi.fn(), broadcast: vi.fn() },
        config: { get: () => ({}), update: vi.fn() },
    } as unknown as ExtensionContext);
});

/** 官方工具执行面替身（durable 前台模式：identity 文档 + 本请求解析 agent）。 */
function fakeApi(agentId = "coder"): ToolExecutionApi {
    return {
        taskId: "task-1",
        conversationId: "parent-session",
        callId: "call-1",
        snapshot: async (token: { definition: { kind: string } }) =>
            token.definition.kind === SeedAgentIdentity.definition.kind ? { agentId } : undefined,
        agent: async () => ({
            model: { provider: "anthropic", modelId: "m" },
            thinkingLevel: "high",
            extensions: [],
            tools: [],
        }),
        details: vi.fn(async () => { }),
        output: vi.fn(),
        commit: vi.fn(),
        conversation: vi.fn(),
    } as unknown as ToolExecutionApi;
}

const CTX = { abortSignal: undefined } as Context;

function successResult(agent = "resolved-agent") {
    return {
        agent,
        task: "task",
        exitCode: 0,
        messages: [{ role: "assistant", content: [{ type: "text", text: "done" }] }],
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, contextTokens: 0, turns: 1 },
        status: "completed",
    };
}

describe("subagent tool parameter coercion（官方 execute(args, api, context) 形态）", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        loadSubagentsForAgentMock.mockReturnValue([]);
        runSingleAgentMock.mockResolvedValue(successResult());
    });

    it.each([true, false])("resolves a qualified dynamic model (JSON: %s)", async json => {
        installTestPool();
        const agent = { name: "a", systemPrompt: "test", model: "dev" };
        await createSubagentTool().execute({ agent: json ? JSON.stringify(agent) : agent, message: "test" }, fakeApi(), CTX);
        expect(runSingleAgentMock.mock.calls[0]?.[9]?.modelOverride).toEqual({ ok: true, provider: "worker", model: "x/y" });
    });

    it("single 模式会解析 stringified agent 对象", async () => {
        const tool = createSubagentTool();

        await tool.execute({
            agent: JSON.stringify({ name: "spec-reviewer", systemPrompt: "review strictly", thinkingLevel: "high" }),
            message: "审核设计文档",
        } as any, fakeApi(), CTX);

        expect(runSingleAgentMock).toHaveBeenCalledTimes(1);
        const call = runSingleAgentMock.mock.calls[0];
        const subagents = call[2];
        const resolvedAgentId = call[3];

        expect(resolvedAgentId).toMatch(/^ephemeral_spec-reviewer_/);
        expect(subagents).toEqual([
            expect.objectContaining({
                id: resolvedAgentId,
                name: "spec-reviewer",
                systemPrompt: "review strictly",
                thinkingLevel: "high",
            }),
        ]);
    });

    it("工具声明放大的 outputLimits（覆盖 harness 默认 50KB/2000 行，防长结果被截）", () => {
        const tool = createSubagentTool();

        expect(tool.outputLimits).toEqual({ maxBytes: 512 * 1024, maxLines: 20_000, retain: "head" });
    });

    it("动态子代理注入全局默认扩展集（主人决策，AgentTarget 参数不接受 extensions）", async () => {
        loadDefaultExtensionsMock.mockReturnValue(["tasklist", "code-review"]);
        const tool = createSubagentTool();

        await tool.execute({
            agent: { name: "worker-1", systemPrompt: "s" },
            message: "任务",
        } as any, fakeApi(), CTX);

        const subagents = runSingleAgentMock.mock.calls[0][2] as any[];
        expect(subagents[0].extensions).toEqual(["tasklist", "code-review"]);
    });

    it("父接线来自 durable 面：agentId 取 identity 文档，偏好取本请求 agent，会话 id 取 conversationId", async () => {
        const tool = createSubagentTool();
        loadSubagentsForAgentMock.mockReturnValue([
            { id: "reviewer", name: "Reviewer", description: "Reviews code", tools: { type: "inherit" }, skills: { type: "none" }, systemPrompt: "s", filePath: "/x.md" },
        ]);

        await tool.execute({
            agent: "reviewer",
            message: "审",
        } as any, fakeApi("coder"), CTX);

        const call = runSingleAgentMock.mock.calls[0];
        expect(call[0]).toBe("coder");                       // parentAgentId ← identity 文档
        expect(call[1]).toMatchObject({ provider: "anthropic", model: "m", thinkingLevel: "high" }); // ← api.agent()
        expect(call[8]).toBe("coder-parent-session");  // parentSessionId ← 命名空间 id（agentId-conversationId）
        expect(call[9]).toMatchObject({ api: expect.anything(), context: CTX, slot: "single" });     // durable 前台依赖
    });

    it("details 携带 sessionId（轨迹落盘归属）：终态与流式推送均带，分支会话轨迹可命中", async () => {
        const tool = createSubagentTool();
        loadSubagentsForAgentMock.mockReturnValue([
            { id: "reviewer", name: "Reviewer", description: "Reviews code", tools: { type: "inherit" }, skills: { type: "none" }, systemPrompt: "s", filePath: "/x.md" },
        ]);

        const result = await tool.execute({
            agent: "reviewer",
            message: "审",
        } as any, fakeApi("coder"), CTX);

        // 终态 details（含早期错误路径的 makeDetails）均带真实落盘归属
        expect((result.details as any).sessionId).toBe("coder-parent-session");
    });

    it("前台 agent 字段为非法 JSON 字符串时直接报错并给正确对象示例（不再静默修复）", async () => {
        const tool = createSubagentTool();
        // 1) 缺冒号（语法错误）
        const result = await tool.execute({ agent: '{"name" "w1","systemPrompt":"s"}', message: "t" } as any, fakeApi(), CTX);

        expect(runSingleAgentMock).not.toHaveBeenCalled();
        expect((result as any).isError).toBe(true);
        const text = (result.output as Array<{ type: string; text?: string }>)[0].text!;
        expect(text).toContain("agent 是字符串但不是合法 JSON");
        expect(text).not.toContain('"agent":[{"agent"');
        expect(text).toContain('{"name":"...","systemPrompt":"..."}');

        // 2) 缺末尾闭合 }（过去 json-repair 会静默补齐，现严格 JSON.parse 报错）
        const truncated = await tool.execute({ agent: '{"name":"w1","systemPrompt":"s"', message: "t" } as any, fakeApi(), CTX);
        expect(runSingleAgentMock).not.toHaveBeenCalled();
        expect((truncated as any).isError).toBe(true);
        const truncatedText = (truncated.output as Array<{ type: string; text?: string }>)[0].text!;
        expect(truncatedText).toContain("agent 是字符串但不是合法 JSON");
        expect(truncatedText).toContain('{"name":"...","systemPrompt":"..."}');
    });

});
