<script setup lang="ts">
import { computed, ref, watch } from "vue";
import {
    PlusIcon,
    PencilIcon,
    TrashIcon,
    UserGroupIcon,
    CpuChipIcon,
} from "@heroicons/vue/24/outline";
import {
    useHostContext,
    useAvailableModels,
    pickLocaleText,
    getThinkingLevelLabel,
    splitModelId,
    ModelPicker,
    ThinkingLevelPicker,
    THINKING_LEVELS,
    type ThinkingLevel,
} from "@seedagent/sdk/ui";

interface SubagentConfig {
    id: string;
    name: string;
    description: string;
    provider?: string;
    model?: string;
    thinkingLevel?: ThinkingLevel;
    tools?: { type: "inherit" | "custom"; disabledTools?: string[] };
    skills?: { type: "inherit" | "custom" | "none"; disabledSkills?: string[] };
    extensions?: string[];
    extensionsMode?: "custom" | "config";
    systemPrompt: string;
}

const props = defineProps<{
    agentId?: string;
    agent?: { id: string; name?: string } | null;
    compact?: boolean;
}>();

const ctx = useHostContext();
const SELF_EXTENSION_ID = "subagents";
const NO_SUBSESSION_TAG = "no-subsession";
const tr = (zh: string, en: string) => pickLocaleText(ctx.locale, { zh, en });

const modalRef = ref<HTMLDialogElement | null>(null);

function openModal() {
    showModal.value = true;
    modalRef.value?.showModal();
}

function closeModal() {
    showModal.value = false;
    if (modalRef.value?.open) {
        modalRef.value.close();
    }
}

function onDialogClose() {
    showModal.value = false;
}

const resolvedAgentId = computed(() => props.agentId || props.agent?.id || "");
const loading = ref(false);
const saving = ref(false);
const list = ref<SubagentConfig[]>([]);
const availableTools = ref<Array<{ name: string; disabled?: boolean }>>([]);
const availableSkills = ref<Array<{ id: string; name: string; disabled?: boolean }>>([]);
const parentDeniedToolsCount = computed(() => availableTools.value.filter((t) => t.disabled).length);
const parentDisabledSkillsCount = computed(() => availableSkills.value.filter((s) => s.disabled).length);
const toolsLoaded = ref(false);
const skillsLoaded = ref(false);
const originalDisabledTools = ref<string[]>([]);
const originalDisabledSkills = ref<string[]>([]);
const allExtensions = ref<Array<{ id: string; name: string; enabled: boolean }>>([]);
const availableModelGroups = useAvailableModels(ctx);

const enabledExtensions = computed(() => allExtensions.value.filter((e) => e.enabled));

/** 可挂载扩展 ∪ 当前已勾选扩展（保留已挂载但全局禁用的扩展，允许可见并取消勾选） */
const formExtensionOptions = computed(() => {
    const byId = new Map(allExtensions.value.map((e) => [e.id, e]));
    const out: Array<{ id: string; name: string; disabled: boolean; missing?: boolean }> = [];
    const seen = new Set<string>();
    for (const ext of enabledExtensions.value) {
        seen.add(ext.id);
        out.push({ id: ext.id, name: ext.name || ext.id, disabled: false });
    }
    for (const id of form.value.selectedExtensions) {
        if (seen.has(id)) continue;
        seen.add(id);
        const found = byId.get(id);
        out.push({
            id,
            name: found?.name || id,
            disabled: true,
            missing: !found,
        });
    }
    return out;
});

const showModal = ref(false);
const isEditing = ref(false);
const editingId = ref("");

interface FormState {
    id: string;
    name: string;
    description: string;
    provider: string;
    model: string;
    thinkingLevel: ThinkingLevel | "";
    toolsType: "inherit" | "custom";
    selectedTools: string[];
    skillsType: "inherit" | "custom" | "none";
    selectedSkills: string[];
    extensionsMode: "custom" | "config";
    selectedExtensions: string[];
    systemPrompt: string;
}

