<script setup lang="ts">
/**
 * FamiliarPanel.vue — 陪伴精灵核心侧边栏/抽屉（对齐 Dot 的「活动 / 记忆 / 文件 / 自定义」体验）。
 * 活动、记忆与文件全部独立持久化于扩展数据目录（extension-data/familiar/），跨会话与换绑保留。
 */
import { computed, nextTick, onBeforeUnmount, onMounted, reactive, ref, watch } from "vue";
import {
    ArrowLeftIcon,
    ArrowPathIcon,
    ChevronDownIcon,
    ChevronRightIcon,
    ChatBubbleLeftRightIcon,
    CheckCircleIcon,
    ClockIcon,
    DocumentTextIcon,
    ExclamationCircleIcon,
    FolderOpenIcon,
    MagnifyingGlassIcon,
    PhotoIcon,
    PlusIcon,
    SparklesIcon,
    TrashIcon,
    XMarkIcon,
} from "@heroicons/vue/24/outline";
import { MarkdownRenderer, pickLocaleText, useHostContext } from "@seedagent/sdk/ui";
import type { ActivityStatus, FamiliarActivity, FamiliarAvatarId, FamiliarMemorySearchHit } from "../types.js";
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
const memSearchQuery = ref("");
const memSearchHits = ref<FamiliarMemorySearchHit[] | null>(null);
const searchingMem = ref(false);

const quickMemTopic = ref("preferences");
const quickMemContent = ref("");
const savingQuickMem = ref(false);
const showQuickMemory = ref(false);
const showAvatarChoices = ref(false);
const uploadingAvatar = ref(false);
const confirmingEditorClose = ref(false);
const memoryDialog = ref<HTMLDialogElement | null>(null);
const memoryTextarea = ref<HTMLTextAreaElement | null>(null);
let memoryEditorDisposed = false;
const deletingScene = ref("");

const editingMem = ref<{
    target: "persona" | "scene";
    filename: string;
    content: string;
    originalContent: string;
    mode: "view" | "edit";
    error: string;
    saveError: string;
    loading: boolean;
    saving: boolean;
} | null>(null);

// ─── 自定义表单 ───────────────────────────────────────────────────────────
const customForm = reactive({
    name: "Dot",
    avatarId: "owl" as FamiliarAvatarId,
    customAvatar: "" as string,
    instructions: "",
});
const savingProfile = ref(false);
const savedProfile = ref<typeof customForm | null>(null);
const pendingMemorySync = ref<boolean | null>(null);
const recordPanel = ref<InstanceType<typeof FamiliarMemoryRecords> | null>(null);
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

function syncCustomFormFromConfig(force = false) {
    const cfg = config.value;
    if (!cfg) return;
    const next = { name: cfg.name, avatarId: cfg.avatarId, customAvatar: cfg.customAvatar ?? "", instructions: cfg.instructions };
    const previous = savedProfile.value;
    if (force || !previous || customForm.name === previous.name) customForm.name = next.name;
    if (force || !previous || (customForm.avatarId === previous.avatarId && customForm.customAvatar === previous.customAvatar)) {
        customForm.avatarId = next.avatarId;
        customForm.customAvatar = next.customAvatar;
    }
    if (force || !previous || customForm.instructions === previous.instructions) customForm.instructions = next.instructions;
    savedProfile.value = next;
}

const memorySyncEnabled = computed(() => pendingMemorySync.value ?? config.value?.memorySyncEnabled ?? false);
const profileDirty = computed(() => {
    const saved = savedProfile.value;
    return !!saved && (customForm.name !== saved.name || customForm.avatarId !== saved.avatarId
        || customForm.customAvatar !== saved.customAvatar || customForm.instructions !== saved.instructions);
});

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

watch(
    () => config.value?.updatedAt,
    () => syncCustomFormFromConfig(),
    { immediate: true },
);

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

async function runMemorySearch() {
    if (searchingMem.value) return;
    const q = memSearchQuery.value.trim();
    if (!q) {
        memSearchHits.value = null;
        return;
    }
    searchingMem.value = true;
    try {
        const res = await ctx.api.ext<{ hits?: FamiliarMemorySearchHit[] }>(
            `/memory/search?q=${encodeURIComponent(q)}&limit=10`,
            { silent: true },
        );
        memSearchHits.value = Array.isArray(res?.hits) ? res.hits : [];
    } catch (err) {
        ctx.ui.toast.error(err instanceof Error ? err.message : String(err));
    } finally {
        searchingMem.value = false;
    }
}

