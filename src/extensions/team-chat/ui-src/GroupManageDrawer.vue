<script setup lang="ts">
import { nextTick, onBeforeUnmount, onMounted, ref, watch } from "vue";
import {
    PlusIcon,
    PencilIcon,
    StarIcon,
    TrashIcon,
    ArrowPathIcon,
    EyeIcon,
    PhotoIcon,
    XMarkIcon,
    UserGroupIcon,
} from "@heroicons/vue/24/outline";
import {
    useHostContext,
    useAvailableModels,
    pickLocaleText,
    getThinkingLevelLabel,
} from "@seedagent/sdk/ui";
import { loadGroupDetail, type GroupDetail, type GroupMember } from "./group-store";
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

const props = defineProps<{ sessionKey: string; onChanged?: () => void }>();
const ctx = useHostContext();
const tr = (zh: string, en: string) => pickLocaleText(ctx.locale, { zh, en });

const activeTab = ref<"settings" | "members" | "tasks">("members");
const loading = ref(true);
const saving = ref(false);
const detail = ref<GroupDetail | null>(null);
const tasks = ref<any[]>([]);
const tasksLoading = ref(false);
const tasksLoadingMore = ref(false);
const tasksRefreshing = ref(false);
const tasksNextCursor = ref<Record<string, unknown> | string | null>(null);
const openingTaskId = ref<string | null>(null);
let tasksRefreshPending = false;
let offTeamState: (() => void) | null = null;
let refreshSeq = 0;
let tasksSeq = 0;

const agents = ref<Array<{ id: string; name: string }>>([]);
const availableModels = useAvailableModels(ctx);
const {
    groupName,
    groupIcon,
    iconInputRef,
    bulletin,
    executionMode,
    defaultResponderKind,
    defaultResponderMemberKey,
    defaultProvider,
    defaultModel,
    defaultThinkingLevel,
    selectedDefaultModel,
    selectDefaultModel,
    onIconFileChange,
    clearIcon,
    catalog,
    loadCatalog,
} = useGroupSettingsForm(ctx, tr);
const memberEditorRef = ref<HTMLElement | null>(null);

// Member editor modal state
const editingMemberKey = ref<string | null>(null);
const showMemberEditor = ref(false);
const memberDraft = ref<MemberDraft>(createEmptyMemberDraft("agent"));

interface SettingsSnapshot {
    groupName: string;
    groupIcon: string;
    bulletin: string;
    executionMode: "sequential" | "parallel";
    defaultResponderKind: "member" | "mentions" | "everyone" | "auto";
    defaultResponderMemberKey: string;
    defaultProvider: string;
    defaultModel: string;
    defaultThinkingLevel: string;
}

let hydratedSettings: SettingsSnapshot | null = null;

function isSettingsDirty(): boolean {
    if (!hydratedSettings) return false;
    return (
        groupName.value !== hydratedSettings.groupName
        || groupIcon.value !== hydratedSettings.groupIcon
        || bulletin.value !== hydratedSettings.bulletin
        || executionMode.value !== hydratedSettings.executionMode
        || defaultResponderKind.value !== hydratedSettings.defaultResponderKind
        || defaultResponderMemberKey.value !== hydratedSettings.defaultResponderMemberKey
        || defaultProvider.value !== hydratedSettings.defaultProvider
        || defaultModel.value !== hydratedSettings.defaultModel
        || defaultThinkingLevel.value !== hydratedSettings.defaultThinkingLevel
    );
}

function hydrateForm(d: GroupDetail) {
    groupName.value = d.name ?? "";
    groupIcon.value = d.icon ?? "";
    bulletin.value = d.bulletin ?? "";
    executionMode.value = d.executionMode === "parallel" ? "parallel" : "sequential";
    defaultResponderKind.value = d.defaultResponder?.kind ?? "mentions";
    defaultResponderMemberKey.value = d.defaultResponder?.memberKey ?? d.members[0]?.key ?? "";
    defaultProvider.value = d.defaultProvider ?? "";
    defaultModel.value = d.defaultModel ?? "";
    defaultThinkingLevel.value = d.defaultThinkingLevel ?? "";
    hydratedSettings = {
        groupName: groupName.value,
        groupIcon: groupIcon.value,
        bulletin: bulletin.value,
        executionMode: executionMode.value,
        defaultResponderKind: defaultResponderKind.value,
        defaultResponderMemberKey: defaultResponderMemberKey.value,
        defaultProvider: defaultProvider.value,
        defaultModel: defaultModel.value,
        defaultThinkingLevel: defaultThinkingLevel.value,
    };
}

