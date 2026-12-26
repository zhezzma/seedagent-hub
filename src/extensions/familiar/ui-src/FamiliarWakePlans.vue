<script setup lang="ts">
import { onMounted, ref, watch } from "vue";
import { ChevronDownIcon, PlusIcon } from "@heroicons/vue/24/outline";
import { pickLocaleText, useHostContext } from "@seedagent/sdk/ui";
import type { FamiliarActivity } from "../types.js";

import type { FamiliarWakePlan as Plan } from "../wake.js";

const props = defineProps<{ activities: FamiliarActivity[]; state?: object | null }>();
const ctx = useHostContext();
const tr = (zh: string, en: string) => pickLocaleText(ctx.locale, { zh, en });
const plans = ref<Plan[]>([]);
const drafting = ref(false);
const busy = ref(false);
const loading = ref(false);
const expandedId = ref("");
let loadSeq = 0;
const error = ref("");
const makeDate = () => {
    const d = new Date(Date.now() + 3600000);
    return new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
};
const draft = ref({ title: "", prompt: "", runAt: makeDate(), repeat: false, everyMinutes: 60, activityId: "" });
const resumeId = ref("");
const resumeAt = ref(makeDate());
const time = (ts: number) => new Date(ts).toLocaleString();
const statusLabel = (status: Plan["status"]) => ({
    active: tr("已启用", "Active"), paused: tr("已暂停", "Paused"), completed: tr("已完成", "Completed"), cancelled: tr("已取消", "Cancelled"),
}[status]);
async function load() {
    if (busy.value) return;
    const seq = ++loadSeq;
    loading.value = true;
    try {
        const result = await ctx.api.ext<{ plans: Plan[] }>("/wakes", { silent: true });
        if (seq === loadSeq) { plans.value = result.plans; error.value = ""; }
    }
    catch (err) { if (seq === loadSeq) error.value = err instanceof Error ? err.message : String(err); }
    finally { if (seq === loadSeq) loading.value = false; }
}
onMounted(load);
watch(() => props.state, load);
async function request(body: Record<string, unknown>) {
    if (busy.value) return false;
    busy.value = true;
    loadSeq++;
    loading.value = false;
    try {
        plans.value = (await ctx.api.ext<{ plans: Plan[] }>("/wakes", { method: "POST", body })).plans;
        error.value = "";
        ctx.ui.toast.success(tr("计划已更新", "Plan updated"));
        return true;
    } catch (err) {
        ctx.ui.toast.error(err instanceof Error ? err.message : String(err));
        return false;
    } finally { busy.value = false; }
}
async function create() {
    const d = draft.value;
    if (!d.title.trim() || !d.prompt.trim() || !d.runAt || new Date(d.runAt).getTime() <= Date.now()) {
        ctx.ui.toast.error(tr("请输入标题、执行内容及未来时间", "Enter a title, task and future date"));
        return;
    }
    if (await request({ action: "create", title: d.title.trim(), prompt: d.prompt.trim(), runAt: new Date(d.runAt).toISOString(), ...(d.repeat ? { everyMinutes: d.everyMinutes } : {}), ...(d.activityId ? { activityId: d.activityId } : {}) })) {
        drafting.value = false;
        draft.value = { title: "", prompt: "", runAt: makeDate(), repeat: false, everyMinutes: 60, activityId: "" };
    }
}
async function resume(plan: Plan) {
    if (!plan.everyMinutes && plan.nextRunAt <= Date.now()) {
        resumeAt.value = makeDate();
        resumeId.value = plan.id;
        return;
    }
    const now = await request({ action: "resume", id: plan.id });
    if (now) resumeId.value = "";
}
async function reschedule(id: string) {
    if (!resumeAt.value || new Date(resumeAt.value).getTime() <= Date.now()) {
        ctx.ui.toast.error(tr("请选择未来时间", "Choose a future time"));
        return;
    }
    if (await request({ action: "resume", id, runAt: new Date(resumeAt.value).toISOString() })) resumeId.value = "";
}
async function cancel(plan: Plan) {
    if (busy.value) return;
    busy.value = true;
    let confirmed = false;
    try { confirmed = await ctx.ui.confirm({ title: tr("取消计划", "Cancel plan"), message: plan.title, danger: true }); } finally { busy.value = false; }
    if (confirmed) await request({ action: "cancel", id: plan.id });
}
</script>