async function openMemorySearchHit(hit: FamiliarMemorySearchHit) {
    if (hit.source === "persona") {
        await openMemoryEditor("persona", "persona.md");
    } else if (hit.source === "scene") {
        const filename = hit.label.startsWith("scene_blocks/") ? hit.label.slice("scene_blocks/".length) : "";
        if (filename) await openMemoryEditor("scene", filename);
    } else if (hit.source === "record" && hit.recordId) {
        recordPanel.value?.editById(hit.recordId);
    }
}

function clearMemorySearch() {
    memSearchQuery.value = "";
    memSearchHits.value = null;
}

async function addQuickMemory() {
    const content = quickMemContent.value.trim();
    if (!content || savingQuickMem.value) return;
    savingQuickMem.value = true;
    try {
        await ctx.api.ext("/memory/remember", {
            method: "POST",
            body: {
                topic: quickMemTopic.value.trim() || "notes",
                content,
            },
        });
        quickMemContent.value = "";
        showQuickMemory.value = false;
        await store.refreshMemory(ctx);
        ctx.ui.toast.success(tr("已写入陪伴精灵独立记忆", "Saved to Familiar memory"));
    } catch (err) {
        ctx.ui.toast.error(err instanceof Error ? err.message : String(err));
    } finally {
        savingQuickMem.value = false;
    }
}

async function openMemoryEditor(target: "persona" | "scene", filename = "persona.md") {
    if (editingMem.value || memoryEditorDisposed) return;
    editingMem.value = { target, filename, content: "", originalContent: "", mode: "view", error: "", saveError: "", loading: true, saving: false };
    const ed = editingMem.value;
    await nextTick();
    if (memoryEditorDisposed || editingMem.value !== ed) return;
    try {
        if (!memoryDialog.value) throw new Error(tr("编辑窗口不可用", "Editor unavailable"));
        memoryDialog.value.showModal();
    } catch (err) {
        editingMem.value = null;
        ctx.ui.toast.error(err instanceof Error ? err.message : String(err));
        return;
    }
    await loadMemoryDocument();
}

async function loadMemoryDocument() {
    const ed = editingMem.value;
    if (!ed || ed.saving || memoryEditorDisposed) return;
    ed.loading = true;
    ed.error = "";
    try {
        const query = ed.target === "scene"
            ? `/memory/doc?target=scene&filename=${encodeURIComponent(ed.filename)}`
            : "/memory/doc?target=persona";
        const res = await ctx.api.ext<{ content?: string; filename?: string }>(query, { silent: true });
        if (memoryEditorDisposed || editingMem.value !== ed) return;
        ed.content = res?.content ?? "";
        ed.originalContent = ed.content;
        ed.filename = res?.filename ?? ed.filename;
    } catch (err) {
        if (editingMem.value === ed) ed.error = err instanceof Error ? err.message : String(err);
    } finally {
        if (editingMem.value === ed) ed.loading = false;
    }
}

async function editMemoryDocument() {
    const ed = editingMem.value;
    if (!ed || ed.loading || ed.saving || ed.error) return;
    ed.saveError = "";
    ed.mode = "edit";
    await nextTick();
    memoryTextarea.value?.focus({ preventScroll: true });
}

async function confirmDiscardMemoryChanges(): Promise<boolean> {
    const ed = editingMem.value;
    if (!ed || ed.saving || confirmingEditorClose.value) return false;
    if (ed.mode !== "edit" || ed.content === ed.originalContent) return true;
    confirmingEditorClose.value = true;
    try {
        const accepted = await ctx.ui.confirm({
            title: tr("放弃未保存的修改？", "Discard unsaved changes?"),
            message: tr("记忆文件不会被修改。", "The original memory stays unchanged."),
            confirmText: tr("放弃修改", "Discard"),
            danger: true,
        });
        return accepted && !memoryEditorDisposed && editingMem.value === ed;
    } finally {
        confirmingEditorClose.value = false;
    }
}

async function cancelMemoryEditing() {
    const ed = editingMem.value;
    if (!ed || !await confirmDiscardMemoryChanges() || editingMem.value !== ed) return;
    ed.content = ed.originalContent;
    ed.saveError = "";
    ed.mode = "view";
}

