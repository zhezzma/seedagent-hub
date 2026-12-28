import { installTestPool } from "./model-pool-fixture.js";
/**
 * subagents 扩展官方形态契约测试（pi-durable 1.0.0，Task 11c 复活）：
 *  - `export const extension`（defineExtension 五字段之 name/tools/sections）：
 *    subagent 工具（replay:"safe"）+ subagent-catalog section；
 *  - 零闭包：描述为通用文案（可用列表以 execute 内校验为准——零闭包形态不再
 *    支持按 agent 定制描述，registry-assembly 经统一 `extension` 导出发现）；
 *  - 工具 execute(args, api, context)：agentId 经 api.snapshot(SeedAgentIdentity)
 *    延迟读取，父接线不再来自闭包。
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const { loadSubagentsMock, runSingleAgentMock } = vi.hoisted(() => ({
    loadSubagentsMock: vi.fn((): unknown[] => []),
    runSingleAgentMock: vi.fn(),
}));

vi.mock("@/extensions/subagents/subagent-config-loader.js", () => ({
    loadSubagentsForAgent: loadSubagentsMock,
    normalizeThinkingLevel: vi.fn((v: unknown) => v),
}));

vi.mock("@/extensions/subagents/extension-mounts.js", () => ({
    getSubagentDefaultExtensions: vi.fn((): string[] => []),
}));

// executor 有模块顶层副作用与重依赖，本测试只需工具壳，mock 掉
vi.mock("@/extensions/subagents/executor.js", () => ({
    runSingleAgent: runSingleAgentMock,
    getStallTimeoutMs: vi.fn(() => 0),
}));

import { defineDoc } from "@earendil-works/pi-durable";
import type { ExtensionContext } from "@seedagent/sdk";
import { setSubagentContext } from "@/extensions/subagents/ctx.js";
import { extension, createSubagentTool } from "@/extensions/subagents/index.js";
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

/** 官方工具执行面替身：identity 文档 + 本请求解析 agent。 */
function fakeApi(agentId = "coder"): ToolExecutionApi {
    return {
        taskId: "task-1",
        conversationId: "parent-1",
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

describe("subagents extension（1.0.0 官方 defineExtension 形态）", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        loadSubagentsMock.mockReturnValue([]);
    });

    it("extension 导出 name/tools/sections：subagent 工具（replay safe）+ subagent-catalog section", () => {
        expect(extension.name).toBe("subagents");
        expect(extension.tools?.map((t) => t.name)).toEqual(["subagent", "subagent_wait"]);
        expect(extension.tools?.[1].replay).toBe("safe");
        expect(extension.tools?.[0].replay).toBe("safe");
        // 2026-11 重构：subagent-preamble section 已删（身份提示词改 instructions 直写）
        expect(extension.sections?.map((s) => s.key)).toEqual(["subagent-catalog"]);
    });

    it("描述为通用文案：含动态子代理指引与调用形态，不携带具体 agent 的列表（零闭包）", () => {
        loadSubagentsMock.mockReturnValue([
            { id: "reviewer", name: "Reviewer", description: "Reviews code" } as never,
        ]);
        const tool = extension.tools![0];
        expect(tool.description).toContain("systemPrompt");
        expect(tool.description).toContain("调用时校验为准");
        // 描述构建不触发现任一 agent 的子代理加载（零闭包契约）
        expect(loadSubagentsMock).not.toHaveBeenCalled();
    });

    it("execute 的父接线来自 durable 面：identity 文档给 agentId，缺 agent/message 报可用子代理", async () => {
        loadSubagentsMock.mockReturnValue([
            { id: "reviewer", name: "Reviewer", description: "Reviews code" } as never,
        ]);
        const tool = extension.tools![0];

        const result = await tool.execute({} as never, fakeApi("coder"), CTX);
        // 缺 agent/message → 前台参数校验分支；错误文案列出可用子代理（身份恒可得）
        expect(result.isError).toBe(true);
        expect(JSON.stringify(result.output)).toContain("reviewer");
        expect(loadSubagentsMock).toHaveBeenCalledWith("coder");
    });
});

describe("subagent-catalog section（父会话可用子代理列表注入）", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        loadSubagentsMock.mockReturnValue([]);
    });

    /** PromptInput 替身：tools 决定 subagent 工具是否在场，read 面只应答 identity 文档。 */
    function fakeInput(opts: { agentId?: string; hasSubagentTool: boolean }) {
        return {
            conversationId: "conv-1",
            agent: { tools: opts.hasSubagentTool ? [{ name: "subagent" }] : [] },
            env: undefined,
            shown: {},
            read: {
                snapshot: async (token: { definition: { kind: string } }) =>
                    token.definition.kind === SeedAgentIdentity.definition.kind
                        ? (opts.agentId === undefined ? undefined : { agentId: opts.agentId })
                        : undefined,
            },
        } as never;
    }

    const catalog = () => extension.sections!.find((s) => s.key === "subagent-catalog")!;

    it("exposes authorized models without presets and includes only used tag guidance once", async () => {
        const config = installTestPool();
        const render = () => catalog().render(fakeInput({ hasSubagentTool: true, agentId: "coder" }), CTX);
        const text = await render();
        expect(text).toContain("worker/x/y");
        expect(text).toContain("worker/b");
        expect(text).not.toContain("hidden");
        expect(text?.match(/按现有规范 补测试/g)).toHaveLength(1);
        expect(text).not.toContain("深度推理");
        const saved = config.get();
        Object.assign(config, { get: () => ({ ...saved, autoSelectModel: false }) });
        expect(await render()).toContain("Dev");
        expect(await render()).not.toContain("按现有规范");
    });

    it("subagent 工具不在场 → undefined（子代理会话/fork 会话不注入列表）", async () => {
        loadSubagentsMock.mockReturnValue([{ id: "reviewer", name: "R", description: "d" } as never]);
        expect(await catalog().render(fakeInput({ hasSubagentTool: false, agentId: "coder" }), CTX)).toBeUndefined();
        // 门控先行：工具不在场时不应触达子代理加载
        expect(loadSubagentsMock).not.toHaveBeenCalled();
    });

    it("identity 文档缺失 → undefined", async () => {
        expect(await catalog().render(fakeInput({ hasSubagentTool: true }), CTX)).toBeUndefined();
    });

    it("agentId 为空串 → undefined", async () => {
        expect(await catalog().render(fakeInput({ hasSubagentTool: true, agentId: "" }), CTX)).toBeUndefined();
    });

    it("无预设子代理 → undefined", async () => {
        expect(await catalog().render(fakeInput({ hasSubagentTool: true, agentId: "coder" }), CTX)).toBeUndefined();
    });

    it("有预设子代理 → 渲染 id/name/description 列表（按 identity.agentId 加载）", async () => {
        loadSubagentsMock.mockReturnValue([
            { id: "reviewer", name: "Reviewer", description: "Reviews code" } as never,
            { id: "researcher", name: "Researcher", description: "Does research" } as never,
        ]);
        const text = await catalog().render(fakeInput({ hasSubagentTool: true, agentId: "coder" }), CTX);
        // 整行 pin：锁定给模型解析的列表格式，防渲染回归
        expect(text).toContain('- "reviewer"（Reviewer）：Reviews code');
        expect(text).toContain('- "researcher"（Researcher）：Does research');
        expect(loadSubagentsMock).toHaveBeenCalledWith("coder");
    });
});