<template>
    <section class="flex flex-col gap-3 text-sm">
        <template v-if="drafting">
            <form class="flex flex-col gap-3" @submit.prevent="create">
                <h3 class="font-semibold">{{ tr("新建计划", "New plan") }}</h3>
                <label class="flex flex-col gap-1">{{ tr("标题", "Title") }}
                    <input v-model="draft.title" class="input input-bordered input-sm w-full" required maxlength="200" />
                </label>
                <label class="flex flex-col gap-1">{{ tr("执行事项", "What to do") }}
                    <textarea v-model="draft.prompt" class="textarea textarea-bordered textarea-sm w-full" required maxlength="8000" rows="4" />
                </label>
                <label class="flex flex-col gap-1">{{ tr("首次执行时间（本地时间）", "First run (local time)") }}
                    <input v-model="draft.runAt" type="datetime-local" class="input input-bordered input-sm w-full min-w-0" required />
                </label>
                <label class="flex items-center justify-between gap-2 min-h-9">{{ tr("重复执行", "Repeat") }}
                    <input v-model="draft.repeat" type="checkbox" class="toggle toggle-sm" />
                </label>
                <label v-if="draft.repeat" class="flex flex-col gap-1">{{ tr("每隔（分钟）", "Every (minutes)") }}
                    <input v-model.number="draft.everyMinutes" type="number" min="5" step="1" max="525600" required class="input input-bordered input-sm w-full" />
                </label>
                <label class="flex flex-col gap-1">{{ tr("关联活动", "Related activity") }}
                    <select v-model="draft.activityId" class="select select-bordered select-sm w-full">
                        <option value="">{{ tr("不关联活动", "No related activity") }}</option>
                        <option v-for="a in activities" :key="a.id" :value="a.id">{{ a.title }}</option>
                    </select>
                </label>
                <div class="flex justify-end gap-2">
                    <button type="button" class="btn btn-sm btn-ghost" :disabled="busy" @click="drafting = false">{{ tr("取消", "Cancel") }}</button>
                    <button class="btn btn-sm btn-primary" :disabled="busy || !draft.title.trim() || !draft.prompt.trim()">{{ busy ? tr("创建中…", "Creating…") : tr("创建计划", "Create plan") }}</button>
                </div>
            </form>
        </template>
        <template v-else>
            <div class="flex items-center justify-between gap-2">
                <h3 class="font-semibold">{{ tr("计划", "Plans") }} · {{ plans.filter(p => p.status === "active").length }}</h3>
                <button type="button" class="btn btn-ghost btn-sm gap-1.5 text-base-content/70" :disabled="busy" @click="drafting = true"><PlusIcon class="w-4 h-4" />{{ tr("新建计划", "New plan") }}</button>
            </div>
            <p class="text-xs text-base-content/65">{{ tr("仅在本机服务运行时执行。", "Runs while the local service is on.") }}</p>
            <p v-if="error" class="text-error break-words">{{ error }} <button type="button" class="btn btn-sm btn-ghost" @click="load">{{ tr("重试", "Retry") }}</button></p>
            <p v-else-if="loading && !plans.length" class="py-4 text-center text-base-content/55">{{ tr("加载中…", "Loading…") }}</p>
            <p v-else-if="!plans.length" class="py-4 text-center text-base-content/55">{{ tr("暂无计划。创建计划后，陪伴精灵会按时间执行。", "No plans yet. Create one to wake Familiar at a chosen time.") }}</p>
            <article v-for="plan in plans" :key="plan.id" class="border-b border-base-300/70 pb-2">
                <button type="button" class="flex min-h-10 w-full items-center gap-3 text-left py-2 hover:bg-base-200/70 rounded-lg" :aria-expanded="expandedId === plan.id" @click="expandedId = expandedId === plan.id ? '' : plan.id; resumeId = ''">
                    <span class="min-w-0 flex-1">
                        <span class="block font-medium break-words">{{ plan.title }}</span>
                        <span class="block text-xs text-base-content/65 mt-1">{{ statusLabel(plan.status) }}<template v-if="plan.status === 'active'"> · {{ time(plan.nextRunAt) }}</template></span>
                    </span>
                    <ChevronDownIcon class="w-5 h-5 shrink-0 transition-transform" :class="{ 'rotate-180': expandedId === plan.id }" />
                </button>
                <div v-if="expandedId === plan.id" class="flex flex-col gap-2 pb-2 text-sm">
                    <p class="whitespace-pre-wrap break-words">{{ plan.prompt }}</p>
                    <p v-if="plan.activityId" class="text-base-content/65 text-xs break-words">{{ tr("关联活动：", "Activity: ") }}{{ activities.find(a => a.id === plan.activityId)?.title ?? plan.activityId }}</p>
                    <p v-if="plan.status === 'active' || plan.status === 'paused'" class="text-base-content/65 text-xs">
                        {{ tr("下次：", "Next: ") }}{{ time(plan.nextRunAt) }}<template v-if="plan.everyMinutes"> · {{ tr(`每 ${plan.everyMinutes} 分钟`, `Every ${plan.everyMinutes} min`) }}</template>
                    </p>
                    <p v-if="plan.lastRun" class="text-base-content/70 text-xs whitespace-pre-wrap break-words">
                        {{ tr("最近：", "Last: ") }}{{ time(plan.lastRun.at) }} · {{ plan.lastRun.status === "running" ? tr("执行中", "Running") : plan.lastRun.status === "triggered" ? tr("已触发", "Triggered") : tr("失败", "Failed") }}
                        <template v-if="plan.lastRun.message"> · {{ plan.lastRun.message }}</template>
                    </p>
                    <form v-if="resumeId === plan.id" class="flex flex-col gap-2" @submit.prevent="reschedule(plan.id)">
                        <label class="flex flex-col gap-1">{{ tr("新的执行时间", "New run time") }}
                            <input v-model="resumeAt" type="datetime-local" class="input input-bordered input-sm w-full" required />
                        </label>
                        <div class="flex justify-end gap-2">
                            <button type="button" class="btn btn-sm btn-ghost" :disabled="busy" @click="resumeId = ''">{{ tr("取消", "Cancel") }}</button>
                            <button type="submit" class="btn btn-sm btn-primary" :disabled="busy">{{ tr("确认恢复", "Resume") }}</button>
                        </div>
                    </form>
                    <div v-else-if="plan.status === 'active' || plan.status === 'paused'" class="flex justify-end gap-2">
                        <button type="button" class="btn btn-sm btn-ghost text-error" :disabled="busy" @click="cancel(plan)">{{ tr("取消计划", "Cancel plan") }}</button>
                        <button v-if="plan.status === 'active'" type="button" class="btn btn-sm btn-outline" :disabled="busy" @click="request({ action: 'pause', id: plan.id })">{{ tr("暂停", "Pause") }}</button>
                        <button v-else type="button" class="btn btn-sm btn-primary" :disabled="busy" @click="resume(plan)">{{ tr("恢复", "Resume") }}</button>
                    </div>
                </div>
            </article>
        </template>
    </section>
</template>