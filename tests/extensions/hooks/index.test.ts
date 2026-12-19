import { beforeEach, describe, expect, it, vi } from "vitest";
import { AgentDoc } from "@earendil-works/pi-durable";
import type { ExtensionContext } from "@seedagent/sdk";

const dispatchMock = vi.hoisted(() => ({
    ctxs: [] as Array<Record<string, unknown> & { resolve: () => Promise<Record<string, unknown>> }>,
    result: undefined as string | undefined,
    throwError: false,
}));

const loggerMock = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
const loadAgentConfigMock = vi.fn();

vi.mock("@/extensions/hooks/dispatch.js", () => ({
    dispatchHooks: async (_deps: unknown, ctx: (typeof dispatchMock.ctxs)[number]) => {
        dispatchMock.ctxs.push(ctx);
        await ctx.resolve();
        if (dispatchMock.throwError) throw new Error("dispatch boom");
        return dispatchMock.result;
    },
}));

import { activate } from "@/extensions/hooks/index.js";

const mockCtx = {
    log: loggerMock,
    config: { host: () => ({ shellPath: undefined }) },
    paths: {
        rootDir: "/data-root",
        resolveExecutionCwd: (cfg: { workspaceDir?: string }) => cfg.workspaceDir ?? "",
    },
    agents: {
        load: (...args: unknown[]) => loadAgentConfigMock(...args),
    },
    sessions: {
        readAgentId: async (api: { snapshot: (token: unknown) => Promise<{ agentId?: string } | undefined> }) =>
            (await api.snapshot("identity"))?.agentId,
        resolveSessionScopeId: async (_api: unknown, convId: number) => convId,
    },
} as unknown as ExtensionContext;

const activation = activate(mockCtx);
const extension = activation.extension!;

type ToolHandlers = {
    beforeTool: (call: unknown, api: unknown, context: unknown) => Promise<unknown>;
    afterTool: (call: unknown, result: unknown, api: unknown, context: unknown) => Promise<unknown>;
};

function toolHandlers(): ToolHandlers {
    const registrations = (extension.hooks ?? []).filter((h) => h.task === "pi.tool");
    expect(registrations).toHaveLength(1);
    return registrations[0]!.handlers as unknown as ToolHandlers;
}

function makeApi() {
    return {
        conversationId: 1,
        snapshot: vi.fn(async (token: unknown) => {
            if (token === "identity") return { agentId: "a1" };
            if (token === AgentDoc) return { cwd: "/w" };
            return undefined;
        }),
    };
}

function toolCall() {
    return { type: "toolCall", id: "t1", name: "bash", arguments: { command: "echo hi" } };
}

function makeContext(signal?: AbortSignal) {
    return { abortSignal: signal };
}

function makeResult(overrides: Record<string, unknown> = {}) {
    return { output: [], ...overrides };
}

beforeEach(() => {
    dispatchMock.ctxs.length = 0;
    dispatchMock.result = undefined;
    dispatchMock.throwError = false;
    loggerMock.info.mockReset();
    loggerMock.warn.mockReset();
    loggerMock.error.mockReset();
    loggerMock.debug.mockReset();
    loadAgentConfigMock.mockReset();
});

