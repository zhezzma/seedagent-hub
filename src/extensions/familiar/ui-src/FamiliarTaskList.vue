<script setup lang="ts">
import { ref } from "vue";
import { ChevronDownIcon } from "@heroicons/vue/24/outline";
import { pickLocaleText, useHostContext } from "@seedagent/sdk/ui";
import type { ActivityTaskStatus, FamiliarActivity, FamiliarActivityTask } from "../types.js";
import { useFamiliarStore } from "./familiar-store.js";

const props = defineProps<{ activity: FamiliarActivity }>();
const ctx = useHostContext();
const store = useFamiliarStore(ctx);
const tr = (zh: string, en: string) => pickLocaleText(ctx.locale, { zh, en });
const statuses: Array<[ActivityTaskStatus, string, string]> = [
    ["queued", "待开始", "Queued"], ["in_progress", "进行中", "In progress"],
    ["needs_attention", "需关注", "Needs attention"], ["completed", "已完成", "Completed"],
    ["failed", "失败", "Failed"], ["paused", "暂停", "Paused"],
];
const label = (status: ActivityTaskStatus) => {
    const match = statuses.find(([key]) => key === status);
    return match ? tr(match[1], match[2]) : status;
};
const draft = ref<{ id: string; title: string; status: ActivityTaskStatus; checkpoint: string; nextStep: string } | null>(null);
const busy = ref(false);
const expandedId = ref("");
function edit(task?: FamiliarActivityTask) {
    draft.value = {
        id: task?.id ?? `manual-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`, title: task?.title ?? "",
        status: task?.status ?? "queued", checkpoint: task?.checkpoint ?? "", nextStep: task?.nextStep ?? "",
    };
}
const path = (id: string) => `/activities/${encodeURIComponent(props.activity.id)}/tasks/${encodeURIComponent(id)}`;
async function save() {
    const value = draft.value;
    if (!value?.title.trim() || busy.value) return;
    const { id, ...fields } = value;
    const body = { ...fields, title: fields.title.trim(), checkpoint: fields.checkpoint.trim(), nextStep: fields.nextStep.trim() };
    busy.value = true;
    try {
        await ctx.api.ext(path(id), { method: "PUT", body });
        draft.value = null;
        expandedId.value = id;
        await store.refreshState(ctx, { silent: true });
        ctx.ui.toast.success(tr("任务已保存", "Task saved"));
    } catch (err) {
        ctx.ui.toast.error(err instanceof Error ? err.message : String(err));
    } finally {
        busy.value = false;
    }
}
async function remove(task: FamiliarActivityTask) {
    if (busy.value) return;
    busy.value = true;
    try {
        if (!await ctx.ui.confirm({ title: tr("删除任务", "Delete task"), message: task.title, danger: true })) return;
        await ctx.api.ext(path(task.id), { method: "DELETE" });
        expandedId.value = "";
        ctx.ui.toast.success(tr("任务已删除", "Task deleted"));
        await store.refreshState(ctx, { silent: true });
    } catch (err) {
        ctx.ui.toast.error(err instanceof Error ? err.message : String(err));
    } finally {
        busy.value = false;
    }
}
</script>