async function refresh(opts?: { keepSettingsDraft?: boolean }) {
    const seq = ++refreshSeq;
    const key = props.sessionKey;
    loading.value = true;
    try {
        const d = await loadGroupDetail(ctx, key);
        if (seq !== refreshSeq || key !== props.sessionKey) return;
        if (d) {
            detail.value = d;
            if (opts?.keepSettingsDraft && isSettingsDirty()) {
                if (
                    defaultResponderMemberKey.value
                    && !d.members.some((m) => m.key === defaultResponderMemberKey.value)
                ) {
                    defaultResponderMemberKey.value = d.members[0]?.key ?? "";
                }
            } else {
                hydrateForm(d);
            }
        }
    } finally {
        if (seq === refreshSeq) loading.value = false;
    }
}

async function loadTasks(append = false, silent = false) {
    if (append) {
        if (!tasksNextCursor.value || tasksLoadingMore.value) return;
        tasksLoadingMore.value = true;
    } else if (silent) {
        if (tasksLoading.value || tasksLoadingMore.value || tasksRefreshing.value) {
            tasksRefreshPending = true;
            return;
        }
        tasksRefreshing.value = true;
    } else {
        tasksLoading.value = true;
    }
    const seq = ++tasksSeq;
    const key = props.sessionKey;
    try {
        const limit = !append && silent ? Math.max(30, tasks.value.length) : 30;
        const qs = new URLSearchParams({ limit: String(limit) });
        if (append && tasksNextCursor.value) {
            const cursorStr = typeof tasksNextCursor.value === "string"
                ? tasksNextCursor.value
                : JSON.stringify(tasksNextCursor.value);
            qs.set("cursor", cursorStr);
        }
        const res = await ctx.api.ext<{ tasks?: any[]; nextCursor?: Record<string, unknown> | string | null }>(
            `/groups/${encodeURIComponent(key)}/tasks?${qs.toString()}`,
            { silent: true },
        );
        if (seq !== tasksSeq || key !== props.sessionKey) return;
        const batch = Array.isArray(res?.tasks) ? res.tasks : [];
        if (append) {
            const seen = new Set(tasks.value.map((t) => String(t.taskId)));
            tasks.value = [...tasks.value, ...batch.filter((t) => !seen.has(String(t.taskId)))];
        } else {
            tasks.value = batch;
        }
        const next = res?.nextCursor;
        tasksNextCursor.value = next && (typeof next === "string" || typeof next === "object") ? next : null;
    } catch {
        if (seq === tasksSeq && !append && !silent) {
            tasks.value = [];
            tasksNextCursor.value = null;
        }
    } finally {
        if (seq === tasksSeq) {
            if (append) tasksLoadingMore.value = false;
            else if (silent) tasksRefreshing.value = false;
            else tasksLoading.value = false;
            if (tasksRefreshPending) {
                tasksRefreshPending = false;
                void loadTasks(false, true);
            }
        }
    }
}

function taskStatusMeta(task: any): { label: string; badgeClass: string; dotClass: string } {
    const raw = task?.status === "terminal" ? (task?.outcome || "completed") : (task?.status || "pending");
    switch (raw) {
        case "completed":
            return { label: tr("已完成", "Completed"), badgeClass: "badge-success badge-outline", dotClass: "bg-success" };
        case "aborted":
            return { label: tr("已中止", "Aborted"), badgeClass: "badge-warning badge-outline", dotClass: "bg-warning" };
        case "failed":
        case "error":
            return { label: tr("失败", "Failed"), badgeClass: "badge-error badge-outline", dotClass: "bg-error" };
        case "running":
            return { label: tr("进行中", "Running"), badgeClass: "badge-primary", dotClass: "bg-primary animate-pulse" };
        case "waiting":
        case "pending":
        case "sleeping":
            return { label: tr("排队中", "Queued"), badgeClass: "badge-info badge-outline", dotClass: "bg-info" };
        default:
            return { label: String(raw), badgeClass: "badge-ghost", dotClass: "bg-base-content/40" };
    }
}

const resettingKey = ref<string | null>(null);
let offStateChange: (() => void) | null = null;

function syncAgentsFromList(list: ReadonlyArray<any>) {
    agents.value = list
        .filter((a: any) => a.id !== HUB_AGENT_ID && !a.internal)
        .map((a: any) => ({ id: a.id, name: a.name || a.id }));
}

function onDocKeydown(e: KeyboardEvent) {
    if (e.key !== "Escape" || e.defaultPrevented) return;
    if (ctx.ui.hasOpenDialog()) return;
    if (showMemberEditor.value) {
        showMemberEditor.value = false;
        e.preventDefault();
        e.stopPropagation();
    }
}

