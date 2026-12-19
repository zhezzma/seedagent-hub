/**
 * tasklist 扩展真实 Session 落档测试（无 fake 缝：真 createSession + MemoryStorage）。
 */
import { describe, expect, it, vi } from "vitest";
import { createRegistry, createSession, defineDoc, MemoryStorage } from "@earendil-works/pi-durable";
import type { Context } from "@earendil-works/chord/context";
import type { ExtensionContext } from "@seedagent/sdk";

import { activate } from "@/extensions/tasklist/index.js";
import { TasklistSessionDoc } from "@/extensions/tasklist/tasklist.js";

const SeedMeta = defineDoc<{ ownerSessionId?: string | number }>({
    kind: "seed.meta",
    version: 1,
    scope: "conversation",
    history: "latest",
    initial: () => ({}),
    checkpointWhen: () => false,
});

const testContext: Context = {
    abortSignal: undefined,
    value: () => undefined,
    toString: () => "tasklist-host-attach-test",
};

function makeTool() {
    const ctx = {
        id: "tasklist",
        log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
        config: { get: () => ({}), update: vi.fn() },
        models: { ensureBuilt: vi.fn(), listAuthorizedCatalog: () => [], listCatalog: () => [] },
        sessions: {
            resolveSessionScopeId: async (
                api: { snapshot: (token: unknown, id: number, c: Context) => Promise<{ ownerSessionId?: string | number } | undefined> },
                convId: number,
                c: Context,
            ) => {
                const meta = await api.snapshot(SeedMeta, convId, c);
                return meta?.ownerSessionId !== undefined ? Number(meta.ownerSessionId) : convId;
            },
            readAgentId: async () => "default",
        },
        events: { emit: vi.fn() },
    } as unknown as ExtensionContext;
    const activation = activate(ctx);
    const registry = createRegistry();
    registry.install(activation.extension);
    const tool = registry.snapshot().tools().map(({ tool: x }) => x).find((x) => x.name === "tasklist");
    expect(tool).toBeDefined();
    return tool!;
}

describe("tasklist 真实 Session 落档（会话级 doc）", () => {
    it("execute 落档 tasklist.state.session；「重启」（同 storage 新 Session）后恢复", async () => {
        const storage = new MemoryStorage();
        const session = createSession(storage);
        const conversationId = await session.commit(
            async (tx) => (await tx.createConversation({ ownership: { kind: "ownerless" } })).id,
            testContext,
        );
        const tool = makeTool();
        const api = {
            conversationId,
            callId: "c1",
            snapshot: (token: unknown, id: unknown, context: Context) => session.snapshot(token as never, id as never, context),
            commit: (change: Parameters<typeof session.commit>[0], context: Context) =>
                session.commit(change, context),
        };

        await tool.execute({ action: "create", subject: "A" }, api as never, testContext);
        await tool.execute({ action: "create", subject: "B" }, api as never, testContext);

        const reopened = createSession(storage);
        const restored = await reopened.snapshot(TasklistSessionDoc, conversationId, testContext);
        expect(restored?.tasks.map((t) => t.subject)).toEqual(["A", "B"]);
        expect(restored?.nextId).toBe(3);
    });

    it("会话级锚定：分支（ownerSessionId 归属章）写源会话 doc，切分支不漂移", async () => {
        const storage = new MemoryStorage();
        const session = createSession(storage);
        const originId = await session.commit(
            async (tx) => (await tx.createConversation({ ownership: { kind: "ownerless" } })).id,
            testContext,
        );
        const branchId = await session.commit(async (tx) => {
            const conv = await tx.createConversation({ ownership: { kind: "ownerless" } });
            const meta = await tx.doc(SeedMeta, conv.id);
            meta.ownerSessionId = String(originId);
            return conv.id;
        }, testContext);

        const tool = makeTool();
        const apiFor = (conversationId: number) => ({
            conversationId,
            callId: "c",
            snapshot: (token: unknown, id: unknown, context: Context) => session.snapshot(token as never, id as never, context),
            commit: (change: Parameters<typeof session.commit>[0], context: Context) =>
                session.commit(change, context),
        });

        await tool.execute({ action: "create", subject: "A" }, apiFor(originId) as never, testContext);
        await tool.execute({ action: "create", subject: "B" }, apiFor(branchId) as never, testContext);

        const originState = await session.snapshot(TasklistSessionDoc, originId, testContext);
        expect(originState?.tasks.map((t) => t.subject)).toEqual(["A", "B"]);
        const branchState = await session.snapshot(TasklistSessionDoc, branchId, testContext);
        expect(branchState?.tasks ?? []).toEqual([]);
    });

    it("文档声明：会话级 latest + fork:\"initial\"（切分支单一权威）", async () => {
        expect(TasklistSessionDoc.definition.kind).toBe("tasklist.state.session");
        expect(TasklistSessionDoc.definition.history).toBe("latest");
        expect((TasklistSessionDoc.definition as { fork?: string }).fork).toBe("initial");
        expect((TasklistSessionDoc.definition as { scope?: string }).scope).toBe("conversation");
    });

    it("会话间隔离：互不串档", async () => {
        const storage = new MemoryStorage();
        const session = createSession(storage);
        const idA = await session.commit(
            async (tx) => (await tx.createConversation({ ownership: { kind: "ownerless" } })).id,
            testContext,
        );
        const idB = await session.commit(
            async (tx) => (await tx.createConversation({ ownership: { kind: "ownerless" } })).id,
            testContext,
        );
        const tool = makeTool();
        const apiFor = (conversationId: number) => ({
            conversationId,
            callId: "c",
            snapshot: (token: unknown, id: unknown, context: Context) => session.snapshot(token as never, id as never, context),
            commit: (change: Parameters<typeof session.commit>[0], context: Context) =>
                session.commit(change, context),
        });

        await tool.execute({ action: "create", subject: "A" }, apiFor(idA) as never, testContext);
        await tool.execute({ action: "create", subject: "B" }, apiFor(idB) as never, testContext);

        const stateA = await session.snapshot(TasklistSessionDoc, idA, testContext);
        const stateB = await session.snapshot(TasklistSessionDoc, idB, testContext);
        expect(stateA?.tasks.map((t) => t.subject)).toEqual(["A"]);
        expect(stateB?.tasks.map((t) => t.subject)).toEqual(["B"]);
    });
});
