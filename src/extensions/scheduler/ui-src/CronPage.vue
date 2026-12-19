<script setup lang="ts">
import { computed, onMounted, ref } from "vue";
import { BoltIcon, ListBulletIcon, PencilSquareIcon, PlusIcon, XMarkIcon } from "@heroicons/vue/24/outline";
import { pickLocaleText, useHostContext } from "@seedagent/sdk/ui";
import DeliveryTargetsEditor from "./DeliveryTargetsEditor.vue";
import ExecutionTargetEditor from "./ExecutionTargetEditor.vue";
import {
    mergeExecutionTargetCandidates,
    summarizeDeliveryTargets,
    summarizeExecutionTarget,
    validateCronForm,
    type CronFormState,
    type CronRunLogEntry,
    type SessionSearchCandidate,
    type TaskJob,
} from "./cron-utils";

const ctx = useHostContext();
const L = (zh: string, en: string) => pickLocaleText(ctx.locale, { zh, en });

const jobs = ref<TaskJob[]>([]);
const agents = ref<Array<{ id: string; name: string }>>(
    (ctx.state.get().agents ?? []).map((a) => ({ id: a.id, name: a.name || a.id })),
);
const cachedSessions = ref<SessionSearchCandidate[]>([]);
const loading = ref(false);
const saving = ref(false);
const cronError = ref<string | null>(null);
const logsError = ref<string | null>(null);
const hasHeaderSlot = ref(false);

const jobModalRef = ref<HTMLDialogElement | null>(null);
const logsModalRef = ref<HTMLDialogElement | null>(null);

const defaultForm = (): CronFormState => ({
    name: "",
    description: "",
    executionTarget: { type: "newSession", agentId: "" },
    enabled: true,
    scheduleKind: "cron",
    scheduleAt: "",
    everyAmount: "30",
    everyUnit: "minutes",
    cronExpr: "*/30 * * * *",
    cronTz: "",
    payloadText: "",
    deliveryTargets: [],
    newBranchEachRun: true,
});

const form = ref<CronFormState>(defaultForm());
const editingId = ref<string | null>(null);
const runningJobIds = ref(new Set<string>());
const togglingJobIds = ref(new Set<string>());
const modalError = ref<string | null>(null);
const deliveryValidation = ref({ valid: true, errors: [] as string[] });
const executionTargetValid = ref(true);
const deliveryEditorKey = ref(0);

const logsJob = ref<TaskJob | null>(null);
const logsLoading = ref(false);
const cronRunLogs = ref<CronRunLogEntry[]>([]);

const modalTitle = computed(() => (editingId.value ? L("编辑定时任务", "Edit Schedule") : L("新建定时任务", "New Schedule")));

const formatDate = (ts: number | string | undefined) => {
    if (!ts) return "-";
    return new Date(ts).toLocaleString();
};

const getScheduleDisplay = (job: TaskJob) => {
    if (job.scheduleKind === "cron") return `Cron: ${job.cronExpr}`;
    if (job.scheduleKind === "every") {
        const unitLabel =
            job.everyUnit === "minutes"
                ? L("分钟", "minutes")
                : job.everyUnit === "hours"
                    ? L("小时", "hours")
                    : job.everyUnit === "days"
                        ? L("天", "days")
                        : job.everyUnit;
        return `${L("每隔", "Every")} ${job.everyAmount} ${unitLabel}`;
    }
    if (job.scheduleKind === "at") return `${L("单次", "At")} ${job.scheduleAt}`;
    return "-";
};

const getExecutionTargetSummary = (job: TaskJob) => {
    const target = job.executionTarget;
    const agentName =
        target.type === "newSession" ? agents.value.find((a) => a.id === target.agentId)?.name : undefined;
    const summary = summarizeExecutionTarget(target, agentName);
    return summary.mode === "existingSession"
        ? `${L("复用会话", "Reuse session")}: ${summary.primaryText}`
        : `${L("新建会话", "New session")}: ${summary.primaryText}`;
};

async function loadCron() {
    loading.value = true;
    cronError.value = null;
    try {
        const res = await ctx.api.ext<{ crons?: TaskJob[] }>("/");
        jobs.value = res?.crons || [];
    } catch (err: any) {
        cronError.value = err?.message || String(err);
    } finally {
        loading.value = false;
    }
}