onMounted(async () => {
    document.addEventListener("keydown", onDocKeydown);
    syncAgentsFromList(ctx.state.get().agents ?? []);
    offStateChange = ctx.state.onChange((snap) => {
        if (Array.isArray(snap.agents) && snap.agents.length > 0) {
            syncAgentsFromList(snap.agents);
        }
    });
    offTeamState = ctx.events.on("ext.team_state", (_payload: unknown, sid?: string) => {
        if (sid && sid !== props.sessionKey) return;
        if (activeTab.value === "tasks") {
            void loadTasks(false, true);
        }
    });
    await Promise.all([
        refresh(),
        loadTasks(false),
        agents.value.length === 0
            ? ctx.api.get<Array<{ id: string; name?: string; internal?: boolean }>>("/api/agents", { silent: true })
                .then((res) => { if (Array.isArray(res)) syncAgentsFromList(res); })
                .catch(() => {})
            : Promise.resolve(),
        loadCatalog(),
    ]);
});

watch(
    () => props.sessionKey,
    (next, prev) => {
        if (next && next !== prev) {
            showMemberEditor.value = false;
            detail.value = null;
            tasks.value = [];
            tasksNextCursor.value = null;
            void refresh();
            void loadTasks(false);
        }
    },
);

onBeforeUnmount(() => {
    document.removeEventListener("keydown", onDocKeydown);
    offTeamState?.();
    offTeamState = null;
    offStateChange?.();
    offStateChange = null;
});

async function saveSettings() {
    const groupErr = validateGroupName(groupName.value, tr);
    if (groupErr) {
        ctx.ui.toast.error(groupErr);
        return;
    }
    saving.value = true;
    try {
        const responder = defaultResponderKind.value === "member"
            ? { kind: "member", memberKey: defaultResponderMemberKey.value || detail.value?.members[0]?.key }
            : { kind: defaultResponderKind.value };
        await ctx.api.ext(`/groups/${encodeURIComponent(props.sessionKey)}`, {
            method: "PATCH",
            body: {
                name: groupName.value.trim(),
                icon: groupIcon.value || null,
                bulletin: bulletin.value,
                executionMode: executionMode.value,
                defaultResponder: responder,
                defaultProvider: defaultProvider.value || null,
                defaultModel: defaultModel.value || null,
                defaultThinkingLevel: defaultThinkingLevel.value || null,
            },
        });
        await Promise.all([refresh(), ctx.ui.refreshSessions()]);
        props.onChanged?.();
        ctx.ui.toast.success(tr("群设置已保存", "Group settings saved"));
    } catch (e: any) {
        ctx.ui.toast.error(e?.message || tr("保存失败", "Failed to save"));
    } finally {
        saving.value = false;
    }
}

function scrollAndFocusMemberEditor() {
    void nextTick(() => {
        memberEditorRef.value?.scrollIntoView({ behavior: "smooth", block: "nearest" });
        const input = memberEditorRef.value?.querySelector<HTMLInputElement | HTMLTextAreaElement>(
            'input[type="text"], input:not([type]), textarea',
        );
        input?.focus();
    });
}

function openAddMember() {
    editingMemberKey.value = null;
    memberDraft.value = createEmptyMemberDraft("agent");
    showMemberEditor.value = true;
    scrollAndFocusMemberEditor();
}

function openEditMember(m: GroupMember) {
    editingMemberKey.value = m.key;
    memberDraft.value = m.source.type === "agent"
        ? {
              key: m.key,
              type: "agent",
              name: m.name,
              description: m.description ?? "",
              agentId: m.source.agentId,
              systemPrompt: "",
              persistent: Boolean(m.persistent),
              provider: "",
              model: "",
              thinkingLevel: "",
              disabledTools: [],
              skillsType: "inherit",
              disabledSkills: [],
              extensionsMode: "inherit",
              extensions: [],
          }
        : {
              key: m.key,
              type: "inline",
              name: m.name,
              description: m.description ?? "",
              agentId: "",
              systemPrompt: m.source.systemPrompt,
              persistent: Boolean(m.persistent),
              provider: m.source.provider ?? "",
              model: m.source.model ?? "",
              thinkingLevel: m.source.thinkingLevel ?? "",
              disabledTools: [...(m.source.disabledTools ?? [])],
              skillsType: m.source.skills?.type ?? "inherit",
              disabledSkills: m.source.skills?.type === "custom" ? [...(m.source.skills.disabledSkills ?? [])] : [],
              extensionsMode: Array.isArray(m.source.extensions) ? "custom" : "inherit",
              extensions: [...(m.source.extensions ?? [])],
          };
    showMemberEditor.value = true;
    scrollAndFocusMemberEditor();
}

async function toggleMemberPersistent(m: GroupMember) {
    if (!detail.value || saving.value) return;
    const nextMembers = detail.value.members.map((x) =>
        x.key === m.key ? { ...x, persistent: !x.persistent } : x,
    );
    saving.value = true;
    try {
        await ctx.api.ext(`/groups/${encodeURIComponent(props.sessionKey)}`, {
            method: "PATCH",
            body: { members: nextMembers },
        });
        await refresh({ keepSettingsDraft: true });
        props.onChanged?.();
    } catch (e: any) {
        ctx.ui.toast.error(e?.message || tr("更新成员失败", "Failed to update member"));
    } finally {
        saving.value = false;
    }
}

