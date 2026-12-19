/**
 * 在线压缩触发器：消费 tasklist execute 盖章的「待处理边界」，从分支条目现算
 * 统计样本，经经济学引擎裁决后触发 durable 后台压缩。
 *
 * 设计要点：
 * - 零每请求状态：边界间距 = 两次边界间的 assistant 条目数差；上下文规模采样 =
 *   最近 assistant 条目的 usage（input + cacheRead + cacheWrite）；压缩次数 =
 *   pi.compaction 条目计数。全部在边界时刻现算，重启/恢复天然正确。
 * - detached 执行：processBoundary 由 tasklist execute 在 commit 提交后 fire-and-forget，
 *   全程不阻塞工具返回；compact() 本身是 durable 后台任务（摘要自动落下一边界）。
 * - fail-open：任何异常只记日志，绝不影响会话与 tasklist 主功能。
 */
import { CompactionEntry, type ConversationId, type EntryRecord, type Tx } from "@earendil-works/pi-durable";
import type { ExtensionContext } from "@seedagent/sdk";
import {
	CompactStateDoc,
	freshCompactState,
	isCompactState,
	MAX_BOUNDARY_INTERVALS,
	type CompactState,
} from "./state.js";
import { readOnlineCompactConfig } from "./config.js";
import { decideCompaction, DEFAULT_COMPACTION_ECONOMICS } from "./economics.js";

/** 压缩摘要的保守 token 估计（原生摘要输出规模量级，回本计算用）。 */
const NATIVE_SUMMARY_TOKEN_ESTIMATE = 1024;
/** durable 默认 keepRecentTokens（compaction 选择保留段用，agent.js 默认值）。锚定默认：
 * 宿主改 settings.compaction.keepRecentTokens 后 archive 估算静默偏离（保守方向），
 * 接宿主设置属后续优化（审核 Minor#2）。 */
const KEEP_RECENT_TOKENS = 20_000;

interface EntryLike {
	kind?: string;
	model?: Array<{ role?: string; usage?: { input?: number; cacheRead?: number; cacheWrite?: number } } | undefined>;
}

/** 分支条目统计：assistant 条目数 / 压缩条目数 / 最近 assistant 的上下文规模采样。 */
function deriveEntryStats(entries: readonly EntryLike[]): {
	assistantCount: number;
	compactionCount: number;
	contextTokens: number;
} {
	let assistantCount = 0;
	let compactionCount = 0;
	let contextTokens = 0;

	for (const entry of entries) {
		const message = entry.model?.[0];
		if (message?.role === "assistant") {
			assistantCount += 1;
			// usage.input = 未缓存输入；cacheRead/cacheWrite = 前缀缓存读写——三者之和
			// ≈ 该请求的完整 prompt 规模（output 不属于上下文）
			const usage = message.usage;
			if (usage) {
				contextTokens = (usage.input ?? 0) + (usage.cacheRead ?? 0) + (usage.cacheWrite ?? 0);
			}
		}
		if (CompactionEntry.is(entry as unknown as EntryRecord)) compactionCount += 1;
	}

	return { assistantCount, compactionCount, contextTokens };
}

/** 同一会话的去重护栏：上一个边界还在处理（含等压缩终态）时跳过本次。 */
const inFlight = new Set<string>();

/**
 * 边界结算入口。
 *
 * @param scopeId 文档 scope（resolveSessionScopeId 产物，ConversationId）——与
 *                tasklist execute 盖章时的 TasklistSessionDoc/CompactStateDoc scope 一致
 * @param sessionId 对外会话 id（sessionOps.ensure 用，与 scopeId 不同命名空间）
 * @param remainingBoundaries 本次变更后未完成（且未删除）的步骤数
 */
