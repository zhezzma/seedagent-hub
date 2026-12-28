<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { pickLocaleText, useHostContext } from "@seedagent/sdk/ui";
import { getNotifyStore } from "./notify-store";

const props = defineProps<{
    sessionKey?: string;
    agentId?: string;
}>();

const ctx = useHostContext();
const store = getNotifyStore(ctx);
const loading = ref(false);

const isSession = computed(() => Boolean(props.sessionKey));
const hasState = computed(() => Boolean(props.sessionKey && Object.hasOwn(store.enabledBySession.value, props.sessionKey)));
const enabled = computed(() => (props.sessionKey ? Boolean(store.enabledBySession.value[props.sessionKey]?.enabled) : false));

const label = computed(() => pickLocaleText(ctx.locale, { zh: "通知", en: "Notifications" }));
let readSeq = 0;
watch([() => props.sessionKey, () => props.agentId], async ([sessionId, agentId]) => {
    if (!sessionId) return;
    const seq = ++readSeq;
    const prior = store.enabledBySession.value[sessionId];
    loading.value = true;
    try {
        const query = agentId ? `?agentId=${encodeURIComponent(agentId)}` : "";
        const res = await ctx.api.ext<{ enabled: boolean }>(`/settings/sessions/${encodeURIComponent(sessionId)}${query}`);
        if (seq === readSeq && store.enabledBySession.value[sessionId] === prior) store.setEnabled(sessionId, res.enabled);
    } catch {
        // Keep the latest server event if the read fails.
    } finally {
        if (seq === readSeq) loading.value = false;
    }
}, { immediate: true });
async function toggleNotify(event: Event) {
    const checkbox = event.target as HTMLInputElement;
    const sessionId = props.sessionKey;
    const agentId = props.agentId || "";
    if (!sessionId || loading.value) return;
    const nextEnabled = checkbox.checked;
    const prior = store.enabledBySession.value[sessionId];
    loading.value = true;
    try {
        const query = agentId ? `?agentId=${encodeURIComponent(agentId)}` : "";
        const res = await ctx.api.ext<{ enabled?: boolean }>(
            `/settings/sessions/${encodeURIComponent(sessionId)}${query}`,
            { method: "POST", body: { enabled: nextEnabled } },
        );
        if (store.enabledBySession.value[sessionId] === prior) store.setEnabled(sessionId, Boolean(res?.enabled));
    } catch {
        // Keep server truth on failure
        checkbox.checked = enabled.value;
    } finally {
        loading.value = false;
    }
}
</script>

<template>
    <label v-if="isSession" class="flex items-center justify-between gap-3 text-sm font-semibold">
        <span>{{ label }}</span>
        <input type="checkbox" class="toggle toggle-sm toggle-primary" :aria-label="label"
            :checked="enabled" :disabled="loading || !hasState" @change="toggleNotify" />
    </label>
</template>
