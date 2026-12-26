/**
 * 压缩模型接管（beforeCompact 自定义摘要）测试（v16 ctx 注入形态）。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HookApi } from "@earendil-works/pi-durable";
import { CompactionTask, createRegistry, defineExtension, Harness, hook, MemoryStorage } from "@earendil-works/pi-durable";
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";

import { createCompactionHook } from "@/extensions/tasklist/compact/summary.js";

function makeCtx(compactModel?: { provider: string; model: string }) {
	let store: Record<string, unknown> = compactModel ? { compactModel } : {};
	const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
	return {
		ctx: {
			config: {
				get: <T>() => store as T,
				update: (updater: (c: Record<string, unknown>) => Record<string, unknown>) => {
					store = updater(store);
				},
			},
			log,
		} as never,
		log,
		setModel: (next?: { provider: string; model: string }) => {
			store = next ? { compactModel: next } : {};
		},
	};
}

function beforeCompactHandler(ctx: Parameters<typeof createCompactionHook>[0]) {
	const registration = createCompactionHook(ctx) as unknown as {
		handlers: { beforeCompact: unknown };
	};
	expect(registration.handlers.beforeCompact).toBeDefined();
	return registration.handlers.beforeCompact as (
		compaction: { messages: readonly unknown[]; instructions?: string },
		api: HookApi,
		context: Context,
	) => Promise<{ kind: "summary"; summary: string } | undefined>;
}

const summaryMessage = {
	role: "assistant",
	stopReason: "stop",
	content: [{ type: "text", text: "## Goal\ntest summary" }],
} as never;

function makeApi(options: {
	conversationId?: number;
	completeSimple?: unknown;
	model?: unknown;
} = {}) {
	return {
		conversationId: options.conversationId ?? 1,
		models: {
			getModel: vi.fn(() => ("model" in options ? options.model : { maxTokens: 8192 })),
			completeSimple: vi.fn(options.completeSimple ?? (async () => summaryMessage)),
		},
		snapshot: vi.fn(async () => undefined),
	} as never as HookApi;
}

const compaction = { messages: [{ role: "user", content: [{ type: "text", text: "hello" }] }] };

describe("beforeCompact 压缩模型接管", () => {
	let testCtx: ReturnType<typeof makeCtx>;

	beforeEach(() => {
		testCtx = makeCtx({ provider: "p", model: "m" });
	});

	it("未配置压缩模型 → 让位原生路径（照常用会话主模型）", async () => {
		testCtx.setModel(undefined);
		const api = makeApi();
		const result = await beforeCompactHandler(testCtx.ctx)(compaction, api, {} as never);
		expect(result).toBeUndefined();
		expect((api.models as { getModel: ReturnType<typeof vi.fn> }).getModel).not.toHaveBeenCalled();
	});

	it("接管成功：返回 {kind: summary, summary} 并向 completeSimple 透传超时/取消信号", async () => {
		const api = makeApi();
		const result = await beforeCompactHandler(testCtx.ctx)(compaction, api, {} as never);
		expect(result).toEqual({ kind: "summary", summary: "## Goal\ntest summary" });
		const completeSimple = (api.models as { completeSimple: ReturnType<typeof vi.fn> }).completeSimple;
		expect(completeSimple).toHaveBeenCalledTimes(1);
		const opts = completeSimple.mock.calls[0]?.[2] as { signal?: AbortSignal; maxTokens?: number } | undefined;
		expect(opts?.signal).toBeInstanceOf(AbortSignal);
		expect(opts?.signal?.aborted).toBe(false);
		// 同步 durable 1.12：不再传旧 0.8*16384 钳制的 maxTokens，由 provider 按模型/上下文定输出预算
		expect(opts).not.toHaveProperty("maxTokens");
	});

	it("上游 context.abortSignal 取消会传导至 completeSimple 信号", async () => {
		const controller = new AbortController();
		let capturedSignal: AbortSignal | undefined;
		const api = makeApi({
			completeSimple: async (_model: unknown, _ctx: unknown, opts: { signal?: AbortSignal }) => {
				capturedSignal = opts?.signal;
				return summaryMessage;
			},
		});
		await beforeCompactHandler(testCtx.ctx)(compaction, api, { abortSignal: controller.signal } as never);
		expect(capturedSignal).toBeInstanceOf(AbortSignal);
		expect(capturedSignal?.aborted).toBe(false);
		controller.abort(new Error("user cancelled"));
		expect(capturedSignal?.aborted).toBe(true);
	});

	it("运行期调用失败 / 超时 → fail-open 回落原生路径并记 warn；用户主动取消静默返回 undefined", async () => {
		const apiErr = makeApi({ completeSimple: async () => { throw new Error("boom"); } });
		expect(await beforeCompactHandler(testCtx.ctx)(compaction, apiErr, {} as never)).toBeUndefined();
		expect(testCtx.log.warn).toHaveBeenCalledTimes(1);

		testCtx.log.warn.mockClear();
		const timeoutErr = Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" });
		const apiTimeout = makeApi({ completeSimple: async () => { throw timeoutErr; } });
		expect(await beforeCompactHandler(testCtx.ctx)(compaction, apiTimeout, {} as never)).toBeUndefined();
		expect(testCtx.log.warn).toHaveBeenCalledTimes(1);

		testCtx.log.warn.mockClear();
		const cancelCtrl = new AbortController();
		const apiCancel = makeApi({
			completeSimple: async () => {
				cancelCtrl.abort(new Error("user cancel"));
				throw Object.assign(new Error("Aborted"), { name: "AbortError" });
			},
		});
		expect(await beforeCompactHandler(testCtx.ctx)(compaction, apiCancel, { abortSignal: cancelCtrl.signal } as never)).toBeUndefined();
		expect(testCtx.log.warn).not.toHaveBeenCalled();

		testCtx.log.warn.mockClear();
		const apiCancelEmpty = makeApi({
			completeSimple: async () => ({ role: "assistant", stopReason: "aborted", content: [] }),
		});
		expect(await beforeCompactHandler(testCtx.ctx)(compaction, apiCancelEmpty, { abortSignal: cancelCtrl.signal } as never)).toBeUndefined();
		expect(testCtx.log.warn).not.toHaveBeenCalled();
	});

	it("非干净 stop（如 length 截断）→ 不认摘要，让位", async () => {
		const api = makeApi({
			completeSimple: async () => ({ role: "assistant", stopReason: "length", content: [{ type: "text", text: "partial" }] }),
		});
		const result = await beforeCompactHandler(testCtx.ctx)(compaction, api, {} as never);
		expect(result).toBeUndefined();
	});

	it("显式配置的专用压缩模型不可解析 → 直接抛出清晰错误", async () => {
		const api = makeApi({ model: undefined });
		await expect(beforeCompactHandler(testCtx.ctx)(compaction, api, {} as never)).rejects.toThrow(
			/配置的专用压缩模型不可解析: p\/m/,
		);
		expect((api.models as { completeSimple: ReturnType<typeof vi.fn> }).completeSimple).not.toHaveBeenCalled();
	});
});

describe("beforeCompact 端到端（真实 Harness 的 compaction 消费 tagged 摘要）", () => {
	const CTX: Context = BACKGROUND_CONTEXT;
	let harness: InstanceType<typeof Harness> | undefined;

	afterEach(async () => {
		await harness?.close(CTX);
		harness = undefined;
	});

	it("处理器产出 { kind: summary } → 原生摘要器零调用，自定义摘要以 pi.compaction 条目落盘", async () => {
		const testCtx = makeCtx({ provider: "p", model: "m" });
		const handler = beforeCompactHandler(testCtx.ctx);
		const models = createModels();
		const faux = fauxProvider();
		models.setProvider(faux.provider);
		faux.setResponses([fauxAssistantMessage("第一轮答复"), fauxAssistantMessage("第二轮答复")]);
		const registry = createRegistry();
		registry.install(defineExtension({
			name: "compact-e2e-bridge",
			hooks: [hook(CompactionTask, {
				beforeCompact: ((compactionArg: unknown, _runtime: unknown, context: unknown) =>
					handler(compactionArg as never, makeApi(), context as never)) as never,
			})],
		}));
		harness = await Harness.open(
			new MemoryStorage(),
			{ models, registry, settings: { compaction: { keepRecentTokens: 1, backgroundTokens: 0 } } },
			CTX,
		);
		const conversation = (await harness.root(CTX, { agent: { model: { provider: "faux", modelId: "faux-1" } } }))!;
		for (const text of ["one", "two"]) {
			const submission = await conversation.submit({ type: "input", content: text }, CTX);
			expect((await submission.wait(CTX)).status).toBe("done");
		}
		await harness.waitForIdle(CTX);

		await conversation.compact(undefined, CTX);
		await harness.waitForIdle(CTX);

		expect(faux.state.callCount).toBe(2);
		const { items } = await conversation.entries({}, 100, undefined, CTX);
		const summary = items.find((entry) => entry.kind === "pi.compaction");
		expect(summary).toBeDefined();
		const text = (summary!.model?.[0] as { content?: Array<{ type: string; text?: string }> })?.content?.[0]?.text ?? "";
		expect(text.startsWith("The conversation history before this point was compacted")).toBe(true);
		expect(text).toContain("## Goal\ntest summary");
	});
});
