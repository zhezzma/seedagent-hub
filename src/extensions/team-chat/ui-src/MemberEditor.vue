<script setup lang="ts">
import { computed, ref } from "vue";
import { useHostContext, pickLocaleText, splitModelId, ModelPicker, ThinkingLevelPicker, THINKING_LEVELS } from "@seedagent/sdk/ui";
import type { MemberDraft } from "./member-source";

export type { MemberDraft };

const props = defineProps<{
    modelValue: MemberDraft;
    agents: Array<{ id: string; name: string }>;
    availableModels: Array<{ provider: string; models: Array<{ id: string; name: string }> }>;
    catalog: {
        tools: Array<{ name: string; description?: string }>;
        skills: Array<{ id: string; name: string }>;
        extensions: Array<{ id: string; name: string }>;
    };
}>();

const emit = defineEmits<{
    (e: "update:modelValue", val: MemberDraft): void;
}>();

const ctx = useHostContext();
const tr = (zh: string, en: string) => pickLocaleText(ctx.locale, { zh, en });

const showAdvanced = ref(false);

const draft = computed({
    get: () => props.modelValue,
    set: (v) => emit("update:modelValue", v),
});

const selectedModelValue = computed(() =>
    draft.value.provider && draft.value.model ? `${draft.value.provider}/${draft.value.model}` : "",
);

function selectModel(val: string) {
    if (!val) {
        draft.value.provider = "";
        draft.value.model = "";
    } else {
        const parsed = splitModelId(val);
        if (parsed) {
            draft.value.provider = parsed.provider;
            draft.value.model = parsed.model;
        }
    }
}

function onAgentPick(agentId: string) {
    draft.value.agentId = agentId;
    if (!draft.value.name.trim()) {
        const hit = props.agents.find((a) => a.id === agentId);
        if (hit) draft.value.name = hit.name || hit.id;
    }
}

function toggleDisabledTool(name: string) {
    const idx = draft.value.disabledTools.indexOf(name);
    if (idx >= 0) draft.value.disabledTools.splice(idx, 1);
    else draft.value.disabledTools.push(name);
}

const allToolsSelected = computed(() =>
    props.catalog.tools.length > 0 && props.catalog.tools.every((t) => !draft.value.disabledTools.includes(t.name)),
);
function toggleAllTools() {
    draft.value.disabledTools = allToolsSelected.value ? props.catalog.tools.map((t) => t.name) : [];
}

function toggleDisabledSkill(name: string) {
    const idx = draft.value.disabledSkills.indexOf(name);
    if (idx >= 0) draft.value.disabledSkills.splice(idx, 1);
    else draft.value.disabledSkills.push(name);
}

const allSkillsSelected = computed(() =>
    props.catalog.skills.length > 0 && props.catalog.skills.every((s) => !draft.value.disabledSkills.includes(s.name)),
);

function toggleAllSkills() {
    if (allSkillsSelected.value) {
        draft.value.disabledSkills = props.catalog.skills.map((s) => s.name);
    } else {
        draft.value.disabledSkills = [];
    }
}

function toggleExtension(id: string) {
    const idx = draft.value.extensions.indexOf(id);
    if (idx >= 0) draft.value.extensions.splice(idx, 1);
    else draft.value.extensions.push(id);
}

const allExtensionsSelected = computed(() =>
    props.catalog.extensions.length > 0 && props.catalog.extensions.every((e) => draft.value.extensions.includes(e.id)),
);
function toggleAllExtensions() {
    draft.value.extensions = allExtensionsSelected.value ? [] : props.catalog.extensions.map((e) => e.id);
}

</script>

