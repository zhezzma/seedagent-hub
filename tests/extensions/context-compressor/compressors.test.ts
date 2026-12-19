/**
 * context-compressor 压缩器与 router 单元测试（纯函数，零 mock）。
 */
import { describe, expect, it } from "vitest";

import { compressJson } from "@/extensions/context-compressor/compressors/json.js";
import { compressLog } from "@/extensions/context-compressor/compressors/log.js";
import { compressSearch } from "@/extensions/context-compressor/compressors/search.js";
import { compressViaRouter, MIN_RATIO } from "@/extensions/context-compressor/router.js";

function bigJsonArray(items: number, padChars: number): string {
    return JSON.stringify(
        Array.from({ length: items }, (_, i) => ({
            id: i,
            name: `item-${i}`,
            path: `/some/very/long/path/that/repeats/${i}`,
            payload: "x".repeat(padChars),
        })),
    );
}

describe("compressJson", () => {
    it("大根数组折叠为首尾 + _headroom 摘要，输出仍是合法 JSON", () => {
        const original = bigJsonArray(100, 50);
        const result = compressJson(original);
        expect(result).toBeDefined();

        const parsed = JSON.parse(result!.compressed) as {
            _headroom: { total: number; elided: number; fields: Record<string, string> };
            head: unknown[];
            tail: unknown[];
        };
        expect(parsed._headroom.total).toBe(100);
        expect(parsed._headroom.elided).toBe(85);
        expect(parsed.head).toHaveLength(10);
        expect(parsed.tail).toHaveLength(5);
        // 字段直方图：对象数组聚合字段名 → 类型×次数
        expect(parsed._headroom.fields.id).toBe("number×100");
        expect(parsed._headroom.fields.payload).toBe("string×100");
        // 压缩比红线之下不可能是有效折叠（100 条 50 字符 pad 折完必然大赚）
        expect(result!.compressed.length).toBeLessThan(original.length / 2);
    });

    it("对象根的大数组字段被折叠，其余字段保留", () => {
        const original = JSON.stringify({
            query: "list users",
            page: 1,
            results: Array.from({ length: 50 }, (_, i) => ({ id: i, email: `user${i}@x.com` })),
        });
        const result = compressJson(original);
        expect(result).toBeDefined();

        const parsed = JSON.parse(result!.compressed) as {
            query: string;
            page: number;
            results: { _headroom: { total: number }; head: unknown[]; tail: unknown[] };
        };
        expect(parsed.query).toBe("list users");
        expect(parsed.page).toBe(1);
        expect(parsed.results._headroom.total).toBe(50);
        expect(parsed.results.head).toHaveLength(10);
    });

    it("超长字符串值被递归截断并带长度标记", () => {
        const long = "y".repeat(1000);
        const original = JSON.stringify({ note: long });
        const result = compressJson(original);
        expect(result).toBeDefined();
        const parsed = JSON.parse(result!.compressed) as { note: string };
        expect(parsed.note.startsWith("y".repeat(300))).toBe(true);
        expect(parsed.note).toContain("[+700 chars]");
    });

    it("无大数组且无超长字符串时返回 undefined", () => {
        const small = JSON.stringify(Array.from({ length: 10 }, (_, i) => ({ id: i })));
        expect(compressJson(small)).toBeUndefined();
    });

    it("非 JSON 文本返回 undefined", () => {
        expect(compressJson("plain text, not json")).toBeUndefined();
    });
});

describe("compressLog", () => {
    function logLines(count: number, seed = 0): string[] {
        return Array.from({ length: count }, (_, i) =>
            `2026-01-01T00:00:${String((i + seed) % 60).padStart(2, "0")} INFO worker-${i % 7} processed batch ${i}`,
        );
    }

    it("FATAL 行逐字节存活（哪怕在中段折叠窗口之外）", () => {
        const lines = logLines(300);
        lines[150] = "2026-01-01T00:02:30 FATAL db connection lost";
        const result = compressLog(lines.join("\n"));
        expect(result).toBeDefined();
        expect(result!.compressed).toContain("FATAL db connection lost");
        expect(result!.compressed).toContain("（省略");
    });

    it("相邻重复行折叠为 ×N", () => {
        const lines = ["retrying request", "retrying request", "retrying request", "retrying request", "done"];
        const result = compressLog(lines.join("\n"));
        expect(result).toBeDefined();
        expect(result!.compressed).toContain("retrying request  ⋯ ×4（重复行折叠）");
        expect(result!.compressed).toContain("done");
    });

    it("连续堆栈帧只留首尾", () => {
        const frames = Array.from({ length: 12 }, (_, i) => `    at fn${i} (/app/src/file.ts:${i}:1)`);
        const lines = ["TypeError: boom", ...frames, "process exited"];
        const result = compressLog(lines.join("\n"));
        expect(result).toBeDefined();
        expect(result!.compressed).toContain("TypeError: boom");
        expect(result!.compressed).toContain("at fn0");
        expect(result!.compressed).toContain("at fn11");
        expect(result!.compressed).toContain("省略 6 层堆栈帧");
        // 中间帧被折叠
        expect(result!.compressed).not.toContain("at fn6 ");
    });

    it("超长行截断", () => {
        const lines = ["x".repeat(800)];
        const result = compressLog(lines.join("\n"));
        expect(result).toBeDefined();
        expect(result!.compressed).toContain("[+300 chars]");
    });

    it("严重级行截断上限更宽（2000）且截断前先保严重级判定", () => {
        // 3020 字符行、FATAL 在第 1200 字符：普通截断（500）会丢信号，严重级上限（2000）保住
        const line = "x".repeat(1200) + " FATAL disk on fire " + "y".repeat(1800);
        const result = compressLog([line].join("\n"));
        expect(result).toBeDefined();
        expect(result!.compressed).toContain("FATAL disk on fire");
        expect(result!.compressed).toContain("[+1020 chars]");
    });

    it("短小且无重复的日志返回 undefined", () => {
        const lines = logLines(5);
        expect(compressLog(lines.join("\n"))).toBeUndefined();
    });
});

