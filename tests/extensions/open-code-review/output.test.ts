// tests/extensions/open-code-review/output.test.ts
import { describe, expect, it } from "vitest";

import { OcrParseError, formatOcrOutput, parseOcrJson } from "@/extensions/open-code-review/output.js";

const SAMPLE = JSON.stringify({
    status: "success",
    session_id: "sess-1",
    summary: { files_reviewed: 3, comments: 2, total_tokens: 12345, elapsed: "1m20s" },
    comments: [
        {
            path: "src/a.ts",
            content: "可能空指针",
            suggestion_code: "if (x !== null)",
            existing_code: "x.foo()",
            start_line: 12,
            end_line: 14,
            category: "bug",
            severity: "critical",
        },
        { path: "src/b.ts", content: "SQL 拼接", start_line: 5, end_line: 5, severity: "high" },
    ],
    warnings: ["budget 低", { message: "结构化警告" }],
});

describe("parseOcrJson", () => {
    it("解析样例输出：findings/summary/warnings/sessionId 全量映射", () => {
        const out = parseOcrJson(SAMPLE);
        expect(out.status).toBe("success");
        expect(out.sessionId).toBe("sess-1");
        expect(out.summary).toEqual({ filesReviewed: 3, comments: 2, totalTokens: 12345, elapsed: "1m20s" });
        expect(out.findings).toHaveLength(2);
        expect(out.findings[0]).toEqual({
            path: "src/a.ts",
            content: "可能空指针",
            startLine: 12,
            endLine: 14,
            suggestionCode: "if (x !== null)",
            category: "bug",
            severity: "critical",
        });
        expect(out.warnings).toEqual(["budget 低", "结构化警告"]);
    });

    it("非法 JSON → OcrParseError 且带片段", () => {
        expect(() => parseOcrJson("oops not json")).toThrow(OcrParseError);
        expect(() => parseOcrJson("oops not json")).toThrow(/oops not json/);
    });

    it("comments 缺失/条目无 path 或 content → 丢弃该条，不炸", () => {
        const out = parseOcrJson(JSON.stringify({ status: "success", comments: [{ content: "no path" }, "junk", null] }));
        expect(out.findings).toHaveLength(0);
    });
});

describe("formatOcrOutput", () => {
    it("按 severity 排序、位置/分类渲染、suggestion 缩进", () => {
        const out = parseOcrJson(SAMPLE);
        const text = formatOcrOutput(out);
        expect(text).toContain("审查完成：3 个文件，2 条发现（tokens: 12345，耗时: 1m20s）");
        const criticalIdx = text.indexOf("[critical/bug] src/a.ts:12-14");
        const highIdx = text.indexOf("[high] src/b.ts:5");
        expect(criticalIdx).toBeGreaterThanOrEqual(0);
        expect(highIdx).toBeGreaterThan(criticalIdx);
        expect(text).toContain("if (x !== null)");
    });

    it("零发现输出明确说明", () => {
        const text = formatOcrOutput(parseOcrJson(JSON.stringify({ status: "success", comments: [] })));
        expect(text).toContain("未发现需要修复的问题");
    });

    it("超过 50 条截断并提示", () => {
        const comments = Array.from({ length: 60 }, (_, i) => ({
            path: `f${i}.ts`,
            content: "c",
            start_line: i + 1,
            end_line: i + 1,
        }));
        const text = formatOcrOutput(parseOcrJson(JSON.stringify({ status: "success", comments })));
        expect(text).toContain("其余 10 条发现已截断");
    });

    it("status 非 success 且有 message → 前置不完整提示", () => {
        const raw = JSON.stringify({
            status: "partial",
            message: "budget exhausted",
            comments: [],
        });
        const text = formatOcrOutput(parseOcrJson(raw));
        expect(text).toContain("\"partial\"");
        expect(text).toContain("budget exhausted");
        expect(text).toContain("可能不完整");
    });

    it("status=success 时即使有 message 也不出状态提示", () => {
        const raw = JSON.stringify({ status: "success", message: "done", comments: [] });
        const text = formatOcrOutput(parseOcrJson(raw));
        expect(text).not.toContain("可能不完整");
    });

    it("status=complete（真实运行的成功态）不出状态提示", () => {
        const raw = JSON.stringify({ status: "complete", message: "Review complete: 3 finding(s).", comments: [] });
        const text = formatOcrOutput(parseOcrJson(raw));
        expect(text).not.toContain("可能不完整");
    });

    it("行号缺失（start_line=0）只出路径，不出冒号零", () => {
        const raw = JSON.stringify({
            status: "success",
            comments: [{ path: "no-line.ts", content: "c", start_line: 0, end_line: 0 }],
        });
        const text = formatOcrOutput(parseOcrJson(raw));
        expect(text).toContain("no-line.ts");
        expect(text).not.toContain(":0");
    });
});
