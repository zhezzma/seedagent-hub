/**
 * 在线压缩触发器测试（v16 ctx 注入形态）。
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ExtensionContext } from "@seedagent/sdk";
import { processBoundary } from "@/extensions/tasklist/compact/trigger.js";
import { updateOnlineCompactConfig } from "@/extensions/tasklist/compact/config.js";
import { freshCompactState, type CompactState } from "@/extensions/tasklist/compact/state.js";

function assistantEntry(input: number, cacheRead = 0, cacheWrite = 0) {
	return { kind: "pi.assistant", model: [{ role: "assistant", usage: { input, cacheRead, cacheWrite } }] };
}

function makeCtx() {
	let store: Record<string, unknown> = {};
	const ensure = vi.fn();
	const configApi = {
		get: <T>() => store as T,
		update: (updater: (c: Record<string, unknown>) => Record<string, unknown>) => {
			store = updater(store);
		},
	};
	const ctx = {
		config: configApi,
		log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
		sessions: { ensure },
	} as unknown as ExtensionContext;
	return { ctx, ensure, configApi };
}

function makeSession(entries: unknown[], initialState: CompactState = freshCompactState()) {
	const doc: CompactState = { ...initialState, boundaryIntervals: [...initialState.boundaryIntervals] };
	const compact = vi.fn(async () => undefined);
	const session = {
		snapshot: () => ({ compacting: false, busy: false }),
		getBranchEntries: async () => entries,
		commit: async (fn: (tx: { doc: (token: unknown, scope: unknown) => Promise<CompactState> }) => Promise<void>) => {
			await fn({ doc: async () => doc });
		},
		compact,
	};
	return { session, doc, compact };
}

describe("processBoundary", () => {
	let h: ReturnType<typeof makeCtx>;

	beforeEach(() => {
		h = makeCtx();
		updateOnlineCompactConfig(h.configApi, { enabled: false, cacheWriteReadRatio: 12.5 });
	});

	it("总开关关闭时完全不触碰会话", async () => {
		await processBoundary(h.ctx, 5 as never, "s1", 3);
		expect(h.ensure).not.toHaveBeenCalled();
	});

	it("首个边界：无间距样本，horizon 不可用 → 不压缩，只落样本锚点", async () => {
		updateOnlineCompactConfig(h.configApi, { enabled: true });
		const { session, doc, compact } = makeSession([assistantEntry(50_000), assistantEntry(60_000)]);
		h.ensure.mockResolvedValue(session);

		await processBoundary(h.ctx, 5 as never, "s1", 3);

		expect(compact).not.toHaveBeenCalled();
		expect(doc.lastBoundaryAssistantCount).toBe(2);
		expect(doc.lastContextTokens).toBe(60_000);
		expect(doc.boundaryIntervals).toHaveLength(0);
	});

	it("第二个边界：经济性划算 → 触发 compact", async () => {
		updateOnlineCompactConfig(h.configApi, { enabled: true });
		const initialState: CompactState = {
			...freshCompactState(),
			lastBoundaryAssistantCount: 2,
			lastContextTokens: 50_000,
		};
		const entries = [
			assistantEntry(50_000),
			assistantEntry(60_000),
			assistantEntry(70_000),
			assistantEntry(80_000),
			assistantEntry(90_000, 10_000),
		];
		const { session, doc, compact } = makeSession(entries, initialState);
		h.ensure.mockResolvedValue(session);

		await processBoundary(h.ctx, 5 as never, "s1", 10);

		expect(compact).toHaveBeenCalledTimes(1);
		expect(doc.boundaryIntervals).toEqual([3]);
		expect(doc.lastContextTokens).toBe(100_000);
	});

	it("样本不足/上下文偏小时不压缩（deferred）", async () => {
		updateOnlineCompactConfig(h.configApi, { enabled: true });
		const initialState: CompactState = {
			...freshCompactState(),
			lastBoundaryAssistantCount: 1,
			lastContextTokens: 20_000,
		};
		const entries = [assistantEntry(10_000), assistantEntry(20_000)];
		const { session, compact } = makeSession(entries, initialState);
		h.ensure.mockResolvedValue(session);

		await processBoundary(h.ctx, 5 as never, "s1", 1);
		expect(compact).not.toHaveBeenCalled();
	});

	it("压缩进行中时跳过（不重复触发）", async () => {
		updateOnlineCompactConfig(h.configApi, { enabled: true });
		const { session, compact } = makeSession([]);
		session.snapshot = () => ({ compacting: true, busy: true });
		h.ensure.mockResolvedValue(session);

		await processBoundary(h.ctx, 5 as never, "s1", 3);
		expect(compact).not.toHaveBeenCalled();
	});

	it("压缩后首边界：assistant 计数回落 → 清空间距样本、不产生伪 0 样本", async () => {
		updateOnlineCompactConfig(h.configApi, { enabled: true });
		const initialState: CompactState = {
			...freshCompactState(),
			lastBoundaryAssistantCount: 50,
			boundaryIntervals: [5, 8, 6],
			lastContextTokens: 100_000,
		};
		const entries = [
			{ kind: "pi.compaction", model: undefined },
			assistantEntry(2_000, 1_000),
			assistantEntry(3_000, 1_000),
			assistantEntry(4_000, 1_000),
		];
		const { session, doc, compact } = makeSession(entries, initialState);
		h.ensure.mockResolvedValue(session);

		await processBoundary(h.ctx, 5 as never, "s1", 5);

		expect(doc.boundaryIntervals).toEqual([]);
		expect(doc.lastBoundaryAssistantCount).toBe(-1);
		expect(compact).not.toHaveBeenCalled();
	});
});
