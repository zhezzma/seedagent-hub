<script setup lang="ts">
/**
 * FamiliarPanel.vue — 陪伴精灵核心侧边栏/抽屉（对齐 Dot 的「活动 / 记忆 / 文件 / 自定义」体验）。
 * 活动、记忆与文件全部独立持久化于扩展数据目录（extension-data/familiar/），跨会话与换绑保留。
 */
import { computed, nextTick, onBeforeUnmount, onMounted, reactive, ref, watch } from "vue";
import {
    ArrowLeftIcon,
    ArrowPathIcon,
    ChevronRightIcon,
    ChatBubbleLeftRightIcon,
    CheckCircleIcon,
    ClockIcon,
    DocumentTextIcon,
    ExclamationCircleIcon,
    FolderOpenIcon,
    PhotoIcon,
    PlusIcon,
    SparklesIcon,
    TrashIcon,
    XMarkIcon,
} from "@heroicons/vue/24/outline";
import { MarkdownRenderer, pickLocaleText, useHostContext } from "@seedagent/sdk/ui";
import type { ActivityStatus, FamiliarActivity, FamiliarAvatarId } from "../types.js";
import { compressAvatarFile, FAMILIAR_AVATAR_PRESETS } from "./avatars.js";
import FamiliarAvatar from "./FamiliarAvatar.vue";
import FamiliarTaskList from "./FamiliarTaskList.vue";
import FamiliarWakePlans from "./FamiliarWakePlans.vue";
import FamiliarEvents from "./FamiliarEvents.vue";
import FamiliarMemoryRecords from "./FamiliarMemoryRecords.vue";
import { useFamiliarStore } from "./familiar-store.js";

const props = withDefaults(
    defineProps<{
        initialTab?: "activity" | "plans" | "events" | "files" | "customize";
        initialActivityId?: string | null;
    }>(),
    {
        initialTab: undefined,
        initialActivityId: undefined,
    },
);

const ctx = useHostContext();
const tr = (zh: string, en: string) => pickLocaleText(ctx.locale, { zh, en });
const store = useFamiliarStore(ctx);

const activeTab = ref<"activity" | "plans" | "events" | "files" | "customize">(props.initialTab ?? store.activePanelTab.value);
const selectedActivityId = ref<string | null>(props.initialActivityId ?? store.selectedActivityId.value);
const showAllSteps = ref(false);
const refreshing = ref(false);
const eventPanel = ref<InstanceType<typeof FamiliarEvents> | null>(null);

// ─── 活动表单 ─────────────────────────────────────────────────────────────
const showNewActivity = ref(false);
const newActTitle = ref("");
const newActSummary = ref("");
const savingActivity = ref(false);

const stepTitleInput = ref("");
const stepDetailInput = ref("");
const appendingStep = ref(false);
const addingStep = ref(false);
const activityBusy = ref(false);
const removingFile = ref(false);
const openingFile = ref(false);
let filePanelDisposed = false;

async function openFamiliarFile(path: string) {
    const sessionId = config.value?.sessionId;
    if (openingFile.value || !sessionId || ctx.session.key !== sessionId) return;
    openingFile.value = true;
    const isCurrent = () => !filePanelDisposed && ctx.session.key === sessionId && config.value?.sessionId === sessionId;
    try {
        const result = await ctx.api.ext<{ kind: "file" | "directory" | "unavailable"; path?: string }>(
            `/files/resolve?path=${encodeURIComponent(path)}&sessionId=${encodeURIComponent(sessionId)}`, { silent: true },
        );
        if (!isCurrent()) return;
        if (result.kind === "directory") {
            ctx.ui.toast.info(tr("这是目录引用，不能作为文件预览。", "This reference is a folder, not a previewable file."));
            return;
        }
        if (result.kind !== "file" || !result.path) {
            ctx.ui.toast.error(tr("此文件不可用，请检查路径。", "This file is unavailable. Check the path."));
            return;
        }
        if (await ctx.ui.openWorkspaceFile(result.path) && isCurrent()) ctx.ui.closeSelf?.();
    } catch (err) {
        if (isCurrent()) ctx.ui.toast.error(err instanceof Error ? err.message : String(err));
    } finally {
        openingFile.value = false;
    }
}

// ─── 独立记忆：检索 / 速记 / 白盒编辑 ──────────────────────────────────────
type DocumentId = "identity" | "soul" | "user" | "memory";
const documentEntries = computed<Array<{ id: DocumentId; filename: string; description: string }>>(() => [
    { id: "identity", filename: "IDENTITY.md", description: tr("角色定位、名称和自我介绍", "Identity, name and role") },
    { id: "soul", filename: "SOUL.md", description: tr("性格、行为准则与回应方式", "Personality, conduct and response style") },
    { id: "user", filename: "USER.md", description: tr("用户信息、偏好与工作方式", "User profile, preferences and ways of working") },
    { id: "memory", filename: "MEMORY.md", description: tr("手动保存的长期记忆", "Long-term memory you curate by hand") },
]);
const customSection = ref<"avatar" | "document" | "automatic" | null>(null);
const customDialog = ref<HTMLDialogElement | null>(null);
const confirmingCustomClose = ref(false);
const uploadingAvatar = ref(false);
const memoryTextarea = ref<HTMLTextAreaElement | null>(null);
let memoryEditorDisposed = false;
const editingMem = ref<{
    id?: DocumentId;
    filename: string;
    description: string;
    content: string;
    originalContent: string;
    revision: string;
    mode: "view" | "edit";
    error: string;
    saveError: string;
    loading: boolean;
    saving: boolean;
} | null>(null);
type DocumentPayload = { id: DocumentId; content: string; revision: string };
const avatarDraft = reactive({ avatarId: "owl" as FamiliarAvatarId, customAvatar: "" });
const savedAvatar = ref<typeof avatarDraft | null>(null);
const savingAvatar = ref(false);
const pendingMemorySync = ref<boolean | null>(null);
const clearingHistory = ref(false);
const avatarFileInputRef = ref<HTMLInputElement | null>(null);

const state = computed(() => store.state.value);
const config = computed(() => state.value?.config);
const activities = computed(() => state.value?.activities ?? []);
const counts = computed(() => state.value?.counts ?? { inProgress: 0, needsAttention: 0, completed: 0, paused: 0 });
const memoryOverview = computed(() => state.value?.memory);

const activeActivities = computed(() =>
    activities.value.filter((a) => a.status !== "completed"),
);
const completedActivities = computed(() =>
    activities.value.filter((a) => a.status === "completed"),
);
const selectedActivity = computed<FamiliarActivity | null>(() =>
    selectedActivityId.value ? activities.value.find((a) => a.id === selectedActivityId.value) ?? null : null,
);

const visibleSteps = computed(() => {
    const act = selectedActivity.value;
    if (!act) return { first: null, hiddenCount: 0, tail: [] as FamiliarActivity["steps"] };
    const steps = act.steps ?? [];
    if (showAllSteps.value || steps.length <= 5) {
        return { first: null, hiddenCount: 0, tail: steps };
    }
    return {
        first: steps[0] ?? null,
        hiddenCount: steps.length - 4,
        tail: steps.slice(-3),
    };
});

function syncAvatarFromConfig() {
    const cfg = config.value;
    if (!cfg) return;
    const next = { avatarId: cfg.avatarId, customAvatar: cfg.customAvatar ?? "" };
    Object.assign(avatarDraft, next);
    savedAvatar.value = next;
}

