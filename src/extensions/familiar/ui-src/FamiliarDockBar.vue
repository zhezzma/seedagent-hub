<script setup lang="ts">
/**
 * FamiliarDockBar.vue — 聊天输入框上方的精简陪伴精灵活动胶囊（chat-dock 插槽）。
 * 仅在当前处于陪伴精灵隐藏会话且有「需要关注」或「进行中」的活动时显示，点击直接打开抽屉定位到该活动。
 */
import { computed, onBeforeUnmount, onMounted, ref } from "vue";
import { ExclamationCircleIcon, SparklesIcon, ChevronRightIcon } from "@heroicons/vue/24/outline";
import { defineVueExtensionView, pickLocaleText, useHostContext } from "@seedagent/sdk/ui";
import FamiliarPanel from "./FamiliarPanel.vue";
import { useFamiliarStore } from "./familiar-store.js";

const ctx = useHostContext();
const tr = (zh: string, en: string) => pickLocaleText(ctx.locale, { zh, en });
const store = useFamiliarStore(ctx);

const panelDrawerView = defineVueExtensionView(FamiliarPanel);

const currentSessionKey = ref<string | undefined>(ctx.session.key);
const isFamiliarSession = computed(() => {
    const sid = store.state.value?.config?.sessionId;
    return Boolean(store.state.value?.initialized && store.state.value.sessionExists && sid && currentSessionKey.value && currentSessionKey.value === sid);
});
const counts = computed(() => store.state.value?.counts ?? { inProgress: 0, needsAttention: 0, completed: 0, paused: 0 });
const highlightActivity = computed(() => {
    const list = store.state.value?.activities ?? [];
    return (
        list.find((a) => a.status === "needs_attention")
        ?? list.find((a) => a.status === "in_progress")
        ?? null
    );
});
const visible = computed(() => isFamiliarSession.value && (counts.value.needsAttention > 0 || counts.value.inProgress > 0));

function openActivityDrawer(activityId?: string) {
    const title = store.state.value?.config?.name || tr("陪伴精灵", "Familiar");
    ctx.ui.openDrawer({
        id: "familiar-panel-drawer",
        title,
        width: "lg",
        hideHeader: true,
        view: panelDrawerView,
        props: {
            initialTab: "activity",
            initialActivityId: activityId ?? null,
        },
    });
}

let unsubEvent: (() => void) | null = null;
let unsubSession: (() => void) | null = null;

onMounted(() => {
    currentSessionKey.value = ctx.session.key;
    unsubEvent = store.ensureSubscribed(ctx);
    unsubSession = ctx.events.onSessionChange((next) => {
        currentSessionKey.value = next;
    });
    if (!store.state.value) {
        void store.refreshState(ctx, { silent: true });
    }
});

onBeforeUnmount(() => {
    unsubEvent?.();
    unsubEvent = null;
    unsubSession?.();
    unsubSession = null;
});
</script>

<template>
    <div v-if="visible" class="w-full pb-1.5">
        <button
            type="button"
            class="w-full rounded-xl border px-3 py-1.5 flex items-center justify-between gap-2 text-xs transition-colors cursor-pointer"
            :class="counts.needsAttention > 0
                ? 'border-warning/40 bg-warning/10 hover:bg-warning/15 text-base-content'
                : 'border-base-300/80 bg-base-200/70 hover:bg-base-200 text-base-content/85'"
            @click="openActivityDrawer(highlightActivity?.id)"
        >
            <div class="flex items-center gap-2 min-w-0 flex-1">
                <ExclamationCircleIcon
                    v-if="counts.needsAttention > 0"
                    class="w-4 h-4 text-warning shrink-0"
                />
                <SparklesIcon
                    v-else
                    class="w-4 h-4 text-primary shrink-0"
                />
                <span v-if="counts.needsAttention > 0" class="font-medium text-warning shrink-0">
                    {{ tr(`需要关注 ${counts.needsAttention}`, `${counts.needsAttention} needs attention`) }}
                </span>
                <span v-else class="font-medium shrink-0">
                    {{ tr(`进行中 ${counts.inProgress}`, `${counts.inProgress} in progress`) }}
                </span>
                <span v-if="highlightActivity" class="truncate text-base-content/65">
                    · {{ highlightActivity.title }}
                </span>
            </div>
            <ChevronRightIcon class="w-3.5 h-3.5 opacity-60 shrink-0" />
        </button>
    </div>
</template>
