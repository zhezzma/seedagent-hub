/**
 * speech-sanitizer.ts — 流式语音文本清洗状态机。
 *
 * 将 LLM 实时产出的 `text_delta` 清洗成适合 Flux TTS `/v2/speak` 朗读的纯口语文本：
 * - 实时吞掉 ```...``` 代码块，闭合后用一句简短口语代替（并标记 hasCodeBlock 供 UI 引导看聊天）
 * - 剥离标题 #、粗斜体 * / _ / ~、引用 >、列表符号与表格分隔线
 * - 图片 ![alt](url) 忽略；链接 [label](url) 只念 label；裸 URL 折叠为简短提示
 * - 超出单轮朗读字数上限时收尾并停止继续喂 TTS（完整文本依然在主聊天流可见）
 */

export interface SanitizerOptions {
    maxChars?: number;
}

export interface SanitizeChunkResult {
    text: string;
    codeBlockSeen: boolean;
    truncated: boolean;
}

const DEFAULT_MAX_CHARS = 800;
const CODE_NOTICE = " 相关代码已输出到聊天界面。";
const TRUNCATE_NOTICE = "……其余详细内容请看聊天界面。";

export class StreamSpeechSanitizer {
    private readonly maxChars: number;
    private lineBuffer = "";
    private atLineStart = true;
    private inCodeFence = false;
    private codeNoticeEmitted = false;
    private emittedChars = 0;
    private truncated = false;
    private codeBlockSeen = false;
    private needSpaceBeforeNext = false;
    // 截断后仅保留最近 6 个字符，用于跨 chunk 识别围栏标记 ```
    private truncatedTail = "";

    constructor(opts: SanitizerOptions = {}) {
        this.maxChars = Math.max(100, opts.maxChars ?? DEFAULT_MAX_CHARS);
    }

    get hasCodeBlock(): boolean {
        return this.codeBlockSeen;
    }

    get isTruncated(): boolean {
        return this.truncated;
    }

    /** 跨多段回复（如工具调用前后）记录分段间隔，避免把两句话粘在一起且不单独吐空白给 TTS。 */
    markSegmentBoundary(): string {
        if (this.truncated || this.inCodeFence) return "";
        const flushed = this.flushBuffer(false);
        if (this.emittedChars > 0) this.needSpaceBeforeNext = true;
        return flushed;
    }

    /** 推入流式增量，返回此刻安全可喂给 TTS 的清洗文本。 */
    push(delta: string): SanitizeChunkResult {
        if (!delta) return this.result("");
        if (this.truncated) {
            this.scanTruncatedForFence(delta);
            return this.result("");
        }

        this.lineBuffer += delta;
        let out = "";

        // 按换行逐行处理（处理围栏/标题/表格最可靠），未换行部分达到自然停顿点提前吐出保证低延迟
        while (true) {
            const nl = this.lineBuffer.indexOf("\n");
            if (nl === -1) break;
            const line = this.lineBuffer.slice(0, nl);
            this.lineBuffer = this.lineBuffer.slice(nl + 1);
            out += this.processCompleteLine(line);
            this.atLineStart = true;
            if (this.emittedChars > 0 && !this.inCodeFence) {
                this.needSpaceBeforeNext = true;
            }
            if (this.truncated) {
                // 截断瞬间先扫完本批尚未消费的缓冲，防止同批次里的 ``` 代码块被漏检
                this.scanTruncatedForFence(`\n${this.lineBuffer}`);
                this.lineBuffer = "";
                return this.result(out);
            }
        }

        // 未换行的短句在句末标点提前 flush，降低首字延迟（避开可能的围栏/标题/列表前缀或未闭合链接）
        if (!this.inCodeFence && this.canFlushPartial(this.lineBuffer)) {
            const cutIdx = findSafeFlushIndex(this.lineBuffer, this.atLineStart);
            if (cutIdx > 0) {
                const head = this.lineBuffer.slice(0, cutIdx);
                this.lineBuffer = this.lineBuffer.slice(cutIdx);
                const stripped = this.atLineStart ? stripBlockPrefix(head.trimStart()) : head;
                this.atLineStart = false;
                const cleaned = cleanInlineMarkdown(stripped);
                if (cleaned) out += this.emitCleaned(cleaned);
                if (this.truncated && this.lineBuffer) {
                    this.scanTruncatedForFence(this.lineBuffer);
                    this.lineBuffer = "";
                }
            }
        }

        return this.result(out);
    }

    /** 轮次结束：排空剩余缓冲。 */
    finish(): SanitizeChunkResult {
        const out = this.flushBuffer(true);
        return this.result(out);
    }

    reset(): void {
        this.lineBuffer = "";
        this.atLineStart = true;
        this.inCodeFence = false;
        this.codeNoticeEmitted = false;
        this.emittedChars = 0;
        this.truncated = false;
        this.codeBlockSeen = false;
        this.needSpaceBeforeNext = false;
        this.truncatedTail = "";
    }

