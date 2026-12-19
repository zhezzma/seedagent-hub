// src/extensions/open-code-review/output.ts
// ocr `--format json` 的 stdout 解析与面向模型/用户的文本格式化。

export interface OcrFinding {
    readonly path: string;
    readonly startLine: number;
    readonly endLine: number;
    readonly content: string;
    readonly suggestionCode?: string;
    readonly category?: string;
    readonly severity?: string;
}

export interface OcrRunSummary {
    readonly filesReviewed: number;
    readonly comments: number;
    readonly totalTokens: number;
    readonly elapsed: string;
}

export interface OcrRunOutput {
    readonly status: string;
    readonly message?: string;
    readonly sessionId?: string;
    readonly summary?: OcrRunSummary;
    readonly findings: readonly OcrFinding[];
    readonly warnings: readonly string[];
}

export class OcrParseError extends Error {
    override readonly name = "OcrParseError";
}

function asNumber(value: unknown): number {
    return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function asOptionalString(value: unknown): string | undefined {
    return typeof value === "string" && value.trim() !== "" ? value : undefined;
}

function parseFinding(raw: unknown): OcrFinding | undefined {
    if (typeof raw !== "object" || raw === null) return undefined;
    const r = raw as Record<string, unknown>;
    const path = typeof r.path === "string" ? r.path : "";
    const content = typeof r.content === "string" ? r.content : "";
    // 无位置或无内容的条目无法定位，丢弃（ocr 版本漂移时宁可少报不误报）
    if (path === "" || content === "") return undefined;
    return {
        path,
        content,
        startLine: asNumber(r.start_line),
        endLine: asNumber(r.end_line),
        suggestionCode: asOptionalString(r.suggestion_code),
        category: asOptionalString(r.category),
        severity: asOptionalString(r.severity),
    };
}

function parseSummary(raw: unknown): OcrRunSummary | undefined {
    if (typeof raw !== "object" || raw === null) return undefined;
    const r = raw as Record<string, unknown>;
    return {
        filesReviewed: asNumber(r.files_reviewed),
        comments: asNumber(r.comments),
        totalTokens: asNumber(r.total_tokens),
        elapsed: typeof r.elapsed === "string" ? r.elapsed : "",
    };
}

function parseWarning(raw: unknown): string {
    if (typeof raw === "string") return raw;
    if (typeof raw === "object" && raw !== null && typeof (raw as { message?: unknown }).message === "string") {
        return (raw as { message: string }).message;
    }
    return JSON.stringify(raw);
}

/** 解析 `ocr --format json` 的 stdout。结构不认识时抛 OcrParseError（ocr 版本漂移的哨兵）。 */
export function parseOcrJson(stdout: string): OcrRunOutput {
    let parsed: unknown;
    try {
        parsed = JSON.parse(stdout);
    } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        throw new OcrParseError(`ocr JSON 输出解析失败: ${reason}；开头片段: ${stdout.slice(0, 400)}`);
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
        throw new OcrParseError("ocr JSON 输出不是对象");
    }
    const record = parsed as Record<string, unknown>;
    return {
        status: typeof record.status === "string" ? record.status : "unknown",
        message: asOptionalString(record.message),
        sessionId: asOptionalString(record.session_id),
        summary: parseSummary(record.summary),
        findings: (Array.isArray(record.comments) ? record.comments : [])
            .map(parseFinding)
            .filter((f): f is OcrFinding => f !== undefined),
        warnings: (Array.isArray(record.warnings) ? record.warnings : []).map(parseWarning),
    };
}

const SEVERITY_RANK: Record<string, number> = { critical: 0, high: 1, medium: 2, low: 3 };
const MAX_FINDINGS = 50;
const MAX_CONTENT_CHARS = 800;

function truncate(text: string, max: number): string {
    return text.length > max ? `${text.slice(0, max)}…（已截断）` : text;
}

function indent(text: string, prefix: string): string {
    return text
        .split("\n")
        .map((line) => `${prefix}${line}`)
        .join("\n");
}

function formatLocation(f: OcrFinding): string {
    // 跨行区间用 path:start-end；单行用 path:start；行号缺失只出路径，避免误导性的 ":0"
    if (f.startLine > 0 && f.endLine > f.startLine) return `${f.path}:${f.startLine}-${f.endLine}`;
    if (f.startLine > 0) return `${f.path}:${f.startLine}`;
    return f.path;
}

/** 精炼给模型/用户看的文本：非 success 状态提示 + severity 排序 + 单条/总条数截断。 */
export function formatOcrOutput(output: OcrRunOutput): string {
    const warnBlock = output.warnings.length
        ? `\n\n警告：\n${output.warnings.map((w) => `- ${truncate(w, 200)}`).join("\n")}`
        : "";

    // status 非成功态（partial/failed 等）时必带 message，不展示会被误读为"无问题"；
    // 成功态有 success（outputJSON）与 complete（session.StateComplete，真实运行返回值）两种字面量
    const statusOk = output.status === "success" || output.status === "complete";
    const statusNote =
        !statusOk && output.message
            ? `注意：ocr 状态为 "${output.status}"（${output.message}），以下结果可能不完整。\n\n`
            : "";

    if (output.findings.length === 0) {
        const head = output.summary
            ? `审查完成：${output.summary.filesReviewed} 个文件，未发现需要修复的问题。`
            : "审查完成，未发现需要修复的问题。";
        return `${statusNote}${head}${warnBlock}`;
    }

    // 未识别的 severity 排到最后（rank 99），保持稳定输出
    const sorted = [...output.findings].sort(
        (a, b) => (SEVERITY_RANK[a.severity ?? ""] ?? 99) - (SEVERITY_RANK[b.severity ?? ""] ?? 99),
    );
    const shown = sorted.slice(0, MAX_FINDINGS);
    const lines: string[] = [];
    for (const f of shown) {
        const tags = [f.severity, f.category].filter(Boolean).join("/");
        lines.push(`- [${tags || "finding"}] ${formatLocation(f)}`);
        lines.push(indent(truncate(f.content, MAX_CONTENT_CHARS), "  "));
        if (f.suggestionCode) {
            lines.push("  建议：");
            lines.push(indent(truncate(f.suggestionCode, MAX_CONTENT_CHARS), "    "));
        }
    }
    if (sorted.length > shown.length) {
        lines.push(`（其余 ${sorted.length - shown.length} 条发现已截断，可缩小范围重跑）`);
    }

    const header = output.summary
        ? `审查完成：${output.summary.filesReviewed} 个文件，${output.summary.comments} 条发现（tokens: ${output.summary.totalTokens}，耗时: ${output.summary.elapsed}）`
        : `审查完成：${output.findings.length} 条发现`;
    return statusNote + [header, "", lines.join("\n")].join("\n") + warnBlock;
}
