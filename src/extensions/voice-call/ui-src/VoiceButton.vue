<script setup lang="ts">
import { computed } from "vue";
import { MicrophoneIcon, PhoneXMarkIcon } from "@heroicons/vue/24/outline";
import { pickLocaleText, useHostContext } from "@seedagent/sdk/ui";
import { useVoiceStore } from "./voice-store";

const ctx = useHostContext();
const store = useVoiceStore(ctx);
const active = computed(() => store.state.value !== "idle");
const title = computed(() =>
    pickLocaleText(ctx.locale, active.value
        ? { zh: "结束语音通话", en: "End voice call" }
        : { zh: "实时语音通话", en: "Real-time voice call" }),
);

function toggle() {
    if (active.value) void store.stop();
    else void store.start();
}
</script>

<template>
    <button
        type="button"
        class="btn btn-ghost btn-sm gap-1 font-normal rounded-full border transition-all"
        :class="active
            ? 'border-error/60 text-error hover:bg-error/10'
            : 'border-base-content/20 hover:border-base-content/40 hover:bg-base-300'"
        :title="title"
        @click="toggle"
    >
        <PhoneXMarkIcon v-if="active" class="h-4 w-4" />
        <MicrophoneIcon v-else class="h-4 w-4" />
        <span class="hidden sm:inline">{{ title }}</span>
    </button>
</template>
