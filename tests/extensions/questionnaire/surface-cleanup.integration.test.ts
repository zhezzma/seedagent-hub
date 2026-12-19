import { describe, expect, it, vi } from "vitest";
import { createRegistry, type Registry, type ToolExecutionApi } from "@earendil-works/pi-durable";
import type { Context } from "@earendil-works/chord/context";
import { activate } from "@/extensions/questionnaire/index.js";
import { createMockExtensionContext } from "../../helpers/mock-ctx.js";

function setup() {
    const handlers = new Map<string, { sessionKey: string; onAction: (payload: any) => Promise<any[]> }>();
    const ctx = createMockExtensionContext({
        id: "questionnaire",
        overrides: {
            log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), agent: vi.fn(), task: vi.fn() },
            sessions: {
                readAgentId: async () => "cleanup-agent",
                resolveSessionScopeId: async (_api: unknown, conversationId: unknown) => String(conversationId),
                ensure: vi.fn(async () => ({})),
                steer: vi.fn(async () => {}),
            },
            events: {
                onA2uiAction: (surfaceId: string, handler: { sessionKey: string; onAction: (payload: any) => Promise<any[]> }) => {
                    handlers.set(surfaceId, handler);
                },
                clearA2uiActionsBySession: (sessionId: string) => {
                    for (const [id, h] of handlers.entries()) {
                        if (h.sessionKey === sessionId) handlers.delete(id);
                    }
                },
            },
        },
    });
    const activation = activate(ctx);
    const registry = createRegistry();
    registry.install(activation.extension);
    return { activation, registry, handlers };
}

const CTX = {} as Context;

async function renderOnce(registry: Registry, args: unknown, conversationId: number): Promise<string> {
    const appended: Array<{ kind: string; data?: unknown }> = [];
    const api = {
        taskId: 1,
        conversationId,
        callId: "call-1",
        async commit(change: (tx: { appendEntry(id: unknown, value: { kind: string; data?: unknown }): Promise<unknown> }) => unknown) {
            return change({
                appendEntry: async (_id, value) => {
                    appended.push(value);
                    return { id: appended.length };
                },
            });
        },
    } as unknown as ToolExecutionApi;
    const tool = registry.snapshot().tools().map(({ tool }) => tool).find((entry) => entry.name === "show_questionnaire");
    if (!tool) throw new Error("show_questionnaire not registered");
    await tool.execute(args as never, api, CTX);
    const data = String(appended.at(-1)?.data ?? "");
    const match = data.match(/"surfaceId":"([0-9a-f-]{36})"/);
    expect(match).not.toBeNull();
    return match![1];
}

const freshArgs = {
    title: "卷", questions: [{ id: "q1", type: "fill", text: "?", result: "" }], submitted: false,
};
const gradedArgs = {
    title: "卷", questions: [{ id: "q1", type: "fill", text: "?", result: "✅ 正确" }], submitted: true,
};

describe("questionnaire surface 身份回收（真实 Map + session.delete 钩子）", () => {
    it("渲染登记 → session 删除钩子触发 → 真实 Map 条目被回收，再渲染铸新 id", async () => {
        const { activation, registry, handlers } = setup();
        const conversationId = 101;

        const freshId = await renderOnce(registry, freshArgs, conversationId);
        expect(freshId).toMatch(/^[0-9a-f-]{36}$/);
        expect(handlers.get(freshId)?.sessionKey).toBe(`cleanup-agent-${conversationId}`);

        expect(await renderOnce(registry, gradedArgs, conversationId)).toBe(freshId);

        await activation.hooks?.["session.delete"]?.({
            sessionId: `cleanup-agent-${conversationId}`,
            sessionPath: "/tmp/s.json",
            agentId: "cleanup-agent",
            cwd: "/workspace",
        });
        expect(handlers.get(freshId)).toBeUndefined();

        const afterCleanupId = await renderOnce(registry, gradedArgs, conversationId);
        expect(afterCleanupId).toMatch(/^[0-9a-f-]{36}$/);
        expect(afterCleanupId).not.toBe(freshId);
    });

    it("session 删除钩子只回收被删 session，不影响其他并发 session", async () => {
        const { activation, registry } = setup();

        const idA = await renderOnce(registry, freshArgs, 201);
        const idB = await renderOnce(registry, freshArgs, 202);
        expect(idB).not.toBe(idA);

        await activation.hooks?.["session.delete"]?.({
            sessionId: "cleanup-agent-201",
            sessionPath: "/tmp/a.json",
            agentId: "cleanup-agent",
            cwd: "/workspace",
        });

        expect(await renderOnce(registry, gradedArgs, 202)).toBe(idB);
        const afterA = await renderOnce(registry, gradedArgs, 201);
        expect(afterA).not.toBe(idA);
    });
});