const memorySyncEnabled = computed(() => pendingMemorySync.value ?? config.value?.memorySyncEnabled ?? false);
const avatarDirty = computed(() => savedAvatar.value !== null &&
    (avatarDraft.avatarId !== savedAvatar.value.avatarId || avatarDraft.customAvatar !== savedAvatar.value.customAvatar));

async function changeMemorySync(event: Event) {
    if (pendingMemorySync.value !== null || !config.value) return;
    const checked = (event.target as HTMLInputElement).checked;
    pendingMemorySync.value = checked;
    try {
        const result = await ctx.api.ext<{ state?: unknown }>("/profile", {
            method: "PATCH",
            body: { memorySyncEnabled: checked },
        });
        if (result?.state) store.applyIncomingState(result.state);
        else await store.refreshState(ctx, { silent: true });
    } catch (err) {
        ctx.ui.toast.error(err instanceof Error ? err.message : String(err));
    } finally {
        pendingMemorySync.value = null;
    }
}

watch(activeTab, (tab) => {
    store.activePanelTab.value = tab;
    if (tab === "files") {
        void store.refreshFiles(ctx);
    } else if (tab === "customize") {
        void store.refreshMemory(ctx);
    }
});

watch(selectedActivityId, (id) => {
    store.selectedActivityId.value = id;
    showAllSteps.value = false;
});

function formatTime(ts?: number | string): string {
    if (!ts) return "";
    const d = new Date(ts);
    if (Number.isNaN(d.getTime())) return "";
    const mm = String(d.getMonth() + 1).padStart(2, "0");
    const dd = String(d.getDate()).padStart(2, "0");
    const hh = String(d.getHours()).padStart(2, "0");
    const mi = String(d.getMinutes()).padStart(2, "0");
    return `${mm}-${dd} ${hh}:${mi}`;
}

function statusLabel(s: ActivityStatus): string {
    switch (s) {
        case "needs_attention":
            return tr("需要关注", "Needs Attention");
        case "in_progress":
            return tr("进行中", "In Progress");
        case "paused":
            return tr("已暂停", "Paused");
        case "completed":
            return tr("已完成", "Completed");
    }
}

async function refreshAll() {
    if (refreshing.value) return;
    refreshing.value = true;
    try {
        await store.refreshState(ctx, { silent: true });
        if (activeTab.value === "events") {
            await eventPanel.value?.refresh();
        } else if (activeTab.value === "files") {
            await store.refreshFiles(ctx);
        } else if (activeTab.value === "customize") {
            await store.refreshMemory(ctx);
        }
    } finally {
        refreshing.value = false;
    }
}

// ─── 活动操作 ─────────────────────────────────────────────────────────────

async function createManualActivity() {
    const title = newActTitle.value.trim();
    if (!title || savingActivity.value) return;
    savingActivity.value = true;
    try {
        const result = await ctx.api.ext<{ activity?: FamiliarActivity }>("/activities", {
            method: "POST",
            body: {
                title,
                summary: newActSummary.value.trim(),
                status: "in_progress",
            },
        });
        newActTitle.value = "";
        newActSummary.value = "";
        showNewActivity.value = false;
        await store.refreshState(ctx, { silent: true });
        if (result.activity) selectedActivityId.value = result.activity.id;
        ctx.ui.toast.success(tr("已新建活动", "Activity created"));
    } catch (err) {
        ctx.ui.toast.error(err instanceof Error ? err.message : String(err));
    } finally {
        savingActivity.value = false;
    }
}

async function updateActivityStatus(act: FamiliarActivity, event: Event) {
    const select = event.target as HTMLSelectElement;
    const status = select.value as ActivityStatus;
    if (activityBusy.value || status === act.status) return;
    activityBusy.value = true;
    try {
        await ctx.api.ext(`/activities/${encodeURIComponent(act.id)}`, {
            method: "PATCH", body: { status, ...(status !== "needs_attention" ? { attentionReason: null } : {}) },
        });
        await store.refreshState(ctx, { silent: true });
        ctx.ui.toast.success(tr("状态已更新", "Status updated"));
    } catch (err) {
        select.value = act.status;
        ctx.ui.toast.error(err instanceof Error ? err.message : String(err));
    } finally { activityBusy.value = false; }
}
async function appendManualStep() {
    const act = selectedActivity.value;
    const title = stepTitleInput.value.trim();
    if (!act || !title || appendingStep.value) return;
    appendingStep.value = true;
    try {
        await ctx.api.ext(`/activities/${encodeURIComponent(act.id)}/steps`, {
            method: "POST",
            body: {
                title,
                detail: stepDetailInput.value.trim() || undefined,
                kind: "note",
            },
        });
        stepTitleInput.value = "";
        stepDetailInput.value = "";
        addingStep.value = false;
        ctx.ui.toast.success(tr("进度已记录", "Progress recorded"));
        await store.refreshState(ctx, { silent: true });
    } catch (err) {
        ctx.ui.toast.error(err instanceof Error ? err.message : String(err));
    } finally {
        appendingStep.value = false;
    }
}

async function removeActivity(act: FamiliarActivity) {
    if (activityBusy.value) return;
    activityBusy.value = true;
    try {
        if (!await ctx.ui.confirm({
            title: tr("删除活动", "Delete Activity"),
            message: tr(`确定删除活动「${act.title}」及其任务和进度吗？`, `Delete “${act.title}” with its tasks and progress?`),
            danger: true,
        })) return;
        await ctx.api.ext(`/activities/${encodeURIComponent(act.id)}`, { method: "DELETE" });
        if (selectedActivityId.value === act.id) selectedActivityId.value = null;
        await store.refreshState(ctx, { silent: true });
        ctx.ui.toast.success(tr("已删除活动", "Activity deleted"));
    } catch (err) {
        ctx.ui.toast.error(err instanceof Error ? err.message : String(err));
    } finally { activityBusy.value = false; }
}

function openActivity(id: string | null) {
    if (activityBusy.value || appendingStep.value) return;
    addingStep.value = false;
    stepTitleInput.value = "";
    stepDetailInput.value = "";
    selectedActivityId.value = id;
}
function askAboutActivity(act: FamiliarActivity) {
    ctx.input.fillInput(
        tr(
            `关于活动「${act.title}」（${act.id}），请同步一下最新进展或下一步安排：`,
            `Regarding activity "${act.title}" (${act.id}), please share the latest status or next steps: `,
        ),
    );
    ctx.ui.closeSelf?.();
}

// ─── 独立记忆操作 ─────────────────────────────────────────────────────────

const customTitle = computed(() => customSection.value === "avatar"
    ? tr("角色形象", "Avatar")
    : customSection.value === "document" && editingMem.value
        ? editingMem.value.filename
        : tr("自动记忆", "Automatic memories"));
const customBusy = computed(() => savingAvatar.value || uploadingAvatar.value
    || !!editingMem.value?.saving || confirmingCustomClose.value);

function newMemoryDocument(filename: string, description: string, id?: DocumentId) {
    return { id, filename, description, content: "", originalContent: "", revision: "", mode: "view" as const,
        error: "", saveError: "", loading: true, saving: false };
}