const emptyForm = (): FormState => ({
    id: "",
    name: "",
    description: "",
    provider: "",
    model: "",
    thinkingLevel: "",
    toolsType: "inherit",
    selectedTools: [],
    skillsType: "none",
    selectedSkills: [],
    extensionsMode: "custom",
    selectedExtensions: [],
    systemPrompt: "",
});

const form = ref<FormState>(emptyForm());

const selectedModelValue = computed(() =>
    form.value.provider && form.value.model ? `${form.value.provider}/${form.value.model}` : form.value.model || "",
);

function selectModel(val: string) {
    if (!val) {
        form.value.provider = "";
        form.value.model = "";
    } else {
        const parsed = splitModelId(val);
        if (parsed) {
            form.value.provider = parsed.provider;
            form.value.model = parsed.model;
        } else {
            form.value.provider = "";
            form.value.model = val;
        }
    }
}

let loadSeq = 0;

async function loadAll(agentId: string) {
    if (!agentId) return;
    const seq = ++loadSeq;
    loading.value = true;
    toolsLoaded.value = false;
    skillsLoaded.value = false;
    try {
        let fetchedToolsOk = false;
        let fetchedSkillsOk = false;
        const [subs, toolsRes, skillsRes, extsRes] = await Promise.all([
            ctx.api.ext<SubagentConfig[]>(`/agents/${encodeURIComponent(agentId)}`, { silent: true }),
            ctx.api.get<{ tools?: Array<{ name: string; extensionId?: string }>; disabledTools?: string[] }>(`/api/agents/${encodeURIComponent(agentId)}/tools`, { silent: true })
                .then((res) => { fetchedToolsOk = true; return res; })
                .catch(() => ({ tools: [] as Array<{ name: string; extensionId?: string }>, disabledTools: [] as string[] })),
            ctx.api.get<{ skills?: Array<{ id?: string; name: string; enabled?: boolean }> }>(`/api/skills/${encodeURIComponent(agentId)}`, { silent: true })
                .then((res) => { fetchedSkillsOk = true; return res; })
                .catch(() => ({ skills: [] as Array<{ id?: string; name: string; enabled?: boolean }> })),
            ctx.api.get<Array<{ id: string; name: string; enabled: boolean; tags?: string[] }>>("/api/extensions", { silent: true }).catch(() => []),
        ]);
        if (seq !== loadSeq || agentId !== resolvedAgentId.value) return;
        list.value = Array.isArray(subs) ? subs : [];
        toolsLoaded.value = fetchedToolsOk;
        skillsLoaded.value = fetchedSkillsOk;
        const parentDisabledTools = new Set(Array.isArray(toolsRes?.disabledTools) ? toolsRes.disabledTools : []);
        availableTools.value = (toolsRes?.tools ?? [])
            .filter((t) => t.extensionId !== SELF_EXTENSION_ID && t.name !== "subagent")
            .map((t) => ({ name: t.name, disabled: parentDisabledTools.has(t.name) }));
        availableSkills.value = (Array.isArray(skillsRes?.skills) ? skillsRes.skills : []).map((s) => ({
            id: s.id ?? s.name,
            name: s.name,
            disabled: s.enabled === false,
        }));
        allExtensions.value = (Array.isArray(extsRes) ? extsRes : [])
            .filter((ext) => ext.id !== SELF_EXTENSION_ID && !(Array.isArray(ext.tags) && ext.tags.includes(NO_SUBSESSION_TAG)))
            .map(({ id, name, enabled }) => ({ id, name, enabled: Boolean(enabled) }));
    } catch (e: any) {
        if (seq === loadSeq) {
            ctx.ui.toast.error(e?.message || tr("加载子代理失败", "Failed to load subagents"));
        }
    } finally {
        if (seq === loadSeq) loading.value = false;
    }
}