export async function processBoundary(
	ctx: Pick<ExtensionContext, "config" | "log" | "sessions">,
	scopeId: ConversationId,
	sessionId: string,
	remainingBoundaries: number,
): Promise<void> {
	if (inFlight.has(sessionId)) return;
	inFlight.add(sessionId);
	try {
		const config = readOnlineCompactConfig(ctx.config);
		if (!config.enabled) return;

		const session = (await ctx.sessions.ensure(sessionId)) as {
			snapshot(): { compacting?: boolean };
			getBranchEntries(): Promise<EntryRecord[]>;
			commit(fn: (tx: Tx) => Promise<void> | void): Promise<void>;
			compact(): Promise<unknown>;
		};
		if (session.snapshot().compacting) {
			ctx.log.info("[tasklist-compact] 压缩进行中，本边界不重复触发");
			return;
		}

		const entries = (await session.getBranchEntries()) as unknown as EntryLike[];
		const stats = deriveEntryStats(entries);

		let decision: ReturnType<typeof decideCompaction> | undefined;
		await session.commit(async (tx) => {
			const doc = await tx.doc(CompactStateDoc, scopeId);
			const state: CompactState = isCompactState(doc) ? doc : freshCompactState();

			// 结算本边界：间距样本 + 锚点推进
			const next: CompactState = { ...state, boundaryIntervals: [...state.boundaryIntervals] };

			// 视图重置检测（审核 Important#3）：assistant 计数回落只可能来自压缩视图截断
			//（getBranchEntries 自 CompactionEntry head 起，见 conversation.context() 语义）
			// 或分支重置——旧间距样本与新视图不同基，对齐 SoL-Pi recordCompaction 语义：
			// 清空样本、跳过本边界间距
			const viewReset =
				state.lastBoundaryAssistantCount >= 0 &&
				stats.assistantCount < state.lastBoundaryAssistantCount;
			if (viewReset) {
				next.boundaryIntervals = [];
				next.lastBoundaryAssistantCount = -1;
				ctx.log.info("[tasklist-compact] 检测到压缩/视图重置，间距样本已清空重建");
			}

			if (!viewReset && state.lastBoundaryAssistantCount >= 0) {
				const interval = Math.max(0, stats.assistantCount - state.lastBoundaryAssistantCount);
				next.boundaryIntervals.push(interval);
				if (next.boundaryIntervals.length > MAX_BOUNDARY_INTERVALS) {
					next.boundaryIntervals = next.boundaryIntervals.slice(-MAX_BOUNDARY_INTERVALS);
				}
			}
			if (!viewReset) {
				next.lastBoundaryAssistantCount = stats.assistantCount;
			}
			next.lastContextTokens = stats.contextTokens;

			decision = decideCompaction({
				writeTokens: stats.contextTokens,
				archiveTokens: Math.max(0, stats.contextTokens - KEEP_RECENT_TOKENS),
				memoTokens: NATIVE_SUMMARY_TOKEN_ESTIMATE,
				contextTokens: stats.contextTokens,
				completedBoundaryRequestCounts: next.boundaryIntervals,
				remainingBoundaries,
				priorCompactionCount: stats.compactionCount, // 视图截断后恒 ≤1（只数得到 head），凑巧使后续 margin 门在首次压缩后即生效
				cacheWriteReadRatio: config.cacheWriteReadRatio,
				economics: DEFAULT_COMPACTION_ECONOMICS,
			});

			doc.lastBoundaryAssistantCount = next.lastBoundaryAssistantCount;
			doc.boundaryIntervals = next.boundaryIntervals;
			doc.lastContextTokens = next.lastContextTokens;
		});

		if (!decision) return;

		if (decision.compact) {
			ctx.log.info(
				`[tasklist-compact] 步骤完成边界触发压缩（${decision.reason}）: context≈${decision.contextTokens} tokens, breakeven≈${decision.breakevenRequests?.toFixed(1)}, horizon≈${decision.expectedRemainingRequests ?? "n/a"}`,
			);
			try {
				await session.compact();
			} catch (error) {
				ctx.log.warn(`[tasklist-compact] 压缩失败（不影响会话）: ${error}`);
			}
		} else {
			ctx.log.info(`[tasklist-compact] 边界不压缩（${decision.reason}）`);
		}
	} catch (error) {
		ctx.log.warn(`[tasklist-compact] 边界处理失败（fail-open）: ${error}`);
	} finally {
		inFlight.delete(sessionId);
	}
}
