<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref } from "vue";
import {
    CheckIcon,
    ChevronDownIcon,
    Cog6ToothIcon,
    MagnifyingGlassIcon,
    PencilIcon,
    PhotoIcon,
    PlusIcon,
    StarIcon,
    TrashIcon,
    UserGroupIcon,
    UsersIcon,
    XMarkIcon,
} from "@heroicons/vue/24/outline";
import {
    useHostContext,
    useAvailableModels,
    pickLocaleText,
    getThinkingLevelLabel,
    AgentAvatar,
} from "@seedagent/sdk/ui";
import MemberEditor, { type MemberDraft } from "./MemberEditor.vue";
import GroupDefaultSettingsFields from "./GroupDefaultSettingsFields.vue";
import { buildMemberSource } from "./member-source";
import {
    GROUP_NAME_MAX_CHARS,
    createEmptyMemberDraft,
    useGroupSettingsForm,
    validateGroupName,
    validateMemberDraft,
} from "./group-form";
import { HUB_AGENT_ID } from "../group-constants";

interface AgentItem {
    id: string;
    name: string;
    avatar?: string;
    description?: string;
    internal?: boolean;
}

interface MemberRow extends MemberDraft {
    _rowId: number;
}

const AGENT_DRAG_TYPE = "application/x-seedcode-agent-id";

const ctx = useHostContext();
const tr = (zh: string, en: string) => pickLocaleText(ctx.locale, { zh, en });

let nextRowId = 1;

function createEmptyInlineRow(): MemberRow {
    return {
        _rowId: nextRowId++,
        ...createEmptyMemberDraft("inline"),
    };
}

function createDefaultOwnerRow(): MemberRow {
    const row = createEmptyInlineRow();
    row.name = tr("群主", "Lead");
    row.persistent = true;
    row.systemPrompt = tr(
        "你是本群的主持人与总协调者，负责理解用户需求、合理分配任务给合适的群成员，并在汇总大家结论后给出清晰答复。",
        "You are the group lead and coordinator. Understand user goals, delegate tasks to appropriate members, and synthesize clear answers.",
    );
    return row;
}

const hasHeaderSlot = ref(false);
const availableModels = useAvailableModels(ctx);
const {
    groupName,
    groupIcon,
    iconInputRef,
    bulletin,
    executionMode,
    defaultResponderKind,
    defaultProvider,
    defaultModel,
    defaultThinkingLevel,
    selectedDefaultModel,
    selectDefaultModel,
    onIconFileChange,
    clearIcon,
    catalog,
    loadCatalog,
} = useGroupSettingsForm(ctx, tr, { groupName: tr("新建群聊", "New Group") });
const members = ref<MemberRow[]>([createDefaultOwnerRow()]);
const agentQuery = ref("");
const creating = ref(false);
const moreOpen = ref(false);

const allAgents = ref<AgentItem[]>([]);
const agentsLoadFailed = ref(false);

// Member edit modal state (draft copy isolated from list until Save)
const editFormOpen = ref(false);
const editRowId = ref<number | null>(null);
const editDraft = ref<MemberRow>(createEmptyInlineRow());
const removeOnCancelRowId = ref<number | null>(null);

const selectableAgents = computed(() =>
    allAgents.value.filter((a) => a.id !== HUB_AGENT_ID && !a.internal),
);

const filteredAgents = computed(() => {
    const q = agentQuery.value.trim().toLowerCase();
    if (!q) return selectableAgents.value;
    return selectableAgents.value.filter((a) =>
        [a.name, a.description, a.id].some((v) => v?.toLowerCase().includes(q)),
    );
});

const addedAgentIds = computed(() =>
    new Set(members.value.filter((m) => m.type === "agent" && m.agentId).map((m) => m.agentId)),
);

const isAdded = (agentId: string) => addedAgentIds.value.has(agentId);

