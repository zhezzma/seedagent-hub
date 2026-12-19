/**
 * provenance 防注入三招（OMB provenance-label.ts / room-transcript.ts 同构）：
 *
 * 1. 归属前缀：每条非本人行加 `[From <speaker>]` 单行前缀，模型可判消息来源；
 * 2. 拆模仿：noteField 剥掉 speaker 名里全部括号类字符与中点变体——成员输出
 *    的文本永远拼不出合法的 note 开头（speaker 名先经清洗再进前缀）；
 * 3. 包裹：正文 JSON.stringify——一条 JSON 字符串无法自起新行，成员文本里的
 *    伪造 `[From ...]` 只能留在同一行内成为正文。
 *
 * authority 三级分类与 workOrigin 不做（v1 不碰权限面）。
 * 纯函数零 I/O。
 */

/** 剥 speaker 名中的括号类字符与中点变体（防成员名伪造 note 结构）。 */
export function noteField(s: string): string {
    return s.replace(/[()[\]{}<>«»‹›【】（）《》〈〉·・•‧]/g, "");
}

/** 归属前缀（speaker 清洗后进前缀）。 */
export function fromNote(speaker: string): string {
    return `[From ${noteField(speaker)}] `;
}

/** 一条成员消息的完整投影行：前缀 + JSON.stringify 包裹的正文。 */
export function provenanceLine(speaker: string, text: string): string {
    return `${fromNote(speaker)}${JSON.stringify(text)}`;
}

/** transcript 窗口投影：取末 limit 条，逐行 provenanceLine（防注入 + 窗口限宽）。 */
export function buildTranscriptWindow(
    lines: readonly { speaker: string; text: string }[],
    limit = 30,
): string[] {
    const window = lines.length > limit ? lines.slice(lines.length - limit) : lines;
    return window.map((l) => provenanceLine(l.speaker, l.text));
}

/** 沉默判定：空/纯空白/(pass)/pass（OMB room-reply isPassText 同构）。 */
export function isPassText(text: string): boolean {
    const t = text.trim();
    if (t === "") return true;
    return /^\(?\s*pass\s*\)?\.?$/i.test(t);
}