async function closeMemoryEditor() {
    const ed = editingMem.value;
    if (!ed || !await confirmDiscardMemoryChanges() || editingMem.value !== ed) return;
    memoryDialog.value?.close();
    editingMem.value = null;
}

function onMemoryDialogClose() {
    if (!memoryDialog.value?.open) editingMem.value = null;
}

async function saveMemoryEditor() {
    const ed = editingMem.value;
    if (!ed || ed.mode !== "edit" || ed.loading || ed.saving || ed.content === ed.originalContent) return;
    ed.saveError = "";
    ed.saving = true;
    try {
        await ctx.api.ext("/memory/doc", {
            method: "PUT",
            body: { target: ed.target, ...(ed.target === "scene" ? { filename: ed.filename } : {}), content: ed.content },
        });
        if (memoryEditorDisposed || editingMem.value !== ed) return;
        ed.originalContent = ed.content;
        await store.refreshMemory(ctx);
        if (!memoryEditorDisposed && editingMem.value === ed) {
            ed.mode = "view";
            ctx.ui.toast.success(tr("记忆已保存", "Memory saved"));
        }
    } catch (err) {
        if (!memoryEditorDisposed && editingMem.value === ed) ed.saveError = err instanceof Error ? err.message : String(err);
    } finally {
        if (editingMem.value === ed) ed.saving = false;
    }
}

async function deleteSceneMemory(filename: string) {
    if (deletingScene.value) return;
    deletingScene.value = filename;
    try {
        if (!await ctx.ui.confirm({
            title: tr("删除场景记忆？", "Delete scene memory?"),
            message: filename,
            confirmText: tr("删除", "Delete"),
            danger: true,
        })) return;
        await ctx.api.ext(`/memory/scene/${encodeURIComponent(filename)}`, { method: "DELETE" });
        await store.refreshMemory(ctx);
        ctx.ui.toast.success(tr("已删除场景记忆", "Scene memory deleted"));
    } catch (err) {
        ctx.ui.toast.error(err instanceof Error ? err.message : String(err));
    } finally {
        deletingScene.value = "";
    }
}

// ─── 自定义操作 ───────────────────────────────────────────────────────────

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
        customForm.customAvatar = dataUrl;
        customForm.avatarId = "custom";
        showAvatarChoices.value = false;
    } catch (err) {
        ctx.ui.toast.error(err instanceof Error ? err.message : String(err));
    } finally {
        uploadingAvatar.value = false;
    }
}

