<script setup lang="ts">
import { ref, watch } from "vue";
import { UserGroupIcon, StopIcon, EyeIcon, ChevronDownIcon, XMarkIcon } from "@heroicons/vue/24/outline";
import { useHostContext, pickLocaleText } from "@seedagent/sdk/ui";
import {
    barVisible,
    dismissBgBar,
    panelOpen,
    setBgStorageNamespace,
    sortedAgents,
    stopBgAgent,
    syncBgSession,
    toggleBgPanel,
    workingCount,
    type BackgroundAgentEntry,
} from "./bg-store";
import { openSubagentTraceDrawer } from "./trace-helpers";

const props = defineProps<{ sessionKey?: string }>();
const ctx = useHostContext();
const tr = (zh: string, en: string) => pickLocaleText(ctx.locale, { zh, en });

setBgStorageNamespace(ctx.api.getBaseUrl?.());

watch(
    () => props.sessionKey ?? ctx.session.key,
    (k) => syncBgSession(k),
    { immediate: true },
);

const stopping = ref<string | null>(null);

const statusClass = (status: string): string => {
    switch (status) {
        case "working": return "badge-primary";
        case "idle": return "badge-ghost";
        case "completed": return "badge-success badge-outline";
        case "error": return "badge-error badge-outline";
        case "aborted": return "badge-warning badge-outline";
        default: return "badge-ghost";
    }
};

const statusText = (status: string): string => {
    switch (status) {
        case "working": return tr("运行中", "Running");
        case "idle": return tr("空闲", "Idle");
        case "completed": return tr("已完成", "Completed");
        case "error": return tr("出错", "Error");
        case "aborted": return tr("已中止", "Aborted");
        default: return status;
    }
};

const stopAgent = async (name: string) => {
    if (stopping.value) return;
    stopping.value = name;
    try {
        await stopBgAgent(ctx, name);
    } finally {
        stopping.value = null;
    }
};

const openTrace = (agent: BackgroundAgentEntry) => {
    const key = props.sessionKey ?? ctx.session.key;
    if (!key) return;
    openSubagentTraceDrawer(ctx, key, [{
        subagentSessionId: agent.conversationId,
        agent: agent.subagentId,
        bgName: agent.name,
        task: agent.task,
        status: agent.status,
    }], agent.conversationId, true, true);
};
</script>

<template>
    <div v-if="barVisible" class="border-t border-base-300 bg-base-100/40 px-4 py-1 text-xs select-none">
        <div class="mx-auto w-full max-w-3xl">
            <div class="flex items-center gap-1.5 py-0.5">
                <button type="button"
                    class="flex min-w-0 flex-1 items-center gap-1.5 text-left text-base-content/70 hover:text-base-content transition-colors cursor-pointer"
                    :class="{ 'text-primary': workingCount > 0 }"
                    :aria-expanded="panelOpen" @click="toggleBgPanel()">
                    <UserGroupIcon class="h-3.5 w-3.5 shrink-0" />
                    <span class="font-medium whitespace-nowrap">{{ tr("后台子代理", "Background Subagents") }}</span>
                    <span v-if="workingCount > 0" class="text-base-content/40 truncate">
                        · {{ workingCount }} {{ tr("运行中", "running") }}
                    </span>
                    <ChevronDownIcon class="ml-auto h-3.5 w-3.5 shrink-0 transition-transform duration-200"
                        :class="{ 'rotate-180': panelOpen }" />
                </button>
                <button type="button"
                    class="btn btn-ghost btn-xs btn-circle shrink-0 text-base-content/50 hover:text-base-content"
                    :title="tr('隐藏状态条（/bgagents 可恢复）', 'Hide bar (/bgagents to restore)')"
                    @click="dismissBgBar()">
                    <XMarkIcon class="h-3.5 w-3.5" />
                </button>
            </div>
            <div v-if="panelOpen" class="flex flex-col gap-1 pb-1.5 pt-1 max-h-64 overflow-y-auto">
                <div v-for="agent in sortedAgents" :key="agent.name"
                    class="flex items-center gap-2 rounded-lg border border-base-300 bg-base-200 px-2 py-1">
                    <span class="badge badge-xs shrink-0 font-normal" :class="statusClass(agent.status)">
                        {{ statusText(agent.status) }}
                    </span>
                    <span class="min-w-0 flex-1 truncate text-base-content/70"
                        :title="agent.task ? `${agent.name} · ${agent.task}` : agent.name">
                        {{ agent.name }}<template v-if="agent.task"> · {{ agent.task }}</template>
                    </span>
                    <button type="button" @click="openTrace(agent)"
                        class="btn btn-ghost btn-xs btn-circle shrink-0 text-base-content/50 hover:text-base-content"
                        :title="tr('查看执行轨迹', 'View trace')">
                        <EyeIcon class="h-3.5 w-3.5" />
                    </button>
                    <button v-if="agent.status === 'working'" type="button" @click="stopAgent(agent.name)"
                        class="btn btn-ghost btn-xs btn-circle shrink-0 text-base-content/50 hover:text-error"
                        :disabled="stopping !== null"
                        :title="tr('停止', 'Stop')">
                        <StopIcon class="h-3.5 w-3.5" />
                    </button>
                </div>
            </div>
        </div>
    </div>
</template>
