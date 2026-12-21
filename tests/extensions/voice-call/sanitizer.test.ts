import { describe, expect, it } from "vitest";
import { cleanInlineMarkdown, StreamSpeechSanitizer } from "@/extensions/voice-call/speech-sanitizer.js";
import { resampleContinuousStep } from "@/extensions/voice-call/ui-src/audio-io.js";

describe("StreamSpeechSanitizer", () => {
    it("strips inline markdown, images, links, and bare URLs", () => {
        expect(cleanInlineMarkdown("这是 **加粗** 和 `npm test` 以及 [文档](https://example.com) ![图](a.png)")).toBe(
            "这是 加粗 和 npm test 以及 文档",
        );
        expect(cleanInlineMarkdown("参考 https://example.com/a/b 获取详情")).toBe(
            "参考 （链接见聊天界面） 获取详情",
        );
    });

    it("swallows fenced code blocks across chunks and emits one brief spoken notice", () => {
        const s = new StreamSpeechSanitizer();
        const out: string[] = [];
        const chunks = [
            "好的，帮你改完配置。\n",
            "```ts\n",
            "const secret = 123;\n",
            "console.log(secret);\n",
            "```\n",
            "重启服务就能生效。",
        ];
        for (const chunk of chunks) {
            const res = s.push(chunk);
            if (res.text) out.push(res.text);
        }
        const tail = s.finish();
        if (tail.text) out.push(tail.text);

        const joined = out.join("");
        expect(s.hasCodeBlock).toBe(true);
        expect(joined).toContain("好的，帮你改完配置。");
        expect(joined).toContain("相关代码已输出到聊天界面。");
        expect(joined).toContain("重启服务就能生效。");
        expect(joined).not.toContain("const secret");
        expect(joined).not.toContain("console.log");
    });

    it("flushes complete sentences incrementally before newline for low latency", () => {
        const s = new StreamSpeechSanitizer();
        const r1 = s.push("第一句已经说完了。第二句还没");
        expect(r1.text).toBe("第一句已经说完了。");
        const r2 = s.push("说完。");
        expect(r2.text).toBe("第二句还没说完。");
        expect(s.finish().text).toBe("");
    });

    it("strips list prefixes on streaming partial flush and avoids splitting numbered markers", () => {
        const s = new StreamSpeechSanitizer();
        expect(s.push("1. ").text).toBe("");
        expect(s.push("先检查服务状态。").text).toBe("先检查服务状态。");
        expect(s.push("\n- 第二步重启网关。").text).toBe(" 第二步重启网关。");
        expect(s.finish().text).toBe("");
    });

    it("markSegmentBoundary never emits pure whitespace", () => {
        const s = new StreamSpeechSanitizer();
        expect(s.push("前半句。").text).toBe("前半句。");
        expect(s.markSegmentBoundary()).toBe("");
        expect(s.push("后半句。").text).toBe(" 后半句。");
    });

    it("does not strip numbered markers mid-line after partial flush and detects code blocks arriving on truncation", () => {
        const s = new StreamSpeechSanitizer({ maxChars: 100 });
        const r1 = s.push("今天花了 100 元。2. 明天再看。");
        expect(r1.text).toContain("今天花了 100 元。");
        expect(r1.text).toContain("2. 明天再看。");

        // 同批次截断 + 后续紧跟代码块仍应标出 hasCodeBlock
        const s2 = new StreamSpeechSanitizer({ maxChars: 100 });
        const bigBatch = `${"这是一段很长的文字说明。".repeat(12)}\n\`\`\`ts\nconst x = 1;\n\`\`\``;
        s2.push(bigBatch);
        expect(s2.isTruncated).toBe(true);
        expect(s2.hasCodeBlock).toBe(true);
    });

    it("truncates long spoken output at maxChars with a spoken wrap-up notice", () => {
        const s = new StreamSpeechSanitizer({ maxChars: 100 });
        const longText = "这是一段很长的口头回复内容。".repeat(20);
        const r1 = s.push(longText);
        const r2 = s.finish();
        const spoken = `${r1.text}${r2.text}`;
        expect(s.isTruncated).toBe(true);
        expect(spoken).toContain("其余详细内容请看聊天界面");
        expect(spoken.length).toBeLessThan(150);
    });
});

describe("resampleContinuousStep", () => {
    it("resamples 48kHz -> 16kHz across 128-sample Web Audio quanta with zero NaN and zero sample drift", () => {
        // 3 个 128 样本块 = 384 样本 @ 48kHz → 精确对应 128 样本 @ 16kHz（索引 0, 3, 6, ..., 381）
        let tail = new Float32Array(0);
        let phase = 0;
        const collected: number[] = [];
        for (let block = 0; block < 3; block++) {
            const chunk = new Float32Array(128);
            for (let i = 0; i < 128; i++) chunk[i] = block * 128 + i;
            const res = resampleContinuousStep(tail, phase, chunk, 48000, 16000);
            tail = res.tail;
            phase = res.phase;
            for (const v of res.out) {
                expect(Number.isNaN(v)).toBe(false);
                collected.push(v);
            }
        }
        expect(collected).toHaveLength(128);
        expect(collected[0]).toBe(0);
        expect(collected[1]).toBe(3);
        expect(collected[42]).toBe(126);
        expect(collected[43]).toBe(129);
        expect(collected[127]).toBe(381);
    });

    it("resamples 44.1kHz -> 16kHz cleanly without out-of-bounds NaN", () => {
        let tail = new Float32Array(0);
        let phase = 0;
        let total = 0;
        for (let block = 0; block < 20; block++) {
            const chunk = new Float32Array(128);
            for (let i = 0; i < 128; i++) chunk[i] = Math.sin((block * 128 + i) * 0.05);
            const res = resampleContinuousStep(tail, phase, chunk, 44100, 16000);
            tail = res.tail;
            phase = res.phase;
            for (const v of res.out) expect(Number.isFinite(v)).toBe(true);
            total += res.out.length;
        }
        // 2560 / (44100/16000) ≈ 928.8
        expect(total).toBeGreaterThanOrEqual(927);
        expect(total).toBeLessThanOrEqual(929);
    });
});