async function saveCustomProfile() {
    if (savingProfile.value || uploadingAvatar.value || !profileDirty.value) return;
    savingProfile.value = true;
    try {
        const result = await ctx.api.ext<{ state?: unknown }>("/profile", {
            method: "PATCH",
            body: {
                name: customForm.name.trim() || "Dot",
                avatarId: customForm.avatarId,
                customAvatar: customForm.customAvatar,
                instructions: customForm.instructions,
            },
        });
        if (result?.state) {
            store.applyIncomingState(result.state);
            syncCustomFormFromConfig(true);
        } else if (await store.refreshState(ctx, { silent: true })) {
            syncCustomFormFromConfig(true);
        }
        ctx.ui.toast.success(tr("陪伴精灵设置已更新", "Familiar profile saved"));
    } catch (err) {
        ctx.ui.toast.error(err instanceof Error ? err.message : String(err));
    } finally {
        savingProfile.value = false;
    }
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
    if (memoryDialog.value?.open) memoryDialog.value.close();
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
        <div v-else class="flex-1 min-h-0 overflow-y-auto px-4 py-4 flex flex-col gap-6">
            <fieldset class="min-w-0 flex flex-col gap-4" :disabled="savingProfile">
                <h3 class="text-base font-semibold">{{ tr("形象与行为", "Profile & behavior") }}</h3>
                <button type="button" class="w-full min-h-11 flex items-center gap-3 text-left cursor-pointer rounded-lg hover:bg-base-200/50"
                    :aria-expanded="showAvatarChoices" @click="showAvatarChoices = !showAvatarChoices">
                    <FamiliarAvatar :avatar-id="customForm.avatarId" :custom-avatar="customForm.customAvatar" size="md" />
                    <span class="min-w-0 flex-1">
                        <span class="block text-sm font-medium">{{ tr("角色形象", "Avatar") }}</span>
                        <span class="block text-xs text-base-content/55">{{ tr("选择或上传", "Choose or upload") }}</span>
                    </span>
                    <ChevronRightIcon class="w-4 h-4 text-base-content/50 shrink-0" :class="showAvatarChoices && 'rotate-90'" />
                </button>
                <div v-if="showAvatarChoices" class="flex flex-col gap-2">
                    <div class="grid grid-cols-4 gap-2">
                        <button v-for="preset in FAMILIAR_AVATAR_PRESETS" :key="preset.id" type="button"
                            class="min-w-0 min-h-14 flex flex-col items-center justify-center gap-1 rounded-xl cursor-pointer"
                            :class="customForm.avatarId === preset.id ? 'ring-1 ring-primary bg-primary/10' : 'bg-base-200/50 hover:bg-base-200'"
                            :aria-pressed="customForm.avatarId === preset.id"
                            @click="customForm.avatarId = preset.id; showAvatarChoices = false">
                            <FamiliarAvatar :avatar-id="preset.id" size="sm" :rounded="false" />
                            <span class="text-xs truncate max-w-full">{{ pickLocaleText(ctx.locale, preset.label) }}</span>
                        </button>
                    </div>
                    <input ref="avatarFileInputRef" type="file" accept="image/*" class="hidden" @change="onCustomAvatarSelected" />
                    <button type="button" class="btn btn-ghost btn-sm gap-2 self-start" :disabled="uploadingAvatar" @click="avatarFileInputRef?.click()">
                        <span v-if="uploadingAvatar" class="loading loading-spinner loading-xs" />
                        <PhotoIcon v-else class="w-4 h-4" />{{ uploadingAvatar ? tr("处理中…", "Processing…") : tr("上传图片", "Upload image") }}
                    </button>
                    <div v-if="customForm.customAvatar" class="flex items-center gap-2">
                        <button type="button" class="min-h-11 flex-1 flex items-center gap-2 text-left cursor-pointer"
                            @click="customForm.avatarId = 'custom'; showAvatarChoices = false">
                            <FamiliarAvatar avatar-id="custom" :custom-avatar="customForm.customAvatar" size="sm" />
                            <span class="text-sm">{{ tr("已上传的形象", "Uploaded avatar") }}</span>
                        </button>
                        <button type="button" class="btn btn-ghost btn-sm text-error"
                            @click="customForm.customAvatar = ''; if (customForm.avatarId === 'custom') customForm.avatarId = 'owl'">{{ tr("移除", "Remove") }}</button>
                    </div>
                </div>
                <label class="flex flex-col gap-2">
                    <span class="text-sm font-medium">{{ tr("名称", "Name") }}</span>
                    <input v-model="customForm.name" type="text" maxlength="32" class="input input-bordered min-h-11 text-sm w-full" />
                </label>
                <label class="flex flex-col gap-2">
                    <span class="text-sm font-medium">{{ tr("行为说明", "Instructions") }}</span>
                    <textarea v-model="customForm.instructions" rows="4" class="textarea textarea-bordered text-sm leading-relaxed w-full"
                        :placeholder="tr('只在陪伴精灵会话生效', 'Applies only to Familiar chats')" />
                </label>
                <button type="button" class="btn btn-sm btn-primary self-end"
                    :disabled="savingProfile || uploadingAvatar || !profileDirty" @click="saveCustomProfile">
                    <span v-if="savingProfile" class="loading loading-spinner loading-xs" />
                    {{ savingProfile ? tr("保存中…", "Saving…") : profileDirty ? tr("保存修改", "Save changes") : tr("已保存", "Saved") }}
                </button>
            </fieldset>

            <section class="flex flex-col gap-3 pt-5 border-t border-base-300/60">
                <h3 class="text-base font-semibold">{{ tr("独立长期记忆", "Independent memory") }}</h3>
                <label class="min-h-11 flex items-center gap-3 cursor-pointer">
                    <span class="min-w-0 flex-1">
                        <span class="block text-sm font-medium">{{ tr("自动记忆", "Auto-memory") }}</span>
                        <span class="block text-xs text-base-content/60">{{ tr("自动整理对话；开关即时生效。", "Automatically organize chats. Changes save immediately.") }}</span>
                    </span>
                    <span v-if="pendingMemorySync !== null" class="loading loading-spinner loading-xs" aria-hidden="true" />
                    <input type="checkbox" class="toggle toggle-primary shrink-0" :checked="memorySyncEnabled"
                        :disabled="pendingMemorySync !== null || !config" @change="changeMemorySync" />
                </label>

                <div class="flex flex-col gap-3">
                    <form class="flex gap-2" @submit.prevent="runMemorySearch">
                        <input v-model="memSearchQuery" type="search" :disabled="searchingMem" class="input input-bordered min-h-11 text-sm flex-1 min-w-0"
                            :placeholder="tr('搜索记忆', 'Search memory')" :aria-label="tr('搜索记忆', 'Search memory')" />
                        <button class="btn btn-sm btn-ghost border border-base-300 shrink-0" :disabled="searchingMem || !memSearchQuery.trim()"
                            :aria-label="tr('搜索', 'Search')">
                            <span v-if="searchingMem" class="loading loading-spinner loading-xs" />
                            <MagnifyingGlassIcon v-else class="w-5 h-5" />
                        </button>
                    </form>
                    <div v-if="memSearchHits !== null" class="divide-y divide-base-300/60 border-y border-base-300/60">
                        <div class="min-h-11 flex items-center justify-between gap-2">
                            <span class="text-sm font-medium">{{ tr(`搜索结果 (${memSearchHits.length})`, `Results (${memSearchHits.length})`) }}</span>
                            <button type="button" class="btn btn-ghost btn-sm text-base-content/65" @click="clearMemorySearch">{{ tr("清除", "Clear") }}</button>
                        </div>
                        <p v-if="!memSearchHits.length" class="py-4 text-sm text-base-content/55">{{ tr("没有找到匹配的记忆", "No matching memories") }}</p>
                        <div v-for="(hit, idx) in memSearchHits" :key="idx" class="w-full">
                            <button v-if="hit.source !== 'episode'" type="button" class="w-full min-h-11 py-3 flex items-center gap-2 text-left cursor-pointer"
                                @click="openMemorySearchHit(hit)">
                                <span class="min-w-0 flex-1">
                                    <span class="block font-medium text-sm break-words">{{ hit.label }}</span>
                                    <span class="block text-xs text-base-content/60 whitespace-pre-wrap break-words">{{ hit.snippet }}</span>
                                </span>
                                <ChevronRightIcon class="w-4 h-4 text-base-content/45 shrink-0" />
                            </button>
                            <div v-else class="py-3 text-sm">
                                <div class="text-xs text-base-content/60">{{ hit.label }}</div>
                                <div class="whitespace-pre-wrap break-words">{{ hit.snippet }}</div>
                            </div>
                        </div>
                    </div>

                    <div class="divide-y divide-base-300/60 border-y border-base-300/60">
                        <button type="button" class="w-full min-h-11 py-2 flex items-center gap-2 text-left cursor-pointer" :aria-expanded="showQuickMemory" @click="showQuickMemory = !showQuickMemory">
                            <span class="flex-1 text-sm font-medium">{{ tr("记住一件事", "Quick note") }}</span>
                            <PlusIcon v-if="!showQuickMemory" class="w-5 h-5 text-base-content/50" />
                            <ChevronDownIcon v-else class="w-4 h-4 text-base-content/50" />
                        </button>
                        <form v-if="showQuickMemory" class="py-3 flex flex-col gap-3" @submit.prevent="addQuickMemory">
                            <label class="flex flex-col gap-1.5">
                                <span class="text-sm">{{ tr("主题", "Topic") }}</span>
                                <input v-model="quickMemTopic" :disabled="savingQuickMem" class="input input-bordered min-h-11 text-sm w-full" />
                            </label>
                            <textarea v-model="quickMemContent" :disabled="savingQuickMem" rows="3" class="textarea textarea-bordered text-sm w-full"
                                :placeholder="tr('需要长期记住的内容', 'What should Familiar remember?')" :aria-label="tr('记忆内容', 'Memory content')" />
                            <button class="btn btn-sm btn-primary self-end" :disabled="!quickMemContent.trim() || savingQuickMem">
                                <span v-if="savingQuickMem" class="loading loading-spinner loading-xs" />
                                {{ savingQuickMem ? tr("保存中…", "Saving…") : tr("写入记忆", "Remember") }}
                            </button>
                        </form>

                        <FamiliarMemoryRecords ref="recordPanel" :records="memoryOverview?.records ?? []" />

                        <button type="button" class="w-full min-h-11 py-2 flex items-center gap-2 text-left cursor-pointer" @click="openMemoryEditor('persona', 'persona.md')">
                            <span class="flex-1 min-w-0 text-sm font-medium">{{ tr("用户画像", "User persona") }}</span>
                            <span class="text-xs text-base-content/55 shrink-0">{{ memoryOverview?.hasPersona ? tr("已有", "Available") : tr("未填写", "Empty") }}</span>
                            <ChevronRightIcon class="w-4 h-4 text-base-content/50 shrink-0" />
                        </button>

                        <details class="group">
                            <summary class="list-none w-full min-h-11 py-2 flex items-center gap-2 text-sm cursor-pointer select-none">
                                <span class="flex-1 font-medium">{{ tr("场景记忆", "Scene memories") }}</span>
                                <span class="text-xs text-base-content/55">{{ memoryOverview?.sceneCount ?? 0 }}</span>
                                <ChevronRightIcon class="w-4 h-4 text-base-content/50 group-open:rotate-90" />
                            </summary>
                            <div class="divide-y divide-base-300/60 pb-2">
                                <p v-if="!memoryOverview?.scenes?.length" class="text-sm text-base-content/55 py-3">{{ tr("暂无场景记忆", "No scene memories") }}</p>
                                <div v-for="sc in memoryOverview?.scenes ?? []" :key="sc.filename" class="flex gap-2 items-center">
                                    <button type="button" class="flex-1 min-w-0 min-h-11 py-3 text-left cursor-pointer" @click="openMemoryEditor('scene', sc.filename)">
                                        <span class="block text-sm font-medium truncate">{{ sc.title }}</span>
                                        <span class="block text-xs text-base-content/60 line-clamp-2">{{ sc.excerpt }}</span>
                                    </button>
                                    <button type="button" class="btn btn-ghost btn-sm btn-square shrink-0 text-base-content/50 hover:text-error"
                                        :disabled="!!deletingScene" :aria-label="tr('删除场景记忆', 'Delete scene memory')" @click="deleteSceneMemory(sc.filename)">
                                        <span v-if="deletingScene === sc.filename" class="loading loading-spinner loading-xs" />
                                        <TrashIcon v-else class="w-4 h-4" />
                                    </button>
                                </div>
                            </div>
                        </details>

                        <details class="group">
                            <summary class="list-none w-full min-h-11 py-2 flex items-center gap-2 text-sm cursor-pointer select-none">
                                <span class="flex-1 font-medium">{{ tr("原始对话记录", "Captured turns") }}</span>
                                <span class="text-xs text-base-content/55">{{ memoryOverview?.episodeCount ?? 0 }}</span>
                                <ChevronRightIcon class="w-4 h-4 text-base-content/50 group-open:rotate-90" />
                            </summary>
                            <div class="divide-y divide-base-300/60 pb-2">
                                <p v-if="!memoryOverview?.recentEpisodes?.length" class="text-sm text-base-content/55 py-3">{{ tr("暂无记录", "No captured turns") }}</p>
                                <div v-for="ep in (memoryOverview?.recentEpisodes ?? []).slice(0, 5)" :key="ep.id" class="py-3 flex flex-col gap-1">
                                    <div class="flex items-center justify-between gap-2 text-xs text-base-content/50">
                                        <span class="min-w-0 truncate">{{ ep.agentId }}</span><span class="shrink-0">{{ formatTime(ep.ts) }}</span>
                                    </div>
                                    <div class="text-sm line-clamp-2">{{ ep.user }}</div>
                                    <div class="text-xs text-base-content/60 line-clamp-2">{{ ep.assistant }}</div>
                                </div>
                            </div>
                        </details>
                    </div>
                    <p class="text-xs leading-relaxed text-base-content/55">{{ tr("记忆独立保存，清空聊天和更换智能体都不会丢失。", "Memory persists across chat resets and agent changes.") }}</p>
                </div>
            </section>

            <button type="button" class="w-full min-h-11 flex items-center gap-2 border-t border-base-300/60 pt-3 text-left text-sm text-error cursor-pointer"
                :disabled="clearingHistory || savingProfile || !!editingMem" @click="clearConversationRecords">
                <span class="flex-1">{{ clearingHistory ? tr("清空中…", "Clearing…") : tr("清空聊天记录", "Clear chat history") }}</span>
                <ChevronRightIcon class="w-4 h-4 shrink-0" />
            </button>
        </div>

        <dialog ref="memoryDialog" class="modal" :aria-label="editingMem?.target === 'scene' ? tr('场景记忆', 'Scene memory') : tr('用户画像', 'User persona')"
            @cancel.prevent="closeMemoryEditor" @click.self="closeMemoryEditor" @close="onMemoryDialogClose">
            <div v-if="editingMem" class="modal-box w-[calc(100vw-1rem)] max-w-3xl h-[calc(100dvh-1rem)] max-h-[calc(100dvh-1rem)] sm:h-[min(680px,85dvh)] sm:max-h-[85dvh] flex flex-col p-0 overflow-hidden bg-base-100 text-base-content">
                <header class="shrink-0 flex items-center justify-between gap-3 px-4 py-3 border-b border-base-300/70">
                    <div class="min-w-0">
                        <h3 class="text-base font-semibold truncate">{{ editingMem.target === "persona" ? tr("用户画像", "User persona") : tr("场景记忆", "Scene memory") }}</h3>
                        <p class="text-xs text-base-content/55 truncate" :title="editingMem.filename">{{ editingMem.filename }}</p>
                    </div>
                    <button type="button" class="btn btn-ghost btn-sm btn-circle shrink-0" :aria-label="tr('关闭', 'Close')" :disabled="editingMem.saving || confirmingEditorClose" @click="closeMemoryEditor">
                        <XMarkIcon class="w-5 h-5" />
                    </button>
                </header>
                <div class="flex-1 min-h-0 min-w-0 flex flex-col px-4 py-3 overflow-y-auto">
                    <div v-if="editingMem.loading" class="flex flex-1 items-center justify-center gap-2 text-sm text-base-content/60" role="status">
                        <span class="loading loading-spinner loading-sm" />{{ tr("正在读取记忆…", "Loading memory…") }}
                    </div>
                    <div v-else-if="editingMem.error" class="flex flex-col gap-3 py-6 text-sm">
                        <p class="text-error break-words">{{ editingMem.error }}</p>
                        <button type="button" class="btn btn-outline btn-sm self-start" @click="loadMemoryDocument">{{ tr("重试", "Retry") }}</button>
                    </div>
                    <textarea v-else-if="editingMem.mode === 'edit'" ref="memoryTextarea" v-model="editingMem.content" :disabled="editingMem.saving"
                        :aria-label="tr('Markdown 记忆文本', 'Markdown memory text')"
                        class="textarea textarea-bordered text-sm font-mono leading-relaxed resize-none w-full flex-1 min-h-0" />
                    <div v-else-if="editingMem.content.trim()" class="min-w-0 text-sm leading-relaxed break-words">
                        <MarkdownRenderer :content="editingMem.content" />
                    </div>
                    <p v-else class="text-sm text-base-content/55 py-6">{{ tr("尚无记忆内容。点击编辑即可填写。", "No memory yet. Choose Edit to add content.") }}</p>
                </div>
                <p v-if="editingMem.mode === 'edit' && editingMem.saveError" role="alert" class="shrink-0 max-h-24 overflow-y-auto px-4 pb-2 text-sm text-error whitespace-pre-wrap break-words">
                    {{ editingMem.saveError }}
                </p>
                <footer class="shrink-0 flex items-center justify-end gap-2 px-4 py-3 border-t border-base-300/70">
                    <template v-if="editingMem.mode === 'edit'">
                        <button type="button" class="btn btn-ghost btn-sm" :disabled="editingMem.saving || confirmingEditorClose" @click="cancelMemoryEditing">{{ tr("取消", "Cancel") }}</button>
                        <button type="button" class="btn btn-primary btn-sm" :disabled="editingMem.saving || editingMem.content === editingMem.originalContent" @click="saveMemoryEditor">
                            <span v-if="editingMem.saving" class="loading loading-spinner loading-xs" />{{ editingMem.saving ? tr("保存中…", "Saving…") : tr("保存", "Save") }}
                        </button>
                    </template>
                    <button v-else type="button" class="btn btn-primary btn-sm" :disabled="editingMem.loading || editingMem.saving || !!editingMem.error" @click="editMemoryDocument">{{ tr("编辑", "Edit") }}</button>
                </footer>
            </div>
        </dialog>
    </div>
</template>
