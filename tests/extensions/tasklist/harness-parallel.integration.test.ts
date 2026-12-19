/**
 * tasklist 真实 Harness 级并行集成测试（无 fake Session 缝：真 Harness + MemoryStorage + fauxProvider）。
 *
 * 钉住的核心行为（GYJClient-121759 复盘与二次复核风险 1/2/4）：
 * 1. 含 tasklist 的一轮工具调用全部并行执行：两个慢工具真实并发重叠（不进 checkpoint.pending 串行队列）；
 * 2. 同批多 tasklist 并发写：Session line 串行 commit，无重复 ID、无丢更新、rev 严格单调递增；
 * 3. 在线压缩开启时，同批并发 update #1 completed + update #2 in_progress 经真实 compactToolWrap：
 *    per-scope 锁消除 TOCTOU 竞态，processBoundary 只触发 1 次。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Type } from "typebox";
import {
	createRegistry,
	defineExtension,
	defineTool,
	Harness,
	MemoryStorage,
} from "@earendil-works/pi-durable";
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import {
	fauxAssistantMessage,
	fauxProvider,
	fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import type { ExtensionContext } from "@seedagent/sdk";

const { processBoundary } = vi.hoisted(() => ({ processBoundary: vi.fn(async () => undefined) }));

vi.mock("@/extensions/tasklist/compact/trigger.js", () => ({ processBoundary }));

import { activate } from "@/extensions/tasklist/index.js";
import { TasklistSessionDoc } from "@/extensions/tasklist/tasklist.js";
import { updateOnlineCompactConfig } from "@/extensions/tasklist/compact/config.js";

const CTX: Context = BACKGROUND_CONTEXT;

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
			resolveSessionScopeId: async (_api: unknown, convId: number) => convId,
			readAgentId: async () => "coder",
			withSessionDocs: async () => undefined,
			ensure: async () => undefined,
		},
		events: { emit: vi.fn() },
	} as unknown as ExtensionContext;
	return { ctx, configApi, ext: activate(ctx).extension };
}

describe("tasklist 真实 Harness 并行集成测试", () => {
	let harness: InstanceType<typeof Harness> | undefined;
	let h: ReturnType<typeof makeCtx>;

	beforeEach(() => {
		processBoundary.mockClear();
		h = makeCtx();
		updateOnlineCompactConfig(h.configApi, { enabled: false, cacheWriteReadRatio: 12.5 });
	});

	afterEach(async () => {
		await harness?.close(CTX);
		harness = undefined;
	});

	it("含 tasklist 的同一轮工具调用全部并行执行：两个慢工具真实重叠，不被拖回串行", async () => {
		let inFlight = 0;
		let maxConcurrent = 0;
		let arrived = 0;
		let releaseBarrier!: () => void;
		const bothArrived = new Promise<void>((resolve) => {
			releaseBarrier = resolve;
		});

		// 若本轮被 pi-durable startToolRound 转串行，第 2 个调用在 checkpoint.pending 中不会启动，
		// 第 1 个调用会一直卡到超时而非在屏障处汇合。
		const slowWorkerExt = defineExtension({
			name: "test-slow-worker",
			tools: [
				defineTool({
					name: "slow_worker",
					description: "barrier-synchronized slow tool simulating parallel subagent",
					parameters: Type.Object({ label: Type.String() }),
					async execute(args) {
						inFlight += 1;
						maxConcurrent = Math.max(maxConcurrent, inFlight);
						arrived += 1;
						if (arrived >= 2) releaseBarrier();
						// 给短兜底超时，确保若退化为串行能迅速暴露断言失败而不死挂
						await Promise.race([
							bothArrived,
							new Promise<void>((resolve) => setTimeout(resolve, 1500)),
						]);
						inFlight -= 1;
						return { output: [{ type: "text", text: `done:${args.label}` }] };
					},
				}),
			],
		});

		const models = createModels();
		const faux = fauxProvider();
		models.setProvider(faux.provider);
		faux.setResponses([
			fauxAssistantMessage(
				[
					fauxToolCall("tasklist", { action: "create", subject: "parallel step" }, { id: "tc-task-1" }),
					fauxToolCall("slow_worker", { label: "w1" }, { id: "tc-slow-1" }),
					fauxToolCall("slow_worker", { label: "w2" }, { id: "tc-slow-2" }),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("round complete"),
		]);

		const registry = createRegistry();
		registry.install(h.ext);
		registry.install(slowWorkerExt);

		harness = await Harness.open(new MemoryStorage(), { models, registry }, CTX);
		const conv = (await harness.root(CTX, { agent: { model: { provider: "faux", modelId: "faux-1" } } }))!;

		const sub = await conv.submit({ type: "input", content: "go" }, CTX);
		expect((await sub.wait(CTX)).status).toBe("done");
		await harness.waitForIdle(CTX);

		// 关键证明：两个慢工具真正并发重叠，未因同轮含 tasklist 而退化串行
		expect(maxConcurrent).toBe(2);
		expect(arrived).toBe(2);

		const state = await harness.snapshot(TasklistSessionDoc, conv.id, CTX);
		expect(state?.tasks).toEqual([{ id: 1, subject: "parallel step", status: "pending" }]);
		expect(state?.nextId).toBe(2);
		expect(state?.rev).toBe(1);
	});

	it("同批多 tasklist 并发写：无重复 ID、无丢更新、details.rev 严格唯一递增", async () => {
		const models = createModels();
		const faux = fauxProvider();
		models.setProvider(faux.provider);
		faux.setResponses([
			fauxAssistantMessage(
				[
					fauxToolCall("tasklist", { action: "create", subject: "S1" }, { id: "tc-c1" }),
					fauxToolCall("tasklist", { action: "create", subject: "S2" }, { id: "tc-c2" }),
					fauxToolCall("tasklist", { action: "create", subject: "S3" }, { id: "tc-c3" }),
					fauxToolCall("tasklist", { action: "create", subject: "S4" }, { id: "tc-c4" }),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("created 4 steps"),
		]);

		const registry = createRegistry();
		registry.install(h.ext);

		harness = await Harness.open(new MemoryStorage(), { models, registry }, CTX);
		const conv = (await harness.root(CTX, { agent: { model: { provider: "faux", modelId: "faux-1" } } }))!;

		const sub = await conv.submit({ type: "input", content: "plan" }, CTX);
		expect((await sub.wait(CTX)).status).toBe("done");
		await harness.waitForIdle(CTX);

		const state = await harness.snapshot(TasklistSessionDoc, conv.id, CTX);
		expect(state?.tasks.map((t) => t.id)).toEqual([1, 2, 3, 4]);
		expect(new Set(state?.tasks.map((t) => t.subject))).toEqual(new Set(["S1", "S2", "S3", "S4"]));
		expect(state?.nextId).toBe(5);
		expect(state?.rev).toBe(4);

		const { items } = await conv.entries({}, 100, undefined, CTX);
		const toolResults = items
			.filter((e) => e.kind === "pi.tool-result")
			.map((e) => e.model?.[0] as { toolName?: string; isError?: boolean; details?: { rev?: number } });
		expect(toolResults).toHaveLength(4);
		expect(toolResults.every((r) => r.toolName === "tasklist" && !r.isError)).toBe(true);
		const revs = toolResults.map((r) => r.details?.rev).sort((a, b) => (a ?? 0) - (b ?? 0));
		expect(revs).toEqual([1, 2, 3, 4]);
	});

	it("在线压缩开启 + 同批并发 update #1 completed 与 update #2 in_progress：零重复计数与边界重触发", async () => {
		updateOnlineCompactConfig(h.configApi, { enabled: true });

		const models = createModels();
		const faux = fauxProvider();
		models.setProvider(faux.provider);
		faux.setResponses([
			// Round 1：建两步
			fauxAssistantMessage(
				[
					fauxToolCall("tasklist", { action: "create", subject: "Step 1" }, { id: "tc-r1-1" }),
					fauxToolCall("tasklist", { action: "create", subject: "Step 2" }, { id: "tc-r1-2" }),
				],
				{ stopReason: "toolUse" },
			),
			// Round 2：同批并行完成 #1 并启动 #2（生产最高频组合）
			fauxAssistantMessage(
				[
					fauxToolCall("tasklist", { action: "update", id: 1, status: "completed" }, { id: "tc-r2-1" }),
					fauxToolCall(
						"tasklist",
						{ action: "update", id: 2, status: "in_progress", activeForm: "正在做 Step 2" },
						{ id: "tc-r2-2" },
					),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("step 1 done, step 2 started"),
		]);

		const registry = createRegistry();
		registry.install(h.ext);

		harness = await Harness.open(new MemoryStorage(), { models, registry }, CTX);
		const conv = (await harness.root(CTX, { agent: { model: { provider: "faux", modelId: "faux-1" } } }))!;

		const sub = await conv.submit({ type: "input", content: "execute" }, CTX);
		expect((await sub.wait(CTX)).status).toBe("done");
		await harness.waitForIdle(CTX);
		await new Promise((resolve) => setImmediate(resolve));

		const taskState = await harness.snapshot(TasklistSessionDoc, conv.id, CTX);
		expect(taskState?.tasks.find((t) => t.id === 1)?.status).toBe("completed");
		expect(taskState?.tasks.find((t) => t.id === 2)?.status).toBe("in_progress");
		expect(taskState?.rev).toBe(4);

		expect(processBoundary).toHaveBeenCalledTimes(1);
	});
});
