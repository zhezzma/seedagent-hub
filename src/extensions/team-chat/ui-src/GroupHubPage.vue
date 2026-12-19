<script setup lang="ts">
import { computed, onMounted, ref } from "vue";
import {
    UserGroupIcon,
    PlusIcon,
    Cog6ToothIcon,
    TrashIcon,
    ChatBubbleLeftRightIcon,
    WrenchScrewdriverIcon,
    SparklesIcon,
    ArrowPathIcon,
} from "@heroicons/vue/24/outline";
import {
    defineVueExtensionView,
    useHostContext,
    pickLocaleText,
} from "@seedagent/sdk/ui";
import { HUB_AGENT_ID } from "../group-constants";
import GroupManageDrawer from "./GroupManageDrawer.vue";

interface GroupSummary {
    shellSessionId: string;
    name: string;
    icon?: string;
    archived?: boolean;
    memberCount: number;
    members: Array<{ key: string; name: string; type: string }>;
    executionMode: "sequential" | "parallel";
    busy: boolean;
    queueLength: number;
    updatedAt?: string | number;
}

interface HubToolItem {
    name: string;
    description?: string;
}

interface HubSkillItem {
    id: string;
    name: string;
    description?: string;
}

const ctx = useHostContext();
const tr = (zh: string, en: string) => pickLocaleText(ctx.locale, { zh, en });

const activeTab = ref<"groups" | "hub">("groups");
const loading = ref(true);
const groups = ref<GroupSummary[]>([]);

const hubLoading = ref(false);
const hubSavingTools = ref(false);
const hubTools = ref<HubToolItem[]>([]);
const hubDisabledTools = ref<string[]>([]);
const hubSkills = ref<HubSkillItem[]>([]);

const drawerView = defineVueExtensionView(GroupManageDrawer);

const enabledToolsCount = computed(() =>
    hubTools.value.filter((t) => !hubDisabledTools.value.includes(t.name)).length,
);

async function loadGroups() {
    loading.value = true;
    try {
        const res = await ctx.api.ext<{ groups?: GroupSummary[] }>("/groups", { silent: true });
        groups.value = Array.isArray(res?.groups) ? res.groups : [];
    } catch {
        groups.value = [];
    } finally {
        loading.value = false;
    }
}

async function loadHubConfig() {
    hubLoading.value = true;
    try {
        // 显式 POST 初始化 team-chat-hub（GET /catalog 已为纯只读），再获取标注了 no-subsession 的扩展 ID 集合（零硬编码工具名）
        await ctx.api.ext("/hub/init", { method: "POST", silent: true }).catch(() => null);
        const catalogRes = await ctx.api.ext<{ noSubsessionExtensionIds?: string[] }>("/catalog", { silent: true }).catch(() => null);
        const noSubsessionExts = new Set(
            (catalogRes?.noSubsessionExtensionIds ?? []).map((id) => id.toLowerCase()),
        );
        const [toolsRes, skillsRes] = await Promise.all([
            ctx.api.get<{ tools?: Array<HubToolItem & { extensionId?: string }>; disabledTools?: string[] }>(
                `/api/agents/${encodeURIComponent(HUB_AGENT_ID)}/tools`,
                { silent: true },
            ).catch(() => ({ tools: [], disabledTools: [] })),
            ctx.api.get<{ skills?: HubSkillItem[] } | HubSkillItem[]>(
                `/api/skills/${encodeURIComponent(HUB_AGENT_ID)}`,
                { silent: true },
            ).catch(() => ({ skills: [] })),
        ]);
        hubTools.value = (toolsRes?.tools ?? []).filter(
            (t) => !t.extensionId || !noSubsessionExts.has(t.extensionId.toLowerCase()),
        );
        hubDisabledTools.value = Array.isArray(toolsRes?.disabledTools) ? toolsRes.disabledTools : [];
        const rawSkills = Array.isArray(skillsRes) ? skillsRes : skillsRes?.skills;
        hubSkills.value = Array.isArray(rawSkills) ? rawSkills : [];
    } finally {
        hubLoading.value = false;
    }
}

async function toggleHubTool(toolName: string) {
    if (hubSavingTools.value) return;
    const prevDisabled = [...hubDisabledTools.value];
    const isCurrentlyDisabled = prevDisabled.includes(toolName);
    hubDisabledTools.value = isCurrentlyDisabled
        ? prevDisabled.filter((t) => t !== toolName)
        : [...prevDisabled, toolName];
    hubSavingTools.value = true;
    try {
        const body = isCurrentlyDisabled ? { enable: [toolName] } : { disable: [toolName] };
        const res = await ctx.api.ext<{ disabledTools?: string[] }>("/hub/tools", {
            method: "PATCH",
            body,
            silent: true,
        });
        if (Array.isArray(res?.disabledTools)) {
            hubDisabledTools.value = res.disabledTools;
        }
    } catch (e: any) {
        hubDisabledTools.value = prevDisabled;
        ctx.ui.toast.error(e?.message || tr("更新工具失败", "Failed to update tool"));
    } finally {
        hubSavingTools.value = false;
    }
}

