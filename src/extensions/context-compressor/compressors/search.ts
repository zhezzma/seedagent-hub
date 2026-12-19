/**
 * 搜索结果压缩器（grep / ripgrep 输出）。
 *
 * grep 的 `file:line:` 前缀保持原样——模型定位代码全靠它，动不得。
 * 最大收益来源：单行超长匹配（minified 文件、单行大 JSON 里的命中）。
 * 策略：
 * 1. 超长匹配行截断（保留前缀语义下从前缀后截？简单起见整行前缀截断——
 *    前缀通常在行首，300 字符足够保住 file:line + 命中上下文）；
 * 2. 相邻重复行折叠；
 * 3. 总量超限保头尾，中段折叠并标记省略行数。
 */

import { collapseDuplicates } from "./log.js";

/** 单行最大长度（file:line 前缀 + 命中上下文，300 字符足够）。 */
const MAX_LINE = 300;
/** 超过该行数才做头尾折叠。 */
const MAX_LINES = 150;
const HEAD_LINES = 100;
const TAIL_LINES = 50;

function truncateLine(line: string): { line: string; changed: boolean } {
    if (line.length <= MAX_LINE) return { line, changed: false };
    return { line: `${line.slice(0, MAX_LINE)}…[+${line.length - MAX_LINE} chars]`, changed: true };
}

function elideMiddle(lines: readonly string[]): { lines: string[]; changed: boolean } {
    if (lines.length <= MAX_LINES) return { lines: [...lines], changed: false };

    const keep = new Set<number>();
    for (let i = 0; i < HEAD_LINES; i += 1) keep.add(i);
    for (let i = lines.length - TAIL_LINES; i < lines.length; i += 1) keep.add(i);

    const out: string[] = [];
    let index = 0;
    let gaps = 0;
    while (index < lines.length) {
        if (keep.has(index)) {
            out.push(lines[index]!);
            index += 1;
            continue;
        }
        let run = 0;
        while (index + run < lines.length && !keep.has(index + run)) run += 1;
        out.push(`⋯ …（省略 ${run} 行匹配）`);
        gaps += 1;
        index += run;
    }

    return { lines: out, changed: gaps > 0 };
}

/**
 * 压缩搜索结果文本；无折叠/截断发生时返回 undefined。
 */
export function compressSearch(text: string): { compressed: string } | undefined {
    let changed = false;

    let lines = text.split("\n");
    lines = lines.map((line) => {
        const result = truncateLine(line);
        if (result.changed) changed = true;
        return result.line;
    });

    const deduped = collapseDuplicates(lines);
    lines = deduped.lines;
    changed ||= deduped.changed;

    const elided = elideMiddle(lines);
    lines = elided.lines;
    changed ||= elided.changed;

    if (!changed) return undefined;
    return { compressed: lines.join("\n") };
}
