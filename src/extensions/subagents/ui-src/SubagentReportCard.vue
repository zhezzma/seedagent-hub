<script setup lang="ts">
import { computed, ref } from "vue";
import {
    CheckCircleIcon,
    ExclamationCircleIcon,
    EyeIcon,
    ChevronDownIcon,
    ChevronRightIcon,
} from "@heroicons/vue/24/outline";
import { useHostContext, pickLocaleText, MarkdownRenderer } from "@seedagent/sdk/ui";
import { openSubagentTraceDrawer } from "./trace-helpers";

interface SubagentReportData {
    name?: string;
    subagentId?: string;
    conversationId?: string;
    status?: "completed" | "error";
    inputSummary?: string;
    body?: string;
}

const props = defineProps<{
    customType?: string;
    data?: SubagentReportData | null;
}>();

const ctx = useHostContext();
const tr = (zh: string, en: string) => pickLocaleText(ctx.locale, { zh, en });

const open = ref(false);
const name = computed(() => props.data?.name || "subagent");
const status = computed(() => props.data?.status ?? "completed");
const bodyText = computed(() => {
    const parts: string[] = [];
    if (props.data?.inputSummary) {
        parts.push(`> ${tr("本轮输入", "Input")}: ${props.data.inputSummary}`);
    }
    if (props.data?.body) {
        parts.push(props.data.body);
    }
    return parts.join("\n\n");
});

function openTrace() {
    const key = ctx.session.key;
    const convId = props.data?.conversationId;
    if (!key || !convId) return;
    openSubagentTraceDrawer(ctx, key, [{
        subagentSessionId: convId,
        agent: props.data?.subagentId || name.value,
        bgName: name.value,
        status: status.value,
    }], convId, true, true);
}
</script>

<template>
    <div class="card bg-base-200 overflow-hidden my-1">
        <div class="flex items-center gap-2 px-3 py-2 select-none text-sm"
            :class="{ 'cursor-pointer': Boolean(bodyText) }"
            @click="bodyText && (open = !open)">
            <div class="flex-none">
                <ExclamationCircleIcon v-if="status === 'error'" class="w-5 h-5 text-error" />
                <CheckCircleIcon v-else class="w-5 h-5 text-success" />
            </div>
            <div class="flex-1 min-w-0 break-words font-medium text-base-content/80 flex items-center gap-2 flex-wrap">
                <span>{{ tr("子代理回报", "Subagent Report") }}</span>
                <span class="badge badge-sm badge-ghost font-mono">{{ name }}</span>
                <span v-if="status === 'error'" class="badge badge-sm badge-error badge-outline">{{ tr("出错", "Error") }}</span>
                <span v-else class="badge badge-sm badge-success badge-outline">{{ tr("已完成", "Completed") }}</span>
            </div>
            <button v-if="data?.conversationId" type="button" @click.stop="openTrace"
                class="btn btn-ghost btn-xs btn-circle shrink-0"
                :title="tr('查看子代理轨迹', 'View subagent trace')">
                <EyeIcon class="h-3.5 w-3.5" />
            </button>
            <div v-if="bodyText" class="flex-none text-base-content/50">
                <ChevronDownIcon v-if="open" class="w-4 h-4" />
                <ChevronRightIcon v-else class="w-4 h-4" />
            </div>
        </div>
        <div v-if="open && bodyText" class="px-3 py-2 pt-0 text-sm opacity-90">
            <MarkdownRenderer :content="bodyText" />
        </div>
    </div>
</template>
