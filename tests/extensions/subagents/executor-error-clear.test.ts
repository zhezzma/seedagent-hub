/**
 * 验证 auto-retry 成功后 errorMessage 被正确清除，不会粘住覆盖最终输出。
 *
 * 复现场景：子代理运行中先遇到 502（被引擎 auto-retry 捕获），随后 retry 成功
 * 返回正常内容。executor 的子会话条目收集（时间正序）必须清除中间轮次的
 * errorMessage，否则 formatResultSummary 会把 502 当最终结果展示。
 *
 * durable 前台模式（Task 11c 复活）：子会话条目经 fake-execution-api 脚本化
 * （entries 即 EntryRecord.model 面），断言语义与迁移前一致。
 */
import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";

import type { ExtensionContext } from "@seedagent/sdk";
import { setSubagentContext } from "@/extensions/subagents/ctx.js";

const { getAgentMock } = vi.hoisted(() => ({
    getAgentMock: vi.fn(),
}));

beforeEach(() => {
    setSubagentContext({
        id: "subagents",
        log: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
        paths: { rootDir: "/data", dataDir: "/data/subagents", agentWorkspaceDir: (id: string) => `/workspace/${id}`, agentDir: (id: string) => `/agents/${id}` },
        agents: { renderRuntime: (sessionId: string) => `## 运行时\n会话: ${sessionId}\n数据目录: /data`, get: getAgentMock, has: () => true, load: (id: string) => ({ id, name: id }), getSkills: async () => [], getExtensionCatalogGlobal: () => [] },
        models: {
            ensureBuilt: async () => {},
            getModel: () => undefined,
            renderModelSection: () => "",
            resolveEffectiveThinkingLevel: (lvl: string) => lvl,
            thinkingLevels: () => ["off"],
        },
        sessions: { resolveSessionScopeId: async (_a: unknown, id: unknown) => id, readAgentId: async () => "coder", readMeta: () => undefined },
        events: { emit: vi.fn(), broadcast: vi.fn() },
        host: { contracts: { getNoSubsessionExtensionIds: () => [] } },
        config: { get: () => ({}), update: vi.fn(), host: () => ({ disabledExtensions: [] }) },
    } as unknown as ExtensionContext);
});

import { runSingleAgent } from "@/extensions/subagents/executor.js";
import { getFinalOutput } from "@/extensions/subagents/utils.js";
import { makeFakeApi, type FakeApi } from "./fixtures/fake-execution-api.js";

const subagent = {
    id: "reviewer",
    name: "Reviewer",
    description: "Reviews code",
    tools: { type: "inherit" },
    skills: { type: "none" },
    systemPrompt: "Review.",
    filePath: "/agents/coder/subagents/reviewer.md",
} as any;

function assistantMsg(partial: Record<string, unknown>) {
    return { role: "assistant", content: [], usage: {}, ...partial } as any;
}

/** 单步运行：子会话条目脚本 + settle done。 */
async function runWithEntries(entries: Array<{ model: any[] }>, sub: any = subagent): Promise<{ result: any; fake: FakeApi }> {
    const fake = makeFakeApi({ agentId: "coder" });
    fake.children.length = 0;
    const scripted = makeFakeApi({
        agentId: "coder",
        children: [{
            id: "child-entries",
            settlement: { status: "done" },
            entries: entries.map((e, i) => ({ id: `e${i}`, model: e.model })),
        } as any],
        scanFindsExisting: true,
    });
    const result = await runSingleAgent(
        "coder", undefined, [sub], "reviewer", "审一下", undefined,
        undefined, undefined, undefined,
        { api: scripted.api, context: scripted.context, slot: "single" },
    );
    return { result, fake: scripted };
}

