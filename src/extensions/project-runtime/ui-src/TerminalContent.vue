<script setup lang="ts">
import { onBeforeUnmount, onMounted } from "vue";
import { useHostContext } from "@seedagent/sdk/ui";
import TerminalPane from "./TerminalPane.vue";
import { terminalPanelState } from "./panel-state";
const props = defineProps<{ agentId: string; sessionKey?: string; mobile?: boolean; drawer?: boolean; onExpand?: () => void; onDismiss?: () => void }>();
const ctx = useHostContext();
const state = terminalPanelState(ctx, props.agentId);
let offState: (() => void) | undefined;
onMounted(() => {
    if (props.drawer && ctx.state.get().agentId !== props.agentId) { ctx.ui.closeSelf?.(); return; }
    if (props.drawer) offState = ctx.state.onChange(snapshot => {
        if (snapshot.agentId !== props.agentId) ctx.ui.closeSelf?.();
    });
});
onBeforeUnmount(() => { offState?.(); if (props.drawer) props.onDismiss?.(); });
</script>
<template>
    <div class="w-full h-full flex flex-col min-h-0 min-w-0 overflow-hidden">
        <TerminalPane :agent-id="agentId" :session-key="sessionKey" :mobile="Boolean(mobile)" :on-expand="!drawer && !mobile ? onExpand : undefined" v-model:selected-id="state.selectedId" />
    </div>
</template>
