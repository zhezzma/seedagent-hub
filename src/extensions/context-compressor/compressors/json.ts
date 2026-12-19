/**
 * JSON 压缩器（SmartCrusher 式启发式，纯 TS 零依赖）。
 *
 * 目标场景：MCP 工具 / API 返回的大 JSON（数组几十上百条、字段高度冗余）。
 * 策略（保持输出仍是合法 JSON，模型可继续按结构消费）：
 * 1. 大数组（根数组或顶层字段数组）只留首尾，中段折叠为摘要；
 * 2. 超长字符串值递归截断（保留前缀 + 省略长度标记）；
 * 3. 对象数组附字段直方图（字段名 → 类型×出现次数），模型不读全量也知道形状。
 *
 * 无可折叠结构（无大数组、无超长字符串）时返回 undefined，由 router 的
 * 压缩比红线兜底裁决。
 */

/** 数组超过该长度才做首尾折叠（小数组全量保留，避免噪音）。 */
const LARGE_ARRAY_MIN = 24;
/** 折叠时保留的头部/尾部条目数。 */
const KEEP_HEAD = 10;
const KEEP_TAIL = 5;
/** 单个字符串值的最大长度，超出截断。 */
const MAX_STRING = 300;
/** 递归截断的最大深度（防病态深层嵌套放大开销）。 */
const MAX_DEPTH = 8;

export interface JsonCompressionResult {
    compressed: string;
}

function typeName(value: unknown): string {
    if (value === null) return "null";
    if (Array.isArray(value)) return "array";
    return typeof value;
}

/** 对象数组的字段直方图：字段名 → `类型×出现次数`，按出现次数降序。 */
function fieldHistogram(items: readonly unknown[]): Record<string, string> | undefined {
    const counts = new Map<string, number>();
    const types = new Map<string, string>();
    let objectItems = 0;

    for (const item of items) {
        if (typeof item !== "object" || item === null || Array.isArray(item)) continue;
        objectItems += 1;
        for (const [key, value] of Object.entries(item)) {
            counts.set(key, (counts.get(key) ?? 0) + 1);
            if (!types.has(key)) types.set(key, typeName(value));
        }
    }

    // 对象条目占比不过半时不做直方图（值数组/混合数组没有字段可聚合）
    if (objectItems < items.length * 0.5) return undefined;

    const out: Record<string, string> = {};
    for (const [key, count] of [...counts.entries()].sort((a, b) => b[1] - a[1])) {
        out[key] = `${types.get(key) ?? "unknown"}×${count}`;
    }
    return out;
}

/** 递归截断超长字符串；返回是否发生过改动。 */
function truncateDeep(value: unknown, depth: number): { value: unknown; changed: boolean } {
    if (depth > MAX_DEPTH) return { value, changed: false };

    if (typeof value === "string") {
        if (value.length <= MAX_STRING) return { value, changed: false };
        return {
            value: `${value.slice(0, MAX_STRING)}…[+${value.length - MAX_STRING} chars]`,
            changed: true,
        };
    }

    if (Array.isArray(value)) {
        let changed = false;
        const next = value.map((item) => {
            const result = truncateDeep(item, depth + 1);
            if (result.changed) changed = true;
            return result.value;
        });
        return changed ? { value: next, changed } : { value, changed: false };
    }

    if (typeof value === "object" && value !== null) {
        let changed = false;
        const next: Record<string, unknown> = {};
        for (const [key, item] of Object.entries(value)) {
            const result = truncateDeep(item, depth + 1);
            if (result.changed) changed = true;
            next[key] = result.value;
        }
        return changed ? { value: next, changed } : { value, changed: false };
    }

    return { value, changed: false };
}

/**
 * 折叠一个长数组：保留首尾条目，中段以 `_headroom` 摘要占位。
 * 条目本身仍走递归字符串截断（避免首尾条目里藏着万字长文）。
 */
function foldArray(items: readonly unknown[]): { value: unknown; changed: boolean } {
    const head = items.slice(0, KEEP_HEAD);
    const tail = items.slice(-KEEP_TAIL);
    const summary: Record<string, unknown> = {
        total: items.length,
        elided: items.length - head.length - tail.length,
        shown: `0-${KEEP_HEAD - 1},${items.length - KEEP_TAIL}-${items.length - 1}`,
    };
    const histogram = fieldHistogram(items);
    if (histogram) summary.fields = histogram;

    const headResult = truncateDeep(head, 0);
    const tailResult = truncateDeep(tail, 0);
    return {
        value: {
            _headroom: summary,
            head: headResult.value,
            tail: tailResult.value,
        },
        changed: true,
    };
}

/**
 * 压缩 JSON 文本。解析失败或没有可折叠结构时返回 undefined。
 */
export function compressJson(text: string): JsonCompressionResult | undefined {
    let parsed: unknown;
    try {
        parsed = JSON.parse(text);
    } catch {
        return undefined;
    }

    let changed = false;

    if (Array.isArray(parsed)) {
        if (parsed.length <= LARGE_ARRAY_MIN) {
            // 小根数组：只有超长字符串可压
            const result = truncateDeep(parsed, 0);
            if (!result.changed) return undefined;
            return { compressed: JSON.stringify(result.value) };
        }
        const result = foldArray(parsed);
        return { compressed: JSON.stringify(result.value) };
    }

    if (typeof parsed !== "object" || parsed === null) return undefined;

    const next: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
        if (Array.isArray(value) && value.length > LARGE_ARRAY_MIN) {
            const folded = foldArray(value);
            next[key] = folded.value;
            changed = true;
            continue;
        }
        const truncated = truncateDeep(value, 0);
        if (truncated.changed) changed = true;
        next[key] = truncated.value;
    }

    if (!changed) return undefined;
    return { compressed: JSON.stringify(next) };
}
