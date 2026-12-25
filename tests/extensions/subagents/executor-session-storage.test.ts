/**
 * 子代理轨迹无侧车落盘与实时 SSE 推送契约测试（F18a）：
 * - runSingleAgent 不再向 DATA_DIR/subagents/ 双写 v4 jsonl 侧车与 runs.jsonl；
 * - 实时 SSE 轨迹推送（ext.subagent_trace）与 getLiveSubagentTraceStatus 完整保留，
 *   增量游标单调且终态带 done:true。
 */
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ExtensionContext } from "@seedagent/sdk";
import { setSubagentContext } from "@/extensions/subagents/ctx.js";

const { getAgentMock, state } = vi.hoisted(() => ({
    getAgentMock: vi.fn(),
    state: {
        dataRoot: "/nonexistent-seedagent-subagents-test",
        traceEvents: [] as Array<{
            subId: string;
            total: number;
            baseOffset: number;
            entries: Array<Record<string, unknown>>;
            status?: string;
            done?: boolean;
            turns?: number;
        }>,
    },
}));

beforeEach(() => {
    setSubagentContext({
        id: "subagents",
        log: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
        paths: {
            rootDir: state.dataRoot,
            dataDir: join(state.dataRoot, "extension-data", "subagents"),
            agentWorkspaceDir: (agentId: string) => `/workspace/${agentId}`,
            agentDir: (agentId: string) => `${state.dataRoot}/agents/${agentId}`,
        },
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

import { getLiveSubagentTraceStatus, runSingleAgent } from "@/extensions/subagents/executor.js";
import { assistantEntry, makeFakeApi } from "./fixtures/fake-execution-api.js";

const subagent = {
    id: "reviewer",
    name: "Reviewer",
    description: "Reviews code",
    tools: { type: "inherit" },
    skills: { type: "none" },
    systemPrompt: "Review.",
    filePath: "/agents/coder/subagents/reviewer.md",
} as any;

function useTempDataRoot(): string {
    state.dataRoot = mkdtempSync(join(tmpdir(), "seedagent-subagents-"));
    return state.dataRoot;
}

afterEach(() => {
    if (state.dataRoot.startsWith(join(tmpdir(), "seedagent-subagents-"))) {
        rmSync(state.dataRoot, { recursive: true, force: true });
    }
    state.dataRoot = "/nonexistent-seedagent-subagents-test";
    state.traceEvents.length = 0;
    vi.clearAllMocks();
});

async function runForeground(parentSessionId: string | undefined, fixture = makeFakeApi({
    agentId: "coder",
    children: [{
        id: "child-1",
        settlement: { status: "done" },
        entries: [
            { id: "e0", model: [assistantEntry("e0", { role: "assistant", content: [{ type: "text", text: "第一轮" }] }).model[0]] },
            { id: "e1", model: [assistantEntry("e1", { role: "assistant", content: [{ type: "text", text: "第二轮" }] }).model[0]] },
        ],
    } as any],
    scanFindsExisting: true,
})) {
    const result = await runSingleAgent(
        "coder", undefined, [subagent], "reviewer", "审一下最后提交", undefined,
        undefined, undefined, parentSessionId,
        {
            api: fixture.api, context: fixture.context, slot: "single",
            emitTrace: (payload) => state.traceEvents.push(payload),
        },
    );
    return { result, fixture };
}

describe("runSingleAgent 无 v4 侧车双写 + 实时 SSE 轨迹推送（F18a）", () => {
    beforeEach(() => {
        useTempDataRoot();
        getAgentMock.mockReturnValue({
            config: { defaultProvider: "anthropic", defaultModel: "m", disabledTools: [] },
        });
    });

    it("replays the original slot even when the requested pool entry is no longer authorized", async () => {
        const fixture = makeFakeApi({
            agentId: "coder", scanFindsExisting: true,
            children: [{ id: "child-1", settlement: { status: "done" }, entries: [
                assistantEntry("e1", { role: "assistant", content: [{ type: "text", text: "original answer" }] }),
            ] }],
        });
        const result = await runSingleAgent("coder", undefined, [subagent], "reviewer", "review", undefined,
            undefined, undefined, "coder-1", { api: fixture.api, context: fixture.context, slot: "single",
                modelOverride: { ok: false, message: "revoked" } });
        expect(result.exitCode).toBe(0);
        expect(JSON.stringify(result.messages)).toContain("original answer");
    });

    it("不再写 DATA_DIR/subagents/ 侧车文件，但完整扇出 ext.subagent_trace 增量与终态", async () => {
        const { result, fixture } = await runForeground("coder-1");

        expect(result.status).toBe("completed");
        // F18a：不再双写 v4 侧车与 runs.jsonl
        expect(existsSync(join(state.dataRoot, "subagents"))).toBe(false);

        // ext.subagent_trace 实时推送线完整保留：增量单调 + 终态 done:true
        expect(state.traceEvents.length).toBeGreaterThanOrEqual(2);
        for (const event of state.traceEvents) {
            expect(event.subId).toBe(fixture.children[0].id);
            expect(event.baseOffset + event.entries.length).toBe(event.total);
            for (const entry of event.entries) {
                expect(entry.type).toBe("message");
            }
        }
        for (let i = 1; i < state.traceEvents.length; i++) {
            expect(state.traceEvents[i].baseOffset).toBe(state.traceEvents[i - 1].total);
        }
        const last = state.traceEvents.at(-1)!;
        expect(last.total).toBe(2);
        expect(last.done).toBe(true);
        expect(last.status).toBe("completed");

        expect(getLiveSubagentTraceStatus("coder-1", fixture.children[0].id)).toMatchObject({
            status: "completed",
            done: true,
            turns: 2,
        });
    });

    it("子会话句柄获取失败时归 error 并推送终态 done:true，不写磁盘侧车", async () => {
        const failing = makeFakeApi({ agentId: "coder" });
        (failing.api as any).conversation = vi.fn(async () => undefined);

        const { result } = await runForeground("coder-err", failing);

        expect(result.status).toBe("error");
        expect(result.errorMessage).toContain("子会话句柄获取失败");
        expect(existsSync(join(state.dataRoot, "subagents"))).toBe(false);
        const last = state.traceEvents.at(-1)!;
        expect(last.done).toBe(true);
        expect(last.status).toBe("error");
    });
});
