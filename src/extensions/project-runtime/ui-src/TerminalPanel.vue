<script setup lang="ts">
import { defineVueExtensionView, pickLocaleText, useHostContext } from "@seedagent/sdk/ui";
import TerminalContent from "./TerminalContent.vue";
import { terminalPanelState } from "./panel-state";
const props = defineProps<{ agentId: string; sessionKey?: string; mobile?: boolean; active: boolean }>();
const ctx = useHostContext();
const tr = (zh: string, en: string) => pickLocaleText(ctx.locale, { zh, en });
const state = terminalPanelState(ctx, props.agentId);
const drawerView = defineVueExtensionView(TerminalContent);
function expand() {
    if (state.expanded) return;
    state.expanded = true;
    const onDismiss = () => { state.expanded = false; state.closeExpanded = undefined; };
    state.closeExpanded = ctx.ui.openDrawer({
        id: "project-runtime-terminal-expanded", title: tr("终端", "Terminal"), width: "xl", view: drawerView,
        props: { agentId: props.agentId, sessionKey: props.sessionKey, mobile: Boolean(props.mobile), drawer: true, onDismiss },
    });
}
function collapse() { state.closeExpanded?.(); state.expanded = false; state.closeExpanded = undefined; }
</script>
<template>
    <div class="h-full w-full min-h-0 min-w-0">
    <TerminalContent v-if="active && !state.expanded" :agent-id="agentId" :session-key="sessionKey" :mobile="mobile" :on-expand="expand" />
    <div v-else-if="active && state.expanded" class="h-full min-h-0 flex flex-col items-center justify-center gap-2 p-3 text-center">
        <p class="text-sm text-base-content/65">{{ tr('终端面板已展开。', 'Terminal panel is expanded.') }}</p>
        <button type="button" class="btn btn-sm btn-ghost" @click="collapse">{{ tr('返回侧栏', 'Return to sidebar') }}</button>
    </div>
    </div>
</template>