    private scanTruncatedForFence(chunk: string): void {
        const combined = this.truncatedTail + chunk;
        if (/(?:^|\n)[ \t]*(?:`{3,}|~{3,})/.test(combined)) {
            this.codeBlockSeen = true;
        }
        // 只保留最后一个换行之后的前缀（若无换行保留末尾 6 字符），避免吞掉换行上下文
        const lastNl = combined.lastIndexOf("\n");
        this.truncatedTail = lastNl >= 0 ? combined.slice(lastNl).slice(-8) : combined.slice(-6);
    }

    private flushBuffer(final: boolean): string {
        if (this.truncated) {
            this.lineBuffer = "";
            return "";
        }
        const rem = this.lineBuffer;
        this.lineBuffer = "";
        if (!rem) return "";
        if (this.inCodeFence) {
            if (final && !this.codeNoticeEmitted) {
                this.codeNoticeEmitted = true;
                return this.emitCleaned(CODE_NOTICE);
            }
            return "";
        }
        return this.processCompleteLine(rem);
    }

    private processCompleteLine(rawLine: string): string {
        const trimmed = rawLine.trim();

        // 代码围栏开关（``` 或 ~~~）
        if (/^(?:`{3,}|~{3,})/.test(trimmed)) {
            this.codeBlockSeen = true;
            if (!this.inCodeFence) {
                this.inCodeFence = true;
                return "";
            }
            this.inCodeFence = false;
            if (!this.codeNoticeEmitted) {
                this.codeNoticeEmitted = true;
                return this.emitCleaned(CODE_NOTICE);
            }
            return "";
        }

        if (this.inCodeFence) return "";
        if (!trimmed) return "";

        // 跳过纯分割线与 Markdown 表格分隔行
        if (/^[-*_]{3,}$/.test(trimmed) || /^\|?[\s:|-]+\|?$/.test(trimmed)) {
            return "";
        }

        // 去掉块级前缀（标题、引用、无序/有序列表、表格竖线；仅在真实行首剥离，避免误删行中编号）
        let line = this.atLineStart ? stripBlockPrefix(trimmed) : trimmed;

        if (line.includes("|")) {
            line = line.replace(/^\|+|\|+$/g, "").replace(/\s*\|\s*/g, "，");
        }

        const cleaned = cleanInlineMarkdown(line);
        if (!cleaned) return "";
        if (this.emittedChars > 0) this.needSpaceBeforeNext = true;
        return this.emitCleaned(cleaned);
    }

    private canFlushPartial(buf: string): boolean {
        const trimmedStart = buf.trimStart();
        if (!trimmedStart) return false;
        if (this.atLineStart) {
            // 可能是未输完的代码围栏、表格或未完整的有序/无序列表头（如 "-" / "1."）
            if (trimmedStart.startsWith("`") || trimmedStart.startsWith("~") || trimmedStart.startsWith("|")) return false;
            if (trimmedStart.startsWith("#") || trimmedStart.startsWith(">")) return false;
            if (/^(?:[-*+]\s*|\d+\.\s*)$/.test(trimmedStart)) return false;
        }
        // 避免把未闭合的 Markdown 链接 [text](url 或行内代码截断在半路
        const openBrackets = countChar(buf, "[") - countChar(buf, "]");
        const openParens = countChar(buf, "(") - countChar(buf, ")");
        const backticks = countChar(buf, "`");
        if (openBrackets > 0 || openParens > 0 || backticks % 2 === 1) return false;
        return true;
    }

    private emitCleaned(text: string): string {
        if (!text || this.truncated) return "";
        const prefix = this.needSpaceBeforeNext && !text.startsWith(" ") ? " " : "";
        this.needSpaceBeforeNext = false;
        const full = `${prefix}${text}`;
        const remain = this.maxChars - this.emittedChars;
        if (remain <= 0) {
            this.truncated = true;
            return "";
        }
        if (full.length <= remain) {
            this.emittedChars += full.length;
            return full;
        }
        const slice = full.slice(0, remain).trimEnd();
        this.emittedChars = this.maxChars;
        this.truncated = true;
        return `${slice}${TRUNCATE_NOTICE}`;
    }

    private result(text: string): SanitizeChunkResult {
        return {
            text,
            codeBlockSeen: this.codeBlockSeen,
            truncated: this.truncated,
        };
    }
}

function countChar(input: string, ch: string): number {
    let count = 0;
    for (let i = 0; i < input.length; i++) {
        if (input[i] === ch) count++;
    }
    return count;
}

function stripBlockPrefix(line: string): string {
    return line
        .replace(/^#{1,6}\s+/, "")
        .replace(/^>\s?/, "")
        .replace(/^[-*+]\s+(?:\[[ xX]\]\s+)?/, "")
        .replace(/^\d+\.\s+/, "");
}

/** 找到缓冲区中最后一个句末或短语停顿标点位置（用于低延迟流式吐出）。 */
function findSafeFlushIndex(buf: string, atLineStart: boolean): number {
    // 要求已有一定长度或遇到明确句末标点
    const sentenceRe = /[。！？!?；;]\s*|[.,:]\s+/g;
    let lastEnd = -1;
    let match: RegExpExecArray | null;
    while ((match = sentenceRe.exec(buf)) !== null) {
        const head = buf.slice(0, match.index + match[0].length);
        // 排除 URL 内的点以及行首有序列表编号（如 "1. "）
        if (/https?:\/\/\S*$/.test(head) || (atLineStart && /^\s*\d+\.\s+$/.test(head))) continue;
        lastEnd = match.index + match[0].length;
    }
    if (lastEnd > 0) return lastEnd;
    // 较长无句号片段（中文分句逗号等）也适时吐出，避免首音等待过久
    if (buf.length >= 28) {
        const commaIdx = Math.max(buf.lastIndexOf("，"), buf.lastIndexOf("、"), buf.lastIndexOf(", "));
        if (commaIdx >= 8) return commaIdx + 1;
    }
    return -1;
}

export function cleanInlineMarkdown(input: string): string {
    return input
        .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
        .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
        .replace(/`([^`]+)`/g, "$1")
        .replace(/https?:\/\/\S+/g, "（链接见聊天界面）")
        .replace(/[*_~]+/g, "")
        .replace(/\s+/g, " ")
        .trim();
}
