/**
 * 在线压缩经济学引擎测试（纯函数，覆盖实际可达的回本判据）。
 */
import { describe, expect, it } from "vitest";

import {
	decideCompaction,
	DEFAULT_COMPACTION_ECONOMICS,
	estimateRemainingRequests,
} from "@/extensions/tasklist/compact/economics.js";

const ECONOMICS = DEFAULT_COMPACTION_ECONOMICS;

function decide(overrides: Partial<Parameters<typeof decideCompaction>[0]> = {}) {
	return decideCompaction({
		writeTokens: 100_000,
		archiveTokens: 80_000,
		memoTokens: 1_000,
		contextTokens: 100_000,
		completedBoundaryRequestCounts: [3],
		remainingBoundaries: 10,
		priorCompactionCount: 0,
		cacheWriteReadRatio: 12.5,
		economics: ECONOMICS,
		...overrides,
	});
}

describe("estimateRemainingRequests", () => {
	it("均值外推预期剩余请求数", () => {
		const estimate = estimateRemainingRequests({
			completedBoundaryRequestCounts: [3, 5, 4],
			remainingBoundaries: 2,
			scale: 1,
		});
		expect(estimate.requestsPerBoundaryMean).toBe(4);
		// 1 + floor(4 × 2)
		expect(estimate.expectedRemainingRequests).toBe(9);
	});
});

describe("decideCompaction", () => {
	it("正节省 + 首次压缩放宽（horizon ×2）→ economic 压缩", () => {
		const decision = decide();
		// breakeven = 100_000 × 11.5 / 79_000 ≈ 14.6；首压 horizon = (1+30) × 2 = 62
		expect(decision.breakevenRequests).toBeCloseTo(14.6, 0);
		expect(decision.compact).toBe(true);
		expect(decision.reason).toBe("economic");
	});

	it("无正节省 → 不压缩（non_positive_saving）", () => {
		const decision = decide({ archiveTokens: 1_000, memoTokens: 1_000 });
		expect(decision.compact).toBe(false);
		expect(decision.reason).toBe("non_positive_saving");
	});

	it("无边界样本（null 或空数组）→ horizon 不可用，不压缩", () => {
		const decisionNull = decide({ completedBoundaryRequestCounts: null });
		expect(decisionNull.compact).toBe(false);
		expect(decisionNull.reason).toBe("horizon_unavailable");

		const decisionEmpty = decide({ completedBoundaryRequestCounts: [] });
		expect(decisionEmpty.compact).toBe(false);
		expect(decisionEmpty.reason).toBe("horizon_unavailable");
	});

	it("后续压缩：breakeven 超 horizon → deferred_economic；落在 margin 带内 → deferred_subsequent_margin", () => {
		// horizon = 11，breakeven ≈ 14.6 > 11 → deferred_economic
		const d1 = decide({ priorCompactionCount: 1, completedBoundaryRequestCounts: [10], remainingBoundaries: 1 });
		expect(d1.compact).toBe(false);
		expect(d1.reason).toBe("deferred_economic");

		// horizon = 16，breakeven ≈ 14.6 ≤ 16，但 14.6 × 1.5 = 21.9 > 16 → deferred_subsequent_margin
		const d2 = decide({ priorCompactionCount: 1, completedBoundaryRequestCounts: [15], remainingBoundaries: 1 });
		expect(d2.compact).toBe(false);
		expect(d2.reason).toBe("deferred_subsequent_margin");

		// horizon = 25，14.6 × 1.5 = 21.9 ≤ 25 → economic
		const d3 = decide({ priorCompactionCount: 1, completedBoundaryRequestCounts: [24], remainingBoundaries: 1 });
		expect(d3.compact).toBe(true);
		expect(d3.reason).toBe("economic");
	});

	it("缓存写读比缺失 → 回本不可算，不压缩", () => {
		const decision = decide({ cacheWriteReadRatio: null });
		expect(decision.compact).toBe(false);
		expect(decision.reason).toBe("cache_ratio_unavailable");
	});
});
