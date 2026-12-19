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
import { useHostContext, pickLocaleText } from "@seedagent/sdk/ui";
import {
    extractAgentTraceResults,
    extractSubagentTarget,
    extractSubagentTask,
    formatAgentCardStatusText,
    formatElapsed,
    getStatusIcon,
    getStatusLabel,
    isActiveRowStatus,
    isToolCardAborted,
    normalizeAgentTraceRows,
    openSubagentTraceDrawer,
    sortAgentRows,
    type AgentRowLike,
} from "./trace-helpers";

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

const isOpen = ref(false);
const nowTick = ref(Date.now());
let timer: ReturnType<typeof setInterval> | null = null;

const mode = computed(() => props.details?.mode);
const isBackground = computed(() => mode.value === "background");
const cardAborted = computed(() => props.state === "error" && isToolCardAborted(props.result, props.errorMessage));
const fallbackTask = computed(() => extractSubagentTask(props.args));

const rawRows = computed<AgentRowLike[]>(() => {
    const valid = extractAgentTraceResults(props.details);
    if (valid.length === 0) return [];
    const singleFallbackTask = valid.length === 1 ? fallbackTask.value : "";
    const withTasks = valid.map((r) => {
        const task = (typeof r.task === "string" && r.task.trim()) ? r.task : (singleFallbackTask || undefined);
        return task !== r.task ? { ...r, task } : r;
    });
    return normalizeAgentTraceRows(withTasks, mode.value, props.state, cardAborted.value);
});

const sortedRows = computed(() => sortAgentRows(rawRows.value));
const hasAnyTrace = computed(() => sortedRows.value.some((r) => Boolean(r.subagentSessionId)));
const isRunning = computed(() =>
    props.state === "calling"
    || (!isBackground.value && sortedRows.value.some((r) => isActiveRowStatus(r.status))),
);
const hasDetailsBody = computed(() =>
    Boolean(props.errorMessage)
    || Boolean(props.args && Object.keys(props.args).length > 0)
    || props.result !== undefined,
);
// 有轨迹时点击头部直接开轨迹（不展开 JSON）；无轨迹时允许展开查看参数/结果/错误
const canExpandBody = computed(() => !hasAnyTrace.value && hasDetailsBody.value);
const headerClickable = computed(() => hasAnyTrace.value || canExpandBody.value);

function streamingPreview(text?: string): string {
    if (!text) return "";
    return text.replace(/\s+/g, " ").trim().slice(-140);
}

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
    if (sortedRows.value.length > 0) {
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
        const target = extractSubagentTarget(props.args);
        return ["⏳", `${props.toolName}:`, target, getStatusLabel("pending", ctx.locale)].filter(Boolean).join(" ");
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
        case "interrupted":
            return "text-warning";
        default:
            return "text-base-content/60";
    }
}

function openRowTrace(row?: AgentRowLike) {
    const key = props.details?.sessionId || ctx.session.key;
    if (!key) return;
    openSubagentTraceDrawer(
        ctx,
        key,
        sortedRows.value,
        row?.subagentSessionId,
    );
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

        <!-- 代理进度行清单 -->
        <div v-if="sortedRows.length > 0" class="px-3 pb-2 flex flex-col gap-1 text-xs">
            <div v-for="(row, idx) in sortedRows" :key="row.subagentSessionId || `${row.agent}-${idx}`"
                class="flex flex-col gap-1 min-w-0 rounded-lg bg-base-100/60 border border-base-300/60 px-2.5 py-1.5"
                :class="{ 'cursor-pointer hover:bg-base-100': Boolean(row.subagentSessionId) }"
                @click="row.subagentSessionId && openRowTrace(row)">
                <div class="flex items-center gap-1.5 sm:gap-2 min-w-0">
                    <span class="shrink-0">{{ getStatusIcon(row.status) }}</span>
                    <span v-if="row.bgName" class="badge badge-ghost badge-xs shrink-0 max-w-24 truncate font-normal" :title="row.bgName">
                        {{ row.bgName }}
                    </span>
                    <span class="font-mono font-medium min-w-0 flex-1 sm:flex-initial truncate" :title="row.agent || row.bgName">
                        {{ row.agent || row.bgName }}
                    </span>
                    <span v-if="row.resumedFrom"
                        class="hidden sm:inline-flex badge badge-ghost badge-xs font-mono opacity-70 shrink-0 max-w-28 truncate"
                        :title="tr(`续跑自 ${row.resumedFrom}`, `Resumed from ${row.resumedFrom}`)">
                        ↻ {{ row.resumedFrom }}
                    </span>
                    <span v-if="row.status === 'tool_running' && row.currentTool"
                        class="hidden sm:inline-flex badge badge-ghost badge-xs font-mono shrink-0 max-w-32 truncate"
                        :title="row.currentTool">
                        {{ row.currentTool }}
                    </span>
                    <span v-if="row.task" class="hidden sm:block min-w-0 flex-1 truncate opacity-60" :title="row.task">
                        {{ row.task }}
                    </span>
                    <!-- 右侧固定元信息组：窄屏下保持完整可见，不被长代理名挤出容器 -->
                    <div class="ml-auto flex items-center gap-1.5 shrink-0">
                        <span :class="statusColorClass(row.status)">
                            {{ getStatusLabel(row.status, ctx.locale) }}
                        </span>
                        <span v-if="row.usage?.turns && row.usage.turns > 0"
                            class="badge badge-ghost badge-xs font-mono opacity-70">
                            T{{ row.usage.turns }}
                        </span>
                        <span v-if="row.startedAt && ((state === 'calling' && isActiveRowStatus(row.status)) || row.endedAt)"
                            class="font-mono opacity-50">
                            {{ formatElapsed(row.startedAt, row.endedAt, nowTick) }}
                        </span>
                        <EyeIcon v-if="row.subagentSessionId" class="w-3.5 h-3.5 opacity-50" />
                    </div>
                </div>
                <!-- 移动端副行：承载续跑来源、运行中工具名与任务摘要，避免在窄屏被挤成 0px -->
                <div v-if="row.resumedFrom || (row.status === 'tool_running' && row.currentTool) || row.task"
                    class="sm:hidden flex items-center gap-1.5 min-w-0 pl-5 text-[11px] opacity-65">
                    <span v-if="row.resumedFrom"
                        class="badge badge-ghost badge-xs font-mono shrink-0 max-w-28 truncate"
                        :title="tr(`续跑自 ${row.resumedFrom}`, `Resumed from ${row.resumedFrom}`)">
                        ↻ {{ row.resumedFrom }}
                    </span>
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

        <!-- 无轨迹时可展开查看参数 / 结果 / 错误 -->
        <div v-if="isOpen && canExpandBody" class="px-3 pb-2 pt-0 text-xs space-y-2">
            <div v-if="errorMessage" class="text-error whitespace-pre-wrap">{{ errorMessage }}</div>
            <pre v-if="args && Object.keys(args).length" class="p-2 rounded bg-base-300/50 overflow-x-auto max-h-48">{{ formatJson(args) }}</pre>
            <pre v-if="result" class="p-2 rounded bg-base-300/50 overflow-x-auto max-h-48 whitespace-pre-wrap break-words">{{ formatFallbackResult(result) }}</pre>
        </div>
    </div>
</template>
