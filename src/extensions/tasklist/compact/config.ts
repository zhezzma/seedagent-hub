/**
 * 在线压缩配置（ctx.config 内的 onlineCompact/compactModel
 * 子对象）。全部字段类型不合法时逐项回落默认值（fail-open）；默认关闭（SoL-Pi
 * 同款 opt-in 纪律——本功能改变「何时压上下文」的核心行为）。
 */
import type { ExtensionConfigDomain } from "@seedagent/sdk";

export const TASKLIST_EXTENSION_ID = "tasklist";

export interface OnlineCompactConfig {
	/** 总开关：工作步骤完成边界上的经济性压缩。 */
	enabled: boolean;
	/** 缓存写读价比（write 1.25x / read 0.1x → 12.5），压缩回本计算的核心参数。 */
	cacheWriteReadRatio: number;
}

export interface CompactModelConfig {
	/** 留空 = 跟随会话主模型（原生压缩路径）。 */
	provider: string;
	model: string;
}

const DEFAULT_ONLINE_COMPACT: OnlineCompactConfig = {
	enabled: false,
	cacheWriteReadRatio: 12.5,
};

function coerceNumber(value: unknown, fallback: number, min: number): number {
	if (typeof value !== "number" || !Number.isFinite(value) || value < min) return fallback;
	return value;
}

function coerceString(value: unknown): string {
	return typeof value === "string" ? value.trim() : "";
}

/** 读取在线压缩配置；整体缺失或字段非法时逐项回落默认。 */
export function readOnlineCompactConfig(configApi: Pick<ExtensionConfigDomain, "get">): OnlineCompactConfig {
	const raw = configApi.get<Record<string, unknown>>();
	if (!raw || typeof raw !== "object") return DEFAULT_ONLINE_COMPACT;
	const online = typeof raw.onlineCompact === "object" && raw.onlineCompact !== null
		? (raw.onlineCompact as Record<string, unknown>)
		: {};
	return {
		enabled: online.enabled === true,
		cacheWriteReadRatio: coerceNumber(online.cacheWriteReadRatio, DEFAULT_ONLINE_COMPACT.cacheWriteReadRatio, 1),
	};
}

/** 读取压缩模型配置；未配置（或半配置）返回 undefined = 跟随会话模型。 */
export function readCompactModelConfig(configApi: Pick<ExtensionConfigDomain, "get">): CompactModelConfig | undefined {
	const raw = configApi.get<Record<string, unknown>>();
	if (!raw || typeof raw !== "object") return undefined;
	const model = typeof raw.compactModel === "object" && raw.compactModel !== null
		? (raw.compactModel as Record<string, unknown>)
		: {};
	const provider = coerceString(model.provider);
	const modelId = coerceString(model.model);
	if (!provider || !modelId) return undefined;
	return { provider, model: modelId };
}

/** 增量更新配置（未提供的键保持现值，不动其他扩展条目）。 */
export function updateOnlineCompactConfig(
	configApi: Pick<ExtensionConfigDomain, "update">,
	patch: {
		enabled?: boolean;
		cacheWriteReadRatio?: number;
		compactModel?: CompactModelConfig | null;
	},
): void {
	configApi.update((current) => {
		const currentOnline = typeof current.onlineCompact === "object" && current.onlineCompact !== null
			? (current.onlineCompact as Record<string, unknown>)
			: {};
		const currentModel = typeof current.compactModel === "object" && current.compactModel !== null
			? (current.compactModel as Record<string, unknown>)
			: {};
		const next: Record<string, unknown> = { ...current };

		next.onlineCompact = {
			enabled: patch.enabled ?? currentOnline.enabled === true,
			cacheWriteReadRatio: coerceNumber(
				patch.cacheWriteReadRatio ?? currentOnline.cacheWriteReadRatio,
				DEFAULT_ONLINE_COMPACT.cacheWriteReadRatio,
				1,
			),
		};

		if (patch.compactModel !== undefined) {
			if (patch.compactModel === null) {
				delete next.compactModel;
			} else if (patch.compactModel.provider.trim() && patch.compactModel.model.trim()) {
				next.compactModel = {
					provider: patch.compactModel.provider.trim(),
					model: patch.compactModel.model.trim(),
				};
			} else {
				// 半配置视为清除（跟随会话模型）
				delete next.compactModel;
			}
		} else if (currentModel.provider || currentModel.model) {
			next.compactModel = { ...currentModel };
		}

		return next;
	});
}
