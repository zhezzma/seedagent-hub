<script setup lang="ts">
import ExtensionSettingsShell from "./ExtensionSettingsShell.vue";
import VendorInstallCard from "./VendorInstallCard.vue";

withDefaults(
    defineProps<{
        title?: string;
        endpointPrefix?: string;
        description?: string;
    }>(),
    {
        endpointPrefix: "/vendor",
    },
);
</script>

<template>
    <ExtensionSettingsShell hide-save>
        <p v-if="description" class="text-xs text-base-content/70 leading-relaxed">
            {{ description }}
        </p>
        <VendorInstallCard
            :title="title"
            :endpoint-prefix="endpointPrefix"
        />
    </ExtensionSettingsShell>
</template>
