/**
 * 在线压缩 wrap 层测试（v16 activate(ctx) 形态）。
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ExtensionContext } from "@seedagent/sdk";

const { processBoundary } = vi.hoisted(() => ({ processBoundary: vi.fn(async () => undefined) }));

vi.mock("@/extensions/tasklist/compact/trigger.js", () => ({ processBoundary }));

import { activate } from "@/extensions/tasklist/index.js";
import { TasklistSessionDoc } from "@/extensions/tasklist/tasklist.js";
import { updateOnlineCompactConfig } from "@/extensions/tasklist/compact/config.js";

function makeCtx() {
	let store: Record<string, unknown> = {};
	const configApi = {
		get: <T>() => store as T,
		update: (updater: (c: Record<string, unknown>) => Record<string, unknown>) => {
			store = updater(store);
		},
	};
	const ctx = {
		id: "tasklist",
		config: configApi,
		log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
		models: { ensureBuilt: vi.fn(), listAuthorizedCatalog: () => [], listCatalog: () => [] },
		sessions: {
			resolveSessionScopeId: async () => 5,
			readAgentId: async () => "coder",
			withSessionDocs: async () => undefined,
			ensure: async () => undefined,
		},
		events: { emit: vi.fn() },
	} as unknown as ExtensionContext;
	return { ctx, configApi };
}

function wrappedTool(ctx: ExtensionContext) {
	const ext = activate(ctx).extension;
	const raw = ext.tools?.find((t) => t.name === "tasklist");
	expect(raw).toBeDefined();
	const wrap = ext.wraps?.find((w) => w.kind === "tool" && w.tool === "tasklist");
	expect(wrap).toBeDefined();
	return (wrap as { kind: "tool"; wrap: (tool: unknown) => { execute: (...args: unknown[]) => Promise<any> } }).wrap(raw);
}

function makeApi() {
	const taskState = { tasks: [] as Array<{ id: number; subject: string; status: string }>, nextId: 1 };
	let commitCount = 0;
	const api = {
		conversationId: 1,
		registry: { installed: () => [{ name: "file-memory" }, { name: "tasklist" }] },
		snapshot: async (token: unknown) => {
			if (token === TasklistSessionDoc) return { ...taskState, tasks: taskState.tasks.map((t) => ({ ...t })) };
			return undefined;
		},
		commit: async (fn: (tx: { doc: (token: unknown, scope: unknown) => Promise<unknown> }) => Promise<unknown>) => {
			commitCount += 1;
			return fn({
				doc: async (token: unknown) => {
					if (token === TasklistSessionDoc) {
						return {
							get tasks() {
								return taskState.tasks.map((t) => ({ ...t }));
							},
							set tasks(value: Array<{ id: number; subject: string; status: string }>) {
								taskState.tasks = value.map((t) => ({ ...t }));
							},
							get nextId() {
								return taskState.nextId;
							},
							set nextId(value: number) {
								taskState.nextId = value;
							},
						};
					}
					throw new Error("unexpected doc token");
				},
			});
		},
	};
	return { api: api as never, taskState, getCommitCount: () => commitCount };
}

describe("compactToolWrap", () => {
	let h: ReturnType<typeof makeCtx>;

	beforeEach(() => {
		processBoundary.mockClear();
		h = makeCtx();
		updateOnlineCompactConfig(h.configApi, { enabled: false, cacheWriteReadRatio: 12.5 });
	});

	it("关闭时零开销直通：任务正常落档，不触发", async () => {
		const tool = wrappedTool(h.ctx);
		const { api, getCommitCount } = makeApi();
		const result = await tool.execute({ action: "create", subject: "step" }, api, {} as never);

		expect(result.isError).toBeUndefined();
		expect(getCommitCount()).toBe(1);
		expect(processBoundary).not.toHaveBeenCalled();
	});

	it("完成边界：不产生额外 commit，触发 processBoundary（ctx/scopeId/sessionId/remaining）", async () => {
		updateOnlineCompactConfig(h.configApi, { enabled: true });
		const tool = wrappedTool(h.ctx);
		const { api, getCommitCount } = makeApi();

		await tool.execute({ action: "create", subject: "step" }, api, {} as never);
		expect(processBoundary).not.toHaveBeenCalled();

		await tool.execute({ action: "update", id: 1, status: "completed" }, api, {} as never);
		await new Promise((resolve) => setImmediate(resolve));

		expect(getCommitCount()).toBe(2);
		expect(processBoundary).toHaveBeenCalledTimes(1);
		const [passedCtx, scopeId, sessionId, remaining] = processBoundary.mock.calls[0]!;
		expect(passedCtx).toBe(h.ctx);
		expect(scopeId).toBe(5);
		expect(typeof sessionId).toBe("string");
		expect((sessionId as string).length).toBeGreaterThan(0);
		expect(remaining).toBe(0);
	});

	it("错误结果（details 无 tasks）不触发", async () => {
		updateOnlineCompactConfig(h.configApi, { enabled: true });
		const tool = wrappedTool(h.ctx);
		const { api, getCommitCount } = makeApi();

		const result = await tool.execute({ action: "bogus" } as never, api, {} as never);
		expect(result.isError).toBe(true);
		expect(getCommitCount()).toBe(1);
		await new Promise((resolve) => setImmediate(resolve));
		expect(processBoundary).not.toHaveBeenCalled();
	});

	it("list 只读动作不触发", async () => {
		updateOnlineCompactConfig(h.configApi, { enabled: true });
		const tool = wrappedTool(h.ctx);
		const { api } = makeApi();

		await tool.execute({ action: "list" }, api, {} as never);
		await new Promise((resolve) => setImmediate(resolve));
		expect(processBoundary).not.toHaveBeenCalled();
	});

	it("前置快照抛异常：工具照常执行，观察层零击穿", async () => {
		updateOnlineCompactConfig(h.configApi, { enabled: true });
		const tool = wrappedTool(h.ctx);
		const { api } = makeApi();
		const originalSnapshot = (api as unknown as { snapshot: (...args: unknown[]) => Promise<unknown> }).snapshot;
		let calls = 0;
		(api as unknown as { snapshot: unknown }).snapshot = async (...args: unknown[]) => {
			calls += 1;
			if (calls === 1) throw new Error("transient storage hiccup");
			return originalSnapshot(...args);
		};

		const result = await tool.execute({ action: "create", subject: "step" }, api, {} as never);

		expect(result.isError).toBeUndefined();
		await new Promise((resolve) => setImmediate(resolve));
		expect(processBoundary).not.toHaveBeenCalled();
	});

	it("并发调用（同批 update #1 completed + update #2 in_progress）：不重复触发边界", async () => {
		updateOnlineCompactConfig(h.configApi, { enabled: true });
		const tool = wrappedTool(h.ctx);
		const { api } = makeApi();

		await tool.execute({ action: "create", subject: "step-1" }, api, {} as never);
		await tool.execute({ action: "create", subject: "step-2" }, api, {} as never);
		await tool.execute({ action: "update", id: 1, status: "in_progress", activeForm: "doing 1" }, api, {} as never);

		await Promise.all([
			tool.execute({ action: "update", id: 1, status: "completed" }, api, {} as never),
			tool.execute({ action: "update", id: 2, status: "in_progress", activeForm: "doing 2" }, api, {} as never),
		]);
		await new Promise((resolve) => setImmediate(resolve));

		expect(processBoundary).toHaveBeenCalledTimes(1);
		expect(processBoundary.mock.calls[0]![3]).toBe(1);
	});

	it("并发双完成（同批 update #1 completed + update #2 completed）：精确触发 2 次", async () => {
		updateOnlineCompactConfig(h.configApi, { enabled: true });
		const tool = wrappedTool(h.ctx);
		const { api } = makeApi();

		await tool.execute({ action: "create", subject: "step-1" }, api, {} as never);
		await tool.execute({ action: "create", subject: "step-2" }, api, {} as never);

		await Promise.all([
			tool.execute({ action: "update", id: 1, status: "completed" }, api, {} as never),
			tool.execute({ action: "update", id: 2, status: "completed" }, api, {} as never),
		]);
		await new Promise((resolve) => setImmediate(resolve));

		expect(processBoundary).toHaveBeenCalledTimes(2);
	});
});