function toSchedulableCandidates(list: ReadonlyArray<Record<string, any>> | undefined): SessionSearchCandidate[] {
    return (list ?? [])
        .filter((s) => s?.capabilities?.schedulable !== false)
        .map((s) => ({
            id: String(s.id),
            name: typeof s.name === "string" ? s.name : undefined,
            agentId: typeof s.agentId === "string" ? s.agentId : undefined,
            agentName: typeof s.agentName === "string" ? s.agentName : undefined,
            sessionCategory: s.sessionCategory === "task" ? ("task" as const) : ("default" as const),
            modified: typeof s.modified === "string" ? s.modified : undefined,
        }));
}

async function loadAgentsAndSessions() {
    try {
        const res = await ctx.api.get<Array<{ id: string; name?: string }>>("/api/agents", { silent: true });
        if (Array.isArray(res)) {
            agents.value = res.map((a) => ({ id: a.id, name: a.name || a.id }));
        }
    } catch {
        // Preserve existing agents fallback on transient network failure
    }
    try {
        const [normal, tasks] = await Promise.all([
            ctx.api.get<{ sessions?: Array<Record<string, any>> }>("/api/sessions?page=1&pageSize=100", { silent: true }).catch(() => null),
            ctx.api.ext<{ sessions?: Array<Record<string, any>> }>("/tasks?page=1&pageSize=100", { silent: true }).catch(() => null),
        ]);
        const merged = toSchedulableCandidates([...(normal?.sessions || []), ...(tasks?.sessions || [])]);
        cachedSessions.value = mergeExecutionTargetCandidates(merged, [], "", Math.max(merged.length, 10));
    } catch {
        cachedSessions.value = [];
    }
}

async function searchSessions(query: string, limit = 10): Promise<SessionSearchCandidate[]> {
    try {
        const res = await ctx.api.get<{ sessions?: Array<Record<string, any>> }>(
            `/api/sessions/search?q=${encodeURIComponent(query)}&limit=${limit}`,
            { silent: true },
        );
        return toSchedulableCandidates(res?.sessions);
    } catch {
        return [];
    }
}

function resetEditors() {
    deliveryValidation.value = { valid: true, errors: [] };
    executionTargetValid.value = true;
    deliveryEditorKey.value += 1;
}

function openAdd() {
    editingId.value = null;
    modalError.value = null;
    form.value = defaultForm();
    if (agents.value.length > 0) {
        form.value.executionTarget = { type: "newSession", agentId: agents.value[0].id };
    }
    resetEditors();
    jobModalRef.value?.showModal();
}

function openEdit(job: TaskJob) {
    editingId.value = job.id;
    modalError.value = null;
    form.value = {
        name: job.name,
        description: job.description || "",
        executionTarget: job.executionTarget || { type: "newSession", agentId: agents.value[0]?.id || "" },
        enabled: job.enabled,
        scheduleKind: job.scheduleKind,
        scheduleAt: job.scheduleAt || "",
        everyAmount: job.everyAmount || "30",
        everyUnit: job.everyUnit || "minutes",
        cronExpr: job.cronExpr || "*/30 * * * *",
        cronTz: job.cronTz || "",
        payloadText: job.payloadText || "",
        deliveryTargets: job.deliveryTargets?.length ? job.deliveryTargets : [],
        newBranchEachRun: job.newBranchEachRun !== false,
    };
    resetEditors();
    jobModalRef.value?.showModal();
}

async function handleSave() {
    const errors = validateCronForm(form.value, deliveryValidation.value.valid, executionTargetValid.value, ctx.locale);
    if (errors.length > 0) {
        modalError.value = errors[0];
        return;
    }
    saving.value = true;
    modalError.value = null;
    try {
        if (editingId.value) {
            const updated = await ctx.api.ext<TaskJob>(`/${encodeURIComponent(editingId.value)}`, {
                method: "PATCH",
                body: { ...form.value },
            });
            const idx = jobs.value.findIndex((j) => j.id === editingId.value);
            if (idx !== -1 && updated) jobs.value[idx] = updated;
        } else {
            const created = await ctx.api.ext<TaskJob>("/", { method: "POST", body: { ...form.value } });
            if (created) jobs.value.push(created);
        }
        jobModalRef.value?.close();
    } catch (err: any) {
        modalError.value = err?.message || String(err);
    } finally {
        saving.value = false;
    }
}

