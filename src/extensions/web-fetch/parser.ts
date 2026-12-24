const NAMED_ENTITIES: Record<string, string> = {
    amp: "&",
    lt: "<",
    gt: ">",
    quot: '"',
    apos: "'",
    nbsp: " ",
    mdash: "—",
    ndash: "–",
    hellip: "…",
};

function decodeCodePoint(codePoint: number, raw: string): string {
    // Unicode 合法码点守卫：排除 0、超过 0x10FFFF 及 UTF-16 代理项，防止 String.fromCodePoint 越界抛错
    if (
        !Number.isInteger(codePoint) ||
        codePoint <= 0 ||
        codePoint > 0x10ffff ||
        (codePoint >= 0xd800 && codePoint <= 0xdfff)
    ) {
        return raw;
    }
    return String.fromCodePoint(codePoint);
}

/** 单趟线性 HTML 实体解码（支持 > 0xFFFF 的 emoji 码点，且避免 &amp;lt; 二次解码） */
function decodeHtmlEntities(input: string): string {
    if (!input.includes("&")) return input;
    return input.replace(
        /&(?:#x([0-9a-fA-F]{1,8})|#(\d{1,8})|([a-zA-Z]{2,10}));/g,
        (raw, hex?: string, dec?: string, named?: string) => {
            if (hex !== undefined) {
                return decodeCodePoint(Number.parseInt(hex, 16), raw);
            }
            if (dec !== undefined) {
                return decodeCodePoint(Number.parseInt(dec, 10), raw);
            }
            if (named !== undefined) {
                return NAMED_ENTITIES[named.toLowerCase()] ?? raw;
            }
            return raw;
        },
    );
}

function isAsciiLetter(code: number): boolean {
    return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

function isTagNameChar(code: number): boolean {
    return isAsciiLetter(code) || (code >= 48 && code <= 57) || code === 45 || code === 58;
}

function isWhitespace(code: number): boolean {
    return code === 32 || code === 9 || code === 10 || code === 13 || code === 12;
}

/** 单个 HTML 标签最大扫描长度（16KB），超限时按普通文本回退防畸形长标签吞页或退化扫描 */
const MAX_TAG_LENGTH = 16 * 1024;

/**
 * 等长 ASCII 大小写不敏感子串查找：
 * 避免对整篇 HTML 调用 `toLowerCase()`（如土耳其语 `İ` 转小写后 UTF-16 长度由 1 变为 2，导致下标整体漂移）。
 */
function indexOfAsciiIgnoreCase(haystack: string, needle: string, fromIndex = 0): number {
    const nLen = needle.length;
    if (nLen === 0) return Math.max(0, Math.min(fromIndex, haystack.length));
    const lowerNeedle = needle.toLowerCase();
    const hLen = haystack.length;
    const limit = hLen - nLen;
    const firstCode = lowerNeedle.charCodeAt(0);
    const firstIsLowerAscii = firstCode >= 97 && firstCode <= 122;
    let i = Math.max(0, fromIndex);

    while (i <= limit) {
        if (!firstIsLowerAscii) {
            // 首字符为非 ASCII 字母（如 `<`）时大小写恒等，利用原生 indexOf 快速跳转
            i = haystack.indexOf(lowerNeedle[0], i);
            if (i === -1 || i > limit) return -1;
        } else {
            const c0 = haystack.charCodeAt(i);
            const lc0 = c0 >= 65 && c0 <= 90 ? c0 + 32 : c0;
            if (lc0 !== firstCode) {
                i++;
                continue;
            }
        }
        let matched = true;
        for (let j = 1; j < nLen; j++) {
            const hc = haystack.charCodeAt(i + j);
            const lhc = hc >= 65 && hc <= 90 ? hc + 32 : hc;
            if (lhc !== lowerNeedle.charCodeAt(j)) {
                matched = false;
                break;
            }
        }
        if (matched) return i;
        i++;
    }
    return -1;
}

/**
 * 查找闭合标签 `</tagName` 的起始下标，并校验后继字符必须为 `>` / `/` / 空白，
 * 防止 `</scriptfoo>` / `</titlebar>` 等误匹配导致提前截断。
 */
function findClosingTagStart(html: string, tagName: string, fromIndex: number): number {
    const closeMarker = `</${tagName}`;
    let pos = fromIndex;
    while (pos < html.length) {
        const idx = indexOfAsciiIgnoreCase(html, closeMarker, pos);
        if (idx === -1) return -1;
        const after = idx + closeMarker.length;
        if (after >= html.length) return -1;
        const nextCh = html.charCodeAt(after);
        if (nextCh === 62 || nextCh === 47 || isWhitespace(nextCh)) {
            return idx;
        }
        pos = after;
    }
    return -1;
}

/**
 * 单趟有限状态寻找标签闭合符 `>`（线性 O(min(n, MAX_TAG_LENGTH))，绝不回溯）：
 * - 仅在属性值起始位置（紧跟 `=` 后可选空白处）遇到 `"` 或 `'` 才开启引号扫描；
 * - 遇非属性位置的撇号/引号（如 `a<b, it's true`）、非引号内未闭合 `<` 或超出 16KB 单标签上限时
 *   立即返回 -1，由调用方按普通文本回退，避免误吞整页内容。
 */
function findTagClose(html: string, start: number): number {
    const limit = Math.min(html.length, start + MAX_TAG_LENGTH);
    let quote = 0;
    // 0=等待属性名/空白, 1=属性名中, 2=刚过 `=` 等属性值, 3=无引号属性值中, 4=属性名后空白
    let state = 0;

    for (let i = start; i < limit; i++) {
        const ch = html.charCodeAt(i);
        if (quote !== 0) {
            if (ch === quote) {
                quote = 0;
                state = 0;
            }
            continue;
        }

        if (ch === 62) {
            return i;
        }
        // 非引号区域出现 `<` 说明前一个 `<tag` 未闭合（如正文 `a<b</p>` 或畸形重复 `<a `）
        if (ch === 60) {
            return -1;
        }

        if (state === 0) {
            if (isWhitespace(ch) || ch === 47) continue;
            if (ch === 34 || ch === 39) return -1;
            state = ch === 61 ? 2 : 1;
        } else if (state === 1) {
            if (isWhitespace(ch)) {
                state = 4;
            } else if (ch === 61) {
                state = 2;
            } else if (ch === 47) {
                state = 0;
            } else if (ch === 34 || ch === 39) {
                // 属性名内出现非属性撇号/引号（如 `it's`）
                return -1;
            }
        } else if (state === 4) {
            if (isWhitespace(ch)) continue;
            if (ch === 61) {
                state = 2;
            } else if (ch === 47) {
                state = 0;
            } else if (ch === 34 || ch === 39) {
                return -1;
            } else {
                state = 1;
            }
        } else if (state === 2) {
            if (isWhitespace(ch)) continue;
            if (ch === 34 || ch === 39) {
                quote = ch;
                state = 0;
            } else {
                state = 3;
            }
        } else {
            // state === 3：无引号属性值，遇到空白结束
            if (isWhitespace(ch)) {
                state = 0;
            }
        }
    }
    return -1;
}

/** 线性扫描单个标签的属性切片，提取指定属性名（小写）的值 */
function extractAttribute(attrs: string, targetName: string): string | undefined {
    const len = attrs.length;
    let i = 0;
    while (i < len) {
        while (i < len && (isWhitespace(attrs.charCodeAt(i)) || attrs.charCodeAt(i) === 47)) i++;
        if (i >= len) break;

        const nameStart = i;
        while (i < len) {
            const ch = attrs.charCodeAt(i);
            if (isWhitespace(ch) || ch === 61 || ch === 47) break;
            i++;
        }
        const name = attrs.slice(nameStart, i).toLowerCase();

        while (i < len && isWhitespace(attrs.charCodeAt(i))) i++;
        if (i >= len || attrs.charCodeAt(i) !== 61) {
            // 布尔属性，无 `=`
            continue;
        }
        i++; // 跳过 `=`
        while (i < len && isWhitespace(attrs.charCodeAt(i))) i++;
        if (i >= len) break;

        let value: string;
        const q = attrs.charCodeAt(i);
        if (q === 34 || q === 39) {
            i++;
            const valStart = i;
            while (i < len && attrs.charCodeAt(i) !== q) i++;
            value = attrs.slice(valStart, i);
            if (i < len) i++;
        } else {
            const valStart = i;
            while (i < len && !isWhitespace(attrs.charCodeAt(i))) i++;
            value = attrs.slice(valStart, i);
        }

        if (name === targetName) {
            return decodeHtmlEntities(value);
        }
    }
    return undefined;
}

const RAW_SKIP_TAGS = new Set(["script", "style", "noscript"]);
const NOISE_CONTAINER_TAGS = new Set(["head", "nav", "footer"]);
const HEADING_PREFIX: Record<string, string> = {
    h1: "\n# ",
    h2: "\n## ",
    h3: "\n### ",
    h4: "\n#### ",
    h5: "\n##### ",
    h6: "\n###### ",
};

/**
 * 将 HTML 转换为可读的纯文本/Markdown 格式（单趟线性 O(n) 扫描，零回溯正则防 ReDoS）
 */
export function htmlToText(html: string, baseUrl?: string): string {
    return htmlToTextBounded(html, baseUrl).text;
}

/** Cap emitted Markdown before accumulating it: relative links can expand a tiny
 * href into the full page URL thousands of times. */
export function htmlToTextBounded(html: string, baseUrl?: string, maxOutput = Infinity): { text: string; truncated: boolean } {
    const len = html.length;
    if (len === 0) return { text: "", truncated: false };

    const out: string[] = [];
    let activeLink: { href: string; buf: string[]; length: number } | null = null;
    let emittedLength = 0;
    let truncated = false;
    let inPre = false;
    let skipTag: string | null = null;
    let skipDepth = 0;

    const push = (chunk: string): void => {
        const remaining = Math.max(0, maxOutput - emittedLength);
        const length = Math.min(chunk.length, remaining);
        if (length) out.push(chunk.slice(0, length));
        emittedLength += length;
        if (length < chunk.length) truncated = true;
    };
    const emit = (chunk: string): void => {
        if (!chunk || skipTag !== null) return;
        if (activeLink) {
            const remaining = Math.max(0, maxOutput - emittedLength - activeLink.length);
            const length = Math.min(chunk.length, remaining);
            if (length) activeLink.buf.push(chunk.slice(0, length));
            activeLink.length += length;
            if (length < chunk.length) truncated = true;
        } else push(chunk);
    };

    const flushActiveLink = (closed: boolean): void => {
        if (!activeLink) return;
        const linkText = activeLink.buf.join("");
        let href = activeLink.href;
        if (closed && href && baseUrl) {
            try {
                const absolute = new URL(href, baseUrl);
                href = ["http:", "https:"].includes(absolute.protocol) && !absolute.username && !absolute.password
                    ? absolute.href : "";
            } catch { href = ""; }
        }
        activeLink = null;
        if (closed && href) {
            push(`[${linkText}]`); push("("); push(href); push(")");
        } else {
            push(linkText);
        }
    };

    let i = 0;
    while (i < len && !truncated) {
        const lt = html.indexOf("<", i);
        if (lt === -1) {
            if (skipTag === null) {
                emit(decodeHtmlEntities(html.slice(i)));
            }
            break;
        }

        if (lt > i && skipTag === null) {
            emit(decodeHtmlEntities(html.slice(i, lt)));
        }

        if (lt + 1 >= len) {
            emit("<");
            break;
        }

        // HTML 注释 <!-- ... -->
        if (html.startsWith("<!--", lt)) {
            const commentEnd = html.indexOf("-->", lt + 4);
            i = commentEnd === -1 ? len : commentEnd + 3;
            continue;
        }

        const nextCode = html.charCodeAt(lt + 1);
        // 声明或处理指令 <!DOCTYPE ...> / <?xml ...?>
        if (nextCode === 33 || nextCode === 63) {
            const gt = html.indexOf(">", lt + 2);
            i = gt === -1 ? len : gt + 1;
            continue;
        }

        // 非标签起始（例如正文中的 `1 < 2`），保留字面 `<`
        const isClosing = nextCode === 47;
        const nameStart = isClosing ? lt + 2 : lt + 1;
        if (nameStart >= len || !isAsciiLetter(html.charCodeAt(nameStart))) {
            emit("<");
            i = lt + 1;
            continue;
        }

        let nameEnd = nameStart;
        while (nameEnd < len && isTagNameChar(html.charCodeAt(nameEnd))) {
            nameEnd++;
        }
        // 标签名后必须紧跟 `>`、`/` 或空白；否则（如 `a<b, it's true` 中的 `,`）按普通文本回退
        if (nameEnd >= len) {
            emit("<");
            i = lt + 1;
            continue;
        }
        const afterNameCode = html.charCodeAt(nameEnd);
        if (afterNameCode !== 62 && afterNameCode !== 47 && !isWhitespace(afterNameCode)) {
            emit("<");
            i = lt + 1;
            continue;
        }
        const tagName = html.slice(nameStart, nameEnd).toLowerCase();

        const gt = findTagClose(html, nameEnd);
        if (gt === -1) {
            // 超长畸形标签、非属性撇号或未闭合 `<tag`：按普通文本回退字面 `<`，不吞整页后续正文
            emit("<");
            i = lt + 1;
            continue;
        }

        const isSelfClosing = !isClosing && gt > nameEnd && html.charCodeAt(gt - 1) === 47;
        const attrsEnd = isSelfClosing ? gt - 1 : gt;
        i = gt + 1;

        // 原始忽略块（script / style / noscript）：等长 ASCII 大小写不敏感跳至合法闭标签（校验后继防 </scriptfoo> 提前截断）
        if (!isClosing && !isSelfClosing && RAW_SKIP_TAGS.has(tagName)) {
            const closeStart = findClosingTagStart(html, tagName, i);
            if (closeStart === -1) {
                break;
            }
            const closeGt = html.indexOf(">", closeStart + 2 + tagName.length);
            i = closeGt === -1 ? len : closeGt + 1;
            continue;
        }

        // 结构噪音容器（head / nav / footer）：按嵌套深度跳过内容
        if (skipTag !== null) {
            if (tagName === skipTag) {
                if (isClosing) {
                    skipDepth--;
                    if (skipDepth <= 0) {
                        skipTag = null;
                        skipDepth = 0;
                    }
                } else if (!isSelfClosing) {
                    skipDepth++;
                }
            }
            continue;
        }
        if (!isClosing && !isSelfClosing && NOISE_CONTAINER_TAGS.has(tagName)) {
            skipTag = tagName;
            skipDepth = 1;
            continue;
        }

        const headingPrefix = HEADING_PREFIX[tagName];
        if (headingPrefix) {
            if (!isSelfClosing) {
                emit(isClosing ? "\n" : headingPrefix);
            }
            continue;
        }

        switch (tagName) {
            case "a":
                if (isClosing) {
                    flushActiveLink(true);
                } else if (!isSelfClosing) {
                    if (activeLink) flushActiveLink(false);
                    const href = extractAttribute(html.slice(nameEnd, attrsEnd), "href") ?? "";
                    activeLink = { href, buf: [], length: 0 };
                }
                break;
            case "strong":
            case "b":
                if (isSelfClosing) break;
                emit("**");
                break;
            case "em":
            case "i":
                if (isSelfClosing) break;
                emit("*");
                break;
            case "pre":
                if (isClosing) {
                    inPre = false;
                    emit("\n```\n");
                } else if (!isSelfClosing) {
                    inPre = true;
                    emit("\n```\n");
                }
                break;
            case "code":
                if (isSelfClosing) break;
                if (!inPre) emit("`");
                break;
            case "li":
                if (isSelfClosing) break;
                emit(isClosing ? "\n" : "- ");
                break;
            case "ul":
            case "ol":
            case "p":
                if (isSelfClosing) break;
                emit("\n");
                break;
            case "br":
                if (!isClosing) emit("\n");
                break;
            case "hr":
                if (!isClosing) emit("\n---\n");
                break;
            case "tr":
                if (isClosing) emit("|\n");
                break;
            case "th":
            case "td":
                if (isSelfClosing) break;
                emit(isClosing ? " " : "| ");
                break;
            case "img":
                if (!isClosing) {
                    // 自闭合时截掉末尾 `/`，防 `<img alt=logo/>` 带出结尾斜杠
                    const alt = extractAttribute(html.slice(nameEnd, attrsEnd), "alt");
                    if (alt !== undefined) emit(`[${alt}]`);
                }
                break;
            case "blockquote":
                if (isSelfClosing) break;
                emit(isClosing ? "\n" : "\n> ");
                break;
            default:
                break;
        }
    }

    // 刷出未闭合的 <a> 缓冲，避免吞掉正文
    flushActiveLink(false);

    return { text: out
        .join("")
        .replace(/[ \t]+/g, " ")
        .replace(/\n{3,}/g, "\n\n")
        .trim(), truncated };
}

/**
 * 提取页面标题（等长 ASCII 大小写不敏感线性扫描，无回溯正则）
 */
export function extractTitle(html: string): string {
    let searchFrom = 0;
    while (searchFrom < html.length) {
        const start = indexOfAsciiIgnoreCase(html, "<title", searchFrom);
        if (start === -1) return "";
        const afterName = start + 6;
        if (afterName < html.length) {
            const ch = html.charCodeAt(afterName);
            if (ch !== 62 && ch !== 47 && !isWhitespace(ch)) {
                searchFrom = afterName;
                continue;
            }
        }
        const openGt = findTagClose(html, afterName);
        if (openGt === -1) {
            searchFrom = afterName;
            continue;
        }
        if (html.charCodeAt(openGt - 1) === 47) {
            // 自闭合 <title/>（如内联 SVG 中）：跳过并继续寻找后续真实 <title>
            searchFrom = openGt + 1;
            continue;
        }
        const closeStart = findClosingTagStart(html, "title", openGt + 1);
        if (closeStart === -1) return "";

        // 线性剥离 title 内可能嵌套的残留标签后解码实体
        const inner = html.slice(openGt + 1, closeStart);
        let plain = "";
        let pos = 0;
        while (pos < inner.length) {
            const lt = inner.indexOf("<", pos);
            if (lt === -1) {
                plain += inner.slice(pos);
                break;
            }
            plain += inner.slice(pos, lt);
            const gt = inner.indexOf(">", lt + 1);
            if (gt === -1) {
                // 无闭合 `>` 的字面比较符（如 `<title>A < B</title>`）：保留剩余原文而非截断
                plain += inner.slice(lt);
                break;
            }
            pos = gt + 1;
        }
        return decodeHtmlEntities(plain).trim();
    }
    return "";
}