async function saveMember() {
    if (!detail.value) return;
    const d = memberDraft.value;
    const memberErr = validateMemberDraft(
        d,
        detail.value.members
            .filter((m) => m.key !== editingMemberKey.value)
            .map((m) => ({
                name: m.name,
                type: m.source.type,
                agentId: m.source.type === "agent" ? m.source.agentId : undefined,
            })),
        tr,
    );
    if (memberErr) {
        ctx.ui.toast.error(memberErr);
        return;
    }
    const nextItem = {
        ...(editingMemberKey.value ? { key: editingMemberKey.value } : {}),
        name: d.name.trim(),
        ...(d.description.trim() ? { description: d.description.trim() } : {}),
        persistent: d.persistent,
        source: buildMemberSource(d),
    };
    const nextMembers = editingMemberKey.value
        ? detail.value.members.map((m) => (m.key === editingMemberKey.value ? nextItem : m))
        : [...detail.value.members, nextItem];
    saving.value = true;
    try {
        await ctx.api.ext(`/groups/${encodeURIComponent(props.sessionKey)}`, {
            method: "PATCH",
            body: { members: nextMembers },
        });
        showMemberEditor.value = false;
        await refresh({ keepSettingsDraft: true });
        props.onChanged?.();
        ctx.ui.toast.success(tr("成员已更新", "Members updated"));
    } catch (e: any) {
        ctx.ui.toast.error(e?.message || tr("更新成员失败", "Failed to update members"));
    } finally {
        saving.value = false;
    }
}

async function setAsLead(m: GroupMember) {
    if (!detail.value) return;
    const oldLeadKey = detail.value.members[0]?.key;
    if (oldLeadKey === m.key) return;
    const reordered = [m, ...detail.value.members.filter((x) => x.key !== m.key)];
    const patchBody: Record<string, unknown> = { members: reordered };
    if (detail.value.defaultResponder?.kind === "member" && detail.value.defaultResponder.memberKey === oldLeadKey) {
        patchBody.defaultResponder = { kind: "member", memberKey: m.key };
    }
    saving.value = true;
    try {
        await ctx.api.ext(`/groups/${encodeURIComponent(props.sessionKey)}`, {
            method: "PATCH",
            body: patchBody,
        });
        if (patchBody.defaultResponder) {
            if (defaultResponderKind.value === "member" && defaultResponderMemberKey.value === oldLeadKey) {
                defaultResponderMemberKey.value = m.key;
            }
            if (hydratedSettings && hydratedSettings.defaultResponderMemberKey === oldLeadKey) {
                hydratedSettings = { ...hydratedSettings, defaultResponderMemberKey: m.key };
            }
        }
        await refresh({ keepSettingsDraft: true });
        props.onChanged?.();
        ctx.ui.toast.success(tr(`已将「${m.name}」设为群主`, `Set "${m.name}" as lead`));
    } catch (e: any) {
        ctx.ui.toast.error(e?.message || tr("设为群主失败", "Failed to set lead"));
    } finally {
        saving.value = false;
    }
}

async function removeMember(m: GroupMember) {
    if (!detail.value || detail.value.members.length <= 1) {
        ctx.ui.toast.warning(tr("群聊至少需要保留一名成员", "At least one member must remain"));
        return;
    }
    const ok = await ctx.ui.confirm({
        title: tr("移除成员", "Remove Member"),
        message: tr(`确定移除成员「${m.name}」吗？`, `Remove member "${m.name}"?`),
        danger: true,
    });
    if (!ok) return;
    try {
        await ctx.api.ext(`/groups/${encodeURIComponent(props.sessionKey)}`, {
            method: "PATCH",
            body: { members: detail.value.members.filter((x) => x.key !== m.key) },
        });
        if (editingMemberKey.value === m.key) {
            showMemberEditor.value = false;
            editingMemberKey.value = null;
        }
        await refresh({ keepSettingsDraft: true });
        props.onChanged?.();
    } catch (e: any) {
        ctx.ui.toast.error(e?.message || tr("移除失败", "Failed to remove"));
    }
}

async function resetMemberMemory(m: GroupMember) {
    const targetSessionKey = props.sessionKey;
    if (resettingKey.value) return;
    resettingKey.value = m.key;
    try {
        await ctx.api.ext(
            `/groups/${encodeURIComponent(targetSessionKey)}/members/${encodeURIComponent(m.key)}/reset`,
            { method: "POST", silent: true },
        );
        if (props.sessionKey !== targetSessionKey) return;
        ctx.ui.toast.success(tr(`已重置「${m.name}」的持久记忆`, `Reset memory for "${m.name}"`));
    } catch (e: any) {
        if (props.sessionKey !== targetSessionKey) return;
        ctx.ui.toast.error(e?.message || tr("重置失败", "Failed to reset"));
    } finally {
        if (resettingKey.value === m.key) resettingKey.value = null;
    }
}

