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
            class="w-full h-full flex items-center justify-center [&>svg]:w-full [&>svg]:h-full"
            v-html="preset.svg"
        />
    </div>
</template>
