import { computed, ref, watch, type Ref } from "vue";
import type { FeedPost } from "./api";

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