function openCreateGroup() {
    ctx.ui.navigate("/ext/team-chat/group-create");
}

function openGroupChat(g: GroupSummary) {
    ctx.ui.navigate(`/chat/${encodeURIComponent(g.shellSessionId)}`);
}

function openGroupManage(g: GroupSummary) {
    ctx.ui.openDrawer({
        id: `team-chat-manage-${g.shellSessionId}`,
        title: `${g.name} · ${tr("群聊管理", "Manage Group")}`,
        width: "xl",
        view: drawerView,
        props: { sessionKey: g.shellSessionId, onChanged: () => void loadGroups() },
    });
}

async function dissolveGroup(g: GroupSummary) {
    const ok = await ctx.ui.confirm({
        title: tr("解散群聊", "Dissolve Group"),
        message: tr(`确定解散群聊「${g.name}」吗？解散后将移入回收站并停止进行中的回合。`, `Dissolve group "${g.name}"?`),
        danger: true,
    });
    if (!ok) return;
    try {
        await ctx.api.ext(`/groups/${encodeURIComponent(g.shellSessionId)}`, { method: "DELETE" });
        groups.value = groups.value.filter((item) => item.shellSessionId !== g.shellSessionId);
        await ctx.ui.refreshSessions();
        ctx.ui.toast.success(tr("群聊已解散", "Group dissolved"));
    } catch (e: any) {
        ctx.ui.toast.error(e?.message || tr("解散失败", "Failed to dissolve group"));
    }
}

onMounted(() => {
    void loadGroups();
});
</script>