const duplicateAgents = computed(() => {
    const seen = new Set<string>();
    for (const m of members.value) {
        if (m.type !== "agent" || !m.agentId) continue;
        if (seen.has(m.agentId)) return true;
        seen.add(m.agentId);
    }
    return false;
});

const createDisabledReason = computed(() => {
    const groupErr = validateGroupName(groupName.value, tr);
    if (groupErr) return groupErr;
    if (members.value.length === 0) return tr("至少需要一名成员", "At least one member is required");
    for (let i = 0; i < members.value.length; i += 1) {
        const current = members.value[i]!;
        const others = members.value.slice(0, i).map((m) => ({ name: m.name, type: m.type, agentId: m.agentId }));
        const err = validateMemberDraft(current, others, tr);
        if (err) return err;
    }
    return "";
});

const valid = computed(() => createDisabledReason.value === "");

const editFormError = computed(() =>
    validateMemberDraft(
        editDraft.value,
        members.value
            .filter((m) => m._rowId !== editRowId.value)
            .map((m) => ({ name: m.name, type: m.type, agentId: m.agentId })),
        tr,
    ),
);

const editFormValid = computed(() => editFormError.value === "");

function uniqueMemberName(base: string): string {
    const existing = new Set(members.value.map((m) => m.name.trim().toLowerCase()));
    const clean = base.trim() || tr("成员", "Member");
    if (!existing.has(clean.toLowerCase())) return clean;
    let i = 2;
    while (existing.has(`${clean}${i}`.toLowerCase())) i += 1;
    return `${clean}${i}`;
}

function addAgent(agent: AgentItem) {
    if (isAdded(agent.id)) return;
    const row: MemberRow = {
        ...createEmptyInlineRow(),
        type: "agent",
        agentId: agent.id,
        name: uniqueMemberName(agent.name || agent.id),
        description: agent.description ?? "",
        persistent: false,
    };
    members.value = [...members.value, row];
}

function setOwner(rowId: number) {
    const idx = members.value.findIndex((m) => m._rowId === rowId);
    if (idx <= 0) return;
    const next = [...members.value];
    const [picked] = next.splice(idx, 1);
    next.unshift(picked);
    members.value = next;
}

function removeMember(rowId: number) {
    if (members.value.length <= 1) return;
    if (editRowId.value === rowId) {
        editFormOpen.value = false;
        editRowId.value = null;
        removeOnCancelRowId.value = null;
    }
    members.value = members.value.filter((m) => m._rowId !== rowId);
}

function cloneRow(row: MemberRow): MemberRow {
    return {
        ...row,
        disabledTools: [...row.disabledTools],
        disabledSkills: [...row.disabledSkills],
        extensions: [...row.extensions],
    };
}

function openEdit(member: MemberRow, newlyAdded = false) {
    editRowId.value = member._rowId;
    editDraft.value = cloneRow(member);
    removeOnCancelRowId.value = newlyAdded ? member._rowId : null;
    editFormOpen.value = true;
    void nextTick(() => {
        const input = document.querySelector<HTMLInputElement | HTMLTextAreaElement>(
            '[data-team-chat-edit-modal] input[type="text"], [data-team-chat-edit-modal] input:not([type]), [data-team-chat-edit-modal] textarea',
        );
        input?.focus();
    });
}

function closeEdit() {
    if (removeOnCancelRowId.value != null) {
        members.value = members.value.filter((m) => m._rowId !== removeOnCancelRowId.value);
    }
    editFormOpen.value = false;
    editRowId.value = null;
    removeOnCancelRowId.value = null;
}

function saveEdit() {
    if (!editFormValid.value || editRowId.value == null) return;
    const rowId = editRowId.value;
    members.value = members.value.map((m) =>
        m._rowId === rowId ? { ...cloneRow(editDraft.value), _rowId: rowId } : m,
    );
    editFormOpen.value = false;
    editRowId.value = null;
    removeOnCancelRowId.value = null;
}

function addCustomMember() {
    const row = createEmptyInlineRow();
    members.value = [...members.value, row];
    openEdit(row, true);
}

