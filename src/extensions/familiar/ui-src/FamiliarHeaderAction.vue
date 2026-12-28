<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from "vue";
import { defineVueExtensionView, pickLocaleText, useHostContext } from "@seedagent/sdk/ui";
import FamiliarAvatar from "./FamiliarAvatar.vue";
import FamiliarPanel from "./FamiliarPanel.vue";
import { useFamiliarStore } from "./familiar-store.js";

defineProps<{ mobile?: boolean }>();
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
        hideHeader: true,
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
    <div v-if="isFamiliarSession" :class="mobile ? 'familiar-mobile-top' : 'contents'">
    <div :class="mobile ? 'familiar-mobile-heading flex flex-col items-center' : 'contents'">
    <button
        type="button"
        class="btn btn-ghost btn-circle relative"
        :class="mobile ? 'size-18 shrink-0 p-0' : 'btn-sm'"
        :title="tr('打开陪伴精灵面板', 'Open Familiar panel')"
        :aria-label="tr('打开陪伴精灵面板', 'Open Familiar panel') + ' · ' + (config?.name || 'Dot')"
        @click="openFamiliarDrawer"
    >
        <FamiliarAvatar
            :avatar-id="config?.avatarId"
            :custom-avatar="config?.customAvatar"
            size="sm"
            :style="mobile ? { width: '72px', height: '72px' } : undefined"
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
        <span v-if="mobile" class="max-w-full truncate rounded-full px-2 py-0.5 text-sm font-semibold">{{ config?.name || 'Dot' }}</span>
    </div>
    </div>
</template>

<style scoped>
.familiar-mobile-top { position: relative; height: 0; pointer-events: none; }
.familiar-mobile-top::before {
    content: "";
    position: absolute;
    z-index: -1;
    inset: -48px 0 auto;
    height: 136px;
    background: linear-gradient(to bottom, color-mix(in srgb, var(--color-base-100) 90%, transparent), transparent);
}
.familiar-mobile-heading { position: absolute; inset-inline: 0; top: -40px; z-index: 10; pointer-events: none; }
.familiar-mobile-heading > button { pointer-events: auto; }
.familiar-mobile-heading > span { margin-top: -4px; background: color-mix(in srgb, var(--color-base-300) 84%, transparent); }
@media (max-width: 383px) {
    .familiar-mobile-heading { top: -8px; }
}
</style>