watch(resolvedAgentId, (id, prev) => {
    if (prev !== undefined && id !== prev) {
        closeModal();
    }
    void loadAll(id);
}, { immediate: true });

watch(
    () => form.value.toolsType,
    (next, prev) => {
        if (prev === "inherit" && next === "custom" && form.value.selectedTools.length === 0 && availableTools.value.length > 0) {
            form.value.selectedTools = availableTools.value.map((t) => t.name);
        }
    },
);

function openCreate() {
    isEditing.value = false;
    editingId.value = "";
    originalDisabledTools.value = [];
    originalDisabledSkills.value = [];
    form.value = emptyForm();
    openModal();
}

function openEdit(sub: SubagentConfig) {
    isEditing.value = true;
    editingId.value = sub.id;
    const toolsType = sub.tools?.type ?? "inherit";
    const deniedTools = sub.tools?.disabledTools ?? [];
    const skillsType = sub.skills?.type ?? "none";
    const deniedSkills = sub.skills?.disabledSkills ?? [];
    originalDisabledTools.value = [...deniedTools];
    originalDisabledSkills.value = [...deniedSkills];
    form.value = {
        id: sub.id,
        name: sub.name,
        description: sub.description,
        provider: sub.provider ?? "",
        model: sub.model ?? "",
        thinkingLevel: sub.thinkingLevel ?? "",
        toolsType,
        selectedTools: toolsType === "custom"
            ? availableTools.value.map((t) => t.name).filter((n) => !deniedTools.includes(n))
            : availableTools.value.map((t) => t.name),
        skillsType,
        selectedSkills: skillsType === "custom"
            ? availableSkills.value.map((s) => s.id).filter((id) => !deniedSkills.includes(id))
            : availableSkills.value.map((s) => s.id),
        extensionsMode: sub.extensionsMode === "config" ? "config" : "custom",
        selectedExtensions: [...(sub.extensions ?? [])],
        systemPrompt: sub.systemPrompt,
    };
    openModal();
}

function toggleItem(arr: string[], id: string) {
    const idx = arr.indexOf(id);
    if (idx >= 0) arr.splice(idx, 1);
    else arr.push(id);
}

const allToolsSelected = computed(() =>
    availableTools.value.length > 0 && availableTools.value.every((t) => form.value.selectedTools.includes(t.name)),
);
function toggleSelectAllTools() {
    form.value.selectedTools = allToolsSelected.value ? [] : availableTools.value.map((t) => t.name);
}

const allSkillsSelected = computed(() =>
    availableSkills.value.length > 0 && availableSkills.value.every((s) => form.value.selectedSkills.includes(s.id)),
);
function toggleSelectAllSkills() {
    form.value.selectedSkills = allSkillsSelected.value ? [] : availableSkills.value.map((s) => s.id);
}

const allEnabledExtensionsSelected = computed(() =>
    enabledExtensions.value.length > 0 && enabledExtensions.value.every((e) => form.value.selectedExtensions.includes(e.id)),
);
function toggleSelectAllExtensions() {
    if (allEnabledExtensionsSelected.value) {
        form.value.selectedExtensions = [];
    } else {
        const merged = new Set([...form.value.selectedExtensions, ...enabledExtensions.value.map((e) => e.id)]);
        form.value.selectedExtensions = [...merged];
    }
}

function toolsBadgeLabel(sub: SubagentConfig): string {
    if (!sub.tools || sub.tools.type === "inherit") return tr("工具: 继承", "Tools: Inherit");
    const total = availableTools.value.length;
    const disabled = (sub.tools.disabledTools ?? []).length;
    const enabledCount = Math.max(0, total - disabled);
    return total > 0
        ? tr(`工具: ${enabledCount}/${total}`, `Tools: ${enabledCount}/${total}`)
        : tr("工具: 自定义", "Tools: Custom");
}

