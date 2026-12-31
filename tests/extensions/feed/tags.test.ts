import { effectScope, nextTick, ref } from "vue";
import { describe, expect, it } from "vitest";
import type { FeedPost } from "../../../src/extensions/feed/types.js";
import { tagBarEdges, useFeedTags, wheelToTagScroll } from "../../../src/extensions/feed/ui-src/tags.js";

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

describe("Feed tag bar wheel mapping", () => {
    // A 1000px strip of tabs in a 400px bar: 600px of travel.
    const bar = { scrollWidth: 1000, clientWidth: 400 };
    it("turns a vertical wheel into sideways travel and clamps at both ends", () => {
        expect(wheelToTagScroll(100, 0, 0, bar.scrollWidth, bar.clientWidth)).toEqual({ scrollLeft: 100, preventDefault: true });
        expect(wheelToTagScroll(-100, 0, 300, bar.scrollWidth, bar.clientWidth)).toEqual({ scrollLeft: 200, preventDefault: true });
        expect(wheelToTagScroll(500, 0, 550, bar.scrollWidth, bar.clientWidth)).toEqual({ scrollLeft: 600, preventDefault: true });
        expect(wheelToTagScroll(-500, 0, 200, bar.scrollWidth, bar.clientWidth)).toEqual({ scrollLeft: 0, preventDefault: true });
    });
    it("leaves sideways trackpad gestures and idle wheels to the browser", () => {
        expect(wheelToTagScroll(0, 120, 100, bar.scrollWidth, bar.clientWidth)).toEqual({ scrollLeft: 100, preventDefault: false });
        expect(wheelToTagScroll(80, 30, 100, bar.scrollWidth, bar.clientWidth)).toEqual({ scrollLeft: 100, preventDefault: false });
        expect(wheelToTagScroll(0, 0, 100, bar.scrollWidth, bar.clientWidth)).toEqual({ scrollLeft: 100, preventDefault: false });
    });
    it("does not intercept a bar without overflow so the page keeps scrolling", () => {
        expect(wheelToTagScroll(100, 0, 0, 400, 400)).toEqual({ scrollLeft: 0, preventDefault: false });
        expect(wheelToTagScroll(-100, 0, 0, 300, 400)).toEqual({ scrollLeft: 0, preventDefault: false });
    });
    it("releases the wheel once the requested end is reached", () => {
        expect(wheelToTagScroll(100, 0, 600, bar.scrollWidth, bar.clientWidth)).toEqual({ scrollLeft: 600, preventDefault: false });
        expect(wheelToTagScroll(-100, 0, 0, bar.scrollWidth, bar.clientWidth)).toEqual({ scrollLeft: 0, preventDefault: false });
    });
});

describe("Feed tag bar edge fades", () => {
    it("fades the right edge at the start, both in the middle and the left edge at the end", () => {
        expect(tagBarEdges(0, 1000, 400)).toEqual({ left: false, right: true });
        expect(tagBarEdges(300, 1000, 400)).toEqual({ left: true, right: true });
        expect(tagBarEdges(600, 1000, 400)).toEqual({ left: true, right: false });
    });
    it("shows nothing when every tab fits", () => {
        expect(tagBarEdges(0, 400, 400)).toEqual({ left: false, right: false });
        expect(tagBarEdges(0, 300, 400)).toEqual({ left: false, right: false });
    });
    it("treats fractional zoomed offsets within a pixel of an end as reached", () => {
        expect(tagBarEdges(0.4, 1000, 400)).toEqual({ left: false, right: true });
        expect(tagBarEdges(599.6, 1000, 400)).toEqual({ left: true, right: false });
        expect(tagBarEdges(0, 400.5, 400)).toEqual({ left: false, right: false });
    });
});
