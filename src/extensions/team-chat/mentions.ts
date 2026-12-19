/**
 * @ 提及解析（服务端形态）：
 * - 左边界：仅排除邮箱局部名字符 `[A-Za-z0-9._%+-]`（`foo@bar` 不触发；
 *   中文贴边 `请@开发：`、Markdown 加粗 `**@架构**`、括号 `【@测试】` 均正常触发）；
 * - 右边界：按成员名长度降序最长匹配（支持含空格成员名、大小写不敏感、
 *   补全中英文冒号/引号/斜杠与 Markdown 符号截断；ASCII 名字后紧跟中文如 `@Bob看下` 也可识别）；
 * - 代码过滤：剥离 ``` / ~~~ 围栏代码块与行内代码（保留换行，非空白占位防串扰否定句）；
 * - 否定语境：延续「不用惊动 @X / 无需 @X / 不要 @X / 先别 @X」等否定句不派活规则；
 * - 歧义拒收：同名成员（忽略大小写）一律不猜。
 * 纯函数零 I/O。
 */
import type { GroupMemberDoc } from "./types.js";

export interface MentionParseResult {
    /** 命中的成员 key 列表（按文中出现顺序去重；歧义名不进 picks）。 */
    picks: string[];
    /** 文中出现过 @everyone。 */
    everyone: boolean;
}

/** 邮箱局部名字符：紧贴 `@` 左侧出现时视为邮箱粘连，不作为提及起点。 */
const EMAIL_LOCAL_CHAR_RE = /[A-Za-z0-9._%+-]/;

/** 提及右侧合法终止分隔符（含空白、中西文标点、冒号、中英文引号、斜杠、Markdown 装饰符等）。 */
const RIGHT_DELIMITER_RE = /^[\s，,。.；;！!？?…、"'“”‘’）)\]}【】「」『』《》〈〉：:—/\\*_~`<>|]/;

/** 否定语境前缀（紧邻 `@` 左侧，允许中间夹空白或 Markdown/括号装饰符）。
 *  单字「别」：排除「特别/个别/分别/告别/差别」等常见词尾，同时支持「先别/请别/千万别/可别/你别」。 */
const NEGATION_PREFIX_RE = /(?:(?:(?<![\p{L}\p{N}])|先|请|千万|可|你)别|不用|不必|无需|不需|不要|不需要|暂不|不惊动|不叫|不烦)(?:惊动|麻烦|打扰|叫|喊|通知|找|拉)?[ \t*_~【「（(\[]*$/u;

/** 剥离 Markdown 围栏代码块（``` 或 ~~~）与行内代码：保留换行，非换行字符用 \u0000 占位，
 *  既保持索引对齐又避免把代码块变成空白后将前后词拼接误触否定句。 */
function maskCode(segment: string): string {
    return segment.replace(/[^\n]/g, "\u0000");
}

function stripCodeBlocks(text: string): string {
    return text
        .replace(/(`{3,}|~{3,})[\s\S]*?\1/g, maskCode)
        .replace(/`[^`\n]+`/g, maskCode);
}

interface Candidate {
    lower: string;
    length: number;
    kind: "everyone" | "member" | "ambiguous";
    key?: string;
}

/** 构建按名字长度降序排列的候选表（最长匹配优先，天然支持含空格成员名）。 */
function buildCandidates(members: readonly GroupMemberDoc[]): Candidate[] {
    const byLower = new Map<string, GroupMemberDoc[]>();
    for (const m of members) {
        const trimmed = m.name.trim();
        if (!trimmed) continue;
        const lower = trimmed.toLowerCase();
        const list = byLower.get(lower) ?? [];
        list.push(m);
        byLower.set(lower, list);
    }

    const candidates: Candidate[] = [
        { lower: "everyone", length: "everyone".length, kind: "everyone" },
    ];
    for (const [lower, list] of byLower.entries()) {
        if (lower === "everyone") continue;
        candidates.push(
            list.length > 1
                ? { lower, length: lower.length, kind: "ambiguous" }
                : { lower, length: lower.length, kind: "member", key: list[0]!.key },
        );
    }
    candidates.sort((a, b) => b.length - a.length);
    return candidates;
}

/** 校验匹配到的名字右侧边界是否合法。 */
function hasValidRightBoundary(restAfterName: string, matchedLower: string): boolean {
    if (restAfterName.length === 0) return true;
    const nextChar = restAfterName[0]!;
    if (RIGHT_DELIMITER_RE.test(nextChar)) return true;
    // ASCII 词字符结尾的名字，紧跟非 ASCII 字符（如 `@Bob看下`）视为天然词界；
    // 紧跟 ASCII 字母/数字/下划线/连字符（如 `@Bobby` / `@Bob-2`）则不匹配。
    const lastChar = matchedLower[matchedLower.length - 1] ?? "";
    if (/[a-z0-9_]/i.test(lastChar)) {
        return !/[a-z0-9_-]/i.test(nextChar) && nextChar !== "\u0000";
    }
    return false;
}

/** 全文扫描 @ 提及，返回命中的成员 key（去重保序）及是否包含 @everyone。 */
export function parseMentions(text: string, members: readonly GroupMemberDoc[]): MentionParseResult {
    const cleaned = stripCodeBlocks(text);
    const cleanedLower = cleaned.toLowerCase();
    const candidates = buildCandidates(members);

    const picks: string[] = [];
    let everyone = false;

    for (let i = 0; i < cleaned.length; i += 1) {
        if (cleaned[i] !== "@") continue;

        // 左边界：紧邻邮箱局部名字符视为邮箱（foo@bar），跳过
        if (i > 0 && EMAIL_LOCAL_CHAR_RE.test(cleaned[i - 1]!)) continue;

        // 否定语境：不用惊动 @X / 无需 @X / 先别 @X 等不触发派活
        const before = cleaned.slice(0, i);
        if (NEGATION_PREFIX_RE.test(before)) continue;

        const restLower = cleanedLower.slice(i + 1);
        const restOriginal = cleaned.slice(i + 1);
        for (const cand of candidates) {
            if (!restLower.startsWith(cand.lower)) continue;
            const after = restOriginal.slice(cand.length);
            if (!hasValidRightBoundary(after, cand.lower)) continue;

            if (cand.kind === "everyone") {
                everyone = true;
            } else if (cand.kind === "member" && cand.key && !picks.includes(cand.key)) {
                picks.push(cand.key);
            }
            // ambiguous 命中后也停止继续匹配其短前缀，避免部分误命中
            i += cand.length;
            break;
        }
    }

    return { picks, everyone };
}
