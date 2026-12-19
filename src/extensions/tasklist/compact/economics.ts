/**
 * 在线压缩经济学引擎（自 vendor/SoL-Pi online-context-compact/economics.ts 精简移植，
 * MIT License, Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES）。
 *
 * 核心命题：压缩不是无条件省钱——压缩会打爆前缀缓存（cache write 比 read 贵
 * cacheWriteReadRatio 倍），一次 compaction 的真实成本是「重写整个前缀」，
 * 收益是「后续每轮少付 archive−memo 差价」。只有当回本请求数 ≤ 预期剩余
 * 请求数（horizon）时才压；窗口安全由 durable 原生 threshold/overflow 压缩兜底。
 */

export type CompactionEconomics = {
	readonly remainingRequestScale: number;
	readonly firstCompactionRequestScale: number;
	readonly subsequentCompactionMargin: number;
};

export const DEFAULT_COMPACTION_ECONOMICS: CompactionEconomics = Object.freeze({
	remainingRequestScale: 1,
	firstCompactionRequestScale: 2,
	subsequentCompactionMargin: 1.5,
});

export type CompactionReason =
	| "economic"
	| "deferred_economic"
	| "deferred_subsequent_margin"
	| "horizon_unavailable"
	| "cache_ratio_unavailable"
	| "non_positive_saving";

export type RequestHorizonEstimate = {
	readonly completedBoundaryRequestCounts: readonly number[];
	readonly requestsPerBoundaryMean: number;
	readonly expectedRemainingRequests: number;
};

export type CompactionDecision = {
	readonly writeTokens: number;
	readonly archiveTokens: number;
	readonly memoTokens: number;
	readonly contextTokens: number;
	readonly completedBoundaryRequestCounts: readonly number[] | null;
	readonly requestsPerBoundaryMean: number | null;
	readonly expectedRemainingRequests: number | null;
	readonly breakevenRequests: number | null;
	readonly effectiveHorizonRequests: number | null;
	readonly cacheWriteReadRatio: number | null;
	readonly incrementalCacheCostRatio: number | null;
	readonly priorCompactionCount: number;
	readonly compact: boolean;
	readonly reason: CompactionReason;
};

export function estimateRemainingRequests(input: {
	readonly completedBoundaryRequestCounts: readonly number[];
	readonly remainingBoundaries: number;
	readonly scale: number;
}): RequestHorizonEstimate {
	const mean =
		input.completedBoundaryRequestCounts.reduce((total, count) => total + count, 0) /
		Math.max(1, input.completedBoundaryRequestCounts.length);
	const expectedRemainingRequests =
		1 + Math.floor(mean * Math.max(0, input.remainingBoundaries) * input.scale);

	return {
		completedBoundaryRequestCounts: [...input.completedBoundaryRequestCounts],
		requestsPerBoundaryMean: mean,
		expectedRemainingRequests,
	};
}

export function decideCompaction(input: {
	readonly writeTokens: number;
	readonly archiveTokens: number;
	readonly memoTokens: number;
	readonly contextTokens: number;
	readonly completedBoundaryRequestCounts: readonly number[] | null;
	readonly remainingBoundaries: number;
	readonly priorCompactionCount: number;
	readonly cacheWriteReadRatio: number | null;
	readonly economics: CompactionEconomics;
}): CompactionDecision {
	const horizon =
		input.completedBoundaryRequestCounts === null || input.completedBoundaryRequestCounts.length === 0
			? null
			: estimateRemainingRequests({
					completedBoundaryRequestCounts: input.completedBoundaryRequestCounts,
					remainingBoundaries: input.remainingBoundaries,
					scale: input.economics.remainingRequestScale,
				});
	const savingTokens = input.archiveTokens - input.memoTokens;
	const incrementalCacheCostRatio =
		input.cacheWriteReadRatio === null ? null : Math.max(0, input.cacheWriteReadRatio - 1);
	const breakevenRequests =
		savingTokens > 0 && incrementalCacheCostRatio !== null
			? (input.writeTokens * incrementalCacheCostRatio) / savingTokens
			: null;
	const firstCompaction = input.priorCompactionCount === 0;
	const effectiveHorizonRequests =
		horizon === null
			? null
			: firstCompaction
				? horizon.expectedRemainingRequests * input.economics.firstCompactionRequestScale
				: horizon.expectedRemainingRequests;
	const baseEconomic =
		horizon !== null &&
		horizon.expectedRemainingRequests > 0 &&
		breakevenRequests !== null &&
		breakevenRequests <= horizon.expectedRemainingRequests;
	const firstEconomic =
		firstCompaction &&
		effectiveHorizonRequests !== null &&
		effectiveHorizonRequests > 0 &&
		breakevenRequests !== null &&
		breakevenRequests <= effectiveHorizonRequests;
	const subsequentMarginOpen =
		!firstCompaction &&
		horizon !== null &&
		breakevenRequests !== null &&
		breakevenRequests * input.economics.subsequentCompactionMargin <= horizon.expectedRemainingRequests;
	const economic = firstCompaction ? firstEconomic : baseEconomic && subsequentMarginOpen;
	const compressible = savingTokens > 0;
	const compact = compressible && economic;

	return {
		writeTokens: input.writeTokens,
		archiveTokens: input.archiveTokens,
		memoTokens: input.memoTokens,
		contextTokens: input.contextTokens,
		...(horizon ?? {
			completedBoundaryRequestCounts: null,
			requestsPerBoundaryMean: null,
			expectedRemainingRequests: null,
		}),
		breakevenRequests,
		effectiveHorizonRequests,
		cacheWriteReadRatio: input.cacheWriteReadRatio,
		incrementalCacheCostRatio,
		priorCompactionCount: input.priorCompactionCount,
		compact,
		reason: !compressible
			? "non_positive_saving"
			: economic
				? "economic"
				: horizon === null
					? "horizon_unavailable"
					: breakevenRequests === null
						? "cache_ratio_unavailable"
						: !firstCompaction && baseEconomic && !subsequentMarginOpen
							? "deferred_subsequent_margin"
							: "deferred_economic",
	};
}
