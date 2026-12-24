<script setup lang="ts">
import PortPanel from "./PortPanel.vue";
defineProps<{ agentId: string; active: boolean }>();
</script>
<template>
    <div class="h-full w-full min-h-0 min-w-0 flex flex-col">
        <PortPanel v-if="active" :key="agentId" :agent-id="agentId" />
    </div>
</template>
