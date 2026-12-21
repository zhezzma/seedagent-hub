<script setup lang="ts">
import { computed } from "vue";
import { pickLocaleText, useHostContext } from "@seedagent/sdk/ui";
import { useVoiceStore, type VoiceState } from "./voice-store";

const ctx = useHostContext();
const store = useVoiceStore(ctx);

const LABELS: Record<VoiceState, { zh: string; en: string }> = {
    idle: { zh: "", en: "" },
    connecting: { zh: "连接中…", en: "Connecting…" },
    listening: { zh: "聆听中", en: "Listening" },
    speaking: { zh: "说话中", en: "Speaking" },
    processing: { zh: "处理中…", en: "Processing…" },
};
const label = computed(() => pickLocaleText(ctx.locale, LABELS[store.state.value]));
</script>

<template>
    <div
        v-if="store.state.value !== 'idle'"
        class="flex items-center gap-2 px-3 py-1.5 text-xs text-base-content/70"
    >
        <span class="relative flex h-2 w-2">
            <span class="animate-ping absolute inline-flex h-full w-full rounded-full bg-success opacity-60"></span>
            <span class="relative inline-flex rounded-full h-2 w-2 bg-success"></span>
        </span>
        <span>{{ label }}</span>
        <span v-if="store.lastLine.value" class="truncate opacity-60">{{ store.lastLine.value }}</span>
        <button type="button" class="btn btn-ghost btn-xs ml-auto" @click="store.stop()">
            {{ pickLocaleText(ctx.locale, { zh: "挂断", en: "Hang up" }) }}
        </button>
    </div>
</template>
