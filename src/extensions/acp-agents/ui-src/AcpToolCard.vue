<script setup lang="ts">
import { computed, onUnmounted, ref, watch } from "vue";
import {
    WrenchScrewdriverIcon,
    CheckCircleIcon,
    ExclamationCircleIcon,
    ChevronDownIcon,
    ChevronRightIcon,
    EyeIcon,
} from "@heroicons/vue/24/outline";
import {
    defineVueExtensionView,
    extractAgentTraceResults,
    extractTraceTarget,
    extractTraceTask,
    formatAgentCardStatusText,
    formatElapsed,
    getStatusIcon,
    getStatusLabel as getTraceStatusLabel,
    isActiveRowStatus,
    isToolCardAborted,
    normalizeAgentTraceRows,
    pickLocaleText,
    sortAgentRows,
    useHostContext,
    type AgentRowLike,
    type TraceDrawerTab,
} from "@seedagent/sdk/ui";
import AcpTraceHeader from "./AcpTraceHeader.vue";

type AcpRowLike = AgentRowLike & {
    thoughtLevel?: string;
    mode?: string;
};

const traceHeaderModule = defineVueExtensionView<{ tab: TraceDrawerTab }>(AcpTraceHeader);

const props = defineProps<{
    toolName: string;
    args?: Record<string, any>;
    result?: any;
    state?: "calling" | "success" | "error";
    errorMessage?: string;
    details?: any;
}>();

const ctx = useHostContext();
const tr = (zh: string, en: string) => pickLocaleText(ctx.locale, { zh, en });
const getStatusLabel = (status?: string) => getTraceStatusLabel(status, ctx.locale);

const isOpen = ref(false);
const nowTick = ref(Date.now());
let timer: ReturnType<typeof setInterval> | null = null;

const mode = computed(() => props.details?.mode);
const cardAborted = computed(() => props.state === "error" && isToolCardAborted(props.result, props.errorMessage));
const fallbackTask = computed(() => extractTraceTask(props.args));

const rawRows = computed<AgentRowLike[]>(() => {
    const valid = extractAgentTraceResults(props.details);
    if (valid.length === 0) return [];
    const sharedTask = fallbackTask.value;
    const withTasks = valid.map((row) => {
        const task = (typeof row.task === "string" && row.task.trim()) ? row.task : (sharedTask || undefined);
        return task !== row.task ? { ...row, task } : row;
    });
    return normalizeAgentTraceRows(withTasks, mode.value, props.state, cardAborted.value);
});

const sortedRows = computed(() => sortAgentRows(rawRows.value));

const hasAnyTrace = computed(() => sortedRows.value.some((r) => Boolean(r.subagentSessionId)));
const isRunning = computed(() =>
    props.state === "calling" || sortedRows.value.some((r) => isActiveRowStatus(r.status)),
);
const hasDetailsBody = computed(() =>
    Boolean(props.errorMessage)
    || Boolean(props.args && Object.keys(props.args).length > 0)
    || props.result !== undefined,
);
const canExpandBody = computed(() => !hasAnyTrace.value && hasDetailsBody.value);
const headerClickable = computed(() => hasAnyTrace.value || canExpandBody.value);

watch(isRunning, (active) => {
    if (timer) {
        clearInterval(timer);
        timer = null;
    }
    if (active) {
        timer = setInterval(() => { nowTick.value = Date.now(); }, 1000);
    }
}, { immediate: true });

onUnmounted(() => {
    if (timer) clearInterval(timer);
});

const headerText = computed(() => {
    if (rawRows.value.length > 0) {
        return formatAgentCardStatusText(
            props.toolName,
            rawRows.value,
            mode.value,
            ctx.locale,
            props.state,
            cardAborted.value,
        );
    }
    if (props.state === "calling") {
        const target = extractTraceTarget(props.args);
        return ["⏳", `${props.toolName}:`, target, getStatusLabel("pending")].filter(Boolean).join(" ");
    }
    if (props.state === "error") {
        return cardAborted.value
            ? tr(`⛔ ${props.toolName} 已中止`, `⛔ ${props.toolName} aborted`)
            : tr(`${props.toolName} 执行失败`, `${props.toolName} failed`);
    }
    return tr(`已调用 ${props.toolName}`, `Used ${props.toolName}`);
});

function statusColorClass(status?: string): string {
    switch (status) {
        case "thinking":
        case "working":
            return "text-info";
        case "tool_running":
            return "text-warning";
        case "completed":
            return "text-success";
        case "error":
            return "text-error";
        case "aborted":
            return "text-warning";
        default:
            return "text-base-content/60";
    }
}

