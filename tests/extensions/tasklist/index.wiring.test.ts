/**
 * tasklist 扩展装配接线测试（v16 activate(ctx) 契约）。
 */
import { describe, expect, it, vi } from "vitest";
import { createRegistry } from "@earendil-works/pi-durable";
import type { ExtensionContext } from "@seedagent/sdk";
import { activate } from "@/extensions/tasklist/index.js";

function makeCtx(): ExtensionContext {
    return {
        id: "tasklist",
        log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
        config: { get: () => ({}), update: vi.fn() },
        models: { ensureBuilt: vi.fn(), listAuthorizedCatalog: () => [], listCatalog: () => [] },
        sessions: {
            resolveSessionScopeId: async (_api: unknown, convId: number) => convId,
            readAgentId: async () => "default",
            withSessionDocs: async () => undefined,
            ensure: async () => undefined,
        },
        events: { emit: vi.fn() },
    } as unknown as ExtensionContext;
}

describe("tasklist 扩展装配接线（durable 契约）", () => {
    it("注册 tasklist 工具，不声明 sequential（否则含它的整轮工具调用被转串行）", () => {
        const activation = activate(makeCtx());
        const registry = createRegistry();
        registry.install(activation.extension);
        const tool = registry.snapshot().tools().map(({ tool: x }) => x).find((x) => x.name === "tasklist");
        expect(tool).toBeDefined();
        expect(tool!.executionMode).toBeUndefined();
        expect(tool!.description).toContain("会话工作步骤");
    });

    it("uninstall 整体移除注册（后续工具清单不再含 tasklist）", () => {
        const activation = activate(makeCtx());
        const registry = createRegistry();
        registry.install(activation.extension);
        expect(registry.snapshot().tools().some(({ tool: x }) => x.name === "tasklist")).toBe(true);
        registry.uninstall(activation.extension);
        expect(registry.snapshot().tools().some(({ tool: x }) => x.name === "tasklist")).toBe(false);
    });
});