// Drag & Drop from Agent Library to Members Column
const dragActive = ref(false);
let dragDepth = 0;

function onAgentDragStart(event: DragEvent, agent: AgentItem) {
    if (isAdded(agent.id)) {
        event.preventDefault();
        return;
    }
    if (!event.dataTransfer) return;
    event.dataTransfer.effectAllowed = "copy";
    event.dataTransfer.setData(AGENT_DRAG_TYPE, agent.id);
    event.dataTransfer.setData("text/plain", agent.id);
}

function isAgentDrag(event: DragEvent): boolean {
    return Array.from(event.dataTransfer?.types ?? []).includes(AGENT_DRAG_TYPE);
}

function onAgentDragEnter(event: DragEvent) {
    if (!isAgentDrag(event)) return;
    event.preventDefault();
    dragDepth += 1;
    dragActive.value = true;
}

function onAgentDragOver(event: DragEvent) {
    if (!isAgentDrag(event)) return;
    event.preventDefault();
    if (event.dataTransfer) event.dataTransfer.dropEffect = "copy";
}

function onAgentDragLeave(event: DragEvent) {
    if (!isAgentDrag(event)) return;
    dragDepth = Math.max(0, dragDepth - 1);
    if (dragDepth === 0) dragActive.value = false;
}

function onAgentDragEnd() {
    dragDepth = 0;
    dragActive.value = false;
}

function onAgentDrop(event: DragEvent) {
    dragDepth = 0;
    dragActive.value = false;
    const id = (event.dataTransfer?.getData(AGENT_DRAG_TYPE) || "").trim();
    if (!id) return;
    const agent = selectableAgents.value.find((a) => a.id === id);
    if (agent) addAgent(agent);
}

function mapSnapshotAgents(): AgentItem[] {
    return (ctx.state.get().agents ?? []).map((a: any) => ({
        id: a.id,
        name: a.name || a.id,
        avatar: a.avatar,
        description: a.description,
        internal: a.internal,
    }));
}

async function loadAgents() {
    agentsLoadFailed.value = false;
    try {
        const res = await ctx.api.get<AgentItem[] | { agents?: AgentItem[] }>("/api/agents", { silent: true });
        const list = Array.isArray(res) ? res : Array.isArray(res?.agents) ? res.agents : [];
        if (list.length > 0) {
            allAgents.value = list;
            return;
        }
        allAgents.value = mapSnapshotAgents();
    } catch {
        const fallback = mapSnapshotAgents();
        if (fallback.length > 0) {
            allAgents.value = fallback;
        } else {
            agentsLoadFailed.value = true;
        }
    }
}

function onGlobalKeydown(e: KeyboardEvent) {
    if (e.key === "Escape" && !e.defaultPrevented && editFormOpen.value) {
        closeEdit();
        e.preventDefault();
    }
}

onMounted(async () => {
    hasHeaderSlot.value = ctx.ui.hasHeaderSlot();
    document.addEventListener("keydown", onGlobalKeydown);
    await Promise.all([loadAgents(), loadCatalog()]);
});

onBeforeUnmount(() => {
    document.removeEventListener("keydown", onGlobalKeydown);
});

function rowToApiMember(m: MemberRow) {
    return {
        name: m.name.trim(),
        ...(m.description.trim() ? { description: m.description.trim() } : {}),
        persistent: m.persistent,
        source: buildMemberSource(m),
    };
}