async function dissolveGroup() {
    const ok = await ctx.ui.confirm({
        title: tr("解散群聊", "Dissolve Group"),
        message: tr("解散后该群聊会移入回收站，所有进行中的任务将被停止。确定继续吗？", "Dissolve this group chat?"),
        danger: true,
    });
    if (!ok) return;
    try {
        const wasActiveChat = ctx.session.key === props.sessionKey;
        await ctx.api.ext(`/groups/${encodeURIComponent(props.sessionKey)}`, { method: "DELETE", silent: true });
        await ctx.ui.refreshSessions();
        props.onChanged?.();
        ctx.ui.closeSelf?.();
        if (wasActiveChat) {
            ctx.ui.navigate("/new");
        }
    } catch (e: any) {
        ctx.ui.toast.error(e?.message || tr("解散失败", "Failed to dissolve group"));
    }
}

function formatDuration(startedAt?: number, endedAt?: number): string {
    if (!startedAt) return "";
    const end = endedAt ?? Date.now();
    if (end < startedAt) return "";
    const secs = Math.round((end - startedAt) / 1000);
    if (secs < 60) return `${secs}s`;
    const mins = Math.floor(secs / 60);
    const rem = secs % 60;
    if (mins < 60) return `${mins}m ${rem}s`;
    const hrs = Math.floor(mins / 60);
    return `${hrs}h ${mins % 60}m`;
}

function formatTaskTime(ts?: number): string {
    if (!ts) return "";
    try {
        return new Date(ts).toLocaleString();
    } catch {
        return "";
    }
}

function normalizeTaskTraceStatus(task: any): string {
    if (task?.status === "terminal") {
        const outcome = String(task?.outcome || "completed");
        if (outcome === "completed" || outcome === "aborted" || outcome === "error" || outcome === "interrupted") {
            return outcome;
        }
        // failed / orphaned / faulted 等异常终态归一化为 error，避免 TraceDrawer 误判为仍在运行
        return "error";
    }
    const st = String(task?.status || "running");
    if (st === "waiting" || st === "pending" || st === "sleeping") return "pending";
    if (st === "running" || st === "completing") return "running";
    return st;
}

async function openTaskTrace(task: any, memberKey?: string) {
    const taskIdStr = String(task.taskId);
    if (openingTaskId.value === taskIdStr) return;
    openingTaskId.value = taskIdStr;
    const picks: string[] = Array.isArray(task.picks) ? task.picks : [];
    const nameMap = new Map((detail.value?.members ?? []).map((m) => [m.key, m.name]));
    const detailNameMap = new Map<string, string>();
    const key = props.sessionKey;

    try {
        // 预检任务详情：服务端返回 members: [{ key, name, childSession }]
        let availableKeys = picks;
        try {
            const taskDetail = await ctx.api.ext<{
                members?: Array<{ key?: string; name?: string; childSession?: string }>;
            }>(
                `/groups/${encodeURIComponent(key)}/tasks/${encodeURIComponent(taskIdStr)}`,
                { silent: true },
            );
            if (Array.isArray(taskDetail?.members)) {
                for (const m of taskDetail.members) {
                    if (typeof m.key === "string" && typeof m.name === "string" && m.name.trim()) {
                        detailNameMap.set(m.key, m.name);
                    }
                }
                const withChildSet = new Set(
                    taskDetail.members
                        .filter((m) => typeof m.key === "string" && typeof m.childSession === "string" && m.childSession.trim())
                        .map((m) => m.key as string),
                );
                if (memberKey && !withChildSet.has(memberKey)) {
                    ctx.ui.toast.info(tr("该成员本次尚未产生执行轨迹", "No execution trace available for this member yet"));
                    return;
                }
                const withChild = picks.filter((k) => withChildSet.has(k));
                if (withChild.length > 0) {
                    availableKeys = withChild;
                } else {
                    ctx.ui.toast.info(tr("本次任务暂无可查看的执行轨迹", "No execution trace available for this task"));
                    return;
                }
            }
        } catch {
            // 详情接口异常时降级放行，由抽屉自身展示加载错误
        }

        const normalizedStatus = normalizeTaskTraceStatus(task);
        const tabs = availableKeys.map((k) => ({
            id: `${taskIdStr}:${k}`,
            label: detailNameMap.get(k) || nameMap.get(k) || k,
            subtitle: task.message,
            status: normalizedStatus,
            meta: { taskId: taskIdStr, memberKey: k },
        }));
        if (tabs.length === 0) return;
        const tabById = new Map(tabs.map((t) => [t.id, t]));
        const isTaskRunning = task?.status !== "terminal";
        ctx.ui.openTraceDrawer({
            title: tr(`任务 #${taskIdStr} 执行轨迹`, `Task #${taskIdStr} Trace`),
            tabs,
            activeTabId: memberKey && tabById.has(`${taskIdStr}:${memberKey}`) ? `${taskIdStr}:${memberKey}` : tabs[0].id,
            fetchEntries: async (tabId, offset) => {
                const meta = tabById.get(tabId)?.meta as { taskId: string; memberKey: string } | undefined;
                if (!meta) return { entries: [] };
                const res = await ctx.api.ext<{ entries?: unknown[]; total?: number; status?: string; done?: boolean }>(
                    `/groups/${encodeURIComponent(key)}/tasks/${encodeURIComponent(meta.taskId)}/trace/${encodeURIComponent(meta.memberKey)}?offset=${offset}`,
                    { silent: true },
                );
                return {
                    entries: Array.isArray(res?.entries) ? res.entries : [],
                    total: typeof res?.total === "number" ? res.total : undefined,
                    status: typeof res?.status === "string" ? res.status : undefined,
                    done: Boolean(res?.done),
                };
            },
            ...(isTaskRunning
                ? {
                    subscribeDelta: (onDelta, drawerCtx) =>
                        (drawerCtx ?? ctx).events.on("ext.team_state", (payload: unknown, sid?: string) => {
                            if (sid && sid !== key) return;
                            const st = payload as { busy?: boolean; headTaskId?: string; queue?: Array<{ taskId?: string | number }> } | null;
                            const stillQueued = Boolean(
                                st && Array.isArray(st.queue) && st.queue.some((q) => String(q?.taskId) === taskIdStr),
                            );
                            const ended = Boolean(
                                st && (
                                    st.busy === false
                                    || (!stillQueued && typeof st.headTaskId === "string" && st.headTaskId !== taskIdStr)
                                ),
                            );
                            for (const tab of tabs) {
                                // 仅通知增量拉取或结束，不硬编码 status:"completed"（保留 aborted/error 真实终态）
                                onDelta(tab.id, ended ? { done: true } : undefined);
                            }
                        }),
                }
                : {}),
        });
    } finally {
        if (openingTaskId.value === taskIdStr) {
            openingTaskId.value = null;
        }
    }
}
</script>