<template>
    <div class="flex flex-col h-full min-h-0 overflow-y-auto p-4 md:p-6">
        <div class="mx-auto w-full max-w-5xl space-y-5">
            <div class="flex flex-wrap items-center justify-between gap-3">
                <div class="flex items-center gap-2.5">
                    <UserGroupIcon class="w-6 h-6 text-primary" />
                    <div>
                        <h2 class="text-lg font-bold">{{ tr("群聊管理", "Group Chats") }}</h2>
                        <p class="text-xs opacity-60">
                            {{ tr("集中查看所有群聊并配置群聊中心（Hub）默认工具与技能", "Manage all group chats and configure default Hub tools & skills") }}
                        </p>
                    </div>
                </div>
                <div class="flex items-center gap-2">
                    <button type="button" class="btn btn-ghost btn-sm gap-1" @click="activeTab === 'groups' ? loadGroups() : loadHubConfig()">
                        <ArrowPathIcon class="w-4 h-4" />
                        {{ tr("刷新", "Refresh") }}
                    </button>
                    <button type="button" class="btn btn-primary btn-sm gap-1" @click="openCreateGroup">
                        <PlusIcon class="w-4 h-4" />
                        {{ tr("新建群聊", "New Group") }}
                    </button>
                </div>
            </div>

            <div role="tablist" class="tabs tabs-box tabs-sm bg-base-200 p-1 w-fit">
                <a role="tab" class="tab" :class="{ 'tab-active': activeTab === 'groups' }"
                    @click="activeTab = 'groups'">
                    {{ tr("全部群聊", "All Groups") }} ({{ groups.length }})
                </a>
                <a role="tab" class="tab" :class="{ 'tab-active': activeTab === 'hub' }"
                    @click="activeTab = 'hub'; loadHubConfig()">
                    {{ tr("Hub 工具与技能", "Hub Tools & Skills") }}
                </a>
            </div>

            <!-- Tab 1: 群列表总览 -->
            <div v-if="activeTab === 'groups'">
                <div v-if="loading" class="flex justify-center py-12">
                    <span class="loading loading-spinner loading-md text-primary"></span>
                </div>
                <div v-else-if="groups.length === 0"
                    class="rounded-2xl border border-dashed border-base-300 p-10 text-center space-y-3">
                    <UserGroupIcon class="w-10 h-10 mx-auto opacity-30" />
                    <p class="text-sm opacity-60">{{ tr("还没有群聊，点击右上角创建一个吧。", "No group chats yet.") }}</p>
                    <button type="button" class="btn btn-primary btn-sm gap-1" @click="openCreateGroup">
                        <PlusIcon class="w-4 h-4" />
                        {{ tr("新建群聊", "New Group") }}
                    </button>
                </div>
                <div v-else class="grid grid-cols-1 md:grid-cols-2 gap-3">
                    <div v-for="g in groups" :key="g.shellSessionId"
                        class="card bg-base-200/60 border border-base-300 p-4 flex flex-col gap-3 hover:border-primary/50 transition-colors">
                        <div class="flex items-start gap-3">
                            <div class="w-11 h-11 rounded-xl border border-base-300 bg-base-100 overflow-hidden flex items-center justify-center shrink-0">
                                <img v-if="g.icon" :src="g.icon" :alt="g.name" class="w-full h-full object-cover" />
                                <UserGroupIcon v-else class="w-5 h-5 opacity-45" />
                            </div>
                            <div class="min-w-0 flex-1">
                                <div class="flex items-center gap-2">
                                    <h3 class="font-semibold text-sm truncate">{{ g.name }}</h3>
                                    <span v-if="g.archived" class="badge badge-neutral badge-xs shrink-0">
                                        {{ tr("已归档", "Archived") }}
                                    </span>
                                    <span v-if="g.busy" class="badge badge-primary badge-xs gap-1 shrink-0">
                                        <span class="loading loading-spinner loading-xs"></span>
                                        {{ tr("运行中", "Active") }}
                                    </span>
                                </div>
                                <div class="text-xs opacity-60 mt-0.5 flex flex-wrap items-center gap-1.5">
                                    <span>{{ tr(`${g.memberCount} 名成员`, `${g.memberCount} members`) }}</span>
                                    <span>·</span>
                                    <span>{{ g.executionMode === "parallel" ? tr("并行", "Parallel") : tr("串行", "Sequential") }}</span>
                                </div>
                            </div>
                        </div>

                        <div class="flex flex-wrap gap-1">
                            <span v-for="(m, idx) in g.members" :key="m.key"
                                class="badge badge-xs"
                                :class="idx === 0 ? 'badge-primary badge-outline' : 'badge-ghost'">
                                {{ m.name }}
                            </span>
                        </div>

                        <div class="flex items-center justify-end gap-1.5 pt-2 border-t border-base-300/60 mt-auto">
                            <button type="button" class="btn btn-primary btn-xs gap-1" @click="openGroupChat(g)">
                                <ChatBubbleLeftRightIcon class="w-3.5 h-3.5" />
                                {{ tr("进入群聊", "Open") }}
                            </button>
                            <button type="button" class="btn btn-ghost btn-xs gap-1" @click="openGroupManage(g)">
                                <Cog6ToothIcon class="w-3.5 h-3.5" />
                                {{ tr("管理", "Manage") }}
                            </button>
                            <button type="button" class="btn btn-ghost btn-xs text-error/70 hover:text-error"
                                :title="tr('解散群聊', 'Dissolve group')" @click="dissolveGroup(g)">
                                <TrashIcon class="w-3.5 h-3.5" />
                            </button>
                        </div>
                    </div>
                </div>
            </div>

            <!-- Tab 2: Hub 默认工具与技能 -->
            <div v-else class="space-y-4">
                <div v-if="hubLoading" class="flex justify-center py-10">
                    <span class="loading loading-spinner loading-md text-primary"></span>
                </div>
                <template v-else>
                    <section class="card bg-base-200/60 border border-base-300 p-4 space-y-3">
                        <div class="flex items-center justify-between gap-2">
                            <div class="flex items-center gap-2">
                                <WrenchScrewdriverIcon class="w-4 h-4 text-primary" />
                                <h3 class="font-semibold text-sm">{{ tr("Hub 默认工具权限", "Hub Default Tools") }}</h3>
                                <span class="badge badge-ghost badge-xs">{{ enabledToolsCount }}/{{ hubTools.length }}</span>
                            </div>
                            <span class="text-xs opacity-60">
                                {{ tr("所有自定义群成员默认继承这里的工具集", "Inline group members inherit this tool set by default") }}
                            </span>
                        </div>
                        <div v-if="hubTools.length === 0" class="text-xs opacity-50 py-3">
                            {{ tr("暂无可配置工具", "No configurable tools") }}
                        </div>
                        <div v-else class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2">
                            <label v-for="tool in hubTools" :key="tool.name"
                                class="flex items-center gap-2 rounded-lg border border-base-300 bg-base-100/70 px-3 py-2 cursor-pointer hover:border-primary/40">
                                <input type="checkbox" class="checkbox checkbox-xs checkbox-primary"
                                    :disabled="hubSavingTools"
                                    :checked="!hubDisabledTools.includes(tool.name)"
                                    @change="toggleHubTool(tool.name)" />
                                <div class="min-w-0 flex-1">
                                    <div class="font-mono text-xs font-medium truncate">{{ tool.name }}</div>
                                    <div v-if="tool.description" class="text-[11px] opacity-55 truncate" :title="tool.description">
                                        {{ tool.description }}
                                    </div>
                                </div>
                            </label>
                        </div>
                    </section>

                    <section class="card bg-base-200/60 border border-base-300 p-4 space-y-3">
                        <div class="flex items-center gap-2">
                            <SparklesIcon class="w-4 h-4 text-primary" />
                            <h3 class="font-semibold text-sm">{{ tr("Hub 可用技能", "Hub Available Skills") }}</h3>
                            <span class="badge badge-ghost badge-xs">{{ hubSkills.length }}</span>
                        </div>
                        <div v-if="hubSkills.length === 0" class="text-xs opacity-50 py-2">
                            {{ tr("暂无已安装技能", "No skills installed for Hub") }}
                        </div>
                        <div v-else class="flex flex-wrap gap-2">
                            <div v-for="sk in hubSkills" :key="sk.id"
                                class="badge badge-outline badge-sm gap-1">
                                <span>{{ sk.name || sk.id }}</span>
                            </div>
                        </div>
                    </section>
                </template>
            </div>
        </div>
    </div>
</template>