function streamingPreview(text?: string): string {
    if (!text) return "";
    return text.replace(/\s+/g, " ").trim().slice(-140);
}

function openRowTrace(row?: AgentRowLike) {
    const key = props.details?.sessionId || ctx.session.key;
    if (!key) return;
    const valid = sortedRows.value.filter((r) => typeof r.subagentSessionId === "string" && r.subagentSessionId.trim());
    if (!valid.length) return;
    const tabs: TraceDrawerTab[] = valid.map((r) => {
        const acpRow = r as AcpRowLike;
        const subId = r.subagentSessionId!.trim();
        const model = typeof acpRow.model === "string" && acpRow.model.trim() ? acpRow.model.trim() : undefined;
        const thoughtLevel = typeof acpRow.thoughtLevel === "string" && acpRow.thoughtLevel.trim() ? acpRow.thoughtLevel.trim() : undefined;
        const mode = typeof acpRow.mode === "string" && acpRow.mode.trim() ? acpRow.mode.trim() : undefined;
        return {
            id: subId,
            label: r.agent || subId,
            subtitle: r.task,
            status: r.status,
            agentName: r.agent,
            turns: typeof r.usage?.turns === "number" ? r.usage.turns : undefined,
            meta: {
                sessionKey: key,
                subId,
                ...(model ? { model } : {}),
                ...(thoughtLevel ? { thoughtLevel } : {}),
                ...(mode ? { mode } : {}),
            },
        };
    });
    const activeTabId = row?.subagentSessionId?.trim() || tabs[0].id;
    ctx.ui.openTraceDrawer({
        title: tr("ACP 代理执行轨迹", "ACP Agent Trace"),
        tabs,
        activeTabId,
        headerView: traceHeaderModule,
        fetchEntries: async (tabId, offset) => {
            const res = await ctx.api.ext<{ entries?: unknown[]; total?: number; status?: string; done?: boolean }>(
                `/sessions/${encodeURIComponent(key)}/traces/${encodeURIComponent(tabId)}?offset=${offset}`,
                { silent: true },
            );
            return {
                entries: Array.isArray(res?.entries) ? res.entries : [],
                total: typeof res?.total === "number" ? res.total : undefined,
                status: typeof res?.status === "string" ? res.status : undefined,
                done: Boolean(res?.done),
            };
        },
        subscribeDelta: (onDelta, drawerCtx) =>
            (drawerCtx ?? ctx).events.on("ext.acp_trace", (payload: unknown, eventSessionKey?: string) => {
                if (eventSessionKey && eventSessionKey !== key) return;
                const p = payload as {
                    subId?: string;
                    entries?: unknown[];
                    baseOffset?: number;
                    total?: number;
                    status?: string;
                    done?: boolean;
                } | undefined;
                const subId = p?.subId;
                if (!subId) return;
                onDelta(subId, {
                    entries: Array.isArray(p?.entries) ? p.entries : undefined,
                    baseOffset: typeof p?.baseOffset === "number" ? p.baseOffset : undefined,
                    total: typeof p?.total === "number" ? p.total : undefined,
                    status: typeof p?.status === "string" ? p.status : undefined,
                    done: typeof p?.done === "boolean" ? p.done : undefined,
                });
            }),
    });
}

function onHeaderClick() {
    if (hasAnyTrace.value) {
        openRowTrace();
        return;
    }
    if (canExpandBody.value) {
        isOpen.value = !isOpen.value;
    }
}

function formatJson(val: unknown): string {
    try {
        return typeof val === "string" ? val : JSON.stringify(val, null, 2);
    } catch {
        return String(val);
    }
}

function formatFallbackResult(val: unknown): string {
    if (Array.isArray(val)) {
        const texts = val
            .filter((b): b is { type?: string; text?: string } => Boolean(b && typeof b === "object"))
            .filter((b) => b.type === "text" && typeof b.text === "string")
            .map((b) => b.text as string);
        if (texts.length > 0) return texts.join("\n");
    }
    return formatJson(val);
}
</script>

