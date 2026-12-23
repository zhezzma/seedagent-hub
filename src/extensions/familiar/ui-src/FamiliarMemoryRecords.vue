<script setup lang="ts">
import { computed, nextTick, ref } from "vue";
import { ChevronRightIcon, TrashIcon } from "@heroicons/vue/24/outline";
import { pickLocaleText, useHostContext } from "@seedagent/sdk/ui";
import { useFamiliarStore } from "./familiar-store.js";
import type { FamiliarMemoryKind as RecordKind, FamiliarMemoryRecord as MemoryRecord } from "../types.js";

const props = defineProps<{ records: MemoryRecord[] }>();
const ctx = useHostContext();
const store = useFamiliarStore(ctx);
const tr = (zh: string, en: string) => pickLocaleText(ctx.locale, { zh, en });
const kinds: Array<[RecordKind, string, string]> = [
    ["preference", "偏好", "Preference"], ["decision", "决策", "Decision"], ["project", "项目", "Project"],
    ["commitment", "承诺", "Commitment"], ["fact", "事实", "Fact"],
];
const label = (kind: RecordKind) => {
    const match = kinds.find(([key]) => key === kind);
    return match ? tr(match[1], match[2]) : kind;
};
const draft = ref<{ id?: string; kind: RecordKind; topic: string; key: string; content: string } | null>(null);
const busy = ref(false);
const query = ref("");
const expanded = ref(false);
const sectionRef = ref<HTMLElement | null>(null);
let returnPosition: { element: HTMLElement; scrollTop: number } | undefined;
const originalDraft = ref("");
const matchingRecords = computed(() => {
    const q = query.value.trim().toLowerCase();
    return q ? props.records.filter(r => [r.topic, r.key, r.content, label(r.kind)].some(s => s.toLowerCase().includes(q))) : props.records;
});
const dirty = computed(() => !!draft.value && JSON.stringify(draft.value) !== originalDraft.value);
const canSave = computed(() => !!draft.value && !!draft.value.topic.trim() && !!draft.value.key.trim() && !!draft.value.content.trim() && dirty.value);

function edit(record?: MemoryRecord) {
    if (busy.value || draft.value) return;
    const scroller = sectionRef.value?.closest<HTMLElement>(".overflow-y-auto");
    if (scroller) returnPosition = { element: scroller, scrollTop: scroller.scrollTop };
    expanded.value = true;
    draft.value = record
        ? { id: record.id, kind: record.kind, topic: record.topic, key: record.key, content: record.content }
        : { kind: "fact", topic: "", key: "", content: "" };
    originalDraft.value = JSON.stringify(draft.value);
    void nextTick(() => sectionRef.value?.scrollIntoView({ block: "start" }));
}
async function editById(id: string) {
    let record = props.records.find(item => item.id === id);
    if (!record) {
        const overview = await store.refreshMemory(ctx);
        record = overview?.records.find(item => item.id === id);
    }
    if (!record) {
        ctx.ui.toast.error(tr("该记忆已不存在", "This memory no longer exists"));
        return;
    }
    if (draft.value && !await cancel()) return;
    edit(record);
}
defineExpose({ editById });

async function finishEdit() {
    draft.value = null;
    await nextTick();
    if (returnPosition) returnPosition.element.scrollTop = returnPosition.scrollTop;
    returnPosition = undefined;
}
async function cancel(): Promise<boolean> {
    if (busy.value) return false;
    busy.value = true;
    try {
        if (dirty.value && !await ctx.ui.confirm({
            title: tr("放弃未保存的修改？", "Discard unsaved changes?"),
            message: tr("原记忆不会被修改。", "The original memory stays unchanged."),
            danger: true,
        })) return false;
        await finishEdit();
        return true;
    } finally {
        busy.value = false;
    }
}

async function save() {
    if (!draft.value || busy.value || !canSave.value) return;
    const { kind, topic, key, content } = draft.value;
    busy.value = true;
    try {
        await ctx.api.ext("/memory/records", { method: "POST", body: { kind, topic, key, content } });
        await store.refreshMemory(ctx);
        await finishEdit();
        ctx.ui.toast.success(tr("记忆已保存", "Memory saved"));
    } catch (err) {
        ctx.ui.toast.error(err instanceof Error ? err.message : String(err));
    } finally { busy.value = false; }
}
async function remove(record: MemoryRecord) {
    if (busy.value) return;
    busy.value = true;
    try {
        if (!await ctx.ui.confirm({ title: tr("删除记忆？", "Delete memory?"), message: record.key, confirmText: tr("删除", "Delete"), danger: true })) return;
        await ctx.api.ext(`/memory/records/${encodeURIComponent(record.id)}`, { method: "DELETE" });
        await store.refreshMemory(ctx);
        ctx.ui.toast.success(tr("已删除记忆", "Memory deleted"));
    } catch (err) {
        ctx.ui.toast.error(err instanceof Error ? err.message : String(err));
    } finally { busy.value = false; }
}
</script>