<template>
    <div class="space-y-4 text-sm">
        <div role="tablist" class="tabs tabs-box tabs-sm bg-base-200 p-1">
            <a role="tab" class="tab flex-1" :class="{ 'tab-active': activeTab === 'members' }"
                @click="activeTab = 'members'">
                {{ tr("成员", "Members") }} ({{ detail?.members.length ?? 0 }})
            </a>
            <a role="tab" class="tab flex-1" :class="{ 'tab-active': activeTab === 'tasks' }"
                @click="activeTab = 'tasks'; loadTasks(false)">
                {{ tr("任务记录", "Tasks") }}<template v-if="tasks.length > 0"> ({{ tasks.length }})</template>
            </a>
            <a role="tab" class="tab flex-1" :class="{ 'tab-active': activeTab === 'settings' }"
                @click="activeTab = 'settings'">
                {{ tr("群设置", "Settings") }}
            </a>
        </div>

        <div v-if="loading" class="flex justify-center py-8">
            <span class="loading loading-spinner loading-md text-primary"></span>
        </div>

        <!-- 成员 Tab -->
        <div v-else-if="activeTab === 'members' && detail" class="space-y-3">
            <div class="flex justify-end">
                <button type="button" class="btn btn-primary btn-xs gap-1" @click="openAddMember">
                    <PlusIcon class="w-3.5 h-3.5" />
                    {{ tr("添加成员", "Add Member") }}
                </button>
            </div>

            <div v-if="showMemberEditor" ref="memberEditorRef" class="rounded-xl border border-primary/40 bg-base-200/50 p-3 space-y-3">
                <MemberEditor
                    v-model="memberDraft"
                    :agents="agents"
                    :available-models="availableModels"
                    :catalog="catalog" />
                <div class="flex justify-end gap-2">
                    <button type="button" class="btn btn-ghost btn-xs" @click="showMemberEditor = false">
                        {{ tr("取消", "Cancel") }}
                    </button>
                    <button type="button" class="btn btn-primary btn-xs" :disabled="saving" @click="saveMember">
                        {{ tr("保存成员", "Save Member") }}
                    </button>
                </div>
            </div>

            <div class="space-y-2">
                <div v-for="(m, idx) in detail.members" :key="m.key"
                    class="rounded-xl border border-base-300 bg-base-200/50 p-3 flex items-start justify-between gap-2">
                    <div class="min-w-0 space-y-1">
                        <div class="flex items-center gap-1.5 flex-wrap">
                            <span class="font-semibold text-sm">{{ m.name }}</span>
                            <span v-if="idx === 0" class="badge badge-primary badge-xs">{{ tr("群主", "Lead") }}</span>
                            <span class="badge badge-ghost badge-xs">
                                {{ m.source.type === "agent" ? `Agent: ${m.source.agentId}` : "Inline" }}
                            </span>
                            <span v-if="m.persistent" class="badge badge-info badge-outline badge-xs">
                                {{ tr("持久记忆", "Persistent") }}
                            </span>
                            <span v-if="m.source.type === 'inline' && m.source.model" class="badge badge-outline badge-xs font-mono">
                                {{ m.source.provider ? `${m.source.provider}/${m.source.model}` : m.source.model }}
                            </span>
                            <span v-if="m.source.type === 'inline' && m.source.thinkingLevel" class="badge badge-outline badge-xs">
                                {{ getThinkingLevelLabel(m.source.thinkingLevel, ctx.locale) }}
                            </span>
                        </div>
                        <p v-if="m.description" class="text-xs opacity-60 line-clamp-2">{{ m.description }}</p>
                        <p v-else-if="m.source.type === 'inline' && m.source.systemPrompt" class="text-xs opacity-50 line-clamp-2">
                            {{ m.source.systemPrompt }}
                        </p>
                    </div>
                    <div class="flex items-center gap-1.5 shrink-0">
                        <label class="flex items-center gap-1 cursor-pointer text-[11px] select-none opacity-75 hover:opacity-100 mr-1"
                            :title="tr('切换跨回合持久记忆', 'Toggle persistent memory')" @click.stop>
                            <input type="checkbox" class="toggle toggle-xs toggle-primary"
                                :checked="Boolean(m.persistent)"
                                :disabled="saving"
                                @change="toggleMemberPersistent(m)" />
                            <span class="hidden sm:inline">{{ tr("记忆", "Memory") }}</span>
                        </label>
                        <button v-if="idx > 0" type="button" class="btn btn-ghost btn-xs btn-circle text-warning/80 hover:text-warning"
                            :disabled="saving"
                            :title="tr('设为群主', 'Set as lead')" @click="setAsLead(m)">
                            <StarIcon class="w-3.5 h-3.5" />
                        </button>
                        <button v-if="m.persistent" type="button" class="btn btn-ghost btn-xs btn-circle"
                            :disabled="resettingKey === m.key"
                            :title="tr('重置记忆', 'Reset memory')" @click="resetMemberMemory(m)">
                            <ArrowPathIcon class="w-3.5 h-3.5" :class="{ 'animate-spin': resettingKey === m.key }" />
                        </button>
                        <button type="button" class="btn btn-ghost btn-xs btn-circle"
                            :title="tr('编辑', 'Edit')" @click="openEditMember(m)">
                            <PencilIcon class="w-3.5 h-3.5" />
                        </button>
                        <button type="button" class="btn btn-ghost btn-xs btn-circle text-error/70 hover:text-error"
                            :title="tr('移除', 'Remove')" @click="removeMember(m)">
                            <TrashIcon class="w-3.5 h-3.5" />
                        </button>
                    </div>
                </div>
            </div>
        </div>

        <!-- 任务记录 Tab -->
        <div v-else-if="activeTab === 'tasks'" class="space-y-2">
            <div class="flex justify-end">
                <button type="button" class="btn btn-ghost btn-xs gap-1" :disabled="tasksLoading" @click="loadTasks(false)">
                    <ArrowPathIcon class="w-3.5 h-3.5" :class="{ 'animate-spin': tasksLoading }" />
                    {{ tr("刷新", "Refresh") }}
                </button>
            </div>
            <div v-if="tasksLoading" class="flex justify-center py-8">
                <span class="loading loading-spinner loading-sm"></span>
            </div>
            <div v-else-if="tasks.length === 0" class="text-center py-8 text-xs opacity-50">
                {{ tr("暂无群聊任务记录", "No task history yet") }}
            </div>
            <div v-else class="space-y-2">
                <div v-for="task in tasks" :key="task.taskId"
                    class="rounded-xl border border-base-300 bg-base-200/50 p-3 space-y-1.5 cursor-pointer hover:border-primary/50 transition-colors"
                    @click="openTaskTrace(task)">
                    <div class="flex items-center justify-between gap-2 text-xs">
                        <div class="flex items-center gap-1.5 min-w-0 flex-wrap">
                            <span class="font-mono opacity-60">#{{ task.taskId }}</span>
                            <span v-if="typeof task.queuePosition === 'number' && task.queuePosition > 0"
                                class="badge badge-primary badge-outline badge-xs font-mono">
                                {{ tr(`排队 #${task.queuePosition}`, `Queue #${task.queuePosition}`) }}
                            </span>
                            <span v-if="task.speakerName" class="badge badge-ghost badge-xs truncate max-w-[8rem]">{{ task.speakerName }}</span>
                            <span v-if="task.relayDepth > 0" class="badge badge-outline badge-xs">relay #{{ task.relayDepth }}</span>
                            <span v-if="formatDuration(task.startedAt, task.endedAt)" class="opacity-50 font-mono text-[11px]">
                                {{ formatDuration(task.startedAt, task.endedAt) }}
                            </span>
                            <span v-if="formatTaskTime(task.startedAt ?? task.endedAt)" class="opacity-40 text-[10px]">
                                {{ formatTaskTime(task.startedAt ?? task.endedAt) }}
                            </span>
                        </div>
                        <span class="badge badge-xs gap-1 shrink-0" :class="taskStatusMeta(task).badgeClass">
                            <span class="w-1.5 h-1.5 rounded-full" :class="taskStatusMeta(task).dotClass"></span>
                            {{ taskStatusMeta(task).label }}
                        </span>
                    </div>
                    <div class="text-xs line-clamp-2">{{ task.message }}</div>
                    <div v-if="task.error" class="text-[11px] text-error break-words">{{ task.error }}</div>
                    <div v-if="Array.isArray(task.picks) && task.picks.length" class="flex flex-wrap gap-1 pt-1">
                        <button v-for="mk in task.picks" :key="mk" type="button"
                            class="btn btn-ghost btn-xs gap-1 border border-base-300"
                            @click.stop="openTaskTrace(task, mk)">
                            <EyeIcon class="w-3 h-3" />
                            <span>{{ detail?.members.find((m) => m.key === mk)?.name || mk }}</span>
                        </button>
                    </div>
                </div>
                <div v-if="tasksNextCursor" class="flex justify-center pt-1">
                    <button type="button" class="btn btn-ghost btn-xs" :disabled="tasksLoadingMore" @click="loadTasks(true)">
                        <span v-if="tasksLoadingMore" class="loading loading-spinner loading-xs"></span>
                        {{ tr("加载更多", "Load more") }}
                    </button>
                </div>
            </div>
        </div>

        <!-- 群设置 Tab -->
        <div v-else-if="activeTab === 'settings' && detail" class="space-y-3">
            <!-- 群头像上传、预览与清除 -->
            <div class="flex items-center gap-3">
                <div class="w-12 h-12 rounded-xl border border-base-300 bg-base-200 overflow-hidden flex items-center justify-center shrink-0">
                    <img v-if="groupIcon" :src="groupIcon" :alt="groupName" class="w-full h-full object-cover" />
                    <UserGroupIcon v-else class="w-6 h-6 opacity-40" />
                </div>
                <div class="flex flex-col gap-1">
                    <span class="text-xs font-medium text-base-content/75">{{ tr("群头像", "Group Icon") }}</span>
                    <div class="flex items-center gap-1.5">
                        <input ref="iconInputRef" type="file" accept="image/*" class="hidden" @change="onIconFileChange" />
                        <button type="button" class="btn btn-outline btn-xs gap-1" @click="iconInputRef?.click()">
                            <PhotoIcon class="w-3.5 h-3.5" />
                            {{ groupIcon ? tr("更换头像", "Change") : tr("上传头像", "Upload") }}
                        </button>
                        <button v-if="groupIcon" type="button" class="btn btn-ghost btn-xs text-error/80 gap-1" @click="clearIcon">
                            <XMarkIcon class="w-3.5 h-3.5" />
                            {{ tr("移除", "Remove") }}
                        </button>
                    </div>
                </div>
            </div>

            <label class="flex flex-col gap-1 w-full">
                <span class="text-xs font-medium text-base-content/75">{{ tr("群聊名称", "Group Name") }}</span>
                <input v-model="groupName" :maxlength="GROUP_NAME_MAX_CHARS" class="input input-bordered input-sm w-full" />
            </label>
            <GroupDefaultSettingsFields
                v-model:bulletin="bulletin"
                v-model:execution-mode="executionMode"
                v-model:default-responder-kind="defaultResponderKind"
                v-model:default-responder-member-key="defaultResponderMemberKey"
                v-model:default-thinking-level="defaultThinkingLevel"
                :member-options="detail.members"
                :selected-default-model="selectedDefaultModel"
                :available-models="availableModels"
                mode="manage"
                @select-model="selectDefaultModel"
            />

            <div class="flex items-center justify-between pt-3 border-t border-base-300">
                <button type="button" class="btn btn-error btn-outline btn-xs" @click="dissolveGroup">
                    {{ tr("解散群聊", "Dissolve Group") }}
                </button>
                <button type="button" class="btn btn-primary btn-sm" :disabled="saving" @click="saveSettings">
                    <span v-if="saving" class="loading loading-spinner loading-xs"></span>
                    {{ tr("保存设置", "Save Settings") }}
                </button>
            </div>
        </div>
    </div>
</template>