describe("hooks extension", () => {
    describe("beforeTool", () => {
        it("dispatch 返回原因 → { block: 原因 }", async () => {
            dispatchMock.result = "不许跑";
            const handlers = toolHandlers();
            await expect(handlers.beforeTool(toolCall(), makeApi(), makeContext())).resolves.toEqual({
                block: "不许跑",
            });
        });

        it("dispatch 返回 undefined → undefined", async () => {
            const handlers = toolHandlers();
            await expect(handlers.beforeTool(toolCall(), makeApi(), makeContext())).resolves.toBeUndefined();
        });

        it("dispatch 抛错 → undefined（放行）", async () => {
            dispatchMock.throwError = true;
            const handlers = toolHandlers();
            await expect(handlers.beforeTool(toolCall(), makeApi(), makeContext())).resolves.toBeUndefined();
        });

        it("resolve 字段：agentId/cwd/sessionId 与 fields（tool_name/tool_input/tool_use_id）", async () => {
            const handlers = toolHandlers();
            await handlers.beforeTool(toolCall(), makeApi(), makeContext());
            const ctx = dispatchMock.ctxs[0]!;
            expect(ctx.event).toBe("PreToolUse");
            expect(ctx.toolName).toBe("bash");
            const resolved = await ctx.resolve();
            expect(resolved.agentId).toBe("a1");
            expect(resolved.cwd).toBe("/w");
            expect(resolved.sessionId).toBe("a1-1");
            expect(resolved.fields).toMatchObject({
                tool_name: "bash",
                tool_input: { command: "echo hi" },
                tool_use_id: "t1",
            });
        });
    });

    describe("afterTool", () => {
        it("isError: false → PostToolUse，fields.tool_response = 文本拼接", async () => {
            const handlers = toolHandlers();
            const result = makeResult({ isError: false, output: [{ type: "text", text: "ok" }] });
            await expect(handlers.afterTool(toolCall(), result, makeApi(), makeContext())).resolves.toBeUndefined();
            const ctx = dispatchMock.ctxs[0]!;
            expect(ctx.event).toBe("PostToolUse");
            expect(ctx.forceBackground).toBe(false);
            const resolved = await ctx.resolve();
            expect(resolved.fields.tool_response).toBe("ok");
        });

        it("isError: true → PostToolUseFailure，fields.error 与 error_code 取 diagnostics", async () => {
            const handlers = toolHandlers();
            const result = makeResult({
                isError: true,
                output: [{ type: "text", text: "boom" }],
                diagnostics: [{ severity: "error", message: "m", code: "blocked" }],
            });
            await expect(handlers.afterTool(toolCall(), result, makeApi(), makeContext())).resolves.toBeUndefined();
            const ctx = dispatchMock.ctxs[0]!;
            expect(ctx.event).toBe("PostToolUseFailure");
            expect(ctx.forceBackground).toBe(false);
            const resolved = await ctx.resolve();
            expect(resolved.fields.error).toBe("boom");
            expect(resolved.fields.error_code).toBe("blocked");
        });

        it("output 为空时 error 改用 error 级 diagnostics 的 message（harness 自写错误结果）", async () => {
            const handlers = toolHandlers();
            const result = makeResult({
                isError: true,
                output: [],
                diagnostics: [{ severity: "error", code: "blocked", message: "Tool call blocked: no" }],
            });
            await expect(handlers.afterTool(toolCall(), result, makeApi(), makeContext())).resolves.toBeUndefined();
            const resolved = await dispatchMock.ctxs[0]!.resolve();
            expect(resolved.fields.error).toBe("Tool call blocked: no");
        });

        it.each(["aborted", "abandoned", "interrupted", "restart_limit"] as const)(
            "中止类诊断码 %s → forceBackground",
            async (code) => {
                const handlers = toolHandlers();
                const result = makeResult({
                    isError: true,
                    output: [{ type: "text", text: "cut" }],
                    diagnostics: [{ severity: "error", message: "m", code }],
                });
                await handlers.afterTool(toolCall(), result, makeApi(), makeContext());
                expect(dispatchMock.ctxs[0]!.forceBackground).toBe(true);
            },
        );

        it("tool_response 截断到 32KB，图片块略去", async () => {
            const handlers = toolHandlers();
            const result = makeResult({
                isError: false,
                output: [
                    { type: "text", text: "x".repeat(40 * 1024) },
                    { type: "image", source: { data: "base64imagepayload" } },
                ],
            });
            await handlers.afterTool(toolCall(), result, makeApi(), makeContext());
            const resolved = await dispatchMock.ctxs[0]!.resolve();
            const response = resolved.fields.tool_response as string;
            expect(Buffer.byteLength(response, "utf8")).toBeLessThanOrEqual(32 * 1024);
            expect(response).not.toContain("image");
        });
    });

    it("context.abortSignal 透传给 dispatch", async () => {
        const handlers = toolHandlers();
        const signal = new AbortController().signal;
        await handlers.beforeTool(toolCall(), makeApi(), makeContext(signal));
        expect(dispatchMock.ctxs[0]!.signal).toBe(signal);
    });

    describe("cwd 缺失安全红线（绝不回退 DATA_DIR）", () => {
        it("AgentDoc.cwd 缺失且 agentConfigLoader.load 抛错 → resolve 抛错、beforeTool fail-open 记 warn 并放行", async () => {
            loadAgentConfigMock.mockImplementation(() => {
                throw new Error("Agent config not found: /tmp/a1/settings.json");
            });
            const api = {
                conversationId: 1,
                snapshot: vi.fn(async (token: unknown) => {
                    if (token === "identity") return { agentId: "a1" };
                    if (token === AgentDoc) return undefined;
                    return undefined;
                }),
            };
            const handlers = toolHandlers();
            await expect(handlers.beforeTool(toolCall(), api, makeContext())).resolves.toBeUndefined();
            await expect(dispatchMock.ctxs[0]!.resolve()).rejects.toThrow(/Cannot resolve hook cwd for agent "a1"/);
            expect(loggerMock.warn).toHaveBeenCalledWith(
                expect.stringContaining('Cannot resolve hook cwd for agent "a1"'),
            );
        });

        it("AgentDoc.cwd 与 agentId 均缺失 → resolve 抛错、afterTool 记 warn 并跳过钩子", async () => {
            const api = {
                conversationId: 2,
                snapshot: vi.fn(async () => undefined),
            };
            const handlers = toolHandlers();
            await expect(
                handlers.afterTool(toolCall(), makeResult({ isError: false }), api, makeContext()),
            ).resolves.toBeUndefined();
            await expect(dispatchMock.ctxs[0]!.resolve()).rejects.toThrow(/Cannot resolve hook cwd for conversation 2/);
            expect(loggerMock.warn).toHaveBeenCalledWith(
                expect.stringContaining("Cannot resolve hook cwd for conversation 2"),
            );
        });

        it("AgentDoc.cwd 缺失但 agent 配置有效 → 正常取 resolveExecutionCwd", async () => {
            loadAgentConfigMock.mockReturnValue({ workspaceDir: "/ws/a1" });
            const api = {
                conversationId: 3,
                snapshot: vi.fn(async (token: unknown) => {
                    if (token === "identity") return { agentId: "a1" };
                    if (token === AgentDoc) return undefined;
                    return undefined;
                }),
            };
            const handlers = toolHandlers();
            await handlers.beforeTool(toolCall(), api, makeContext());
            const resolved = await dispatchMock.ctxs[0]!.resolve();
            expect(resolved.cwd).toBe("/ws/a1");
        });
    });
});
