<script setup lang="ts">
import { computed } from "vue";
import { ModelPicker, pickLocaleText, useHostContext } from "@seedagent/sdk/ui";
import type { PoolCatalog, TaskTag } from "../model-pool-types";
import { choicesFor, newPoolRow, removeTag, resetDescription, selectRowModel, type PoolDraft } from "./model-pool-editor";

const props = defineProps<{ catalog: PoolCatalog }>();
const draft = defineModel<PoolDraft>({ required: true });
const ctx = useHostContext();
const tr = (zh: string, en: string) => pickLocaleText(ctx.locale, { zh, en });
const tags = computed(() => [...props.catalog.builtinTags, ...draft.value.customTags]);
const menus = computed(() => draft.value.modelPool.map(row => {
    const groups = choicesFor(row, draft.value.modelPool, props.catalog.modelGroups);
    const unavailable = row.model && !groups.some(group => group.provider === row.provider && group.models.some(m => m.id === row.model));
    return { groups, unavailable };
}));

function addTag() {
    // HTTP clients may not have crypto.randomUUID.
    const id = Array.from(crypto.getRandomValues(new Uint32Array(4)), n => n.toString(16)).join("-");
    draft.value.customTags.push({ id, name: "" });
}

async function confirmDelete(tag: TaskTag) {
    if (!tag.name || await ctx.ui.confirm({
        message: tr(`删除「${tag.name}」并从所有模型移除此标签？`, `Remove “${tag.name}” from all models and delete it?`),
        confirmText: tr("删除", "Delete"), danger: true,
    })) removeTag(draft.value, tag.id);
}
</script>

<template>
    <section class="space-y-3 min-w-0">
        <div class="flex flex-wrap items-center justify-between gap-2">
            <h4 class="font-medium text-sm">{{ tr("动态子代理模型池", "Dynamic subagent models") }}</h4>
            <button class="btn btn-sm btn-outline" type="button" @click="draft.modelPool.push(newPoolRow())">
                <span aria-hidden="true">＋</span>{{ tr("添加模型", "Add model") }}
            </button>
        </div>
        <label class="flex items-center gap-2 text-xs cursor-pointer">
            <input v-model="draft.autoSelectModel" type="checkbox" class="toggle toggle-sm toggle-primary" />
            {{ tr("按任务自动选择模型", "Choose a model based on the task") }}
        </label>
        <p class="text-xs text-base-content/65 leading-relaxed">
            {{ draft.autoSelectModel
                ? tr("主 AI 参考任务标签选模，未选标签表示通用。可用 # 点名模型，没有合适的模型时跟随主会话。", "The main AI uses task tags. Untagged models are general purpose. Use # to specify a model; otherwise the current model is inherited when none fits.")
                : tr("仅在你点名时使用池内模型，其他任务跟随主会话。", "Only use these models when explicitly requested. Other tasks inherit the current model.") }}
        </p>
        <div v-for="(row, index) in draft.modelPool" :key="row.rowKey" data-testid="subagent-model-row"
            class="rounded-xl border border-base-300 bg-base-200/30 p-3 space-y-2.5 min-w-0">
            <div class="flex items-center justify-between gap-2 text-xs">
                <label class="flex items-center gap-2 cursor-pointer">
                    <input type="checkbox" v-model="row.enabled" class="checkbox checkbox-xs checkbox-primary" />{{ tr("启用", "Enabled") }}
                </label>
                <button type="button" class="btn btn-xs btn-ghost" @click="draft.modelPool.splice(index, 1)">{{ tr("移除", "Remove") }}</button>
            </div>
            <div class="flex flex-wrap items-end gap-2">
                <div class="min-w-0 flex-1 basis-56 space-y-1">
                    <div class="text-xs text-base-content/70">{{ tr("提供商 / 模型", "Provider / model") }}</div>
                    <ModelPicker :model-value="row.model ? `${row.provider}/${row.model}` : ''" :models="menus[index].groups"
                        variant="panel" @select="draft.modelPool[index] = selectRowModel(row, $event)" />
                </div>
                <label class="min-w-0 flex-1 basis-32 flex flex-col gap-1 text-xs text-base-content/70">
                    {{ tr("别名（选填）", "Alias (optional)") }}
                    <input v-model="row.alias" class="input input-sm input-bordered w-full h-9 text-base-content" placeholder="dev" />
                </label>
            </div>
            <div v-if="menus[index].unavailable" class="text-xs text-warning break-all">
                {{ row.provider }}/{{ row.model }} · {{ tr("不可用，请更换或移除", "Unavailable. Replace or remove this model.") }}
            </div>
            <div class="flex flex-wrap items-center gap-2 text-xs">
                <span class="text-base-content/70">{{ tr("适用任务", "Tasks") }}</span>
                <label v-for="tag in tags" :key="tag.id" class="inline-flex items-center gap-1 cursor-pointer max-w-full rounded-full border px-2 py-1"
                    :class="row.tags.includes(tag.id) ? 'border-primary/50 bg-primary/10' : 'border-base-300'">
                    <input type="checkbox" class="checkbox checkbox-xs checkbox-primary" :value="tag.id" v-model="row.tags" />
                    <span class="break-all">{{ tag.name || tr("未命名", "Unnamed") }}</span>
                </label>
            </div>
        </div>
        <details class="text-xs space-y-3">
            <summary class="cursor-pointer font-medium">{{ tr("管理标签说明与自定义标签", "Manage task descriptions and custom tags") }}</summary>
            <div v-for="tag in catalog.builtinTags" :key="tag.id" class="space-y-1">
                <div class="flex items-center justify-between">
                    <span>{{ tag.name }}</span>
                    <button type="button" class="btn btn-ghost btn-xs" @click="resetDescription(draft, tag.id)">{{ tr("恢复默认", "Reset") }}</button>
                </div>
                <textarea :aria-label="tag.name" rows="2" class="textarea textarea-bordered w-full text-xs" :placeholder="tag.description"
                    :value="draft.tagDescriptionOverrides[tag.id] ?? tag.description"
                    @input="draft.tagDescriptionOverrides[tag.id] = ($event.target as HTMLTextAreaElement).value" />
            </div>
            <div v-for="tag in draft.customTags" :key="tag.id" class="space-y-1">
                <div class="flex items-center gap-2">
                    <input class="input input-sm input-bordered w-full min-w-0" v-model="tag.name" :placeholder="tr('标签名称', 'Tag name')" />
                    <button class="btn btn-xs btn-ghost" type="button" @click="confirmDelete(tag)">{{ tr("删除", "Delete") }}</button>
                </div>
                <textarea v-model="tag.description" rows="2" class="textarea textarea-bordered w-full text-xs" :placeholder="tr('说明（选填）', 'Description (optional)')" />
            </div>
            <button class="btn btn-xs btn-outline" type="button" @click="addTag">{{ tr("添加自定义标签", "Add custom tag") }}</button>
        </details>
        <details v-if="catalog.unavailableGroups.length" class="text-xs text-base-content/55">
            <summary class="cursor-pointer">{{ tr("不可选模型（请检查提供商授权）", "Unavailable models (check credentials)") }}</summary>
            <div class="max-h-40 overflow-auto pt-2 break-all" aria-disabled="true">
                <div v-for="group in catalog.unavailableGroups" :key="group.provider">
                    <div v-for="model in group.models" :key="model.id">{{ group.provider }} / {{ model.id }}</div>
                </div>
            </div>
        </details>
    </section>
</template>