describe("compressSearch", () => {
    it("超长匹配行截断但保住行首 file:line 前缀", () => {
        const line = `${"src/app/deep/nested/module.ts"}:123: ${"match".repeat(120)}`;
        const result = compressSearch(line);
        expect(result).toBeDefined();
        expect(result!.compressed.startsWith("src/app/deep/nested/module.ts:123:")).toBe(true);
        expect(result!.compressed).toContain("[+");
    });

    it("大量匹配行折叠头尾并标记省略行数", () => {
        const lines = Array.from({ length: 200 }, (_, i) => `src/f${i}.ts:${i}: hit ${i}`);
        const result = compressSearch(lines.join("\n"));
        expect(result).toBeDefined();
        expect(result!.compressed).toContain("省略 50 行匹配");
        expect(result!.compressed).toContain("src/f0.ts:0: hit 0");
        expect(result!.compressed).toContain("src/f199.ts:199: hit 199");
        // 中段被折叠
        expect(result!.compressed).not.toContain("src/f120.ts:120:");
    });

    it("短小搜索结果返回 undefined", () => {
        expect(compressSearch("src/a.ts:1: small hit")).toBeUndefined();
    });
});

describe("compressViaRouter", () => {
    it("JSON 文本路由到 json 压缩器", () => {
        const outcome = compressViaRouter("mcp_search", bigJsonArray(80, 40));
        expect(outcome).toBeDefined();
        expect(outcome!.kind).toBe("json");
    });

    it("bash 输出路由到 log 压缩器", () => {
        // 600 行：折叠后保留 ~140 行（头尾+严重级），ratio ≈ 4，过 2:1 红线
        const lines = Array.from({ length: 600 }, (_, i) => `INFO build step ${i} ${"x".repeat(30)}`);
        lines.push("FATAL build failed");
        const outcome = compressViaRouter("bash", lines.join("\n"));
        expect(outcome).toBeDefined();
        expect(outcome!.kind).toBe("log");
        expect(outcome!.compressed).toContain("FATAL build failed");
    });

    it("grep 工具输出路由到 search 压缩器", () => {
        // 超长匹配行（~900 字符/行）截断到 300，ratio ≈ 3，过 2:1 红线
        const lines = Array.from({ length: 200 }, (_, i) => `src/f${i}.ts:${i}: ${"hit".repeat(300)}`);
        const outcome = compressViaRouter("grep", lines.join("\n"));
        expect(outcome).toBeDefined();
        expect(outcome!.kind).toBe("search");
    });

    it("web_search 输出复用 toolGroupOf 排除 grep 组，走 log 压缩器而非 search", () => {
        const lines = Array.from({ length: 600 }, (_, i) => `Result ${i}: web snippet ${"x".repeat(30)}`);
        const outcome = compressViaRouter("web_search", lines.join("\n"));
        expect(outcome).toBeDefined();
        expect(outcome!.kind).toBe("log");
    });

    it("压缩比不足 MIN_RATIO 时返回 undefined（折叠摘要反而更大的场景）", () => {
        // 25 条极小条目：折叠摘要比原文还大，ratio 红线必须拦下
        const tiny = JSON.stringify(Array.from({ length: 25 }, (_, i) => ({ id: i })));
        expect(tiny.length).toBeGreaterThan(0);
        const outcome = compressViaRouter("mcp_list", tiny);
        expect(outcome).toBeUndefined();
    });

    it("普通短文本返回 undefined", () => {
        expect(compressViaRouter("bash", "hello world")).toBeUndefined();
    });

    it("防重入：已含 headroom 系标记的文本直接放行", () => {
        const marked = `${bigJsonArray(80, 40)}\n\n[headroom:v2] 已压缩 hash=a1b2c3d4e5f60718`;
        expect(compressViaRouter("mcp_search", marked)).toBeUndefined();
        expect(compressViaRouter("bash", "log\n[headroom] 旧版标记 hash=a1b2c3d4e5f60718")).toBeUndefined();
        expect(compressViaRouter("bash", "[headroom:receipt]\nschema=x")).toBeUndefined();
    });

    it("MIN_RATIO 语义导出", () => {
        expect(MIN_RATIO).toBe(2);
    });
});
