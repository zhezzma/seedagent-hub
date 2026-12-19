<script setup lang="ts">
import { computed, ref } from "vue";
import { BellIcon, BellSlashIcon } from "@heroicons/vue/24/outline";
import { pickLocaleText, useHostContext } from "@seedagent/sdk/ui";
import { getNotifyStore } from "./notify-toggle";

const props = defineProps<{
    sessionKey?: string;
    agentId?: string;
}>();

const ctx = useHostContext();
const store = getNotifyStore(ctx);
const loading = ref(false);

const isSession = computed(() => Boolean(props.sessionKey));
const enabled = computed(() => (props.sessionKey ? Boolean(store.enabledBySession.value[props.sessionKey]) : false));

const title = computed(() => {
    const label = pickLocaleText(ctx.locale, { zh: "通知", en: "Notifications" });
    const stateText = enabled.value
        ? pickLocaleText(ctx.locale, { zh: "已启用", en: "Enabled" })
        : pickLocaleText(ctx.locale, { zh: "已禁用", en: "Disabled" });
    return `${label}: ${stateText}`;
});

async function toggleNotify() {
    const sessionId = props.sessionKey;
    const agentId = props.agentId || "";
    if (!sessionId || loading.value) return;
    const nextEnabled = !enabled.value;
    loading.value = true;
    try {
        const query = agentId ? `?agentId=${encodeURIComponent(agentId)}` : "";
        const res = await ctx.api.ext<{ enabled?: boolean }>(
            `/settings/sessions/${encodeURIComponent(sessionId)}${query}`,
            { method: "POST", body: { enabled: nextEnabled } },
        );
        store.setEnabled(sessionId, Boolean(res?.enabled));
    } catch {
        // Keep server truth on failure
    } finally {
        loading.value = false;
    }
}
</script>

<template>
    <button
        v-if="isSession"
        type="button"
        class="btn btn-ghost btn-circle btn-xs"
        :class="{ 'text-primary': enabled }"
        :disabled="loading"
        :title="title"
        @click="toggleNotify"
    >
        <BellIcon v-if="enabled" class="h-5 w-5" />
        <BellSlashIcon v-else class="h-5 w-5" />
    </button>
</template>