async function openCustomDialog(section: "avatar" | "document" | "automatic", id?: DocumentId) {
    if (customSection.value || memoryEditorDisposed || !config.value) return;
    if (section === "avatar") syncAvatarFromConfig();
    if (section === "document") {
        const entry = documentEntries.value.find(item => item.id === id);
        if (!entry) return;
        editingMem.value = newMemoryDocument(entry.filename, entry.description, entry.id);
    }
    customSection.value = section;
    await nextTick();
    if (memoryEditorDisposed || customSection.value !== section) return;
    try {
        if (!customDialog.value) throw new Error(tr("编辑窗口不可用", "Editor unavailable"));
        customDialog.value.showModal();
    } catch (err) {
        finishCustomDialog();
        ctx.ui.toast.error(err instanceof Error ? err.message : String(err));
        return;
    }
    if (section === "automatic") void store.refreshMemory(ctx);
    if (section === "document") await loadMemoryDocument();
}

function finishCustomDialog() {
    editingMem.value = null;
    customDialog.value?.close();
    customSection.value = null;
}

async function confirmDiscardChanges(): Promise<boolean> {
    const section = customSection.value;
    const ed = editingMem.value;
    if (customBusy.value || !section || memoryEditorDisposed) return false;
    const dirty = section === "avatar" ? avatarDirty.value : ed?.mode === "edit" && ed.content !== ed.originalContent;
    if (!dirty) return true;
    confirmingCustomClose.value = true;
    try {
        const accepted = await ctx.ui.confirm({
            title: tr("放弃未保存的修改？", "Discard unsaved changes?"),
            message: tr("未保存的内容不会生效。", "Unsaved changes will not be applied."),
            confirmText: tr("放弃修改", "Discard"), danger: true,
        });
        return accepted && !memoryEditorDisposed && customSection.value === section && editingMem.value === ed;
    } finally { confirmingCustomClose.value = false; }
}

async function closeCustomDialog() {
    if (await confirmDiscardChanges()) finishCustomDialog();
}

async function openSceneDocument(filename: string) {
    if (customSection.value !== "automatic" || editingMem.value || customBusy.value || memoryEditorDisposed) return;
    editingMem.value = newMemoryDocument(filename, tr("自动生成的场景记忆，仅供查阅。", "Automatically recorded scene memory, read-only."));
    await loadMemoryDocument();
}

async function loadMemoryDocument() {
    const ed = editingMem.value;
    if (!ed || ed.saving || memoryEditorDisposed) return;
    ed.loading = true;
    ed.error = "";
    try {
        if (ed.id) {
            const res = await ctx.api.ext<DocumentPayload>(`/documents/${ed.id}`, { silent: true });
            if (memoryEditorDisposed || editingMem.value !== ed) return;
            if (res?.id !== ed.id || typeof res.content !== "string" || !res.revision) throw new Error(tr("文档响应无效", "Invalid document response"));
            ed.content = res.content;
            ed.revision = res.revision;
        } else {
            const res = await ctx.api.ext<{ content: string }>(`/memory/doc?target=scene&filename=${encodeURIComponent(ed.filename)}`, { silent: true });
            if (memoryEditorDisposed || editingMem.value !== ed) return;
            ed.content = res?.content ?? "";
        }
        ed.originalContent = ed.content;
        ed.saveError = "";
        ed.mode = "view";
    } catch (err) {
        if (!memoryEditorDisposed && editingMem.value === ed) ed.error = err instanceof Error ? err.message : String(err);
    } finally {
        if (editingMem.value === ed) ed.loading = false;
    }
}

async function editMemoryDocument() {
    const ed = editingMem.value;
    if (!ed?.id || ed.loading || ed.saving || ed.error || !ed.revision) return;
    ed.saveError = "";
    ed.mode = "edit";
    await nextTick();
    if (!memoryEditorDisposed && editingMem.value === ed) memoryTextarea.value?.focus({ preventScroll: true });
}

async function cancelMemoryEditing() {
    const ed = editingMem.value;
    if (!ed || !await confirmDiscardChanges() || editingMem.value !== ed) return;
    ed.content = ed.originalContent;
    ed.saveError = "";
    ed.mode = "view";
}

async function reloadDocument() {
    const ed = editingMem.value;
    if (!ed?.id || !await confirmDiscardChanges() || editingMem.value !== ed) return;
    await loadMemoryDocument();
}

function closeSceneDocument() {
    if (customSection.value === "automatic" && !customBusy.value) editingMem.value = null;
}

async function saveMemoryEditor() {
    const ed = editingMem.value;
    if (!ed?.id || ed.mode !== "edit" || ed.loading || ed.saving || ed.error || ed.content === ed.originalContent || !ed.revision) return;
    ed.saveError = "";
    ed.saving = true;
    try {
        const updated = await ctx.api.ext<DocumentPayload>(`/documents/${ed.id}`, {
            method: "PUT", body: { content: ed.content, revision: ed.revision }, silent: true,
        });
        if (memoryEditorDisposed || editingMem.value !== ed) return;
        if (updated?.id !== ed.id || typeof updated.content !== "string" || !updated.revision) throw new Error(tr("文档响应无效", "Invalid document response"));
        ed.content = updated.content;
        ed.originalContent = updated.content;
        ed.revision = updated.revision;
        ed.mode = "view";
        await store.refreshState(ctx, { silent: true });
        if (!memoryEditorDisposed && editingMem.value === ed) ctx.ui.toast.success(tr("文档已保存", "Document saved"));
    } catch (err) {
        if (!memoryEditorDisposed && editingMem.value === ed) ed.saveError = err instanceof Error ? err.message : String(err);
    } finally {
        if (editingMem.value === ed) ed.saving = false;
    }
}

// Independent file ledger and avatar.
async function removePublishedFile(path: string) {
    if (removingFile.value) return;
    removingFile.value = true;
    try {
        if (!await ctx.ui.confirm({
            title: tr("移除成果", "Remove deliverable"),
            message: tr("仅从成果列表移除，不会删除原文件。", "Remove the listing only; the original file will not be deleted."),
            confirmText: tr("移除", "Remove"), danger: true,
        })) return;
        await ctx.api.ext(`/files?path=${encodeURIComponent(path)}`, { method: "DELETE" });
        await store.refreshFiles(ctx);
        ctx.ui.toast.success(tr("成果已移除", "Deliverable removed"));
    } catch (err) {
        ctx.ui.toast.error(err instanceof Error ? err.message : String(err));
    } finally { removingFile.value = false; }
}

async function onCustomAvatarSelected(ev: Event) {
    const input = ev.target as HTMLInputElement;
    const file = input.files?.[0];
    input.value = "";
    if (!file || uploadingAvatar.value) return;
    uploadingAvatar.value = true;
    try {
        const dataUrl = await compressAvatarFile(file);
        if (memoryEditorDisposed || customSection.value !== "avatar") return;
        avatarDraft.customAvatar = dataUrl;
        avatarDraft.avatarId = "custom";
    } catch (err) {
        ctx.ui.toast.error(err instanceof Error ? err.message : String(err));
    } finally {
        uploadingAvatar.value = false;
    }
}

async function saveAvatar() {
    if (savingAvatar.value || uploadingAvatar.value || !avatarDirty.value || customSection.value !== "avatar") return;
    savingAvatar.value = true;
    try {
        const result = await ctx.api.ext<{ state?: unknown }>("/profile", {
            method: "PATCH",
            body: { avatarId: avatarDraft.avatarId, customAvatar: avatarDraft.customAvatar },
        });
        if (memoryEditorDisposed || customSection.value !== "avatar") return;
        if (result?.state) store.applyIncomingState(result.state);
        else await store.refreshState(ctx, { silent: true });
        if (!memoryEditorDisposed && customSection.value === "avatar") finishCustomDialog();
        ctx.ui.toast.success(tr("形象已保存", "Avatar saved"));
    } catch (err) {
        if (!memoryEditorDisposed) ctx.ui.toast.error(err instanceof Error ? err.message : String(err));
    } finally { savingAvatar.value = false; }
}

