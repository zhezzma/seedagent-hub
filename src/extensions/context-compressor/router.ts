/**
 * ContentRouter：内容类型检测 + 压缩器分发（对应 headroom 的 ContentRouter）。
 *
 * 路由顺序（确定性，不做内容嗅探猜测）：
 * 1. 先试 JSON——解析成功且确有可折叠结构才走（grep --json、MCP 工具、API 返回）；
 * 2. 否则按工具类型兜底：grep/search 系走搜索压缩器，其余（bash/mcp__ 等）
 *    走日志压缩器（其对任意文本有头尾折叠兜底能力）。
 *
 * 压缩比红线：压缩后 < 原文/MIN_RATIO 视为不值得（省得少、信息风险与
 * retrieve 往返不划算），返回 undefined 由上游 fail-open 放行原文。
 */
import { compressJson } from "./compressors/json.js";
import { compressLog } from "./compressors/log.js";
import { compressSearch } from "./compressors/search.js";
import { toolGroupOf } from "./config.js";
import { hasHeadroomMarker } from "./marker.js";

export type CompressionKind = "json" | "log" | "search";

export interface CompressionOutcome {
    kind: CompressionKind;
    compressed: string;
}

/** 压缩比红线：压缩后必须至少缩小到 1/MIN_RATIO。 */
export const MIN_RATIO = 2;

function isGrepLike(toolName: string): boolean {
    return toolGroupOf(toolName).group === "grep";
}

function ratioCheck(original: string, outcome: CompressionOutcome): CompressionOutcome | undefined {
    if (outcome.compressed.length >= Math.floor(original.length / MIN_RATIO)) return undefined;
    return outcome;
}

/**
 * 压缩入口。返回 undefined 表示「不值得压 / 压不了」，调用方原样放行。
 * 防重入守卫：已含 headroom 系标记（本扩展 v1/v2 标记、EPR 回执、未来其他
 * 机制产物）的文本直接放行——防嵌套工具输出被二次压缩出「压缩的证据的压缩」。
 */
export function compressViaRouter(toolName: string, text: string): CompressionOutcome | undefined {
    if (hasHeadroomMarker(text)) return undefined;

    // JSON 优先：解析失败静默回落，不产生开销惩罚以外的副作用
    const json = compressJson(text);
    if (json) return ratioCheck(text, { kind: "json", compressed: json.compressed });

    const grepLike = isGrepLike(toolName);
    const outcome = grepLike ? compressSearch(text) : compressLog(text);
    if (!outcome) return undefined;
    return ratioCheck(text, { kind: grepLike ? "search" : "log", compressed: outcome.compressed });
}
