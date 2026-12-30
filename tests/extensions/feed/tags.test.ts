import { effectScope, nextTick, ref } from "vue";
import { describe, expect, it } from "vitest";
import type { FeedPost } from "../../../src/extensions/feed/types.js";
import { useFeedTags } from "../../../src/extensions/feed/ui-src/tags.js";

const beforeMidnight = Date.parse("2026-12-30T15:59:59Z");
const post = (id: string, tags?: string[], collectedAt = beforeMidnight): FeedPost => ({
    id, tags, collectedAt, kind: "observation", title: id, summary: id, reason: "Test", source: "Example",
    url: "https://example.org/" + id, publishedAt: null, dateOnly: false, favorite: false,
});
function timeline() {
    const posts = ref([post("first", ["Unity", "渲染"]), post("second", ["unity"]), post("legacy")]);
    const enabled = ref(true), now = ref(beforeMidnight), scope = effectScope();
    const filter = scope.run(() => useFeedTags(posts, () => enabled.value, now, () => "Asia/Shanghai"))!;
    return { posts, enabled, now, scope, ...filter };
}

describe("Feed tag filters", () => {
    it("includes legacy posts in All, merges casing and keeps the full tab list while paging", async () => {
        const { posts, tags, selectedTag, visiblePosts, scope } = timeline();
        try {
            expect(visiblePosts.value).toEqual(posts.value);
            expect([...tags.value.values()]).toEqual(["Unity", "渲染"]);
            selectedTag.value = "unity";
            posts.value.push(post("more", ["Unity", "C#"]), post("other", ["C#"]));
            await nextTick();
            expect(visiblePosts.value.map(p => p.id)).toEqual(["first", "second", "more"]);
            expect([...tags.value.values()]).toEqual(["Unity", "渲染", "C#"]);
            selectedTag.value = "";
            expect(visiblePosts.value).toEqual(posts.value);
        } finally { scope.stop(); }
    });
    it("clears the filter when disabled, removed or replaced by untagged data", async () => {
        const { posts, tags, enabled, selectedTag, visiblePosts, scope } = timeline();
        try {
            selectedTag.value = "渲染";
            enabled.value = false;
            expect(visiblePosts.value).toEqual(posts.value);
            await nextTick();
            expect(tags.value.size).toBe(0);
            enabled.value = true;
            expect(selectedTag.value).toBe("");
            selectedTag.value = "渲染";
            posts.value.shift();
            await nextTick();
            expect(selectedTag.value).toBe("");
            expect(tags.value.size).toBe(1);
            posts.value = [post("legacy")];
            await nextTick();
            expect(tags.value.size).toBe(0);
            expect(visiblePosts.value).toEqual(posts.value);
        } finally { scope.stop(); }
    });
    it("resets on Feed-local midnight and new collection dates even if the tag still exists", async () => {
        const { posts, now, selectedTag, visiblePosts, scope } = timeline();
        try {
            selectedTag.value = "unity";
            now.value += 1000;
            await nextTick();
            expect(selectedTag.value).toBe("");
            selectedTag.value = "unity";
            posts.value.unshift(post("today", ["Unity"], now.value));
            await nextTick();
            expect(selectedTag.value).toBe("");
            expect(visiblePosts.value).toEqual(posts.value);
        } finally { scope.stop(); }
    });
});
