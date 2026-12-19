/**
 * 在线压缩的 tool wrap（官方 wrapTool 机制）：包裹 tasklist 工具，从外部观察
 * 「步骤完成」边界并触发经济性压缩——tasklist.ts 保持纯进度追踪，压缩关注点
 * 全部收在本目录（trigger/summary/config/economics/state）。
 *
 * 包裹层职责（原 execute 内联逻辑的解耦版）：
 * 1. 改前快照 TasklistSessionDoc → 调原 execute → 用 result.details.tasks（改后态）
 *    diff 出「新完成步骤」（错误结果 details 无 tasks，天然跳过）；
 * 2. detached 触发 processBoundary（sessionOps 独立于工具任务 runtime，notify
 *    观察者同款；失败只记日志，绝不影响 tasklist 主功能）。
 */
import type { ToolRegistration } from "@earendil-works/pi-durable";
import { wrapTool } from "@earendil-works/pi-durable";
import { encodeSessionId, type ExtensionContext } from "@seedagent/sdk";
import { buildTasklistToolRegistration, TasklistSessionDoc } from "../tasklist.js";
import { readOnlineCompactConfig } from "./config.js";
import { processBoundary } from "./trigger.js";
import type { Task } from "../state.js";

/** 产出待完成步骤数（未完成且未删除）。 */
function remainingBoundariesOf(tasks: readonly Task[]): number {
	return tasks.filter((t) => t.status !== "completed" && t.status !== "deleted").length;
}

const scopeLocks = new Map<string, Promise<void>>();

async function acquireScopeLock(scopeId: unknown): Promise<() => void> {
	const key = String(scopeId);
	const previous = scopeLocks.get(key) ?? Promise.resolve();
	let release!: () => void;
	const done = new Promise<void>((resolve) => {
		release = resolve;
	});
	const tail = previous.then(() => done);
	scopeLocks.set(key, tail);
	await previous;
	return () => {
		release();
		if (scopeLocks.get(key) === tail) scopeLocks.delete(key);
	};
}

/** 包裹 tasklist 工具：原 execute 前后夹观察层，压缩关闭时零开销直通。 */
function wrapWithCompactObserver(ctx: ExtensionContext, tool: ToolRegistration): ToolRegistration {
	return {
		...tool,
		async execute(args, api, context) {
			const compact = readOnlineCompactConfig(ctx.config);
			if (!compact.enabled) return tool.execute(args, api, context);

			let scopeId: Awaited<ReturnType<typeof ctx.sessions.resolveSessionScopeId>>;
			try {
				scopeId = await ctx.sessions.resolveSessionScopeId(api, api.conversationId, context);
			} catch (error) {
				ctx.log.warn(`[tasklist-compact] 前置快照失败，本边界跳过观察（fail-open）: ${error}`);
				return tool.execute(args, api, context);
			}

			const release = await acquireScopeLock(scopeId);
			try {
				let before: { tasks?: readonly Task[] } | undefined;
				try {
					before = await api.snapshot(TasklistSessionDoc, scopeId, context);
				} catch (error) {
					ctx.log.warn(`[tasklist-compact] 前置快照失败，本边界跳过观察（fail-open）: ${error}`);
					return await tool.execute(args, api, context);
				}
				const outcome = await tool.execute(args, api, context);

				try {
					const details = outcome.details as { tasks?: Task[] } | undefined;
					if (!Array.isArray(details?.tasks)) return outcome;

					const beforeCompleted = new Set(
						(before?.tasks ?? []).filter((t) => t.status === "completed").map((t) => t.id),
					);
					const newlyCompleted = details.tasks.filter(
						(t) => t.status === "completed" && !beforeCompleted.has(t.id),
					).length;
					if (newlyCompleted === 0) return outcome;

					void (async () => {
						const agentId = await ctx.sessions.readAgentId(api, context);
						if (!agentId) return;
						const sidScope = await ctx.sessions.resolveSessionScopeId(api, api.conversationId, context);
						const sessionId = encodeSessionId(agentId, sidScope);
						await processBoundary(ctx, scopeId, sessionId, remainingBoundariesOf(details.tasks!));
					})().catch((error) => ctx.log.warn(`[tasklist-compact] 边界触发失败（fail-open）: ${error}`));
				} catch (error) {
					ctx.log.warn(`[tasklist-compact] 边界观察失败（fail-open）: ${error}`);
				}

				return outcome;
			} finally {
				release();
			}
		},
	};
}

/**
 * wrap 工厂（activate(ctx) 挂载进 wraps 数组）。
 */
export function createCompactToolWrap(ctx: ExtensionContext) {
	return wrapTool(buildTasklistToolRegistration(ctx), (tool) => wrapWithCompactObserver(ctx, tool));
}