async function submit() {
    if (creating.value || !valid.value) return;
    creating.value = true;
    try {
        const body: Record<string, unknown> = {
            name: groupName.value.trim(),
            ...(groupIcon.value ? { icon: groupIcon.value } : {}),
            bulletin: bulletin.value.trim(),
            executionMode: executionMode.value,
            members: members.value.map(rowToApiMember),
            ...(defaultProvider.value && defaultModel.value
                ? { defaultProvider: defaultProvider.value, defaultModel: defaultModel.value }
                : {}),
            ...(defaultThinkingLevel.value ? { defaultThinkingLevel: defaultThinkingLevel.value } : {}),
        };
        if (defaultResponderKind.value !== "member") {
            body.defaultResponder = { kind: defaultResponderKind.value };
        }
        const res = await ctx.api.ext<{ shellSessionId?: string; sessionId?: string }>(
            "/groups",
            { method: "POST", body },
        );
        const sid = res?.shellSessionId || res?.sessionId;
        await ctx.ui.refreshSessions();
        ctx.ui.toast.success(tr("群聊已创建", "Group chat created"));
        if (sid) {
            ctx.ui.navigate(`/chat/${encodeURIComponent(sid)}`);
        }
    } catch (e: any) {
        ctx.ui.toast.error(e?.message || tr("创建群聊失败", "Failed to create group"));
    } finally {
        creating.value = false;
    }
}
</script>

