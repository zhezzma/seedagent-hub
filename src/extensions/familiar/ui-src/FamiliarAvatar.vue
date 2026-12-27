<script setup lang="ts">
import { computed } from "vue";
import type { FamiliarAvatarId } from "../types.js";
import { getAvatarPreset } from "./avatars.js";

const props = withDefaults(
    defineProps<{
        avatarId?: FamiliarAvatarId | string;
        customAvatar?: string;
        size?: "xs" | "sm" | "md" | "lg" | "xl";
        rounded?: boolean;
    }>(),
    {
        avatarId: "owl",
        size: "md",
        rounded: true,
    },
);

const sizeClass = computed(() => {
    switch (props.size) {
        case "xs":
            return "w-5 h-5";
        case "sm":
            return "w-7 h-7";
        case "lg":
            return "w-14 h-14";
        case "xl":
            return "w-20 h-20";
        default:
            return "w-10 h-10";
    }
});

const preset = computed(() => getAvatarPreset(props.avatarId));
const avatarId = "familiar-" + Array.from(crypto.getRandomValues(new Uint32Array(4)), n => n.toString(16)).join("-");
const svg = computed(() => preset.value.svg.replaceAll("avatar-gradient-", `${avatarId}-gradient-`));
const isCustom = computed(() => props.avatarId === "custom" && Boolean(props.customAvatar));
</script>

<template>
    <div
        class="inline-flex items-center justify-center overflow-hidden shrink-0 select-none"
        :class="[sizeClass, rounded ? 'rounded-2xl' : 'rounded-none']"
    >
        <img
            v-if="isCustom"
            :src="customAvatar"
            alt="Familiar Avatar"
            class="w-full h-full object-cover"
        />
        <span
            v-else
            class="familiar-preset w-full h-full flex items-center justify-center [&>svg]:w-full [&>svg]:h-full"
            v-html="svg"
        />
    </div>
</template>

<style scoped>
.familiar-preset :deep(.familiar-figure) {
    transform-box: fill-box;
    transform-origin: center;
    animation: familiar-breathe 4.8s ease-in-out infinite;
}
.familiar-preset :deep(.familiar-eyes) {
    transform-box: fill-box;
    transform-origin: center;
    animation: familiar-blink 5.4s ease-in-out infinite;
}
@keyframes familiar-breathe {
    0%, 100% { transform: translateY(0) scale(1); }
    50% { transform: translateY(-2.5%) scale(1.012); }
}
@keyframes familiar-blink {
    0%, 42%, 48%, 90%, 96%, 100% { transform: scaleY(1); }
    45%, 93% { transform: scaleY(.12); }
}
@media (prefers-reduced-motion: reduce) {
    .familiar-preset :deep(.familiar-figure), .familiar-preset :deep(.familiar-eyes) { animation: none; }
}
</style>