async function clearConversationRecords() {
    if (clearingHistory.value) return;
    clearingHistory.value = true;
    try {
    const ok = await ctx.ui.confirm({
        title: tr("清空聊天记录", "Clear Chat History"),
        message: tr(
            "清空后会重置当前陪伴精灵的聊天记录并开启新对话；陪伴精灵独立存储的长期记忆、活动时间线、文件账本与人设会完整保留。确定继续吗？",
            "This clears the current Familiar chat transcript and starts a fresh thread. Independent memory, activities, files, and persona are preserved. Continue?",
        ),
        confirmText: tr("确认清空聊天记录", "Clear Chat"),
        danger: true,
    });
    if (!ok) return;
        const res = await ctx.api.ext<{ sessionId: string }>("/clear", {
            method: "POST",
            body: { confirmClear: true },
        });
        await store.refreshState(ctx, { silent: true });
        ctx.ui.toast.success(tr("已清空陪伴精灵聊天记录", "Familiar chat history cleared"));
        if (res?.sessionId) {
            ctx.ui.navigate(`/chat/${encodeURIComponent(res.sessionId)}`);
            ctx.ui.closeSelf?.();
        }
    } catch (err) {
        ctx.ui.toast.error(err instanceof Error ? err.message : String(err));
    } finally {
        clearingHistory.value = false;
    }
}

let unsub: (() => void) | null = null;

onMounted(() => {
    unsub = store.ensureSubscribed(ctx);
    void refreshAll();
});

onBeforeUnmount(() => {
    filePanelDisposed = true;
    memoryEditorDisposed = true;
    if (customDialog.value?.open) customDialog.value.close();
    customSection.value = null;
    editingMem.value = null;
    unsub?.();
    unsub = null;
});
</script>