async function handleToggle(job: TaskJob, e: Event) {
    e.stopPropagation();
    if (togglingJobIds.value.has(job.id)) return;
    togglingJobIds.value.add(job.id);
    const nextEnabled = !job.enabled;
    try {
        await ctx.api.ext(`/${encodeURIComponent(job.id)}/${nextEnabled ? "enable" : "disable"}`, { method: "POST", silent: true });
        job.enabled = nextEnabled;
    } catch (err: any) {
        ctx.ui.toast.error(err?.message || String(err));
    } finally {
        togglingJobIds.value.delete(job.id);
    }
}

async function handleRemove(job: TaskJob, e: Event) {
    e.stopPropagation();
    const ok = await ctx.ui.confirm({
        message: L("确定删除该定时任务吗？", "Delete this schedule?"),
        danger: true,
    });
    if (!ok) return;
    try {
        await ctx.api.ext(`/${encodeURIComponent(job.id)}`, { method: "DELETE", silent: true });
        jobs.value = jobs.value.filter((j) => j.id !== job.id);
    } catch (err: any) {
        ctx.ui.toast.error(err?.message || String(err));
    }
}

let logsSeq = 0;

async function loadLogs(jobId: string): Promise<CronRunLogEntry[]> {
    logsError.value = null;
    try {
        const res = await ctx.api.ext<{ logs?: CronRunLogEntry[] }>(`/${encodeURIComponent(jobId)}/logs`, { silent: true });
        return res?.logs || [];
    } catch (err: any) {
        logsError.value = err?.message || String(err);
        return [];
    }
}

async function handleRun(job: TaskJob, e: Event) {
    e.stopPropagation();
    if (runningJobIds.value.has(job.id)) return;
    const ok = await ctx.ui.confirm({ message: L("立即执行该定时任务吗？", "Run this schedule now?") });
    if (!ok) return;
    runningJobIds.value.add(job.id);
    try {
        await ctx.api.ext(`/${encodeURIComponent(job.id)}/run`, { method: "POST", silent: true });
        if (logsJob.value?.id === job.id) {
            const seq = ++logsSeq;
            const logs = await loadLogs(job.id);
            if (seq === logsSeq && logsJob.value?.id === job.id) {
                cronRunLogs.value = logs;
            }
        }
        ctx.ui.toast.success(L("已触发执行", "Triggered"));
    } catch (err: any) {
        ctx.ui.toast.error(err?.message || String(err));
    } finally {
        runningJobIds.value.delete(job.id);
    }
}

async function handleViewLogs(job: TaskJob) {
    const seq = ++logsSeq;
    logsJob.value = job;
    logsLoading.value = true;
    logsModalRef.value?.showModal();
    try {
        const logs = await loadLogs(job.id);
        if (seq === logsSeq) {
            cronRunLogs.value = logs;
        }
    } finally {
        if (seq === logsSeq) {
            logsLoading.value = false;
        }
    }
}

onMounted(() => {
    hasHeaderSlot.value = ctx.ui.hasHeaderSlot();
    void loadCron();
    void loadAgentsAndSessions();
});
</script>