<template>
    <div class="space-y-3 text-xs">
        <div class="flex items-center gap-3">
            <span class="font-medium">{{ tr("成员来源", "Source") }}</span>
            <label class="flex items-center gap-1 cursor-pointer">
                <input type="radio" class="radio radio-xs" value="agent" v-model="draft.type" />
                <span>{{ tr("引用智能体", "Existing Agent") }}</span>
            </label>
            <label class="flex items-center gap-1 cursor-pointer">
                <input type="radio" class="radio radio-xs" value="inline" v-model="draft.type" />
                <span>{{ tr("自定义角色", "Inline Member") }}</span>
            </label>
        </div>

        <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <label v-if="draft.type === 'agent'" class="flex flex-col gap-1 w-full">
                <span class="text-xs font-medium text-base-content/75">{{ tr("选择智能体 *", "Agent *") }}</span>
                <select class="select select-bordered select-sm w-full" :value="draft.agentId"
                    @change="onAgentPick(($event.target as HTMLSelectElement).value)">
                    <option value="">{{ tr("请选择...", "Select...") }}</option>
                    <option v-for="a in agents" :key="a.id" :value="a.id">{{ a.name || a.id }} ({{ a.id }})</option>
                </select>
            </label>
            <label class="flex flex-col gap-1 w-full">
                <span class="text-xs font-medium text-base-content/75">{{ tr("群内称呼 *", "Display Name *") }}</span>
                <input v-model="draft.name" maxlength="40" class="input input-bordered input-sm w-full"
                    :placeholder="tr('如：产品经理 / Reviewer', 'e.g. Reviewer')" />
            </label>
            <label class="flex flex-col gap-1 w-full" :class="draft.type === 'inline' ? '' : 'sm:col-span-2'">
                <span class="text-xs font-medium text-base-content/75">{{ tr("角色简介（供成员互认与路由）", "Description") }}</span>
                <input v-model="draft.description" maxlength="200" class="input input-bordered input-sm w-full"
                    :placeholder="tr('可选，简述擅长领域', 'Optional short role summary')" />
            </label>
        </div>

        <label class="flex items-center gap-2 cursor-pointer">
            <input type="checkbox" class="checkbox checkbox-xs" v-model="draft.persistent" />
            <span>{{ tr("保留跨回合个人记忆（persistent 会话）", "Keep persistent memory across turns") }}</span>
        </label>

        <template v-if="draft.type === 'inline'">
            <!-- 业务契约：inline 成员人格可空（仅群内称呼必填，与服务端 server-routes.ts 及 member-prompt.ts 保持一致） -->
            <label class="flex flex-col gap-1 w-full">
                <span class="text-xs font-medium text-base-content/75">{{ tr("角色设定 / System Prompt（可选）", "System Prompt (optional)") }}</span>
                <textarea v-model="draft.systemPrompt" rows="4" class="textarea textarea-bordered text-xs font-mono w-full"
                    :placeholder="tr('可选，描述该成员的职责、风格和工作规范...', 'Optional, describe this member role...')" />
            </label>

            <button type="button" class="btn btn-ghost btn-xs px-0 text-primary"
                @click="showAdvanced = !showAdvanced">
                {{ showAdvanced ? tr("收起模型与权限设置 ▲", "Hide advanced ▲") : tr("展开模型、思考档位与工具/技能权限 ▼", "Advanced model, tools & skills ▼") }}
            </button>

            <div v-if="showAdvanced" class="space-y-3 rounded-lg bg-base-200/70 p-3">
                <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <div class="flex flex-col gap-1 w-full">
                        <span class="text-xs font-medium text-base-content/75">{{ tr("模型覆盖", "Model Override") }}</span>
                        <ModelPicker
                            :model-value="selectedModelValue"
                            :models="availableModels"
                            allow-empty
                            :empty-label="tr('跟随群默认模型', 'Inherit group default')"
                            variant="panel"
                            @select="selectModel"
                        />
                    </div>
                    <label class="flex flex-col gap-1 w-full">
                        <span class="text-xs font-medium text-base-content/75">{{ tr("思考档位", "Thinking Level") }}</span>
                        <ThinkingLevelPicker
                            v-model="draft.thinkingLevel"
                            :levels="THINKING_LEVELS"
                            allow-empty
                            :empty-label="tr('跟随群默认', 'Inherit group default')"
                            variant="select"
                        />
                    </label>
                </div>

                <div v-if="catalog.tools.length > 0" class="space-y-1">
                    <div class="flex items-center justify-between gap-2">
                        <span class="font-medium opacity-70">{{ tr("可用工具（取消勾选即禁用）", "Allowed Tools") }}</span>
                        <button type="button" class="btn btn-ghost btn-xs h-5 min-h-0 px-1.5 text-[11px] font-normal text-primary"
                            @click="toggleAllTools">
                            {{ allToolsSelected ? tr("全不选", "Deselect all") : tr("全选", "Select all") }}
                        </button>
                    </div>
                    <div class="flex flex-wrap gap-1.5 max-h-28 overflow-y-auto">
                        <label v-for="t in catalog.tools" :key="t.name" class="badge badge-sm gap-1 cursor-pointer">
                            <input type="checkbox" class="checkbox checkbox-xs"
                                :checked="!draft.disabledTools.includes(t.name)"
                                @change="toggleDisabledTool(t.name)" />
                            <span class="font-mono">{{ t.name }}</span>
                        </label>
                    </div>
                </div>

                <div class="space-y-1.5">
                    <div class="flex items-center justify-between gap-2 flex-wrap">
                        <div class="flex items-center gap-3 flex-wrap">
                            <span class="font-medium opacity-70">{{ tr("可用技能", "Skills") }}</span>
                            <label class="flex items-center gap-1 cursor-pointer">
                                <input type="radio" class="radio radio-xs" value="inherit" v-model="draft.skillsType" />
                                <span>{{ tr("继承全部", "Inherit") }}</span>
                            </label>
                            <label class="flex items-center gap-1 cursor-pointer">
                                <input type="radio" class="radio radio-xs" value="none" v-model="draft.skillsType" />
                                <span>{{ tr("不启用", "None") }}</span>
                            </label>
                            <label class="flex items-center gap-1 cursor-pointer">
                                <input type="radio" class="radio radio-xs" value="custom" v-model="draft.skillsType" />
                                <span>{{ tr("自定义", "Custom") }}</span>
                            </label>
                        </div>
                        <button v-if="draft.skillsType === 'custom' && catalog.skills.length > 0" type="button"
                            class="btn btn-ghost btn-xs h-5 min-h-0 px-1.5 text-[11px] font-normal text-primary"
                            @click="toggleAllSkills">
                            {{ allSkillsSelected ? tr("全不选", "Deselect all") : tr("全选", "Select all") }}
                        </button>
                    </div>
                    <div v-if="draft.skillsType === 'custom'">
                        <div v-if="catalog.skills.length > 0" class="flex flex-wrap gap-1.5 max-h-28 overflow-y-auto">
                            <label v-for="s in catalog.skills" :key="s.id || s.name" class="badge badge-sm gap-1 cursor-pointer">
                                <input type="checkbox" class="checkbox checkbox-xs"
                                    :checked="!draft.disabledSkills.includes(s.name)"
                                    @change="toggleDisabledSkill(s.name)" />
                                <span>{{ s.name }}</span>
                            </label>
                        </div>
                        <div v-else class="text-[11px] opacity-60">
                            {{ tr("暂无可用技能", "No skills available") }}
                        </div>
                    </div>
                </div>

                <div class="space-y-1.5">
                    <div class="flex items-center justify-between gap-2 flex-wrap">
                        <div class="flex items-center gap-3 flex-wrap">
                            <span class="font-medium opacity-70">{{ tr("挂载扩展", "Extensions") }}</span>
                            <label class="flex items-center gap-1 cursor-pointer">
                                <input type="radio" class="radio radio-xs" value="inherit" v-model="draft.extensionsMode" />
                                <span>{{ tr("继承全部", "Inherit") }}</span>
                            </label>
                            <label class="flex items-center gap-1 cursor-pointer">
                                <input type="radio" class="radio radio-xs" value="custom" v-model="draft.extensionsMode" />
                                <span>{{ tr("自定义", "Custom") }}</span>
                            </label>
                        </div>
                        <button v-if="draft.extensionsMode === 'custom' && catalog.extensions.length > 0" type="button"
                            class="btn btn-ghost btn-xs h-5 min-h-0 px-1.5 text-[11px] font-normal text-primary"
                            @click="toggleAllExtensions">
                            {{ allExtensionsSelected ? tr("全不选", "Deselect all") : tr("全选", "Select all") }}
                        </button>
                    </div>
                    <div v-if="draft.extensionsMode === 'custom'">
                        <div v-if="catalog.extensions.length > 0" class="flex flex-wrap gap-1.5 max-h-28 overflow-y-auto">
                            <label v-for="e in catalog.extensions" :key="e.id" class="badge badge-sm gap-1 cursor-pointer">
                                <input type="checkbox" class="checkbox checkbox-xs"
                                    :checked="draft.extensions.includes(e.id)"
                                    @change="toggleExtension(e.id)" />
                                <span>{{ e.name || e.id }}</span>
                            </label>
                        </div>
                        <div v-else class="text-[11px] opacity-60">
                            {{ tr("暂无可挂载扩展", "No extensions available") }}
                        </div>
                    </div>
                </div>
            </div>
        </template>
    </div>
</template>
