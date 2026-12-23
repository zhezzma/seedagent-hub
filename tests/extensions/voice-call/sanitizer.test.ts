import { describe, expect, it } from "vitest";
import { cleanInlineMarkdown, StreamSpeechSanitizer } from "@/extensions/voice-call/speech-sanitizer.js";
import { resampleContinuousStep } from "@/extensions/voice-call/ui-src/audio-io.js";
import {
    clampX,
    clampY,
    resolveDockedPosition,
    snapToNearestEdge,
} from "@/extensions/voice-call/ui-src/dock-drag.js";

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

describe("dock-drag edge snapping", () => {
    const mobileRect = {
        viewportWidth: 390,
        viewportHeight: 844,
        boxWidth: 50,
        boxHeight: 196,
    };

    it("snaps to left or right edge based on capsule center relative to viewport midpoint", () => {
        // 中心 120 + 25 = 145 < 195 → 贴左边缘
        const left = snapToNearestEdge(120, 300, mobileRect);
        expect(left).toEqual({ side: "left", x: 10, y: 300 });

        // 中心 200 + 25 = 225 >= 195 → 贴右边缘 (390 - 50 - 10 = 330)
        const right = snapToNearestEdge(200, 300, mobileRect);
        expect(right).toEqual({ side: "right", x: 330, y: 300 });
    });

    it("docks against the middle content area with unequal sidebars", () => {
        const pc = { ...mobileRect, viewportWidth: 1440, viewportHeight: 900,
            leftInset: 74, rightInset: 410 };
        expect(clampX(-100, pc)).toBe(74);
        expect(clampX(5000, pc)).toBe(980);
        // 内容区中线偏左，窗口中线不能代表最近的停靠边。
        expect(snapToNearestEdge(600, 300, pc)).toEqual({ side: "right", x: 980, y: 300 });
        expect(snapToNearestEdge(500, 300, pc)).toEqual({ side: "left", x: 74, y: 300 });
        const closedPanel = { ...pc, rightInset: 10 };
        expect(resolveDockedPosition({ side: "right", yRatio: 0.4 }, closedPanel))
            .toEqual({ side: "right", x: 1380, y: 360 });
        expect(resolveDockedPosition({ side: "left", yRatio: 0.4 }, { ...pc, leftInset: 298 }).x).toBe(298);
    });

    it("clamps coordinates inside safe viewport bounds and re-snaps cleanly on resize", () => {
        expect(clampX(-50, mobileRect)).toBe(10);
        expect(clampX(999, mobileRect)).toBe(330);
        expect(clampY(-20, mobileRect)).toBe(72);
        expect(clampY(999, mobileRect)).toBe(844 - 196 - 96);

        // 桌面宽屏切到窄屏仍维持停靠边与安全纵向范围
        const desktop = resolveDockedPosition({ side: "right", yRatio: 0.5 }, {
            viewportWidth: 1440,
            viewportHeight: 900,
            boxWidth: 50,
            boxHeight: 196,
        });
        expect(desktop).toEqual({ side: "right", x: 1380, y: 450 });

        const shrunk = resolveDockedPosition({ side: "right", yRatio: 0.95 }, mobileRect);
        expect(shrunk.side).toBe("right");
        expect(shrunk.x).toBe(330);
        expect(shrunk.y).toBe(844 - 196 - 96);

        // 软键盘弹出导致超矮视口（vh=240 < 72+196）时自动收缩 topInset，防止胶囊底部裁出可视区
        const shortRect = { viewportWidth: 390, viewportHeight: 240, boxWidth: 50, boxHeight: 196 };
        const shortY = clampY(150, shortRect);
        expect(shortY).toBe(44);
        expect(shortY + shortRect.boxHeight).toBeLessThanOrEqual(shortRect.viewportHeight);

        // iOS 横屏刘海/灵动岛安全区（leftInset/rightInset=54）自动避让
        const notchRect = {
            viewportWidth: 844,
            viewportHeight: 390,
            boxWidth: 50,
            boxHeight: 196,
            leftInset: 54,
            rightInset: 54,
        };
        expect(snapToNearestEdge(10, 120, notchRect).x).toBe(54);
        expect(snapToNearestEdge(780, 120, notchRect).x).toBe(844 - 50 - 54);
    });
});