<template>
    <div class="flex flex-col h-full">
        <Teleport v-if="hasHeaderSlot" to="#seed-ext-route-actions">
            <button
                type="button"
                class="btn btn-ghost btn-circle btn-xs"
                :title="L('新建任务', 'New Schedule')"
                @click="openAdd"
            >
                <PlusIcon class="w-5 h-5" />
            </button>
        </Teleport>

        <div class="flex-1 overflow-y-auto p-4 md:p-6">
            <div class="mx-auto space-y-6 w-full">
                <div v-if="!hasHeaderSlot" class="flex items-center justify-end">
                    <button type="button" class="btn btn-primary btn-sm gap-1" @click="openAdd">
                        <PlusIcon class="w-4 h-4" />
                        {{ L("新建任务", "New Schedule") }}
                    </button>
                </div>

                <div>
                    <div v-if="cronError" class="alert alert-error mb-4 flex items-center justify-between gap-3">
                        <span class="text-sm">{{ cronError }}</span>
                        <button type="button" class="btn btn-xs btn-ghost" @click="loadCron">
                            {{ L("重试", "Retry") }}
                        </button>
                    </div>
                    <p v-if="loading && jobs.length === 0" class="text-center py-8 opacity-50">
                        {{ L("加载中...", "Loading...") }}
                    </p>
                    <div v-else-if="!loading && !cronError && jobs.length === 0" class="text-center py-12 opacity-50">
                        <div class="text-6xl mb-4">💤</div>
                        <p>{{ L("暂无定时任务", "No scheduled tasks") }}</p>
                        <button type="button" class="btn btn-link" @click="openAdd">
                            {{ L("立即创建一个", "Create one") }}
                        </button>
                    </div>

                    <div v-else class="grid gap-4 grid-cols-1 md:grid-cols-2 xl:grid-cols-3">
                        <div
                            v-for="job in jobs"
                            :key="job.id"
                            class="card bg-base-200 shadow-sm border border-base-300 cursor-pointer hover:border-primary transition-colors hover:shadow-md group h-full"
                            @click="handleViewLogs(job)"
                        >
                            <div class="card-body p-3 sm:p-4">
                                <div class="flex items-center justify-between gap-2">
                                    <div class="flex items-center gap-2 min-w-0">
                                        <button
                                            type="button"
                                            class="btn btn-xs btn-ghost tooltip tooltip-top"
                                            :class="job.enabled ? 'text-success' : 'text-base-content opacity-50'"
                                            :disabled="togglingJobIds.has(job.id)"
                                            :data-tip="job.enabled ? L('点击禁用', 'Click to disable') : L('点击启用', 'Click to enable')"
                                            @click="handleToggle(job, $event)"
                                        >
                                            <div
                                                class="w-2 h-2 rounded-full"
                                                :class="job.enabled ? 'bg-success' : 'bg-base-content/30'"
                                            ></div>
                                        </button>
                                        <h4 class="font-bold text-base truncate">{{ job.name }}</h4>
                                    </div>
                                    <div
                                        class="badge badge-sm font-mono shrink-0"
                                        :class="{
                                            'badge-neutral': job.scheduleKind === 'cron',
                                            'badge-primary': job.scheduleKind === 'every',
                                            'badge-secondary': job.scheduleKind === 'at',
                                        }"
                                    >
                                        {{ job.scheduleKind }}
                                    </div>
                                </div>

                                <div class="text-xs opacity-60 truncate pl-6 -mt-1">{{ getScheduleDisplay(job) }}</div>

                                <div class="flex flex-col gap-2 mt-3 text-xs opacity-70">
                                    <p class="line-clamp-2">{{ job.description || L("无描述", "No description") }}</p>
                                    <p class="truncate">{{ getExecutionTargetSummary(job) }}</p>
                                    <p class="truncate">
                                        {{ L("投递目标", "Delivery") }}: {{ summarizeDeliveryTargets(job.deliveryTargets || [], ctx.locale) }}
                                    </p>

                                    <div class="flex items-center justify-between pt-2 border-t border-base-300">
                                        <span class="opacity-50">{{ job.createdAt ? formatDate(job.createdAt) : "" }}</span>
                                        <div class="flex items-center gap-1">
                                            <button
                                                type="button"
                                                class="btn btn-xs btn-ghost border-base-content/20"
                                                :disabled="runningJobIds.has(job.id)"
                                                :title="L('立即运行', 'Run Now')"
                                                @click="handleRun(job, $event)"
                                            >
                                                <span v-if="runningJobIds.has(job.id)" class="loading loading-spinner loading-xs"></span>
                                                <BoltIcon v-else class="w-3.5 h-3.5" />
                                            </button>
                                            <button
                                                type="button"
                                                class="btn btn-xs btn-ghost"
                                                :title="L('编辑', 'Edit')"
                                                @click.stop="openEdit(job)"
                                            >
                                                <PencilSquareIcon class="w-3.5 h-3.5" />
                                            </button>
                                            <button
                                                type="button"
                                                class="btn btn-xs btn-ghost text-error/50 hover:text-error"
                                                :title="L('删除', 'Delete')"
                                                @click="handleRemove(job, $event)"
                                            >
                                                <XMarkIcon class="w-3.5 h-3.5" />
                                            </button>
                                        </div>
                                    </div>
                                </div>
                            </div>
                        </div>
                    </div>
                </div>
            </div>
        </div>

        <dialog ref="jobModalRef" class="modal">
            <div class="modal-box w-full max-w-2xl">
                <form method="dialog">
                    <button class="btn btn-sm btn-circle btn-ghost absolute right-2 top-2">✕</button>
                </form>
                <h3 class="font-bold text-lg mb-6 text-center">{{ modalTitle }}</h3>

                <div class="space-y-4 max-h-[70vh] overflow-y-auto px-1">
                    <div class="flex flex-col gap-1 w-full">
                        <label class="label">
                            <span class="label-text">{{ L("任务名称", "Name") }} <span class="text-error">*</span></span>
                        </label>
                        <input v-model="form.name" type="text" class="input input-bordered w-full" />
                    </div>

                    <div class="flex flex-col gap-1 w-full">
                        <label class="label"><span class="label-text">{{ L("描述", "Description") }}</span></label>
                        <input v-model="form.description" type="text" class="input input-bordered w-full" />
                    </div>

                    <ExecutionTargetEditor
                        :key="deliveryEditorKey"
                        v-model="form.executionTarget"
                        :agents="agents"
                        :cached-candidates="cachedSessions"
                        :remote-search="searchSessions"
                        @validity-change="executionTargetValid = $event"
                    />

                    <div class="flex flex-col gap-1">
                        <label class="label"><span class="label-text">{{ L("调度方式", "Schedule Type") }}</span></label>
                        <div class="join w-full">
                            <input
                                class="join-item btn flex-1"
                                type="radio"
                                name="schedule-kind"
                                :aria-label="L('周期', 'Every')"
                                :checked="form.scheduleKind === 'every'"
                                @change="form.scheduleKind = 'every'"
                            />
                            <input
                                class="join-item btn flex-1"
                                type="radio"
                                name="schedule-kind"
                                aria-label="Cron"
                                :checked="form.scheduleKind === 'cron'"
                                @change="form.scheduleKind = 'cron'"
                            />
                            <input
                                class="join-item btn flex-1"
                                type="radio"
                                name="schedule-kind"
                                :aria-label="L('定时', 'At')"
                                :checked="form.scheduleKind === 'at'"
                                @change="form.scheduleKind = 'at'"
                            />
                        </div>
                    </div>

                    <div v-if="form.scheduleKind === 'every'" class="flex gap-2">
                        <div class="flex flex-col gap-1 flex-1">
                            <label class="label">
                                <span class="label-text">{{ L("间隔数值", "Interval") }} <span class="text-error">*</span></span>
                            </label>
                            <input v-model="form.everyAmount" type="number" class="input input-bordered w-full" />
                        </div>
                        <div class="flex flex-col gap-1 flex-1">
                            <label class="label"><span class="label-text">{{ L("单位", "Unit") }}</span></label>
                            <select v-model="form.everyUnit" class="select select-bordered w-full">
                                <option value="minutes">{{ L("分钟", "Minutes") }}</option>
                                <option value="hours">{{ L("小时", "Hours") }}</option>
                                <option value="days">{{ L("天", "Days") }}</option>
                            </select>
                        </div>
                    </div>

                    <div v-if="form.scheduleKind === 'cron'" class="flex flex-col gap-1 w-full">
                        <label class="label">
                            <span class="label-text">Cron <span class="text-error">*</span></span>
                        </label>
                        <input v-model="form.cronExpr" type="text" class="input input-bordered w-full font-mono" placeholder="*/30 * * * *" />
                        <span class="text-xs text-base-content/50">
                            {{ L("标准 5 段 Cron 表达式（分 时 日 月 周），例如 0 9 * * * 表示每天 09:00", "Standard 5-field cron expression (min hour dom mon dow), e.g. 0 9 * * * for daily at 09:00") }}
                        </span>
                    </div>

                    <div v-if="form.scheduleKind === 'at'" class="flex flex-col gap-1 w-full">
                        <label class="label">
                            <span class="label-text">{{ L("执行时间", "Run At") }} <span class="text-error">*</span></span>
                        </label>
                        <input v-model="form.scheduleAt" type="datetime-local" class="input input-bordered w-full" />
                    </div>

                    <div class="flex flex-col gap-1 w-full">
                        <label class="label"><span class="label-text">{{ L("任务提示词", "Prompt") }}</span></label>
                        <textarea
                            v-model="form.payloadText"
                            class="textarea textarea-bordered h-24 w-full"
                            :placeholder="L('输入触发时发送给智能体的指令内容', 'Instruction sent to the agent when triggered')"
                        ></textarea>
                    </div>

                    <div v-if="form.executionTarget.type === 'existingSession'" class="flex flex-col gap-1">
                        <label class="label cursor-pointer justify-start gap-3">
                            <span class="label-text">{{ L("每次执行前开启新分支（清空上下文）", "Start new branch each run") }}</span>
                            <input v-model="form.newBranchEachRun" type="checkbox" class="toggle toggle-primary" />
                        </label>
                        <span class="text-xs text-base-content/50">
                            {{ L("开启后每次触发都会从会话起点分叉，避免历史轮次持续累积上下文", "Forks a fresh branch on every trigger to prevent unbounded context growth") }}
                        </span>
                    </div>

                    <DeliveryTargetsEditor
                        :key="deliveryEditorKey"
                        v-model="form.deliveryTargets"
                        @validation-change="deliveryValidation = $event"
                    />

                    <div class="flex flex-col gap-1">
                        <label class="label cursor-pointer justify-start gap-3">
                            <span class="label-text">{{ L("启用任务", "Enable Schedule") }}</span>
                            <input v-model="form.enabled" type="checkbox" class="toggle toggle-primary" />
                        </label>
                    </div>
                </div>

                <div v-if="modalError" class="alert alert-error mt-4">
                    <span class="text-sm">{{ modalError }}</span>
                </div>

                <div class="modal-action">
                    <button type="button" class="btn" @click="jobModalRef?.close()">{{ L("取消", "Cancel") }}</button>
                    <button type="button" class="btn btn-primary" :disabled="saving" @click="handleSave">
                        <span v-if="saving" class="loading loading-spinner"></span>
                        {{ editingId ? L("保存", "Save") : L("创建", "Create") }}
                    </button>
                </div>
            </div>
            <form method="dialog" class="modal-backdrop"><button>{{ L("关闭", "Close") }}</button></form>
        </dialog>

        <dialog ref="logsModalRef" class="modal">
            <div class="modal-box w-full max-w-2xl">
                <form method="dialog">
                    <button class="btn btn-sm btn-circle btn-ghost absolute right-2 top-2">✕</button>
                </form>
                <h3 class="font-bold text-lg mb-4 flex items-center gap-2">
                    <ListBulletIcon class="w-5 h-5" /> {{ L("执行日志", "Run Logs") }}
                </h3>
                <div v-if="logsLoading" class="flex justify-center py-8">
                    <span class="loading loading-spinner loading-lg"></span>
                </div>
                <div v-else-if="logsError" class="alert alert-error text-sm">
                    <span>{{ logsError }}</span>
                </div>
                <div v-else-if="cronRunLogs.length === 0" class="text-center py-8 opacity-50">
                    {{ L("暂无执行记录", "No run logs") }}
                </div>
                <div v-else class="overflow-x-auto max-h-[60vh]">
                    <table class="table table-zebra table-xs sm:table-sm w-full font-mono">
                        <thead>
                            <tr>
                                <th>{{ L("时间", "Time") }}</th>
                                <th>{{ L("状态", "Status") }}</th>
                                <th>{{ L("耗时", "Duration") }}</th>
                                <th>{{ L("结果", "Result") }}</th>
                                <th>Session</th>
                            </tr>
                        </thead>
                        <tbody>
                            <tr v-for="(log, idx) in cronRunLogs" :key="idx">
                                <td class="whitespace-nowrap">{{ formatDate(log.logTimestamp) }}</td>
                                <td>
                                    <span
                                        class="badge badge-xs"
                                        :class="{
                                            'badge-success': log.status === 'OK',
                                            'badge-error': log.status === 'FAIL',
                                            'badge-warning': log.status === 'SKIPPED',
                                        }"
                                    >
                                        {{ log.status }}
                                    </span>
                                </td>
                                <td>{{ log.durationMs ? `${log.durationMs}ms` : "-" }}</td>
                                <td class="max-w-[200px] truncate" :class="{ 'text-error': Boolean(log.error) }" :title="log.error || log.result || ''">{{ log.error || log.result || "-" }}</td>
                                <td class="text-xs opacity-50">{{ log.sessionId }}</td>
                            </tr>
                        </tbody>
                    </table>
                </div>
            </div>
            <form method="dialog" class="modal-backdrop"><button>{{ L("关闭", "Close") }}</button></form>
        </dialog>
    </div>
</template>