describe("runSingleAgent errorMessage 清除（子会话条目时间正序收集）", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        // 禁用看门狗，避免 setInterval 干扰
        process.env.SUBAGENT_STALL_TIMEOUT_MS = "0";
        getAgentMock.mockReturnValue({
            config: { defaultProvider: "anthropic", defaultModel: "m", disabledTools: [] },
        });
    });

    afterEach(() => {
        delete process.env.SUBAGENT_STALL_TIMEOUT_MS;
    });

    it("auto-retry 成功后清除中间轮次的 errorMessage（502 → 成功）", async () => {
        const { result } = await runWithEntries([
            // 第一轮：502 错误（引擎 auto-retry 会捕获并重试）
            { model: [assistantMsg({
                stopReason: "error",
                errorMessage: '502: {"message":"unknown provider for model grok-4.5"}',
                model: "grok-4.5",
            })] },
            // 第二轮：retry 成功，返回正常审查结论
            { model: [assistantMsg({
                stopReason: "stop",
                content: [{ type: "text", text: "## Scope\n审查结论：代码质量良好" }],
                model: "grok-4.5",
            })] },
        ]);

        // 核心：成功回复后 errorMessage 必须被清除
        expect(result.errorMessage).toBeUndefined();
        expect(result.stopReason).toBe("stop");
        expect(result.status).toBe("completed");
        expect(result.exitCode).toBe(0);
        // 最终输出是审查结论而非 502
        const output = getFinalOutput(result.messages);
        expect(output).toContain("审查结论");
        expect(output).not.toContain("502");
    });

    it("最终仍失败时 errorMessage 保留", async () => {
        const { result } = await runWithEntries([
            // 仅错误，无后续成功
            { model: [assistantMsg({
                stopReason: "error",
                errorMessage: '502: {"message":"unknown provider for model grok-4.5"}',
                model: "grok-4.5",
            })] },
        ]);

        // 真正失败时 errorMessage 保留
        expect(result.errorMessage).toBe('502: {"message":"unknown provider for model grok-4.5"}');
        expect(result.stopReason).toBe("error");
        expect(result.status).toBe("error");
        expect(result.exitCode).toBe(1);
    });

    it("多次错误后最终成功：errorMessage 只反映最终状态", async () => {
        const { result } = await runWithEntries([
            { model: [assistantMsg({ stopReason: "error", errorMessage: "502: attempt 1" })] },
            { model: [assistantMsg({ stopReason: "error", errorMessage: "502: attempt 2" })] },
            { model: [assistantMsg({ stopReason: "stop", content: [{ type: "text", text: "done" }] })] },
        ]);

        expect(result.errorMessage).toBeUndefined();
        expect(result.stopReason).toBe("stop");
        expect(result.status).toBe("completed");
        expect(getFinalOutput(result.messages)).toBe("done");
    });
});

describe("runSingleAgent 运行模型取末条 assistant（中途换模型如实反映）", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        // 禁用看门狗，避免 setInterval 干扰
        process.env.SUBAGENT_STALL_TIMEOUT_MS = "0";
        getAgentMock.mockReturnValue({
            config: { defaultProvider: "anthropic", defaultModel: "m", disabledTools: [] },
        });
    });

    afterEach(() => {
        delete process.env.SUBAGENT_STALL_TIMEOUT_MS;
    });

    it("模板带 model、两轮 assistant 不同模型 → result.model 为末条", async () => {
        const { result } = await runWithEntries([
            { model: [assistantMsg({ stopReason: "toolUse", model: "m1" })] },
            { model: [assistantMsg({ stopReason: "stop", model: "m2" })] },
        ], { ...subagent, model: "tpl-model" });
        expect(result.model).toBe("m2");
    });

    it("无 assistant 消息 → 保留模板初值", async () => {
        const { result } = await runWithEntries([], { ...subagent, model: "tpl-model" });
        expect(result.model).toBe("tpl-model");
    });
});

describe("runSingleAgent subagentSessionId 回填", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        process.env.SUBAGENT_STALL_TIMEOUT_MS = "0";
        getAgentMock.mockReturnValue({
            config: { defaultProvider: "anthropic", defaultModel: "m", disabledTools: [] },
        });
    });

    afterEach(() => {
        delete process.env.SUBAGENT_STALL_TIMEOUT_MS;
    });

    it("子会话创建后回填 subagentSessionId，随 onUpdate details 与最终 result 到达前端", async () => {
        const fake = makeFakeApi({
            agentId: "coder",
            children: [{
                id: "child-trace-42",
                settlement: { status: "done" },
                entries: [{ id: "e0", model: [assistantMsg({ stopReason: "stop", content: [{ type: "text", text: "done" }], model: "m" })] }],
            } as any],
            scanFindsExisting: true,
        });

        const updates: any[] = [];
        const result = await runSingleAgent(
            "coder", undefined, [subagent], "reviewer", "审一下", undefined,
            undefined, (u: any) => updates.push(u), undefined,
            { api: fake.api, context: fake.context, slot: "single" },
        );

        // 最终 result 携带子会话 id（供客户端定位轨迹侧车）
        expect(result.subagentSessionId).toBe("child-trace-42");
        // onUpdate 流中子会话就绪后的某次 details 也应携带（运行中即可点开轨迹）
        expect(updates.some(u => u?.details?.results?.some((r: any) => r.subagentSessionId === "child-trace-42"))).toBe(true);
    });
});