<template>
    <section class="flex flex-col gap-2 text-sm">
        <div class="flex items-center justify-between gap-2">
            <h3 class="font-semibold">{{ tr("关联任务", "Tasks") }} ({{ activity.tasks?.length ?? 0 }})</h3>
            <button v-if="!draft" type="button" class="btn btn-sm btn-ghost" :disabled="busy" @click="edit()">{{ tr("添加任务", "Add task") }}</button>
        </div>
        <form v-if="draft" class="border-y border-base-300 py-3 flex flex-col gap-3" @submit.prevent="save">
            <h4 class="font-medium">{{ activity.tasks?.some(t => t.id === draft?.id) ? tr("编辑任务", "Edit task") : tr("新建任务", "New task") }}</h4>
            <label class="flex flex-col gap-1">{{ tr("任务标题", "Task title") }}
                <input v-model="draft.title" class="input input-bordered input-sm w-full" maxlength="120" required />
            </label>
            <label class="flex flex-col gap-1">{{ tr("任务状态", "Task status") }}
                <select v-model="draft.status" class="select select-bordered select-sm w-full">
                    <option v-for="[key, zh, en] in statuses" :key="key" :value="key">{{ tr(zh, en) }}</option>
                </select>
            </label>
            <label class="flex flex-col gap-1">{{ tr("当前进展", "Checkpoint") }}
                <textarea v-model="draft.checkpoint" class="textarea textarea-bordered textarea-sm w-full" rows="2" maxlength="1000" />
            </label>
            <label class="flex flex-col gap-1">{{ tr("下一步", "Next step") }}
                <textarea v-model="draft.nextStep" class="textarea textarea-bordered textarea-sm w-full" rows="2" maxlength="1000" />
            </label>
            <div class="flex justify-end gap-2">
                <button type="button" class="btn btn-sm btn-ghost" :disabled="busy" @click="draft = null">{{ tr("取消", "Cancel") }}</button>
                <button type="submit" class="btn btn-sm btn-primary" :disabled="busy || !draft.title.trim()">{{ busy ? tr("保存中…", "Saving…") : tr("保存任务", "Save task") }}</button>
            </div>
        </form>
        <template v-else>
            <p v-if="!activity.tasks?.length" class="text-base-content/55 text-xs">{{ tr("暂无关联任务", "No tasks yet") }}</p>
            <article v-for="task in activity.tasks ?? []" :key="task.id" class="border-b border-base-300/70">
                <button type="button" class="w-full flex gap-2 items-center text-left min-h-9 py-1.5 hover:bg-base-200/70 rounded-lg" :aria-expanded="expandedId === task.id" @click="expandedId = expandedId === task.id ? '' : task.id">
                    <span class="font-medium break-words min-w-0 flex-1">{{ task.title }}</span>
                    <span class="badge shrink-0" :class="task.status === 'needs_attention' ? 'badge-warning' : task.status === 'failed' ? 'badge-error' : task.status === 'completed' ? 'badge-success' : 'badge-ghost'">{{ label(task.status) }}</span>
                    <ChevronDownIcon class="w-4 h-4 shrink-0" :class="{ 'rotate-180': expandedId === task.id }" />
                </button>
                <div v-if="expandedId === task.id" class="flex flex-col gap-2 pb-2">
                    <p v-if="task.checkpoint" class="whitespace-pre-wrap break-words text-base-content/75">{{ task.checkpoint }}</p>
                    <p v-if="task.nextStep" class="whitespace-pre-wrap break-words text-base-content/75">{{ tr("下一步：", "Next: ") }}{{ task.nextStep }}</p>
                    <p v-if="task.source" class="text-xs text-base-content/60 break-all">
                        {{ tr("关联：", "Source: ") }}{{ task.source.kind === "session" ? tr("会话", "Session") : task.source.kind === "subagent" ? tr("子代理", "Subagent") : tr("定时任务", "Schedule") }} · {{ task.source.id }}
                    </p>
                    <p v-if="task.hostObserved" class="text-xs text-base-content/60 break-words">
                        {{ tr("宿主观测：", "Host observed: ") }}{{ task.hostObserved.state }} · {{ new Date(task.hostObserved.observedAt).toLocaleString() }}
                    </p>
                    <div class="flex justify-end gap-2">
                        <button type="button" class="btn btn-sm btn-ghost text-error" :disabled="busy" @click="remove(task)">{{ tr("删除任务", "Delete task") }}</button>
                        <button type="button" class="btn btn-sm btn-outline" :disabled="busy" @click="edit(task)">{{ tr("编辑任务", "Edit task") }}</button>
                    </div>
                </div>
            </article>
        </template>
    </section>
</template>