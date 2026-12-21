import { describe, expect, it } from "vitest";
import { cleanForSpeech, ReplyCollector } from "@/extensions/voice-call/core.js";

describe("cleanForSpeech", () => {
    it("去代码块和 markdown", () => {
        const text = "# 标题\n结果是 **42**，代码：\n```ts\nconst a = 1;\n```\n看 [这里](https://x.y)。";
        expect(cleanForSpeech(text)).toBe("标题 结果是 42，代码： （代码略） 看 这里。");
    });

    it("超长截断并提示看界面", () => {
        const out = cleanForSpeech("好".repeat(400), 300);
        expect(out.length).toBeLessThan(330);
        expect(out).toContain("详情看聊天界面");
    });
});

describe("ReplyCollector", () => {
    it("聚合 message_end 全文", () => {
        const collector = new ReplyCollector();
        collector.handle({ type: "message_end", entry: { model: [{ role: "assistant", content: [{ type: "text", text: "第一句" }] }] } });
        collector.handle({ type: "message_end", entry: { model: [{ role: "assistant", content: "最终回复" }] } });
        expect(collector.text).toBe("最终回复");
    });

    it("忽略非 assistant 消息", () => {
        const collector = new ReplyCollector();
        collector.handle({ type: "message_end", entry: { model: [{ role: "user", content: "问题" }] } });
        expect(collector.text).toBe("");
    });
});
