<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from "vue";
import { defineVueExtensionView, pickLocaleText, useHostContext } from "@seedagent/sdk/ui";
import FamiliarAvatar from "./FamiliarAvatar.vue";
import FamiliarPanel from "./FamiliarPanel.vue";
import { useFamiliarStore } from "./familiar-store.js";

const ctx = useHostContext();
const tr = (zh: string, en: string) => pickLocaleText(ctx.locale, { zh, en });
const store = useFamiliarStore(ctx);

const panelDrawerView = defineVueExtensionView(FamiliarPanel);

const currentSessionKey = ref<string | undefined>(ctx.session.key);
const config = computed(() => store.state.value?.config);
const isFamiliarSession = computed(() =>
    Boolean(config.value?.sessionId && currentSessionKey.value && currentSessionKey.value === config.value.sessionId),
);
const counts = computed(() => store.state.value?.counts ?? { inProgress: 0, needsAttention: 0, completed: 0, paused: 0 });
const badgeCount = computed(() => counts.value.needsAttention + counts.value.inProgress);

function openFamiliarDrawer() {
    const title = config.value?.name || tr("陪伴精灵", "Familiar");
    ctx.ui.openDrawer({
        id: "familiar-panel-drawer",
        title,
        width: "lg",
        view: panelDrawerView,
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
    <button
        v-if="isFamiliarSession"
        type="button"
        class="btn btn-ghost btn-sm btn-circle relative"
        :title="tr('打开陪伴精灵面板', 'Open Familiar panel')"
        :aria-label="tr('打开陪伴精灵面板', 'Open Familiar panel') + ' · ' + (config?.name || 'Dot')"
        @click="openFamiliarDrawer"
    >
        <FamiliarAvatar
            :avatar-id="config?.avatarId"
            :custom-avatar="config?.customAvatar"
            size="sm"
        />
        <span
            v-if="counts.needsAttention > 0"
            class="absolute -top-0.5 -right-0.5 badge badge-warning badge-xs px-1 text-[10px] font-semibold pointer-events-none"
        >
            {{ counts.needsAttention }}
        </span>
        <span
            v-else-if="badgeCount > 0"
            class="absolute -top-0.5 -right-0.5 badge badge-neutral badge-xs px-1 text-[10px] pointer-events-none"
        >
            {{ badgeCount }}
        </span>
    </button>
</template>