function skillsBadgeLabel(sub: SubagentConfig): string {
    const type = sub.skills?.type ?? "none";
    if (type === "none") return tr("技能: 无", "Skills: None");
    if (type === "inherit") return tr("技能: 继承", "Skills: Inherit");
    const total = availableSkills.value.length;
    const disabled = (sub.skills?.disabledSkills ?? []).length;
    const enabledCount = Math.max(0, total - disabled);
    return total > 0
        ? tr(`技能: ${enabledCount}/${total}`, `Skills: ${enabledCount}/${total}`)
        : tr("技能: 自定义", "Skills: Custom");
}

function extensionsBadgeLabel(sub: SubagentConfig): string {
    if (sub.extensionsMode === "config") return tr("扩展: 全局默认", "Extensions: Default");
    const count = (sub.extensions ?? []).length;
    return tr(`扩展: ${count}`, `Extensions: ${count}`);
}

async function submit() {
    const agentId = resolvedAgentId.value;
    if (!agentId) return;
    if (!form.value.id.trim() || !form.value.name.trim() || !form.value.description.trim() || !form.value.systemPrompt.trim()) {
        ctx.ui.toast.error(tr("请填写 ID、名称、描述和系统提示词", "ID, name, description, and system prompt are required"));
        return;
    }
    if (!/^[a-zA-Z0-9_-]+$/.test(form.value.id.trim())) {
        ctx.ui.toast.error(tr("ID 仅允许字母、数字、下划线和连字符", "ID must contain only letters, numbers, underscores, and hyphens"));
        return;
    }
    const trimmedId = form.value.id.trim();
    if (!isEditing.value && list.value.some((s) => s.id === trimmedId)) {
        ctx.ui.toast.error(tr(`子代理 ID「${trimmedId}」已存在`, `Subagent ID "${trimmedId}" already exists`));
        return;
    }
    saving.value = true;
    try {
        // 父工具/技能清单拉取失败时保留原禁用列表，防止保存 custom 模式误清空原有禁用配置
        const disabledTools = form.value.toolsType === "custom"
            ? (toolsLoaded.value
                ? availableTools.value.map((t) => t.name).filter((n) => !form.value.selectedTools.includes(n))
                : [...originalDisabledTools.value])
            : undefined;
        const disabledSkills = form.value.skillsType === "custom"
            ? (skillsLoaded.value
                ? availableSkills.value.map((s) => s.id).filter((id) => !form.value.selectedSkills.includes(id))
                : [...originalDisabledSkills.value])
            : undefined;
        const payload: Record<string, unknown> = {
            id: form.value.id.trim(),
            name: form.value.name.trim(),
            description: form.value.description.trim(),
            provider: form.value.provider,
            model: form.value.model,
            thinkingLevel: form.value.thinkingLevel || null,
            tools: form.value.toolsType === "custom" ? { type: "custom", disabledTools } : { type: "inherit" },
            skills: form.value.skillsType === "custom"
                ? { type: "custom", disabledSkills }
                : { type: form.value.skillsType },
            extensionsMode: form.value.extensionsMode,
            extensions: form.value.selectedExtensions,
            systemPrompt: form.value.systemPrompt,
        };
        if (isEditing.value) {
            const updated = await ctx.api.ext<SubagentConfig>(
                `/agents/${encodeURIComponent(agentId)}/${encodeURIComponent(editingId.value)}`,
                { method: "PUT", body: payload, silent: true },
            );
            if (!updated || typeof updated.id !== "string" || !updated.id) {
                throw new Error(tr("保存失败：服务端返回数据无效", "Save failed: invalid server response"));
            }
            if (agentId === resolvedAgentId.value) {
                list.value = list.value.map((s) => (s.id === editingId.value ? updated : s));
            }
        } else {
            const created = await ctx.api.ext<SubagentConfig>(
                `/agents/${encodeURIComponent(agentId)}`,
                { method: "POST", body: payload, silent: true },
            );
            if (!created || typeof created.id !== "string" || !created.id) {
                throw new Error(tr("保存失败：服务端返回数据无效", "Save failed: invalid server response"));
            }
            if (agentId === resolvedAgentId.value) {
                list.value = [...list.value, created];
            }
        }
        ctx.ui.toast.success(tr("已保存", "Saved"));
        closeModal();
    } catch (e: any) {
        ctx.ui.toast.error(e?.message || tr("保存失败", "Save failed"));
    } finally {
        saving.value = false;
    }
}