<template>
    <section ref="sectionRef" class="text-sm">
        <button type="button" class="w-full min-h-11 py-2 flex items-center gap-2 text-left cursor-pointer"
            :aria-expanded="expanded" :disabled="busy || !!draft" @click="expanded = !expanded">
            <span class="flex-1 font-medium">{{ tr("结构化记忆", "Organized memories") }}</span>
            <span class="text-xs text-base-content/55">{{ records.length }}</span>
            <ChevronRightIcon class="w-4 h-4 text-base-content/50" :class="expanded && 'rotate-90'" />
        </button>
        <div v-if="expanded" class="pb-3 flex flex-col gap-3">
            <form v-if="draft" class="flex flex-col gap-3" @submit.prevent="save">
                <div class="flex items-center gap-2">
                    <button type="button" class="btn btn-ghost btn-sm shrink-0 text-base-content/70" :disabled="busy" @click="cancel">{{ tr("返回", "Back") }}</button>
                    <span class="flex-1 text-sm font-medium">{{ draft.id ? tr("编辑记忆", "Edit memory") : tr("新建结构化记忆", "New organized memory") }}</span>
                </div>
                <label class="flex flex-col gap-1.5">
                    <span>{{ tr("类型", "Type") }}</span>
                    <select v-model="draft.kind" :disabled="Boolean(draft.id) || busy" class="select select-bordered min-h-11 text-sm w-full">
                        <option v-for="[key, zh, en] in kinds" :key="key" :value="key">{{ tr(zh, en) }}</option>
                    </select>
                </label>
                <label class="flex flex-col gap-1.5">
                    <span>{{ tr("主题", "Topic") }}</span>
                    <input v-model="draft.topic" :disabled="Boolean(draft.id) || busy" required class="input input-bordered min-h-11 text-sm w-full" />
                </label>
                <label class="flex flex-col gap-1.5">
                    <span>{{ tr("记忆名称", "Key") }}</span>
                    <input v-model="draft.key" :disabled="Boolean(draft.id) || busy" required class="input input-bordered min-h-11 text-sm w-full" />
                </label>
                <label class="flex flex-col gap-1.5">
                    <span>{{ tr("内容", "Content") }}</span>
                    <textarea v-model="draft.content" :disabled="busy" required class="textarea textarea-bordered text-sm w-full" rows="5" />
                </label>
                <button class="btn btn-sm btn-primary self-end" :disabled="busy || !canSave">
                    <span v-if="busy" class="loading loading-spinner loading-xs" />
                    {{ busy ? tr("保存中…", "Saving…") : tr("保存记忆", "Save memory") }}
                </button>
            </form>
            <template v-else>
                <button type="button" class="btn btn-ghost btn-sm self-start" :disabled="busy" @click="edit()">
                    {{ tr("新建结构化记忆", "Add organized memory") }}
                </button>
                <input v-if="records.length > 5" v-model="query" class="input input-bordered min-h-11 text-sm w-full" type="search"
                    :placeholder="tr('筛选结构化记忆', 'Filter organized memories')" :aria-label="tr('筛选结构化记忆', 'Filter organized memories')" />
                <div class="divide-y divide-base-300/60">
                    <div v-for="record in matchingRecords" :key="record.id" class="flex items-center gap-2">
                        <button type="button" class="min-h-11 min-w-0 flex-1 py-3 text-left cursor-pointer" :disabled="busy" @click="edit(record)">
                            <span class="block text-sm font-medium break-words">{{ record.topic }} · {{ record.key }}</span>
                            <span class="block text-xs text-base-content/60 line-clamp-2 break-words">{{ record.content }}</span>
                            <span class="block text-xs text-base-content/55 mt-1">{{ label(record.kind) }} · {{ record.source.kind === "manual" ? tr("手动编辑", "Manual") : tr("来自会话", "From chat") }} · {{ new Date(record.updatedAt).toLocaleString() }}</span>
                        </button>
                        <button type="button" class="btn btn-ghost btn-sm btn-square shrink-0 text-base-content/50 hover:text-error"
                            :disabled="busy" :aria-label="tr('删除记忆', 'Delete memory')" @click="remove(record)">
                            <TrashIcon class="w-4 h-4" />
                        </button>
                    </div>
                </div>
                <p v-if="!matchingRecords.length" class="text-sm text-base-content/55">{{ records.length ? tr("没有匹配的记忆", "No matching memories") : tr("暂无整理后的记忆", "No organized memories") }}</p>
            </template>
        </div>
    </section>
</template>