<template>
    <div class="h-full flex flex-col min-h-0 bg-base-100 text-base-content">
        <!-- 顶部身份头（在活动详情态下隐藏，让出空间给时间线） -->
        <div
            v-if="!selectedActivity"
            class="shrink-0 px-3 pt-3 pb-2 border-b border-base-300/80 flex flex-col gap-2"
        >
            <div class="w-full min-w-0 flex items-center gap-2.5">
                <button
                    type="button"
                    class="relative min-h-11 min-w-11 inline-flex items-center justify-center shrink-0 rounded-2xl cursor-pointer focus-visible:outline focus-visible:outline-2 focus-visible:outline-primary disabled:cursor-wait"
                    :title="tr('刷新', 'Refresh')"
                    :aria-label="refreshing ? tr('刷新中', 'Refreshing') : tr('刷新', 'Refresh')"
                    :aria-busy="refreshing"
                    :disabled="refreshing"
                    @click="refreshAll"
                >
                    <FamiliarAvatar
                        :avatar-id="config?.avatarId"
                        :custom-avatar="config?.customAvatar"
                        size="md"
                    />
                    <span class="absolute -right-0.5 -bottom-0.5 w-4 h-4 rounded-full bg-base-100 border border-base-300 flex items-center justify-center text-base-content/70 shadow-sm" aria-hidden="true">
                        <ArrowPathIcon class="w-2.5 h-2.5" :class="refreshing && 'motion-safe:animate-spin'" />
                    </span>
                </button>
                <div class="min-w-0 flex-1">
                    <div class="text-[15px] font-semibold truncate leading-tight">{{ config?.name || "Dot" }}</div>
                    <div class="text-xs text-base-content/55 mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 leading-tight">
                        <span v-if="counts.needsAttention > 0" class="text-warning font-medium whitespace-nowrap">
                            {{ tr(`${counts.needsAttention} 项需要关注`, `${counts.needsAttention} needs attention`) }}
                        </span>
                        <span class="whitespace-nowrap">
                            {{ tr(`进行中 ${counts.inProgress}`, `${counts.inProgress} in progress`) }}
                        </span>
                        <span class="whitespace-nowrap">
                            {{ tr(`已完成 ${counts.completed}`, `${counts.completed} done`) }}
                        </span>
                    </div>
                </div>

            </div>

            <!-- 胶囊分段导航：活动 / 计划 / 消息 / 文件 / 自定义 -->
            <div class="w-full min-w-0 grid grid-cols-5 gap-1 rounded-full bg-base-200 p-1">
                <button
                    type="button"
                    class="min-w-0 min-h-11 rounded-full text-[13px] font-medium transition-all cursor-pointer relative whitespace-nowrap truncate"
                    :class="activeTab === 'activity' ? 'bg-base-100 shadow-sm text-base-content' : 'text-base-content/60 hover:text-base-content'"
                    @click="activeTab = 'activity'"
                >
                    {{ tr("活动", "Activity") }}
                    <span
                        v-if="counts.needsAttention > 0"
                        class="inline-block w-1.5 h-1.5 rounded-full bg-warning align-top ml-0.5"
                    />
                </button>
                <button
                    type="button"
                    class="min-w-0 min-h-11 rounded-full text-[13px] font-medium transition-all cursor-pointer whitespace-nowrap truncate"
                    :class="activeTab === 'plans' ? 'bg-base-100 shadow-sm text-base-content' : 'text-base-content/60 hover:text-base-content'"
                    @click="activeTab = 'plans'"
                >
                    {{ tr("计划", "Plans") }}
                </button>
                <button
                    type="button"
                    class="min-w-0 min-h-11 rounded-full text-[13px] font-medium transition-all cursor-pointer whitespace-nowrap truncate"
                    :class="activeTab === 'events' ? 'bg-base-100 shadow-sm text-base-content' : 'text-base-content/60 hover:text-base-content'"
                    @click="activeTab = 'events'"
                >
                    {{ tr("消息", "Messages") }}
                </button>
                <button
                    type="button"
                    class="min-w-0 min-h-11 rounded-full text-[13px] font-medium transition-all cursor-pointer whitespace-nowrap truncate"
                    :class="activeTab === 'files' ? 'bg-base-100 shadow-sm text-base-content' : 'text-base-content/60 hover:text-base-content'"
                    @click="activeTab = 'files'"
                >
                    {{ tr("文件", "Files") }}
                </button>
                <button
                    type="button"
                    class="min-w-0 min-h-11 rounded-full text-[13px] font-medium transition-all cursor-pointer whitespace-nowrap truncate"
                    :class="activeTab === 'customize' ? 'bg-base-100 shadow-sm text-base-content' : 'text-base-content/60 hover:text-base-content'"
                    @click="activeTab = 'customize'"
                >
                    {{ tr("自定义", "Customize") }}
                </button>
            </div>
        </div>

        <!-- ═══ 活动详情：垂直进度时间线 ═══ -->
        <div v-if="selectedActivity" class="flex-1 min-h-0 flex flex-col">
            <div class="shrink-0 px-4 py-3 border-b border-base-300/80 flex items-center justify-between gap-2">
                <button
                    type="button"
                    class="btn btn-sm btn-ghost gap-2"
                    :title="tr('返回活动列表', 'Back')"
                    @click="openActivity(null)" :disabled="activityBusy || appendingStep"
                >
                    <ArrowLeftIcon class="w-5 h-5" />{{ tr("活动", "Activities") }}
                </button>
                <div class="flex items-center gap-1.5">
                    <select
                        :value="selectedActivity.status"
                        class="select select-bordered min-h-11"
                        @change="updateActivityStatus(selectedActivity, $event)" :disabled="activityBusy" :aria-label="tr('活动状态', 'Activity status')"
                    >
                        <option value="in_progress">{{ tr("进行中", "In Progress") }}</option>
                        <option value="needs_attention">{{ tr("需要关注", "Needs Attention") }}</option>
                        <option value="paused">{{ tr("已暂停", "Paused") }}</option>
                        <option value="completed">{{ tr("已完成", "Completed") }}</option>
                    </select>
                    <button
                        type="button"
                        class="btn btn-sm btn-ghost btn-circle text-error/75 hover:text-error"
                        :title="tr('删除活动', 'Delete')"
                        @click="removeActivity(selectedActivity)" :disabled="activityBusy" :aria-label="tr('删除活动', 'Delete activity')"
                    >
                        <TrashIcon class="w-4 h-4" />
                    </button>
                </div>
            </div>

            <div class="flex-1 min-h-0 overflow-y-auto px-4 py-4 flex flex-col gap-4">
                <div>
                    <h3 class="text-base font-semibold leading-snug">{{ selectedActivity.title }}</h3>
                    <p class="text-sm text-base-content/75 mt-1.5 leading-relaxed break-words">
                        <span
                            class="font-medium"
                            :class="selectedActivity.status === 'needs_attention' ? 'text-warning' : ''"
                        >
                            {{ statusLabel(selectedActivity.status) }}
                        </span>
                        <span v-if="selectedActivity.attentionReason" class="text-warning">
                            · {{ selectedActivity.attentionReason }}
                        </span>
                        <span v-if="selectedActivity.summary"> · {{ selectedActivity.summary }}</span>
                    </p>
                </div>

                <!-- 关联文件快捷打开 -->
                <div v-if="selectedActivity.files?.length" class="flex flex-wrap gap-1.5">
                    <button
                        v-for="f in selectedActivity.files"
                        :key="f.path"
                        type="button"
                        class="btn btn-sm btn-ghost gap-2 max-w-full"
                        :disabled="openingFile" @click="openFamiliarFile(f.path)"
                    >
                        <DocumentTextIcon class="w-3 h-3 shrink-0" />
                        <span class="truncate max-w-[200px]">{{ f.label || f.path }}</span>
                    </button>
                </div>

                <FamiliarTaskList :key="selectedActivity.id" :activity="selectedActivity" />
                <!-- 垂直进度时间线 -->
                <div class="flex flex-col gap-2">
                    <div class="text-sm font-semibold text-base-content/80">
                        {{ tr("进度", "Timeline") }} ({{ selectedActivity.steps.length }})
                    </div>

                    <div class="relative pl-5 flex flex-col gap-3 before:content-[''] before:absolute before:left-[7px] before:top-2 before:bottom-2 before:w-px before:bg-base-300">
                        <div v-if="visibleSteps.first" class="relative">
                            <span class="absolute -left-5 top-1 w-3.5 h-3.5 rounded-full bg-base-content text-base-100 flex items-center justify-center text-[9px]">✓</span>
                            <div class="text-xs font-medium">{{ visibleSteps.first.title }}</div>
                            <div v-if="visibleSteps.first.detail" class="text-xs text-base-content/65 mt-0.5 leading-relaxed">
                                {{ visibleSteps.first.detail }}
                            </div>
                        </div>

                        <button
                            v-if="visibleSteps.hiddenCount > 0"
                            type="button"
                            class="relative text-left text-sm text-primary hover:underline cursor-pointer min-h-8"
                            @click="showAllSteps = true"
                        >
                            <span class="absolute -left-[18px] top-1.5 w-2 h-2 rounded-full bg-base-content/40" />
                            {{ tr(`显示更早的 ${visibleSteps.hiddenCount} 条更新`, `Show ${visibleSteps.hiddenCount} earlier updates`) }}
                        </button>

                        <div
                            v-for="step in visibleSteps.tail"
                            :key="step.id"
                            class="relative"
                        >
                            <span
                                class="absolute -left-5 top-1 w-3.5 h-3.5 rounded-full flex items-center justify-center text-[9px]"
                                :class="step.kind === 'blocked'
                                    ? 'bg-warning text-warning-content'
                                    : step.kind === 'completed'
                                        ? 'bg-success text-success-content'
                                        : 'bg-base-content/85 text-base-100'"
                            >
                                {{ step.kind === "blocked" ? "!" : "✓" }}
                            </span>
                            <div class="flex items-baseline justify-between gap-2">
                                <div class="text-sm font-medium leading-snug break-words">{{ step.title }}</div>
                                <span class="text-xs text-base-content/45 shrink-0">{{ formatTime(step.ts) }}</span>
                            </div>
                            <div
                                v-if="step.detail"
                                class="text-xs text-base-content/65 mt-0.5 leading-relaxed whitespace-pre-wrap"
                            >
                                {{ step.detail }}
                            </div>
                        </div>
                    </div>
                </div>

                <div class="flex flex-col gap-2">
                    <div v-if="!addingStep" class="flex flex-wrap gap-2">
                        <button type="button" class="btn btn-sm btn-ghost" @click="askAboutActivity(selectedActivity)">
                            <ChatBubbleLeftRightIcon class="w-5 h-5" />{{ tr("在对话中追问", "Ask in chat") }}
                        </button>
                        <button type="button" class="btn btn-sm btn-outline" @click="addingStep = true">{{ tr("补充进度", "Add note") }}</button>
                    </div>
                    <form v-else class="border-y border-base-300 py-3 flex flex-col gap-3 text-sm" @submit.prevent="appendManualStep">
                        <label class="flex flex-col gap-1">{{ tr("进度标题", "Step title") }}
                            <input v-model="stepTitleInput" type="text" class="input input-bordered w-full min-h-11" required />
                        </label>
                        <label class="flex flex-col gap-1">{{ tr("补充说明（可选）", "Optional detail") }}
                            <textarea v-model="stepDetailInput" rows="3" class="textarea textarea-bordered w-full" />
                        </label>
                        <div class="flex justify-end gap-2">
                            <button type="button" class="btn btn-sm btn-ghost" :disabled="appendingStep" @click="addingStep = false">{{ tr("取消", "Cancel") }}</button>
                            <button type="submit" class="btn btn-sm btn-primary" :disabled="!stepTitleInput.trim() || appendingStep">{{ tr("记录进度", "Save note") }}</button>
                        </div>
                    </form>
                </div>
            </div>
        </div>
        <!-- ═══ Tab 1：独立活动列表 ═══ -->
        <div v-else-if="activeTab === 'activity'" class="flex-1 min-h-0 overflow-y-auto px-4 py-3 flex flex-col gap-4">
            <div class="flex items-center justify-between">
                <span class="text-sm font-semibold text-base-content/80">
                    {{ tr("进行中", "In Progress") }} ({{ activeActivities.length }})
                </span>
                <button
                    type="button"
                    class="btn btn-ghost btn-sm gap-1.5 text-base-content/70"
                    v-if="!showNewActivity" @click="showNewActivity = true"
                >
                    <PlusIcon class="w-3.5 h-3.5" />
                    <span>{{ tr("记录事项", "New") }}</span>
                </button>
            </div>

            <form v-if="showNewActivity" class="flex flex-col gap-3 border-y border-base-300 py-3 text-sm" @submit.prevent="createManualActivity">
                <label class="flex flex-col gap-1">{{ tr("活动标题", "Activity title") }}
                    <input v-model="newActTitle" type="text" class="input input-bordered w-full min-h-11" required />
                </label>
                <label class="flex flex-col gap-1">{{ tr("当前摘要（可选）", "Summary (optional)") }}
                    <textarea v-model="newActSummary" rows="3" class="textarea textarea-bordered w-full" />
                </label>
                <div class="flex justify-end gap-2">
                    <button type="button" class="btn btn-sm btn-ghost" :disabled="savingActivity" @click="showNewActivity = false">{{ tr("取消", "Cancel") }}</button>
                    <button type="submit" class="btn btn-sm btn-primary" :disabled="!newActTitle.trim() || savingActivity">{{ savingActivity ? tr("创建中…", "Creating…") : tr("创建活动", "Create activity") }}</button>
                </div>
            </form>
            <div v-if="activeActivities.length === 0 && completedActivities.length === 0" class="py-10 text-center flex flex-col items-center gap-2 text-base-content/50">
                <SparklesIcon class="w-7 h-7 opacity-40" />
                <p class="text-xs max-w-[220px] leading-relaxed">
                    {{
                        tr(
                            "暂无跟踪中的活动。你在主线里布置跨步骤或后台验收任务时，陪伴精灵会自动在这里建档并独立持久化保存。",
                            "No activities yet. Multi-step or background tasks assigned in chat are tracked here independently.",
                        )
                    }}
                </p>
            </div>

            <div v-if="activeActivities.length > 0" class="flex flex-col gap-1.5">
                <button
                    v-for="act in activeActivities"
                    :key="act.id"
                    type="button"
                    class="w-full text-left rounded-xl px-3 py-2.5 hover:bg-base-200/80 border border-transparent hover:border-base-300/70 transition-all cursor-pointer min-h-14 flex items-center gap-2.5"
                    @click="openActivity(act.id)"
                >
                    <ExclamationCircleIcon
                        v-if="act.status === 'needs_attention'"
                        class="w-4 h-4 text-warning shrink-0 mt-0.5"
                    />
                    <ClockIcon
                        v-else-if="act.status === 'paused'"
                        class="w-4 h-4 text-base-content/45 shrink-0 mt-0.5"
                    />
                    <span
                        v-else
                        class="w-3.5 h-3.5 rounded-full border-2 border-base-content/45 shrink-0 mt-0.5"
                    />
                    <div class="min-w-0 flex-1">
                        <div class="text-sm font-medium leading-snug break-words">{{ act.title }}</div>
                        <div class="text-xs text-base-content/60 mt-0.5 line-clamp-2 leading-relaxed">
                            <span v-if="act.status === 'needs_attention'" class="text-warning font-medium">
                                {{ tr("需要关注", "Needs attention") }}
                                <template v-if="act.attentionReason"> · {{ act.attentionReason }}</template>
                                <template v-else-if="act.summary"> · {{ act.summary }}</template>
                            </span>
                            <span v-else>{{ act.summary || tr("正在推进中…", "In progress…") }}</span>
                        </div>
                    </div>
                </button>
            </div>

            <template v-if="completedActivities.length > 0">
                <div class="text-xs font-medium text-base-content/55 pt-2 border-t border-base-300/60">
                    {{ tr("已完成", "Completed") }} ({{ completedActivities.length }})
                </div>
                <div class="flex flex-col gap-1.5">
                    <button
                        v-for="act in completedActivities"
                        :key="act.id"
                        type="button"
                        class="w-full text-left rounded-xl px-3 py-2 hover:bg-base-200/70 transition-all cursor-pointer min-h-14 flex items-center gap-2.5 opacity-80 hover:opacity-100"
                        @click="openActivity(act.id)"
                    >
                        <CheckCircleIcon class="w-4 h-4 text-base-content/50 shrink-0 mt-0.5" />
                        <div class="min-w-0 flex-1">
                            <div class="text-sm font-medium leading-snug break-words">{{ act.title }}</div>
                            <div v-if="act.summary" class="text-xs text-base-content/55 mt-0.5 line-clamp-2">
                                {{ act.summary }}
                            </div>
                        </div>
                    </button>
                </div>
            </template>
        </div>

        <div v-else-if="activeTab === 'events'" class="flex-1 min-h-0 overflow-y-auto px-4 py-3">
            <FamiliarEvents ref="eventPanel" :activities="activities" :bound-agent-id="config?.boundAgentId" />
        </div>

        <div v-else-if="activeTab === 'plans'" class="flex-1 min-h-0 overflow-y-auto px-4 py-3">
            <FamiliarWakePlans :activities="activities" :state="state" />
        </div>

        <!-- ═══ Tab 3：独立文件账本 ═══ -->
        <div v-else-if="activeTab === 'files'" class="flex-1 min-h-0 overflow-y-auto px-4 py-3 flex flex-col gap-2">
            <div v-if="store.files.value.length === 0" class="py-12 text-center flex flex-col items-center gap-2 text-base-content/50">
                <FolderOpenIcon class="w-7 h-7 opacity-40" />
                <p class="text-xs max-w-[220px] leading-relaxed">
                    {{ tr("暂无交付成果。陪伴精灵发布的文档、图片、演示等会显示在这里。", "Documents, images and demos explicitly delivered by Familiar appear here.") }}
                </p>
            </div>
            <div v-for="item in store.files.value" :key="item.path"
                class="border-b border-base-300/70 flex items-center gap-1">
                <button type="button" class="min-w-0 flex-1 flex items-start gap-2.5 px-3 py-3 text-left hover:bg-base-200/70 rounded-xl cursor-pointer"
                    :disabled="openingFile" @click="openFamiliarFile(item.path)">
                    <DocumentTextIcon class="w-5 h-5 text-primary shrink-0 mt-0.5" />
                    <div class="min-w-0 flex-1">
                        <div class="text-sm font-medium truncate">{{ item.label }}</div>
                        <div class="text-xs text-base-content/60 break-words">{{ item.description }}</div>
                        <div v-if="item.activityTitle" class="text-xs text-base-content/45 truncate mt-1">{{ item.activityTitle }}</div>
                    </div>
                </button>
                <button type="button" class="btn btn-sm btn-ghost shrink-0 text-base-content/65" :aria-label="tr('移除成果', 'Remove deliverable')" @click="removePublishedFile(item.path)" :disabled="removingFile">
                    <TrashIcon class="w-5 h-5" />
                </button>
            </div>
        </div>

        <!-- 自定义：设置式整行导航；编辑、保存、危险操作均有独立反馈 -->
        <div v-else class="flex-1 min-h-0 overflow-y-auto px-4 py-4">
            <div class="divide-y divide-base-300/60">
                <button type="button" class="select-none w-full min-h-14 py-3 flex items-center gap-3 text-left cursor-pointer"
                    :disabled="!config" @click="openCustomDialog('avatar')">
                    <FamiliarAvatar :avatar-id="config?.avatarId ?? 'owl'" :custom-avatar="config?.customAvatar" size="sm" />
                    <span class="min-w-0 flex-1 text-sm font-medium">{{ tr("角色形象", "Avatar") }}</span>
                    <ChevronRightIcon class="w-4 h-4 shrink-0 text-base-content/50" />
                </button>
                <button v-for="entry in documentEntries" :key="entry.id" type="button" class="select-none w-full min-h-11 py-3 flex items-center gap-3 text-left cursor-pointer"
                    :disabled="!config" @click="openCustomDialog('document', entry.id)">
                    <DocumentTextIcon class="w-5 h-5 shrink-0 text-base-content/55" />
                    <span class="min-w-0 flex-1">
                        <span class="block text-sm font-medium">{{ entry.filename }}</span>
                        <span class="block text-xs text-base-content/60">{{ entry.description }}</span>
                    </span>
                    <ChevronRightIcon class="w-4 h-4 shrink-0 text-base-content/50" />
                </button>
                <label class="select-none min-h-11 py-3 flex items-center gap-3 cursor-pointer">
                    <span class="min-w-0 flex-1">
                        <span class="block text-sm font-medium">{{ tr("自动记忆", "Auto-memory") }}</span>
                        <span class="block text-xs text-base-content/60">{{ tr("自动整理对话；开关即时生效。", "Automatically organize chats. Changes save immediately.") }}</span>
                    </span>
                    <span v-if="pendingMemorySync !== null" class="loading loading-spinner loading-xs" aria-hidden="true" />
                    <input type="checkbox" class="toggle toggle-primary shrink-0" :checked="memorySyncEnabled"
                        :disabled="pendingMemorySync !== null || !config" @change="changeMemorySync" />
                </label>
                <button type="button" class="select-none w-full min-h-11 py-3 flex items-center gap-2 text-left cursor-pointer"
                    :disabled="!config" @click="openCustomDialog('automatic')">
                    <span class="min-w-0 flex-1">
                        <span class="block text-sm font-medium">{{ tr("自动记忆", "Automatic memories") }}</span>
                        <span class="block text-xs text-base-content/60">{{ tr("结构化、原始对话和场景记忆（只读）", "Organized, captured and scene memories (read-only)") }}</span>
                    </span>
                    <ChevronRightIcon class="w-4 h-4 shrink-0 text-base-content/50" />
                </button>
            </div>
            <p class="py-3 text-xs leading-relaxed text-base-content/55">{{ tr("记忆独立保存，清空聊天和更换智能体都不会丢失。", "Memory persists across chat resets and agent changes.") }}</p>
            <button type="button" class="w-full min-h-11 flex items-center gap-2 border-t border-base-300/60 pt-3 text-left text-sm text-error cursor-pointer"
                :disabled="clearingHistory || savingAvatar || !!editingMem" @click="clearConversationRecords">
                <span class="flex-1">{{ clearingHistory ? tr("清空中…", "Clearing…") : tr("清空聊天记录", "Clear chat history") }}</span>
                <ChevronRightIcon class="w-4 h-4 shrink-0" />
            </button>
        </div>

        <dialog ref="customDialog" class="modal" :aria-label="customTitle"
            @cancel.prevent="closeCustomDialog" @click.self="closeCustomDialog">
            <div v-if="customSection" class="modal-box w-[calc(100vw-1rem)] max-w-lg max-h-[calc(100dvh-1rem)] flex flex-col p-0 overflow-hidden bg-base-100 text-base-content"
                :class="{ 'sm:max-w-2xl': customSection !== 'avatar', 'h-[min(680px,85dvh)]': !!editingMem }">
                <header class="shrink-0 flex items-start gap-2 px-4 py-3 border-b border-base-300/70">
                    <button v-if="customSection === 'automatic' && editingMem" type="button" class="btn btn-ghost btn-sm btn-circle shrink-0"
                        :disabled="customBusy" :aria-label="tr('返回', 'Back')" @click="closeSceneDocument"><ArrowLeftIcon class="w-5 h-5" /></button>
                    <div class="min-w-0 flex-1">
                        <h3 class="text-base font-semibold break-all">{{ editingMem?.filename ?? customTitle }}</h3>
                        <p v-if="editingMem" class="text-xs text-base-content/60 mt-1">{{ editingMem.description }}</p>
                        <p v-if="editingMem?.id" class="text-xs text-base-content/55 mt-1">
                            {{ tr("前 8,000 字符会自动进入对话上下文，其余内容可按需读取。请勿填写密码或密钥。",
                                "The first 8,000 characters enter chat context automatically; the rest can be read on demand. Do not include passwords or API keys.") }}
                        </p>
                    </div>
                    <button type="button" class="btn btn-ghost btn-sm btn-circle shrink-0" :aria-label="tr('关闭', 'Close')"
                        :disabled="customBusy" @click="closeCustomDialog"><XMarkIcon class="w-5 h-5" /></button>
                </header>

                <template v-if="customSection === 'avatar'">
                    <div class="min-h-0 overflow-y-auto px-4 py-4 flex flex-col gap-3">
                        <div class="flex justify-center"><FamiliarAvatar :avatar-id="avatarDraft.avatarId" :custom-avatar="avatarDraft.customAvatar" size="xl" /></div>
                        <fieldset class="grid grid-cols-4 gap-2" :disabled="customBusy">
                            <button v-for="preset in FAMILIAR_AVATAR_PRESETS" :key="preset.id" type="button"
                                class="select-none min-w-0 min-h-14 flex flex-col items-center justify-center gap-1 rounded-lg cursor-pointer"
                                :class="avatarDraft.avatarId === preset.id ? 'ring-1 ring-primary bg-primary/10' : 'bg-base-200/50 hover:bg-base-200'"
                                :aria-pressed="avatarDraft.avatarId === preset.id" @click="avatarDraft.avatarId = preset.id">
                                <FamiliarAvatar :avatar-id="preset.id" size="sm" :rounded="false" />
                                <span class="text-xs truncate max-w-full">{{ pickLocaleText(ctx.locale, preset.label) }}</span>
                            </button>
                        </fieldset>
                        <input ref="avatarFileInputRef" type="file" accept="image/*" class="hidden" @change="onCustomAvatarSelected" />
                        <button type="button" class="btn btn-ghost btn-sm gap-2 self-start select-none" :disabled="customBusy" @click="avatarFileInputRef?.click()">
                            <span v-if="uploadingAvatar" class="loading loading-spinner loading-xs" />
                            <PhotoIcon v-else class="w-4 h-4" />{{ uploadingAvatar ? tr("处理中…", "Processing…") : tr("上传图片", "Upload image") }}
                        </button>
                        <div v-if="avatarDraft.customAvatar" class="flex items-center gap-2">
                            <button type="button" class="select-none min-h-11 flex-1 flex items-center gap-2 text-left cursor-pointer" :disabled="customBusy"
                                @click="avatarDraft.avatarId = 'custom'">
                                <FamiliarAvatar avatar-id="custom" :custom-avatar="avatarDraft.customAvatar" size="sm" />
                                <span class="text-sm">{{ tr("已上传的形象", "Uploaded avatar") }}</span>
                            </button>
                            <button type="button" class="btn btn-ghost btn-sm text-error select-none" :disabled="customBusy"
                                @click="avatarDraft.customAvatar = ''; if (avatarDraft.avatarId === 'custom') avatarDraft.avatarId = 'owl'">{{ tr("移除", "Remove") }}</button>
                        </div>
                    </div>
                    <footer class="shrink-0 flex justify-end gap-2 px-4 py-3 border-t border-base-300/70 select-none">
                        <button class="btn btn-ghost btn-sm" type="button" :disabled="customBusy" @click="closeCustomDialog">{{ tr("取消", "Cancel") }}</button>
                        <button class="btn btn-primary btn-sm" type="button" :disabled="customBusy || !avatarDirty" @click="saveAvatar">
                            <span v-if="savingAvatar" class="loading loading-spinner loading-xs" />{{ savingAvatar ? tr("保存中…", "Saving…") : tr("保存", "Save") }}
                        </button>
                    </footer>
                </template>

                <div v-if="customSection === 'automatic'" v-show="!editingMem"
                    class="flex-1 min-h-0 overflow-y-auto px-4 py-2 divide-y divide-base-300/60">
                    <FamiliarMemoryRecords :records="memoryOverview?.records ?? []" />
                    <details class="group">
                        <summary class="list-none w-full min-h-11 py-2 flex items-center gap-2 text-sm cursor-pointer select-none">
                            <span class="flex-1 font-medium">{{ tr("原始对话记录", "Captured turns") }}</span>
                            <span class="text-xs text-base-content/55">{{ memoryOverview?.episodeCount ?? 0 }}</span>
                            <ChevronRightIcon class="w-4 h-4 text-base-content/50 group-open:rotate-90" />
                        </summary>
                        <div class="divide-y divide-base-300/60 pb-2">
                            <p v-if="!memoryOverview?.recentEpisodes?.length" class="text-sm text-base-content/55 py-3">{{ tr("暂无记录", "No captured turns") }}</p>
                            <p v-else-if="memoryOverview.episodeCount > memoryOverview.recentEpisodes.length" class="text-xs text-base-content/55 py-2">
                                {{ tr("最近保存的对话", "Most recent captured turns") }}
                            </p>
                            <details v-for="ep in memoryOverview?.recentEpisodes ?? []" :key="ep.id" class="py-2">
                                <summary class="cursor-pointer select-none text-sm min-h-11 flex flex-col justify-center gap-1">
                                    <span class="flex justify-between gap-2 text-xs text-base-content/50"><span class="truncate">{{ ep.agentId }}</span><span class="shrink-0">{{ formatTime(ep.ts) }}</span></span>
                                    <span class="line-clamp-2 break-words">{{ ep.user }}</span>
                                </summary>
                                <div class="py-2 space-y-3 text-sm break-words">
                                    <div><p class="text-xs text-base-content/55">{{ tr("用户", "User") }}</p><p class="whitespace-pre-wrap">{{ ep.user }}</p></div>
                                    <div><p class="text-xs text-base-content/55">{{ tr("陪伴精灵", "Familiar") }}</p><p class="whitespace-pre-wrap">{{ ep.assistant }}</p></div>
                                </div>
                            </details>
                        </div>
                    </details>
                    <details class="group">
                        <summary class="list-none w-full min-h-11 py-2 flex items-center gap-2 text-sm cursor-pointer select-none">
                            <span class="flex-1 font-medium">{{ tr("场景记忆", "Scene memories") }}</span>
                            <span class="text-xs text-base-content/55">{{ memoryOverview?.sceneCount ?? 0 }}</span>
                            <ChevronRightIcon class="w-4 h-4 text-base-content/50 group-open:rotate-90" />
                        </summary>
                        <div class="divide-y divide-base-300/60 pb-2">
                            <p v-if="!memoryOverview?.scenes?.length" class="text-sm text-base-content/55 py-3">{{ tr("暂无场景记忆", "No scene memories") }}</p>
                            <button v-for="sc in memoryOverview?.scenes ?? []" :key="sc.filename" type="button"
                                class="select-none w-full min-h-11 py-3 flex items-center gap-2 text-left cursor-pointer" @click="openSceneDocument(sc.filename)">
                                <span class="min-w-0 flex-1">
                                    <span class="block text-sm font-medium truncate">{{ sc.title }}</span>
                                    <span class="block text-xs text-base-content/60 line-clamp-2 break-words">{{ sc.excerpt }}</span>
                                </span>
                                <ChevronRightIcon class="w-4 h-4 text-base-content/50 shrink-0" />
                            </button>
                        </div>
                    </details>
                </div>

                <template v-if="editingMem">
                    <div class="flex-1 min-h-0 min-w-0 flex flex-col px-4 py-3 overflow-y-auto">
                        <div v-if="editingMem.loading" class="flex flex-1 items-center justify-center gap-2 text-sm text-base-content/60" role="status">
                            <span class="loading loading-spinner loading-sm" />{{ tr("正在读取文档…", "Loading document…") }}
                        </div>
                        <div v-else-if="editingMem.error" class="flex flex-col gap-3 py-6 text-sm">
                            <p class="text-error break-words" role="alert">{{ editingMem.error }}</p>
                            <button type="button" class="btn btn-outline btn-sm self-start" @click="loadMemoryDocument">{{ tr("重试", "Retry") }}</button>
                        </div>
                        <textarea v-else-if="editingMem.mode === 'edit'" ref="memoryTextarea" v-model="editingMem.content" :disabled="editingMem.saving"
                            maxlength="100000" :aria-label="tr('Markdown 文档', 'Markdown document')"
                            class="textarea textarea-bordered text-sm font-mono leading-relaxed resize-none w-full flex-1 min-h-0" />
                        <div v-else-if="editingMem.content.trim()" class="min-w-0 text-sm leading-relaxed break-words">
                            <MarkdownRenderer :content="editingMem.content" />
                        </div>
                        <p v-else class="text-sm text-base-content/55 py-6">{{ editingMem.id ? tr("尚无内容，点击编辑填写。", "No content yet. Choose Edit to add content.") : tr("尚无内容", "No content yet") }}</p>
                    </div>
                    <p v-if="editingMem.mode === 'edit' && editingMem.saveError" role="alert"
                        class="shrink-0 max-h-24 overflow-y-auto px-4 pb-2 text-sm text-error whitespace-pre-wrap break-words">{{ editingMem.saveError }}</p>
                    <footer v-if="editingMem.id" class="shrink-0 flex items-center justify-end gap-2 px-4 py-3 border-t border-base-300/70 select-none">
                        <template v-if="editingMem.mode === 'edit'">
                            <button v-if="editingMem.saveError" type="button" class="btn btn-ghost btn-sm mr-auto" :disabled="customBusy" @click="reloadDocument">{{ tr("重新读取", "Reload") }}</button>
                            <button type="button" class="btn btn-ghost btn-sm" :disabled="customBusy" @click="cancelMemoryEditing">{{ tr("取消", "Cancel") }}</button>
                            <button type="button" class="btn btn-primary btn-sm" :disabled="customBusy || editingMem.loading || !!editingMem.error || editingMem.content === editingMem.originalContent" @click="saveMemoryEditor">
                                <span v-if="editingMem.saving" class="loading loading-spinner loading-xs" />{{ editingMem.saving ? tr("保存中…", "Saving…") : tr("保存", "Save") }}
                            </button>
                        </template>
                        <button v-else type="button" class="btn btn-primary btn-sm" :disabled="editingMem.loading || editingMem.saving || !!editingMem.error" @click="editMemoryDocument">{{ tr("编辑", "Edit") }}</button>
                    </footer>
                </template>
            </div>
        </dialog>
    </div>
</template>