<template>
    <div class="card bg-base-200 overflow-hidden my-1">
        <div class="flex items-center gap-2 px-3 py-2 select-none text-sm"
            :class="{ 'cursor-pointer': headerClickable }"
            @click="onHeaderClick">
            <div class="flex-none">
                <span v-if="state === 'calling'" class="loading loading-spinner loading-xs text-primary"></span>
                <ExclamationCircleIcon v-else-if="state === 'error'" class="w-5 h-5" :class="cardAborted ? 'text-warning' : 'text-error'" />
                <CheckCircleIcon v-else-if="state === 'success'" class="w-5 h-5 text-success" />
                <WrenchScrewdriverIcon v-else class="w-5 h-5 opacity-60" />
            </div>
            <div class="flex-1 min-w-0 break-words font-medium text-base-content/80">
                {{ headerText }}
            </div>
            <button v-if="hasAnyTrace" type="button" @click.stop="openRowTrace()"
                class="btn btn-ghost btn-xs btn-circle shrink-0 text-base-content/60 hover:text-base-content"
                :title="tr('查看执行轨迹', 'View trace')">
                <EyeIcon class="h-4 w-4" />
            </button>
            <div v-if="canExpandBody" class="flex-none text-base-content/50">
                <ChevronDownIcon v-if="isOpen" class="w-4 h-4" />
                <ChevronRightIcon v-else class="w-4 h-4" />
            </div>
        </div>

        <div v-if="sortedRows.length > 0" class="px-3 pb-2 flex flex-col gap-1 text-xs">
            <div v-for="(row, idx) in sortedRows" :key="row.subagentSessionId || `${row.agent}-${idx}`"
                class="flex flex-col gap-1 min-w-0 rounded-lg bg-base-100/60 border border-base-300/60 px-2.5 py-1.5"
                :class="{ 'cursor-pointer hover:bg-base-100': Boolean(row.subagentSessionId) }"
                @click="row.subagentSessionId && openRowTrace(row)">
                <div class="flex items-center gap-1.5 sm:gap-2 min-w-0">
                    <span class="shrink-0">{{ getStatusIcon(row.status) }}</span>
                    <span class="font-mono font-medium min-w-0 flex-1 sm:flex-initial truncate" :title="row.agent">
                        {{ row.agent }}
                    </span>
                    <span v-if="row.status === 'tool_running' && row.currentTool"
                        class="hidden sm:inline-flex badge badge-ghost badge-xs font-mono shrink-0 max-w-32 truncate"
                        :title="row.currentTool">
                        {{ row.currentTool }}
                    </span>
                    <span v-if="row.task" class="hidden sm:block min-w-0 flex-1 truncate opacity-60" :title="row.task">
                        {{ row.task }}
                    </span>
                    <div class="ml-auto flex items-center gap-1.5 shrink-0">
                        <span :class="statusColorClass(row.status)">
                            {{ getStatusLabel(row.status) }}
                        </span>
                        <span v-if="row.startedAt && ((state === 'calling' && isActiveRowStatus(row.status)) || row.endedAt)"
                            class="font-mono opacity-50">
                            {{ formatElapsed(row.startedAt, row.endedAt, nowTick) }}
                        </span>
                        <EyeIcon v-if="row.subagentSessionId" class="w-3.5 h-3.5 opacity-50" />
                    </div>
                </div>
                <div v-if="(row.status === 'tool_running' && row.currentTool) || row.task"
                    class="sm:hidden flex items-center gap-1.5 min-w-0 pl-5 text-[11px] opacity-65">
                    <span v-if="row.status === 'tool_running' && row.currentTool"
                        class="badge badge-ghost badge-xs font-mono shrink-0 max-w-28 truncate"
                        :title="row.currentTool">
                        {{ row.currentTool }}
                    </span>
                    <span v-if="row.task" class="min-w-0 flex-1 truncate" :title="row.task">
                        {{ row.task }}
                    </span>
                </div>
                <div v-if="isActiveRowStatus(row.status) && streamingPreview(row.streamingText)"
                    class="truncate text-[11px] opacity-60 pl-5 font-mono">
                    {{ streamingPreview(row.streamingText) }}
                </div>
                <div v-else-if="row.status === 'error' && row.errorMessage"
                    class="text-[11px] text-error break-words pl-5 line-clamp-2" :title="row.errorMessage">
                    {{ row.errorMessage }}
                </div>
            </div>
        </div>

        <div v-if="isOpen && canExpandBody" class="px-3 pb-2 pt-0 text-xs space-y-2">
            <div v-if="errorMessage" class="text-error whitespace-pre-wrap">{{ errorMessage }}</div>
            <pre v-if="args && Object.keys(args).length" class="p-2 rounded bg-base-300/50 overflow-x-auto max-h-48">{{ formatJson(args) }}</pre>
            <pre v-if="result" class="p-2 rounded bg-base-300/50 overflow-x-auto max-h-48 whitespace-pre-wrap">{{ formatFallbackResult(result) }}</pre>
        </div>
    </div>
</template>
