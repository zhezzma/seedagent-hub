/**
 * 在线压缩的会话级伴随状态文档（tasklist.compact.session）。
 *
 * 与 TasklistSessionDoc 同锚定语义（latest + fork:"initial"，锚定源会话——
 * 切分支/重试不漂移，重启经 storage 恢复）。只存「边界间统计的锚点」，
 * 全量统计（条目计数/usage 采样）在边界时刻从分支条目现算，不养每请求状态。
 */
import { defineDoc } from "@earendil-works/pi-durable";

export type CompactState = {
	/** 上边界时的分支 assistant 条目数（-1 = 尚无已结算边界）。 */
	lastBoundaryAssistantCount: number;
	/** 已结算的边界间距样本（每边界一次，cap 32——horizon 外推输入）。 */
	boundaryIntervals: number[];
	/** 上边界采样的上下文规模（最近 assistant 的 usage 之和：input+cacheRead+cacheWrite；0 = 未知）。 */
	lastContextTokens: number;
};

export const EMPTY_COMPACT_STATE: CompactState = {
	lastBoundaryAssistantCount: -1,
	boundaryIntervals: [],
	lastContextTokens: 0,
};

/** 边界间距样本上限：horizon 外推只需要近期节奏，防失控增长。 */
export const MAX_BOUNDARY_INTERVALS = 32;

export function freshCompactState(): CompactState {
	return { ...EMPTY_COMPACT_STATE, boundaryIntervals: [] };
}

/** 分支重放形状守卫（与 TasklistSessionDoc 同款纪律：畸形数据静默回落空态）。 */
export function isCompactState(value: unknown): value is CompactState {
	if (!value || typeof value !== "object") return false;
	const v = value as Record<string, unknown>;
	return (
		typeof v.lastBoundaryAssistantCount === "number" && Number.isSafeInteger(v.lastBoundaryAssistantCount) &&
		(Array.isArray(v.boundaryIntervals) && v.boundaryIntervals.every((n) => typeof n === "number" && Number.isSafeInteger(n))) &&
		typeof v.lastContextTokens === "number" && Number.isSafeInteger(v.lastContextTokens)
	);
}

export const CompactStateDoc = defineDoc<CompactState>({
	kind: "tasklist.compact.session",
	version: 1,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	initial: freshCompactState,
	// 上游 1.4.0 起 checkpointWhen 必填：每请求更新计数的统计文档，每 64 个 delta 写一次
	// 完整基线，delta 链长有界（上游 codemode store 同款策略）。
	checkpointWhen: (_value, _ops, { deltasSinceBase }) => deltasSinceBase >= 64,
});
