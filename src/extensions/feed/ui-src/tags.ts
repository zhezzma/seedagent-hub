import { computed, ref, watch, type Ref } from "vue";
import type { FeedPost } from "./api";

/** Zoomed viewports report fractional scroll offsets; treat anything within this distance of an edge as reached. */
const EDGE_TOLERANCE = 1;

/**
 * Turn a vertical mouse wheel over the single-row tag bar into horizontal travel.
 * Trackpad sideways gestures (deltaX) and a bar that cannot scroll further that way are left
 * to the browser so the page keeps scrolling vertically instead of swallowing the wheel.
 */
export function wheelToTagScroll(deltaY: number, deltaX: number, scrollLeft: number, scrollWidth: number, clientWidth: number): { scrollLeft: number; preventDefault: boolean } {
    const max = scrollWidth - clientWidth;
    if (deltaX !== 0 || deltaY === 0 || max <= EDGE_TOLERANCE) return { scrollLeft, preventDefault: false };
    if ((deltaY > 0 && scrollLeft >= max) || (deltaY < 0 && scrollLeft <= 0)) return { scrollLeft, preventDefault: false };
    return { scrollLeft: Math.min(max, Math.max(0, scrollLeft + deltaY)), preventDefault: true };
}

/** Which ends of the tag bar still hide tabs; drives the edge fades that hint at more tabs. */
export function tagBarEdges(scrollLeft: number, scrollWidth: number, clientWidth: number): { left: boolean; right: boolean } {
    if (scrollWidth - clientWidth <= EDGE_TOLERANCE) return { left: false, right: false };
    return { left: scrollLeft > EDGE_TOLERANCE, right: scrollLeft < scrollWidth - clientWidth - EDGE_TOLERANCE };
}

/** Filter the loaded timeline, not the paging cursor or posts still behind the new-post banner. */
export function useFeedTags(posts: Ref<FeedPost[]>, showTags: () => boolean, now: Ref<number>, timeZone: () => string | undefined) {
    const selectedTag = ref("");
    const tags = computed(() => {
        const labels = new Map<string, string>();
        if (showTags()) {
            for (const post of posts.value) {
                for (const label of post.tags ?? []) {
                    const key = label.toLowerCase();
                    if (!labels.has(key)) labels.set(key, label);
                }
            }
        }
        return labels;
    });
    // The Feed is a continuous timeline. Reset both at local midnight and when a new
    // collection day replaces the leading day (including on return to a retained page).
    const day = computed(() => new Intl.DateTimeFormat("en-CA", { timeZone: timeZone() }));
    const today = computed(() => day.value.format(now.value));
    const newestDay = computed(() => posts.value.length ? day.value.format(posts.value[0]!.collectedAt) : "");
    watch([today, newestDay], () => { selectedTag.value = ""; });
    watch(tags, labels => {
        if (!labels.has(selectedTag.value)) selectedTag.value = "";
    });
    const visiblePosts = computed(() => {
        const key = selectedTag.value;
        if (!key || !tags.value.has(key)) return posts.value;
        return posts.value.filter(post => post.tags?.some(label => label.toLowerCase() === key));
    });
    return { tags, selectedTag, visiblePosts, today, newestDay };
}
