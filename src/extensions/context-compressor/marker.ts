/**
 * 压缩标记 v2：证据链自描述面（谁压的、原文多大、hash 多少、怎么取回）。
 *
 * - v2：`[headroom:v2]` 开头，落盘即压缩态 + 宽限期投影配合使用；
 * - 回执：`[headroom:receipt]` 开头（EPR 产物），解析器显式排除——回执不是
 *   压缩标记，不参与宽限期投影。
 *
 * 标记同时承担防重入职责：router 看到任何 headroom 系前缀直接放行，
 * 防嵌套工具输出被二次压缩。
 */

/** 防重入与解析共用的 headroom 系前缀正则。 */
const HEADROOM_PREFIX_RE = /^\[headroom(?::[a-z0-9]+)?\]/;

/** 宽限期投影关心的标记（仅 v2；回执除外）。 */
const COMPRESSED_MARKER_RE = /^\[headroom:v2\]/;

/** 标记里的 hash（16 位十六进制）。 */
const HASH_RE = /hash=([0-9a-f]{16})/;

export interface MarkerInfo {
    hash: string;
}

/**
 * 从文本中解析压缩标记：找第一条以 headroom 系前缀开头的行（回执行除外），
 * 提取 hash。找不到返回 undefined。
 */
export function parseCompressedMarker(text: string): MarkerInfo | undefined {
    if (!text.includes("[headroom")) return undefined;
    for (const line of text.split("\n")) {
        if (!COMPRESSED_MARKER_RE.test(line)) continue;
        const hash = HASH_RE.exec(line)?.[1];
        if (hash) return { hash };
    }
    return undefined;
}

/** 文本是否含 headroom 系标记（防重入守卫；回执也算——回执不该再被压缩）。 */
export function hasHeadroomMarker(text: string): boolean {
    if (!text.includes("[headroom")) return false;
    return text.split("\n").some((line) => HEADROOM_PREFIX_RE.test(line));
}

export interface BuildMarkerInput {
    kind: string;
    originalChars: number;
    compressedChars: number;
    hash: string;
}

/** 构建 v2 标记行（含分页取回指引）。 */
export function buildMarker(input: BuildMarkerInput): string {
    const saved = Math.max(0, Math.round((1 - input.compressedChars / input.originalChars) * 100));
    return (
        `[headroom:v2] 本输出已压缩（${input.kind}，省约 ${saved}%）：` +
        `${input.originalChars} → ${input.compressedChars} 字符。原文 hash=${input.hash} 已存档；` +
        `需要完整内容时调用 headroom_retrieve 工具（hash 必填，offset 可选分页续读）。`
    );
}