<template>
    <div class="flex flex-col h-full min-h-0">
        <!-- 顶栏主操作按钮：通过 Teleport 注入宿主 ViewHeader 的 #seed-ext-route-actions -->
        <Teleport v-if="hasHeaderSlot" to="#seed-ext-route-actions">
            <button type="button" class="btn btn-primary btn-sm" :disabled="!valid || creating"
                :title="valid ? '' : createDisabledReason" @click="submit">
                <span v-if="creating" class="loading loading-spinner loading-xs"></span>
                {{ tr("创建群聊", "Create Group") }}
            </button>
        </Teleport>

        <div class="flex-1 overflow-y-auto p-4 md:p-6">
            <div class="space-y-6">
                <!-- 无宿主顶栏插槽时的兜底操作条 -->
                <div v-if="!hasHeaderSlot" class="flex items-center justify-between">
                    <h2 class="text-lg font-bold">{{ tr("新建群聊", "New Group Chat") }}</h2>
                    <button type="button" class="btn btn-primary btn-sm" :disabled="!valid || creating"
                        :title="valid ? '' : createDisabledReason" @click="submit">
                        <span v-if="creating" class="loading loading-spinner loading-xs"></span>
                        {{ tr("创建群聊", "Create Group") }}
                    </button>
                </div>

                <!-- 顶部群信息卡片 -->
                <section class="card bg-base-200 border border-base-300 shadow-sm">
                    <div class="card-body p-4">
                        <div class="flex flex-col gap-3 sm:flex-row sm:items-end">
                            <div class="flex items-center gap-2.5 shrink-0">
                                <input ref="iconInputRef" type="file" accept="image/*" class="hidden" @change="onIconFileChange" />
                                <button type="button"
                                    class="relative w-12 h-12 rounded-xl border border-base-300 bg-base-100 overflow-hidden flex items-center justify-center hover:border-primary transition-colors group"
                                    :title="groupIcon ? tr('更换群头像', 'Change group icon') : tr('上传群头像', 'Upload group icon')"
                                    @click="iconInputRef?.click()">
                                    <img v-if="groupIcon" :src="groupIcon" :alt="groupName" class="w-full h-full object-cover" />
                                    <PhotoIcon v-else class="w-5 h-5 opacity-50 group-hover:opacity-80" />
                                </button>
                                <button v-if="groupIcon" type="button"
                                    class="btn btn-ghost btn-xs btn-circle text-error/70 hover:text-error"
                                    :title="tr('移除群头像', 'Remove group icon')"
                                    @click="clearIcon">
                                    <XMarkIcon class="w-3.5 h-3.5" />
                                </button>
                            </div>
                            <label class="flex flex-col gap-1 min-w-0 flex-1" for="team-chat-group-name">
                                <span class="text-xs font-medium text-base-content/75">{{ tr("群聊名称", "Group Name") }}</span>
                                <input id="team-chat-group-name" v-model="groupName" type="text" :maxlength="GROUP_NAME_MAX_CHARS"
                                    class="input input-bordered w-full"
                                    :placeholder="tr('如：产品研发讨论组', 'e.g. Engineering Squad')" />
                            </label>
                            <button type="button" class="btn btn-ghost btn-sm gap-1 shrink-0"
                                :aria-expanded="moreOpen" @click="moreOpen = !moreOpen">
                                <Cog6ToothIcon class="w-4 h-4" />
                                {{ tr("更多设置", "More Settings") }}
                                <ChevronDownIcon class="w-4 h-4 transition-transform"
                                    :class="{ 'rotate-180': moreOpen }" />
                            </button>
                        </div>

                        <div v-show="moreOpen" class="mt-4 border-t border-base-300 pt-4">
                            <GroupDefaultSettingsFields
                                v-model:bulletin="bulletin"
                                v-model:execution-mode="executionMode"
                                v-model:default-responder-kind="defaultResponderKind"
                                v-model:default-thinking-level="defaultThinkingLevel"
                                :selected-default-model="selectedDefaultModel"
                                :available-models="availableModels"
                                mode="create"
                                @select-model="selectDefaultModel"
                            />
                        </div>
                    </div>
                </section>

                <!-- 双栏主从工作台：宽屏左 Agent 库 (w-96) + 右 群成员 (flex-1)；窄屏成员在上、Agent 库在下 -->
                <div class="flex flex-col gap-6 lg:flex-row lg:items-start">
                    <!-- 左侧：可选智能体库 -->
                    <section class="order-2 flex w-full flex-col gap-4 lg:order-1 lg:w-96 lg:shrink-0">
                        <h3 class="text-lg font-bold flex items-center gap-2">
                            <UsersIcon class="w-5 h-5 text-primary" />
                            {{ tr("智能体库", "Agents") }}
                            <span class="badge badge-neutral badge-sm">
                                {{ filteredAgents.length }}/{{ selectableAgents.length }}
                            </span>
                        </h3>

                        <div class="relative">
                            <input v-model="agentQuery" type="text"
                                :placeholder="tr('搜索智能体...', 'Search agents...')"
                                class="input input-sm input-bordered w-full pl-8" />
                            <MagnifyingGlassIcon class="w-4 h-4 absolute left-2.5 top-2.5 opacity-50 pointer-events-none" />
                        </div>

                        <div v-if="agentsLoadFailed"
                            class="flex flex-col items-center justify-center gap-3 p-8 text-base-content/50">
                            <p class="text-center italic text-sm">{{ tr("加载智能体列表失败", "Failed to load agents") }}</p>
                            <button type="button" class="btn btn-ghost btn-sm" @click="loadAgents">
                                {{ tr("重试", "Retry") }}
                            </button>
                        </div>

                        <div v-else-if="selectableAgents.length === 0"
                            class="flex flex-col items-center justify-center p-8 text-base-content/50">
                            <div class="text-4xl mb-4">🤖</div>
                            <p class="text-center italic text-sm">{{ tr("暂无可选智能体，可直接在右侧添加自定义成员", "No agents yet. Add custom members on the right.") }}</p>
                        </div>

                        <div v-else-if="filteredAgents.length === 0" class="text-center py-8 opacity-50 text-sm">
                            {{ tr("无匹配结果", "No results") }}
                        </div>

                        <div v-else class="flex flex-col">
                            <div v-for="agent in filteredAgents" :key="agent.id"
                                class="group flex items-stretch pl-4 transition-colors rounded-lg"
                                :class="isAdded(agent.id) ? '' : 'cursor-grab hover:bg-base-200 active:cursor-grabbing'"
                                :draggable="!isAdded(agent.id)"
                                @dragstart="onAgentDragStart($event, agent)"
                                @dragend="onAgentDragEnd">
                                <div class="self-center shrink-0 my-3 mr-3">
                                    <AgentAvatar :avatar="agent.avatar" :name="agent.name || agent.id" size="sm" />
                                </div>
                                <div class="flex flex-1 items-center py-3 pr-4 border-b border-base-300 min-w-0 group-last:border-none">
                                    <div class="flex-1 min-w-0">
                                        <div class="font-bold text-[15px] text-base-content truncate">
                                            {{ agent.name || agent.id }}
                                        </div>
                                        <div class="text-xs text-base-content/50 truncate">
                                            {{ agent.description || agent.id }}
                                        </div>
                                    </div>
                                    <span v-if="isAdded(agent.id)"
                                        class="badge badge-primary badge-outline badge-xs shrink-0 ml-2 gap-0.5">
                                        <CheckIcon class="w-3 h-3" />
                                        {{ tr("已添加", "Added") }}
                                    </span>
                                    <button v-else type="button"
                                        class="btn btn-ghost btn-circle btn-xs shrink-0 ml-2"
                                        :title="tr('加入群聊', 'Add to group')"
                                        :aria-label="tr('加入群聊', 'Add to group')"
                                        @click="addAgent(agent)">
                                        <PlusIcon class="w-5 h-5" />
                                    </button>
                                </div>
                            </div>
                        </div>
                    </section>

                    <!-- 右侧：群成员列表（支持拖拽落区 + 卡片点击编辑） -->
                    <section class="order-1 flex min-w-0 flex-1 flex-col gap-4 lg:order-2"
                        @dragenter="onAgentDragEnter($event)"
                        @dragover="onAgentDragOver($event)"
                        @dragleave="onAgentDragLeave($event)"
                        @drop.prevent="onAgentDrop">
                        <div class="flex justify-between items-center">
                            <h3 class="text-lg font-bold flex items-center gap-2">
                                <UserGroupIcon class="w-5 h-5 text-primary" />
                                {{ tr("群成员", "Group Members") }}
                                <span class="badge badge-neutral badge-sm">{{ members.length }}</span>
                            </h3>
                            <button type="button" class="btn btn-ghost btn-sm gap-1"
                                :title="tr('添加自定义成员', 'Add custom member')"
                                @click="addCustomMember">
                                <PlusIcon class="w-4 h-4" />
                                <span class="hidden sm:inline">{{ tr("自定义成员", "Custom Member") }}</span>
                            </button>
                        </div>

                        <div v-if="duplicateAgents" class="alert alert-error py-2 text-sm">
                            {{ tr("存在重复引用的智能体，请移除重复项", "Duplicate agent members detected") }}
                        </div>

                        <div class="flex flex-col gap-4 transition-colors"
                            :class="dragActive ? 'rounded-xl bg-primary/10 ring-2 ring-primary/40 p-2 -m-2' : ''">
                            <div v-for="(member, index) in members" :key="member._rowId"
                                class="card bg-base-200 border border-base-300 shadow-sm cursor-pointer hover:border-primary transition-colors hover:shadow-md"
                                @click="openEdit(member)">
                                <div class="card-body p-3 sm:p-4 gap-2">
                                    <div class="flex items-center justify-between gap-2">
                                        <div class="flex items-center gap-2 min-w-0">
                                            <div class="w-2 h-2 rounded-full shrink-0"
                                                :class="index === 0 ? 'bg-primary' : 'bg-base-content/30'"></div>
                                            <h4 class="font-bold text-sm truncate">
                                                {{ member.name || tr("未命名成员", "Unnamed Member") }}
                                            </h4>
                                        </div>
                                        <div class="flex items-center gap-1 shrink-0 flex-wrap justify-end">
                                            <div v-if="index === 0" class="badge badge-primary badge-xs">
                                                {{ tr("群主", "Lead") }}
                                            </div>
                                            <div class="badge badge-ghost badge-xs font-mono">
                                                {{ member.type === "agent" ? (member.agentId || "agent") : tr("自定义", "Custom") }}
                                            </div>
                                            <div v-if="member.type === 'inline' && member.model"
                                                class="badge badge-outline badge-xs font-mono">
                                                {{ member.model }}
                                            </div>
                                            <div v-if="member.type === 'inline' && member.thinkingLevel"
                                                class="badge badge-outline badge-xs">
                                                {{ getThinkingLevelLabel(member.thinkingLevel, ctx.locale) }}
                                            </div>
                                        </div>
                                    </div>

                                    <p v-if="member.description" class="text-xs text-base-content/80 line-clamp-2">
                                        {{ member.description }}
                                    </p>
                                    <p v-else-if="member.type === 'inline'" class="text-xs opacity-60 line-clamp-2">
                                        {{ member.systemPrompt || tr("点击编辑成员人格与提示词", "Click to configure persona & prompt") }}
                                    </p>

                                    <div class="flex items-center justify-between pt-2 border-t border-base-300" @click.stop>
                                        <label class="flex items-center gap-2 cursor-pointer text-xs select-none"
                                            :title="tr('开启后该成员会在群内保留跨回合个人记忆', 'Keep persistent memory across turns')">
                                            <span class="text-base-content/75">{{ tr("跨回合记忆", "Persistent Memory") }}</span>
                                            <input v-model="member.persistent" type="checkbox"
                                                class="toggle toggle-xs toggle-primary"
                                                :aria-label="tr('跨回合记忆', 'Persistent Memory')" />
                                        </label>
                                        <div class="flex items-center gap-1">
                                            <button type="button" class="btn btn-ghost btn-xs gap-1"
                                                @click="openEdit(member)">
                                                <PencilIcon class="w-3.5 h-3.5" />
                                                {{ tr("编辑", "Edit") }}
                                            </button>
                                            <button v-if="index !== 0" type="button" class="btn btn-ghost btn-xs gap-1"
                                                :title="tr('设为群主', 'Set as lead')"
                                                @click="setOwner(member._rowId)">
                                                <StarIcon class="w-3.5 h-3.5" />
                                                {{ tr("设为群主", "Set Lead") }}
                                            </button>
                                            <button type="button"
                                                class="btn btn-ghost btn-xs btn-square text-error/60 hover:text-error"
                                                :disabled="members.length === 1"
                                                :title="tr('移除成员', 'Remove member')"
                                                :aria-label="tr('移除成员', 'Remove member')"
                                                @click="removeMember(member._rowId)">
                                                <TrashIcon class="w-3.5 h-3.5" />
                                            </button>
                                        </div>
                                    </div>
                                </div>
                            </div>
                        </div>
                    </section>
                </div>
            </div>
        </div>

        <!-- 成员编辑弹窗（保持在扩展作用域根内，避免 Teleport to body 丢失 scoped Tailwind 样式） -->
        <div v-if="editFormOpen" role="dialog" aria-modal="true" data-team-chat-edit-modal
            class="modal modal-open !z-[120]">
            <div class="modal-box max-w-xl bg-base-100 w-full p-5 max-h-[85vh] overflow-y-auto space-y-4">
                <div class="flex justify-between items-center">
                    <h3 class="font-bold text-base">
                        {{ removeOnCancelRowId != null ? tr("添加自定义成员", "Add Custom Member") : tr("编辑群成员", "Edit Member") }}
                    </h3>
                    <button type="button" class="btn btn-sm btn-circle btn-ghost"
                        :aria-label="tr('取消', 'Cancel')" @click="closeEdit">
                        <XMarkIcon class="w-5 h-5" />
                    </button>
                </div>

                <MemberEditor
                    v-model="editDraft"
                    :agents="selectableAgents"
                    :available-models="availableModels"
                    :catalog="catalog" />

                <p v-if="editFormError" class="text-xs text-error">{{ editFormError }}</p>

                <div class="modal-action mt-4">
                    <button type="button" class="btn btn-ghost btn-sm" @click="closeEdit">
                        {{ tr("取消", "Cancel") }}
                    </button>
                    <button type="button" class="btn btn-primary btn-sm" :disabled="!editFormValid" @click="saveEdit">
                        {{ tr("保存", "Save") }}
                    </button>
                </div>
            </div>
            <div class="modal-backdrop" @click="closeEdit"></div>
        </div>
    </div>
</template>
