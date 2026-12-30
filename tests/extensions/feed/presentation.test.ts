import { describe, expect, it } from "vitest";
import { presentPosts, summarize } from "../../../src/extensions/feed/ui-src/presentation.js";
import { publicationDate, type FeedPost } from "../../../src/extensions/feed/ui-src/api.js";

const post: FeedPost = { kind:"observation",id: "example", title: "Unity 测试", summary: "用 Unity 测试场景。", source: "Fixture",
    url: "https://github.com/example/project", reason: "Test", publishedAt: null, dateOnly: false, collectedAt: 0, favorite: false };

describe("Feed presentation", () => {
    it("shows calendar dates unchanged across zones and never shows collection time as publication",()=>{
        const item={...post,publishedAt:Date.parse("2020-02-29"),dateOnly:true};
        expect(publicationDate(item,"America/New_York")).toBe("2020-02-29");
        expect(publicationDate(item,"Asia/Shanghai")).toBe("2020-02-29");
        expect(publicationDate({...item,dateOnly:false},"America/New_York")).toContain("19:00");
        expect(publicationDate(post,"Asia/Shanghai")).toBe("未知");
    });
    it("keeps short summaries plain without inline source links", () => {
        const [entry] = presentPosts([post]);
        expect(entry).toMatchObject({ copy: "用 Unity 测试场景。", shortened: false });
        expect(entry.url).toBe("https://github.com/example/project");
    });

    it("cuts long summaries near the reference length without changing the original", () => {
        const head = "这是一段用于检查版式长度的简报。".repeat(5);
        const summary = head + "不应该出现在列表末尾的说明。" + "详细的阅读内容。".repeat(20);
        const [entry] = presentPosts([{ ...post, summary }]);
        expect(summarize(summary)).toEqual({ copy: head, shortened: true });
        expect(entry).toMatchObject({ copy: head, shortened: true });
        expect(entry.item.summary).toBe(summary);
        const emojis = summarize("😺".repeat(93));
        expect(emojis.copy).toBe("😺".repeat(88) + "…");
    });

    it("does not repeat post glyphs even when every entry has the same source and topic", () => {
        const posts = Array.from({ length: 20 }, (_, i) => ({ ...post, id: `same-${i}` }));
        const entries = presentPosts(posts);
        expect(new Set(entries.map(entry => entry.icon)).size).toBe(posts.length);
        expect(new Set(entries.map(entry => entry.color)).size).toBeGreaterThan(1);
        expect(presentPosts(posts).map(entry => entry.icon)).toEqual(entries.map(entry => entry.icon));
    });
});