async function remove(sub: SubagentConfig) {
    const agentId = resolvedAgentId.value;
    if (!agentId) return;
    const ok = await ctx.ui.confirm({
        title: tr("删除子代理", "Delete Subagent"),
        message: tr(`确定删除子代理「${sub.name}」吗？`, `Delete subagent "${sub.name}"?`),
        danger: true,
    });
    if (!ok) return;
    try {
        await ctx.api.ext(`/agents/${encodeURIComponent(agentId)}/${encodeURIComponent(sub.id)}`, { method: "DELETE", silent: true });
        if (agentId === resolvedAgentId.value) {
            list.value = list.value.filter((s) => s.id !== sub.id);
        }
        ctx.ui.toast.success(tr("已删除", "Deleted"));
    } catch (e: any) {
        ctx.ui.toast.error(e?.message || tr("删除失败", "Delete failed"));
    }
}

</script>

<template>
    <div class="space-y-4">
        <div class="flex items-center justify-between gap-2">
            <div class="flex items-center gap-2">
                <UserGroupIcon class="w-5 h-5 opacity-70" />
                <h3 class="font-semibold text-base">{{ tr("预设子代理", "Preset Subagents") }}</h3>
                <span class="badge badge-ghost badge-sm">{{ list.length }}</span>
            </div>
            <button type="button" class="btn btn-primary btn-sm gap-1" @click="openCreate">
                <PlusIcon class="w-4 h-4" />
                {{ tr("新建子代理", "New Subagent") }}
            </button>
        </div>

        <div v-if="loading" class="flex justify-center py-10">
            <span class="loading loading-spinner loading-md text-primary"></span>
        </div>

        <div v-else-if="list.length === 0" class="rounded-xl border border-dashed border-base-300 p-8 text-center text-sm opacity-60">
            {{ tr("暂无预设子代理，点击右上角新建。", "No preset subagents yet.") }}
        </div>

        <div v-else class="grid gap-3" :class="compact ? 'grid-cols-1' : 'grid-cols-1 md:grid-cols-2'">
            <div v-for="sub in list" :key="sub.id"
                class="card bg-base-200/60 border border-base-300 p-4 flex flex-col gap-2">
                <div class="flex items-start justify-between gap-2">
                    <div class="min-w-0">
                        <div class="font-semibold text-sm truncate">{{ sub.name }}</div>
                        <div class="font-mono text-xs opacity-50">{{ sub.id }}</div>
                    </div>
                    <div class="flex items-center gap-1 shrink-0">
                        <button type="button" class="btn btn-ghost btn-xs btn-circle" @click="openEdit(sub)"
                            :title="tr('编辑', 'Edit')">
                            <PencilIcon class="w-3.5 h-3.5" />
                        </button>
                        <button type="button" class="btn btn-ghost btn-xs btn-circle text-error/70 hover:text-error"
                            @click="remove(sub)" :title="tr('删除', 'Delete')">
                            <TrashIcon class="w-3.5 h-3.5" />
                        </button>
                    </div>
                </div>
                <p class="text-xs opacity-70 line-clamp-2">{{ sub.description }}</p>
                <div class="flex flex-wrap gap-1.5 text-[11px] mt-auto pt-1">
                    <span class="badge badge-ghost badge-xs gap-1">
                        <CpuChipIcon class="w-3 h-3" />
                        {{ sub.provider && sub.model ? `${sub.provider}/${sub.model}` : (sub.model || tr("继承模型", "Inherit")) }}
                    </span>
                    <span v-if="sub.thinkingLevel" class="badge badge-outline badge-xs">
                        {{ getThinkingLevelLabel(sub.thinkingLevel, ctx.locale) }}
                    </span>
                    <span class="badge badge-ghost badge-xs">{{ toolsBadgeLabel(sub) }}</span>
                    <span class="badge badge-ghost badge-xs">{{ skillsBadgeLabel(sub) }}</span>
                    <span class="badge badge-ghost badge-xs">{{ extensionsBadgeLabel(sub) }}</span>
                </div>
            </div>
        </div>

        <!-- 创建/编辑弹窗（使用原生 <dialog> 脱离移动端抽屉 transform 约束） -->
        <dialog ref="modalRef" class="modal" @close="onDialogClose">
            <div v-if="showModal" class="modal-box max-w-2xl max-h-[85vh] overflow-y-auto space-y-4">
                <div class="flex items-center justify-between gap-2">
                    <h3 class="font-bold text-base">
                        {{ isEditing ? tr("编辑子代理", "Edit Subagent") : tr("新建子代理", "New Subagent") }}
                    </h3>
                    <button type="button" class="btn btn-sm btn-circle btn-ghost"
                        :aria-label="tr('关闭', 'Close')" @click="closeModal">
                        ✕
                    </button>
                </div>
                <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <label class="flex flex-col gap-1 w-full">
                        <span class="text-xs font-medium text-base-content/75">ID *</span>
                        <input v-model="form.id" :disabled="isEditing" class="input input-bordered input-sm font-mono w-full"
                            placeholder="researcher" />
                    </label>
                    <label class="flex flex-col gap-1 w-full">
                        <span class="text-xs font-medium text-base-content/75">{{ tr("名称 *", "Name *") }}</span>
                        <input v-model="form.name" class="input input-bordered input-sm w-full" :placeholder="tr('调研助手', 'Research Assistant')" />
                    </label>
                </div>
                <label class="flex flex-col gap-1 w-full">
                    <span class="text-xs font-medium text-base-content/75">{{ tr("描述 *", "Description *") }}</span>
                    <input v-model="form.description" class="input input-bordered input-sm w-full" />
                </label>

                <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <div class="flex flex-col gap-1 w-full">
                        <span class="text-xs font-medium text-base-content/75">{{ tr("模型", "Model") }}</span>
                        <ModelPicker
                            :model-value="selectedModelValue"
                            :models="availableModelGroups"
                            allow-empty
                            :empty-label="tr('继承父智能体模型', 'Inherit parent model')"
                            :include-provider="false"
                            variant="panel"
                            @select="selectModel"
                        />
                    </div>
                    <label class="flex flex-col gap-1 w-full">
                        <span class="text-xs font-medium text-base-content/75">{{ tr("思考档位", "Thinking Level") }}</span>
                        <ThinkingLevelPicker
                            v-model="form.thinkingLevel"
                            :levels="THINKING_LEVELS"
                            allow-empty
                            :empty-label="tr('继承父智能体', 'Inherit parent agent')"
                            variant="select"
                        />
                    </label>
                </div>

                <!-- Tools -->
                <div class="space-y-1.5">
                    <div class="flex items-center gap-3 text-xs">
                        <span class="font-medium">{{ tr("工具权限", "Tools") }}</span>
                        <label class="flex items-center gap-1 cursor-pointer">
                            <input type="radio" class="radio radio-xs" value="inherit" v-model="form.toolsType" />
                            <span>{{ tr("继承", "Inherit") }}</span>
                        </label>
                        <label class="flex items-center gap-1 cursor-pointer">
                            <input type="radio" class="radio radio-xs" value="custom" v-model="form.toolsType" />
                            <span>{{ tr("自定义", "Custom") }}</span>
                        </label>
                        <button v-if="form.toolsType === 'custom' && availableTools.length > 0" type="button"
                            class="btn btn-ghost btn-xs ml-auto" @click="toggleSelectAllTools">
                            {{ allToolsSelected ? tr("取消全选", "Clear all") : tr("全选", "Select all") }}
                        </button>
                    </div>
                    <div v-if="form.toolsType === 'custom'" class="flex flex-wrap gap-1.5 max-h-32 overflow-y-auto p-2 rounded-lg bg-base-200">
                        <span v-if="availableTools.length === 0" class="text-xs opacity-50">
                            {{ tr("父智能体无可用工具", "No tools available in parent agent") }}
                        </span>
                        <label v-for="tool in availableTools" :key="tool.name"
                            class="badge badge-sm gap-1 cursor-pointer"
                            :class="tool.disabled ? 'badge-warning badge-outline' : ''">
                            <input type="checkbox" class="checkbox checkbox-xs"
                                :checked="form.selectedTools.includes(tool.name)"
                                @change="toggleItem(form.selectedTools, tool.name)" />
                            <span class="font-mono">{{ tool.name }}</span>
                            <span v-if="tool.disabled" class="opacity-75 text-[10px]">
                                ({{ tr("已禁用", "Disabled") }})
                            </span>
                        </label>
                    </div>
                    <p v-else-if="availableTools.length > 0" class="text-xs text-base-content/60 px-2 py-1.5 rounded-lg bg-base-200/70">
                        {{ tr(`父智能体已禁用 ${parentDeniedToolsCount} 个工具`, `Parent agent has ${parentDeniedToolsCount} denied tool(s)`) }}
                    </p>
                </div>

                <!-- Skills -->
                <div class="space-y-1.5">
                    <div class="flex items-center gap-3 text-xs">
                        <span class="font-medium">{{ tr("技能", "Skills") }}</span>
                        <label class="flex items-center gap-1 cursor-pointer">
                            <input type="radio" class="radio radio-xs" value="none" v-model="form.skillsType" />
                            <span>{{ tr("无", "None") }}</span>
                        </label>
                        <label class="flex items-center gap-1 cursor-pointer">
                            <input type="radio" class="radio radio-xs" value="inherit" v-model="form.skillsType" />
                            <span>{{ tr("继承", "Inherit") }}</span>
                        </label>
                        <label class="flex items-center gap-1 cursor-pointer">
                            <input type="radio" class="radio radio-xs" value="custom" v-model="form.skillsType" />
                            <span>{{ tr("自定义", "Custom") }}</span>
                        </label>
                        <button v-if="form.skillsType === 'custom' && availableSkills.length > 0" type="button"
                            class="btn btn-ghost btn-xs ml-auto" @click="toggleSelectAllSkills">
                            {{ allSkillsSelected ? tr("取消全选", "Clear all") : tr("全选", "Select all") }}
                        </button>
                    </div>
                    <div v-if="form.skillsType === 'custom'" class="flex flex-wrap gap-1.5 max-h-32 overflow-y-auto p-2 rounded-lg bg-base-200">
                        <span v-if="availableSkills.length === 0" class="text-xs opacity-50">
                            {{ tr("父智能体无可用技能", "No skills available in parent agent") }}
                        </span>
                        <label v-for="sk in availableSkills" :key="sk.id"
                            class="badge badge-sm gap-1 cursor-pointer"
                            :class="sk.disabled ? 'badge-warning badge-outline' : ''">
                            <input type="checkbox" class="checkbox checkbox-xs"
                                :checked="form.selectedSkills.includes(sk.id)"
                                @change="toggleItem(form.selectedSkills, sk.id)" />
                            <span>{{ sk.name || sk.id }}</span>
                            <span v-if="sk.disabled" class="opacity-75 text-[10px]">
                                ({{ tr("已禁用", "Disabled") }})
                            </span>
                        </label>
                    </div>
                    <p v-else-if="form.skillsType === 'inherit' && availableSkills.length > 0" class="text-xs text-base-content/60 px-2 py-1.5 rounded-lg bg-base-200/70">
                        {{ tr(`父智能体已禁用 ${parentDisabledSkillsCount} 个技能`, `Parent agent has ${parentDisabledSkillsCount} disabled skill(s)`) }}
                    </p>
                </div>

                <!-- Extensions -->
                <div class="space-y-1.5">
                    <div class="flex items-center gap-3 text-xs">
                        <span class="font-medium">{{ tr("挂载扩展", "Extensions") }}</span>
                        <label class="flex items-center gap-1 cursor-pointer">
                            <input type="radio" class="radio radio-xs" value="custom" v-model="form.extensionsMode" />
                            <span>{{ tr("自定义白名单", "Custom") }}</span>
                        </label>
                        <label class="flex items-center gap-1 cursor-pointer">
                            <input type="radio" class="radio radio-xs" value="config" v-model="form.extensionsMode" />
                            <span>{{ tr("使用全局默认集", "Global defaults") }}</span>
                        </label>
                        <button v-if="form.extensionsMode === 'custom' && enabledExtensions.length > 0" type="button"
                            class="btn btn-ghost btn-xs ml-auto" @click="toggleSelectAllExtensions">
                            {{ allEnabledExtensionsSelected ? tr("取消全选", "Clear all") : tr("全选", "Select all") }}
                        </button>
                    </div>
                    <div v-if="form.extensionsMode === 'custom'" class="flex flex-wrap gap-1.5 max-h-32 overflow-y-auto p-2 rounded-lg bg-base-200">
                        <span v-if="formExtensionOptions.length === 0" class="text-xs opacity-50">
                            {{ tr("暂无可挂载扩展", "No mountable extensions available") }}
                        </span>
                        <label v-for="ext in formExtensionOptions" :key="ext.id"
                            class="badge badge-sm gap-1 cursor-pointer"
                            :class="ext.disabled ? 'badge-warning badge-outline' : ''">
                            <input type="checkbox" class="checkbox checkbox-xs"
                                :checked="form.selectedExtensions.includes(ext.id)"
                                @change="toggleItem(form.selectedExtensions, ext.id)" />
                            <span>{{ ext.name }}</span>
                            <span v-if="ext.disabled" class="opacity-75 text-[10px]">
                                ({{ ext.missing ? tr("未安装", "Missing") : tr("已禁用", "Disabled") }})
                            </span>
                        </label>
                    </div>
                    <p v-else class="text-xs text-base-content/60 px-2 py-1.5 rounded-lg bg-base-200/70">
                        {{ tr("使用系统全局默认启用扩展集（排除 subagents 防递归）", "Uses the system global default enabled extensions (excluding subagents to prevent recursion)") }}
                    </p>
                </div>

                <label class="flex flex-col gap-1 w-full">
                    <span class="text-xs font-medium text-base-content/75">{{ tr("系统提示词 *", "System Prompt *") }}</span>
                    <textarea v-model="form.systemPrompt" rows="6" class="textarea textarea-bordered text-xs font-mono w-full" />
                </label>

                <div class="modal-action">
                    <button type="button" class="btn btn-ghost btn-sm" @click="closeModal">
                        {{ tr("取消", "Cancel") }}
                    </button>
                    <button type="button" class="btn btn-primary btn-sm" :disabled="saving" @click="submit">
                        <span v-if="saving" class="loading loading-spinner loading-xs"></span>
                        {{ tr("保存", "Save") }}
                    </button>
                </div>
            </div>
            <form method="dialog" class="modal-backdrop">
                <button type="submit">{{ tr("关闭", "Close") }}</button>
            </form>
        </dialog>
    </div>
</template>
