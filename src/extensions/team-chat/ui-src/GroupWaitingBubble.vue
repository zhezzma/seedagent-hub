<script setup lang="ts">
import { computed, watch } from "vue";
import { useHostContext } from "@seedagent/sdk/ui";
import { formatActiveMembersProgress, syncGroupSession, useGroupStore } from "./group-store";

const props = defineProps<{ sessionKey?: string }>();
const ctx = useHostContext();
const { currentGroupDetail, currentTurnState } = useGroupStore(ctx);

const sessionKey = computed(() => props.sessionKey ?? ctx.session.key);
watch(sessionKey, (key) => {
    syncGroupSession(ctx, key);
}, { immediate: true });

const busy = computed(() => Boolean(currentTurnState.value?.busy));
const memberNameByKey = computed(() => {
    const map = new Map<string, string>();
    for (const m of currentGroupDetail.value?.members ?? []) {
        map.set(m.key, m.name);
    }
    return map;
});

const progressLabel = computed(() =>
    formatActiveMembersProgress(currentTurnState.value, memberNameByKey.value, ctx.locale, "typing"),
);
</script>

<template>
    <div v-if="busy" class="mx-auto w-full max-w-3xl px-4 pb-3 pt-1">
        <div class="flex items-center gap-2 text-xs text-base-content/70">
            <div class="inline-flex items-center gap-2 rounded-2xl bg-base-200/80 border border-base-300/60 px-3.5 py-2 shadow-xs">
                <span class="loading loading-dots loading-xs text-primary shrink-0"></span>
                <span>{{ progressLabel }}</span>
            </div>
        </div>
    </div>
</template>
