/**
 * 日志压缩器（LogCompressor 式启发式）。
 *
 * 铁律：严重级行（FATAL/ERROR/WARN/FAIL/PANIC/assert/exception）绝不丢失——
 * headroom 的核心承诺就是「FATAL 行逐字节存活」，哪怕它在第 10 万行。
 *
 * 策略：
 * 1. 相邻重复行折叠为一行 + ×N 计数（构建日志的刷屏重复）；
 * 2. 连续堆栈帧只留首尾（几十层堆栈对定位帮助有限）；
 * 3. 超长行截断（minified JS / 单行大 JSON 混入日志的场景）；
 * 4. 总量超限时保头部 + 尾部 + 全部严重级行，中段折叠并标记省略行数。
 *
 * 无任何折叠/截断发生（压缩没收益）时返回 undefined。
 */

/** 严重级行匹配（大小写不敏感，词边界）。 */
const SEVERITY_RE = /\b(fatal|panic|error|failed|failure|fail|warn(?:ing)?|assert(?:ion)?|exception)\b/i;
/** 堆栈帧匹配：Node 的 `    at foo (/path:1:2)`、Java 的 `at com.foo.Bar`、Python 的 `File "...", line N`。 */
const STACK_RE = /^\s+(at\s+\S|File\s+"|\.{3}\s+\d+\s+more)/;
/** 单行最大长度。 */
const MAX_LINE = 500;
/** 严重级行的截断上限（保信号优先于保体积）。 */
const SEVERITY_LINE_MAX = 2000;
/** 超过该行数才做头尾折叠。 */
const MAX_LINES = 200;
const HEAD_LINES = 80;
const TAIL_LINES = 60;
/** 相邻完全相同行达到该次数才折叠。 */
const DUP_RUN_MIN = 3;
/** 连续堆栈帧达到该数量才折叠。 */
const STACK_RUN_MIN = 8;
const STACK_KEEP_HEAD = 3;
const STACK_KEEP_TAIL = 3;

function truncateLine(line: string): { line: string; changed: boolean } {
    // 严重级判定先于截断：超长行中位于截断点之后的 FATAL/ERROR 关键字不能因
    // 截断而失去严重级保护——严重级行用更高的上限（2000）而不是 500
    const severity = SEVERITY_RE.test(line);
    const cap = severity ? SEVERITY_LINE_MAX : MAX_LINE;
    if (line.length <= cap) return { line, changed: false };
    return { line: `${line.slice(0, cap)}…[+${line.length - cap} chars]`, changed: true };
}

/** 相邻重复行折叠：run >= DUP_RUN_MIN 时保留一行 + 计数标记（log / search 压缩器共用）。 */
export function collapseDuplicates(lines: readonly string[]): { lines: string[]; changed: boolean } {
    const out: string[] = [];
    let changed = false;
    let index = 0;

    while (index < lines.length) {
        const line = lines[index]!;
        let run = 1;
        while (index + run < lines.length && lines[index + run] === line) run += 1;

        if (run >= DUP_RUN_MIN) {
            out.push(`${line}  ⋯ ×${run}（重复行折叠）`);
            changed = true;
        } else {
            for (let offset = 0; offset < run; offset += 1) out.push(line);
        }
        index += run;
    }

    return { lines: out, changed };
}

/** 连续堆栈帧折叠：run >= STACK_RUN_MIN 时保留首尾帧 + 省略帧数。 */
function collapseStacks(lines: readonly string[]): { lines: string[]; changed: boolean } {
    const out: string[] = [];
    let changed = false;
    let index = 0;

    while (index < lines.length) {
        if (!STACK_RE.test(lines[index]!)) {
            out.push(lines[index]!);
            index += 1;
            continue;
        }

        let run = 0;
        while (index + run < lines.length && STACK_RE.test(lines[index + run]!)) run += 1;

        if (run >= STACK_RUN_MIN) {
            out.push(...lines.slice(index, index + STACK_KEEP_HEAD));
            out.push(`  ⋯ 省略 ${run - STACK_KEEP_HEAD - STACK_KEEP_TAIL} 层堆栈帧`);
            out.push(...lines.slice(index + run - STACK_KEEP_TAIL, index + run));
            changed = true;
        } else {
            out.push(...lines.slice(index, index + run));
        }
        index += run;
    }

    return { lines: out, changed };
}

/**
 * 头尾 + 严重级行保底折叠：保留前 HEAD_LINES、后 TAIL_LINES 以及窗口外全部
 * 严重级行，其余中段折叠为省略标记。
 */
function elideMiddle(lines: readonly string[]): { lines: string[]; changed: boolean } {
    if (lines.length <= MAX_LINES) return { lines: [...lines], changed: false };

    const keep = new Set<number>();
    for (let i = 0; i < HEAD_LINES; i += 1) keep.add(i);
    for (let i = lines.length - TAIL_LINES; i < lines.length; i += 1) keep.add(i);
    for (let i = 0; i < lines.length; i += 1) {
        if (SEVERITY_RE.test(lines[i]!)) keep.add(i);
    }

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
        out.push(`⋯ …（省略 ${run} 行）`);
        gaps += 1;
        index += run;
    }

    return { lines: out, changed: gaps > 0 };
}

/**
 * 压缩日志文本；无折叠/截断发生时返回 undefined。
 */
export function compressLog(text: string): { compressed: string } | undefined {
    let changed = false;

    // 第一步：逐行截断超长行
    let lines = text.split("\n");
    lines = lines.map((line) => {
        const result = truncateLine(line);
        if (result.changed) changed = true;
        return result.line;
    });

    // 第二步：相邻重复行折叠
    const deduped = collapseDuplicates(lines);
    lines = deduped.lines;
    changed ||= deduped.changed;

    // 第三步：堆栈帧折叠
    const stacked = collapseStacks(lines);
    lines = stacked.lines;
    changed ||= stacked.changed;

    // 第四步：头尾 + 严重级行保底
    const elided = elideMiddle(lines);
    lines = elided.lines;
    changed ||= elided.changed;

    if (!changed) return undefined;
    return { compressed: lines.join("\n") };
}
