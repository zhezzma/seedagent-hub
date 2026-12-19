import { describe, expect, it, vi, beforeEach } from "vitest";
import type { ExtensionContext } from "@seedagent/sdk";

/**
 * hooks 扩展 activate(ctx) 接线测试：mountRoutes / 4 个宿主钩子 / onStop 收尸。
 */
const dispatchHooks = vi.fn();
vi.mock("@/extensions/hooks/dispatch.js", () => ({
    dispatchHooks: (...args: unknown[]) => dispatchHooks(...args),
}));

const killAllRunning = vi.fn();
vi.mock("@/extensions/hooks/runner.js", () => ({
    configureHookRunner: vi.fn(),
    killAllRunning: (...args: unknown[]) => killAllRunning(...args),
}));

const createHookRoutes = vi.fn(() => "__hook_routes__");
vi.mock("@/extensions/hooks/server-routes.js", () => ({
    createHookRoutes: () => createHookRoutes(),
}));

import { activate } from "@/extensions/hooks/index.js";
import type { DispatchContext } from "@/extensions/hooks/dispatch.js";

const loadAgentConfig = vi.fn((agentId: string) => ({ workspaceDir: `/ws/${agentId}` }));

const mockCtx = {
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    config: { host: () => ({ shellPath: undefined }) },
    paths: {
        rootDir: "/data-root",
        resolveExecutionCwd: (config: { workspaceDir: string }) => config.workspaceDir,
    },
    agents: { load: (agentId: string) => loadAgentConfig(agentId) },
} as unknown as ExtensionContext;

async function dispatchFor(
    activation: ReturnType<typeof activate>,
    name: "session.start" | "prompt.submit" | "server.start" | "server.stop",
    payload: Record<string, unknown>,
): Promise<DispatchContext> {
    const handler = activation.hooks![name]! as (p: Record<string, unknown>) => Promise<void>;
    await handler(payload);
    expect(dispatchHooks).toHaveBeenCalledTimes(1);
    return dispatchHooks.mock.calls[0]![1] as DispatchContext;
}

describe("hooks 扩展 activate(ctx) 与宿主钩子订阅", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        loadAgentConfig.mockImplementation((agentId: string) => ({ workspaceDir: `/ws/${agentId}` }));
    });

    it("mountRoutes 挂载 createHookRoutes", () => {
        const activation = activate(mockCtx);
        expect(activation.server?.mountRoutes).toBeTypeOf("function");

        const app = { route: vi.fn() };
        activation.server!.mountRoutes!(app as never, "/api/extensions/hooks");
        expect(createHookRoutes).toHaveBeenCalledTimes(1);
        expect(app.route).toHaveBeenCalledWith("/api/extensions/hooks", "__hook_routes__");
    });

    it("注册四个宿主钩子", () => {
        const activation = activate(mockCtx);
        expect(Object.keys(activation.hooks ?? {})).toEqual([
            "session.start",
            "prompt.submit",
            "server.start",
            "server.stop",
        ]);
    });

    it("session.start handler → dispatch：event SessionStart，resolve 透传 payload 的 agentId/sessionId/cwd", async () => {
        const activation = activate(mockCtx);
        const ctx = await dispatchFor(activation, "session.start", {
            sessionId: "agent-1-7",
            agentId: "agent-1",
            cwd: "/w/agent-1",
        });

        expect(ctx.event).toBe("SessionStart");
        await expect(ctx.resolve()).resolves.toEqual({
            agentId: "agent-1",
            sessionId: "agent-1-7",
            cwd: "/w/agent-1",
            fields: {},
        });
    });

    it("prompt.submit handler → dispatch：event UserPromptSubmit，fields 含 prompt 与 mode，cwd 取 agent 工作区", async () => {
        const activation = activate(mockCtx);
        const ctx = await dispatchFor(activation, "prompt.submit", {
            sessionId: "agent-1-7",
            agentId: "agent-1",
            prompt: "你好",
            mode: "steer",
        });

        expect(ctx.event).toBe("UserPromptSubmit");
        const resolved = await ctx.resolve();
        expect(resolved.agentId).toBe("agent-1");
        expect(resolved.sessionId).toBe("agent-1-7");
        expect(resolved.cwd).toBe("/ws/agent-1");
        expect(resolved.fields).toEqual({ prompt: "你好", mode: "steer" });
    });

    it("prompt.submit resolve 时 agent 配置加载失败 → 抛错跳过分发，绝不退回 paths.rootDir", async () => {
        const activation = activate(mockCtx);
        loadAgentConfig.mockImplementation(() => {
            throw new Error("boom");
        });

        const ctx = await dispatchFor(activation, "prompt.submit", {
            sessionId: "agent-1-7",
            agentId: "agent-x",
            prompt: "hi",
            mode: "prompt",
        });
        await expect(ctx.resolve()).rejects.toThrow(/UserPromptSubmit hook cwd.*agent-x.*boom/);
    });

    it("server.start handler → dispatch：event ServerStart，forceBackground，fields 含 port，cwd 为 paths.rootDir", async () => {
        const activation = activate(mockCtx);
        const ctx = await dispatchFor(activation, "server.start", { port: 8300 });

        expect(ctx.event).toBe("ServerStart");
        expect(ctx.forceBackground).toBe(true);
        const resolved = await ctx.resolve();
        expect(resolved.cwd).toBe("/data-root");
        expect(resolved.fields).toEqual({ port: 8300 });
    });

    it("server.stop handler → dispatch：event ServerStop，forceWait，fields 含 signal", async () => {
        const activation = activate(mockCtx);
        const ctx = await dispatchFor(activation, "server.stop", { signal: "SIGTERM" });

        expect(ctx.event).toBe("ServerStop");
        expect(ctx.forceWait).toBe(true);
        const resolved = await ctx.resolve();
        expect(resolved.cwd).toBe("/data-root");
        expect(resolved.fields).toEqual({ signal: "SIGTERM" });
    });

    it("onStop 调用 killAllRunning", async () => {
        const activation = activate(mockCtx);
        await activation.server!.onStop!();
        expect(killAllRunning).toHaveBeenCalledTimes(1);
    });
});
