<script setup lang="ts">
/**
 * FamiliarSceneMemories.vue — 陪伴精灵「场景记忆」弹窗内容：
 * - 列表态（全部/自动/手工筛选、新建、归档入口、手动触发整理、自动/手工徽章与溯源信息）
 * - 详情阅读态（剥离 META 展示顶部元信息条、敏感提示、Markdown 正文、编辑/钉住或交回自动/删除归档）
 * - 新建/编辑表单态（409 乐观锁冲突恢复与重新读取、脏关闭确认、自动转手工提示）
 * - 归档列表态（查看已归档场景并一键恢复）
 */
import { computed, onBeforeUnmount, reactive, ref } from "vue";
import {
    ArchiveBoxIcon,
    ArrowLeftIcon,
    ArrowPathIcon,
    ArrowUturnLeftIcon,
    LockClosedIcon,
    PencilSquareIcon,
    PlusIcon,
    SparklesIcon,
    TrashIcon,
    XMarkIcon,
} from "@heroicons/vue/24/outline";
import { MarkdownRenderer, pickLocaleText, useHostContext } from "@seedagent/sdk/ui";
import type {
    FamiliarArchivedSceneSummary,
    FamiliarMemoryOverview,
    FamiliarMemorySceneSummary,
    FamiliarSceneDocumentDetail,
} from "../types.js";

const props = defineProps<{
    scenes: FamiliarMemorySceneSummary[];
    archivedCount: number;
}>();

const emit = defineEmits<{
    (e: "close"): void;
    (e: "memory-updated", memory: FamiliarMemoryOverview): void;
}>();

const ctx = useHostContext();
const tr = (zh: string, en: string) => pickLocaleText(ctx.locale, { zh, en });

type SceneView = "list" | "read" | "create" | "edit" | "archive";
const view = ref<SceneView>("list");
const originFilter = ref<"all" | "auto" | "manual">("all");

const detail = ref<FamiliarSceneDocumentDetail | null>(null);
const activeFilename = ref("");
const loadingDetail = ref(false);
const detailError = ref("");

const form = reactive({
    title: "",
    topic: "",
    keywords: "",
    summary: "",
    body: "",
});
const formSnapshot = ref("");
const saving = ref(false);
const saveError = ref("");
const isConflict = ref(false);
const togglingOrigin = ref(false);
const deleting = ref(false);
const organizing = ref(false);
const confirmingDiscard = ref(false);

const archives = ref<FamiliarArchivedSceneSummary[]>([]);
const loadingArchives = ref(false);
const archiveError = ref("");
const restoringArchive = ref("");

let disposed = false;

onBeforeUnmount(() => {
    disposed = true;
});

function serializeForm(): string {
    return JSON.stringify({
        title: form.title,
        topic: form.topic,
        keywords: form.keywords,
        summary: form.summary,
        body: form.body,
    });
}

const isBusy = computed(() =>
    saving.value || togglingOrigin.value || deleting.value || organizing.value || Boolean(restoringArchive.value) || confirmingDiscard.value,
);

const isDirty = computed(() => {
    if (view.value !== "create" && view.value !== "edit") return false;
    return serializeForm() !== formSnapshot.value;
});

const filteredScenes = computed(() => {
    if (originFilter.value === "all") return props.scenes;
    return props.scenes.filter((s) => s.origin === originFilter.value);
});

const autoCount = computed(() => props.scenes.filter((s) => s.origin === "auto").length);
const manualCount = computed(() => props.scenes.filter((s) => s.origin === "manual").length);

const headerTitle = computed(() => {
    if (view.value === "create") return tr("新建场景记忆", "New scene memory");
    if (view.value === "edit") return tr("编辑场景记忆", "Edit scene memory");
    if (view.value === "archive") return tr("已归档场景", "Archived scenes");
    if (view.value === "read" && detail.value) return detail.value.meta.title || detail.value.filename;
    return tr("场景记忆", "Scene memories");
});

const headerSubtitle = computed(() => {
    if (view.value === "create") return tr("手工创建的主题记忆不会被后台自动覆盖。", "Hand-created topic memories are never overwritten automatically.");
    if (view.value === "edit") {
        return detail.value?.meta.origin === "auto"
            ? tr("保存后将转为手工维护，不再被后台自动覆盖。", "Saving converts this scene to manual so automatic updates will not overwrite it.")
            : tr("手工维护的场景记忆。", "Hand-maintained scene memory.");
    }
    if (view.value === "archive") return tr("已删除、合并或退役的场景备份，可随时恢复。", "Deleted, merged, or retired scenes that can be restored.");
    if (view.value === "read" && detail.value) {
        return detail.value.meta.origin === "auto"
            ? tr("自动整理生成，可编辑或转为手工锁定。", "Automatically gathered; editable or pinnable as manual.")
            : tr("手工维护的场景记忆，不会被自动覆盖。", "Hand-maintained scene memory; protected from automatic overwrite.");
    }
    return tr("自动沉淀与手工维护的主题记忆。", "Automatically gathered and hand-maintained topic memories.");
});

function formatTime(ts?: string): string {
    if (!ts) return "";
    const d = new Date(ts);
    if (Number.isNaN(d.getTime())) return "";
    const mm = String(d.getMonth() + 1).padStart(2, "0");
    const dd = String(d.getDate()).padStart(2, "0");
    const hh = String(d.getHours()).padStart(2, "0");
    const mi = String(d.getMinutes()).padStart(2, "0");
    return `${mm}-${dd} ${hh}:${mi}`;
}

function formatSources(counts?: { records: number; episodes: number; activities: number }): string {
    if (!counts) return "";
    const parts: string[] = [];
    if (counts.records > 0) parts.push(tr(`${counts.records} 条记录`, `${counts.records} ${counts.records === 1 ? "record" : "records"}`));
    if (counts.episodes > 0) parts.push(tr(`${counts.episodes} 轮对话`, `${counts.episodes} ${counts.episodes === 1 ? "turn" : "turns"}`));
    if (counts.activities > 0) parts.push(tr(`${counts.activities} 个活动`, `${counts.activities} ${counts.activities === 1 ? "activity" : "activities"}`));
    return parts.join(" · ");
}

function originLabel(origin: "auto" | "manual"): string {
    return origin === "auto" ? tr("自动", "Auto") : tr("手工", "Manual");
}

async function confirmDiscardIfDirty(): Promise<boolean> {
    if (isBusy.value || disposed) return false;
    if (!isDirty.value) return true;
    confirmingDiscard.value = true;
    try {
        const ok = await ctx.ui.confirm({
            title: tr("放弃未保存的修改？", "Discard unsaved changes?"),
            message: tr("未保存的内容不会生效。", "Unsaved changes will not be applied."),
            confirmText: tr("放弃修改", "Discard"),
            danger: true,
        });
        return ok && !disposed;
    } finally {
        confirmingDiscard.value = false;
    }
}

async function openScene(filename: string) {
    if (isBusy.value || disposed) return;
    activeFilename.value = filename;
    detail.value = null;
    detailError.value = "";
    loadingDetail.value = true;
    view.value = "read";
    await loadSceneDetail(filename);
}

async function loadSceneDetail(filename: string): Promise<boolean> {
    if (!filename) return false;
    activeFilename.value = filename;
    loadingDetail.value = true;
    detailError.value = "";
    try {
        const res = await ctx.api.ext<FamiliarSceneDocumentDetail>(`/memory/doc?target=scene&filename=${encodeURIComponent(filename)}`, { silent: true });
        if (disposed) return false;
        if (!res || !res.exists) {
            detail.value = null;
            detailError.value = tr("该场景已不存在。", "Scene no longer exists.");
            return false;
        }
        detail.value = res;
        return true;
    } catch (err) {
        if (!disposed) {
            detail.value = null;
            detailError.value = err instanceof Error ? err.message : String(err);
        }
        return false;
    } finally {
        if (!disposed) loadingDetail.value = false;
    }
}

function openCreateForm() {
    if (isBusy.value || disposed) return;
    activeFilename.value = "";
    detail.value = null;
    form.title = "";
    form.topic = "";
    form.keywords = "";
    form.summary = "";
    form.body = "";
    formSnapshot.value = serializeForm();
    saveError.value = "";
    isConflict.value = false;
    view.value = "create";
}

function openEditForm() {
    if (isBusy.value || !detail.value || disposed) return;
    activeFilename.value = detail.value.filename;
    form.title = detail.value.meta.title;
    form.topic = detail.value.meta.topic;
    form.keywords = detail.value.meta.keywords.join(", ");
    form.summary = detail.value.meta.summary;
    form.body = detail.value.body;
    formSnapshot.value = serializeForm();
    saveError.value = "";
    isConflict.value = false;
    view.value = "edit";
}

async function reloadEditingScene() {
    const filename = detail.value?.filename || activeFilename.value;
    if (!filename || isBusy.value) return;
    if (!await confirmDiscardIfDirty()) return;
    const loaded = await loadSceneDetail(filename);
    if (disposed) return;
    if (loaded && detail.value) {
        openEditForm();
    } else {
        // 加载失败时不得重开过期编辑表单，切回详情错误态供用户重试
        saveError.value = "";
        isConflict.value = false;
        view.value = "read";
    }
}

async function saveForm() {
    if (isBusy.value || !form.title.trim() || !form.body.trim()) return;
    saving.value = true;
    saveError.value = "";
    isConflict.value = false;
    try {
        if (view.value === "create") {
            const res = await ctx.api.ext<{ scene: FamiliarSceneDocumentDetail; memory?: FamiliarMemoryOverview }>("/memory/scenes", {
                method: "POST",
                body: {
                    title: form.title.trim(),
                    topic: form.topic.trim(),
                    keywords: form.keywords,
                    summary: form.summary.trim(),
                    body: form.body,
                },
                silent: true,
            });
            if (disposed) return;
            if (res.memory) emit("memory-updated", res.memory);
            detail.value = res.scene;
            formSnapshot.value = serializeForm();
            view.value = "read";
            ctx.ui.toast.success(tr("场景记忆已创建", "Scene memory created"));
        } else if (view.value === "edit" && detail.value) {
            const wasAuto = detail.value.meta.origin === "auto";
            const res = await ctx.api.ext<{ scene: FamiliarSceneDocumentDetail; memory?: FamiliarMemoryOverview }>(
                `/memory/scenes/${encodeURIComponent(detail.value.filename)}`,
                {
                    method: "PUT",
                    body: {
                        revision: detail.value.revision,
                        title: form.title.trim(),
                        topic: form.topic.trim(),
                        keywords: form.keywords,
                        summary: form.summary.trim(),
                        body: form.body,
                    },
                    silent: true,
                },
            );
            if (disposed) return;
            if (res.memory) emit("memory-updated", res.memory);
            detail.value = res.scene;
            formSnapshot.value = serializeForm();
            view.value = "read";
            ctx.ui.toast.success(
                wasAuto
                    ? tr("已保存并转为手工维护", "Saved and pinned as manual")
                    : tr("场景记忆已保存", "Scene memory saved"),
            );
        }
    } catch (err) {
        if (!disposed) {
            const msg = err instanceof Error ? err.message : String(err);
            isConflict.value = /409|冲突|已更新|changed|reload/i.test(msg);
            saveError.value = isConflict.value
                ? tr("场景内容已更新，请重新读取后再保存。", "Scene changed; reload the current revision before saving.")
                : msg;
        }
    } finally {
        if (!disposed) saving.value = false;
    }
}

async function toggleSceneOrigin() {
    if (isBusy.value || !detail.value) return;
    const current = detail.value;
    const targetOrigin = current.meta.origin === "auto" ? "manual" : "auto";
    if (targetOrigin === "auto") {
        const ok = await ctx.ui.confirm({
            title: tr("交回自动维护？", "Return to automatic maintenance?"),
            message: tr(
                "交回后，后台整理器可能会更新、合并或退役此场景。",
                "Background organization may update, merge, or retire this scene once returned to auto.",
            ),
            confirmText: tr("交回自动维护", "Return to auto"),
        });
        if (!ok || disposed) return;
    }
    togglingOrigin.value = true;
    try {
        const res = await ctx.api.ext<{ scene: FamiliarSceneDocumentDetail; memory?: FamiliarMemoryOverview }>(
            `/memory/scenes/${encodeURIComponent(current.filename)}/origin`,
            {
                method: "PATCH",
                body: { origin: targetOrigin, revision: current.revision },
                silent: true,
            },
        );
        if (disposed) return;
        if (res.memory) emit("memory-updated", res.memory);
        detail.value = res.scene;
        ctx.ui.toast.success(
            targetOrigin === "manual"
                ? tr("已转为手工锁定，不再被自动覆盖", "Pinned as manual")
                : tr("已交回自动维护", "Returned to auto"),
        );
    } catch (err) {
        if (!disposed) ctx.ui.toast.error(err instanceof Error ? err.message : String(err));
    } finally {
        if (!disposed) togglingOrigin.value = false;
    }
}

async function deleteCurrentScene() {
    if (isBusy.value || !detail.value) return;
    const target = detail.value;
    const ok = await ctx.ui.confirm({
        title: tr("删除场景记忆", "Delete scene memory"),
        message: tr(
            `确定将「${target.meta.title}」移入归档吗？之后可在归档列表中恢复。`,
            `Move "${target.meta.title}" to archive? You can restore it later from the archive list.`,
        ),
        confirmText: tr("移入归档", "Archive"),
        danger: true,
    });
    if (!ok || disposed) return;
    deleting.value = true;
    try {
        const res = await ctx.api.ext<{ deleted: boolean; memory?: FamiliarMemoryOverview }>(
            `/memory/scenes/${encodeURIComponent(target.filename)}?revision=${encodeURIComponent(target.revision)}`,
            { method: "DELETE", silent: true },
        );
        if (disposed) return;
        if (res.memory) emit("memory-updated", res.memory);
        detail.value = null;
        view.value = "list";
        ctx.ui.toast.success(tr("已移入归档", "Moved to archive"));
    } catch (err) {
        if (!disposed) ctx.ui.toast.error(err instanceof Error ? err.message : String(err));
    } finally {
        if (!disposed) deleting.value = false;
    }
}

async function openArchiveView() {
    if (isBusy.value || disposed) return;
    view.value = "archive";
    await loadArchives();
}

async function loadArchives() {
    loadingArchives.value = true;
    archiveError.value = "";
    try {
        const res = await ctx.api.ext<{ archives: FamiliarArchivedSceneSummary[] }>("/memory/scenes/archive", { silent: true });
        if (!disposed) archives.value = Array.isArray(res?.archives) ? res.archives : [];
    } catch (err) {
        if (!disposed) archiveError.value = err instanceof Error ? err.message : String(err);
    } finally {
        if (!disposed) loadingArchives.value = false;
    }
}

async function restoreArchive(item: FamiliarArchivedSceneSummary) {
    if (isBusy.value || disposed) return;
    restoringArchive.value = item.archiveName;
    try {
        const res = await ctx.api.ext<{ scene: FamiliarSceneDocumentDetail; memory?: FamiliarMemoryOverview }>(
            `/memory/scenes/archive/${encodeURIComponent(item.archiveName)}/restore`,
            { method: "POST", silent: true },
        );
        if (disposed) return;
        if (res.memory) emit("memory-updated", res.memory);
        archives.value = archives.value.filter((a) => a.archiveName !== item.archiveName);
        ctx.ui.toast.success(tr(`已恢复「${res.scene.meta.title}」`, `Restored "${res.scene.meta.title}"`));
    } catch (err) {
        if (!disposed) ctx.ui.toast.error(err instanceof Error ? err.message : String(err));
    } finally {
        if (!disposed) restoringArchive.value = "";
    }
}

async function triggerOrganize() {
    if (isBusy.value || disposed) return;
    organizing.value = true;
    try {
        const res = await ctx.api.ext<{ started: boolean; reason: string }>("/memory/scenes/organize", {
            method: "POST",
            silent: true,
        });
        if (disposed) return;
        if (res?.started) {
            ctx.ui.toast.success(tr("已开始后台场景整理，完成后将自动刷新。", "Background scene organization started; scenes will refresh when done."));
        } else {
            ctx.ui.toast.info(tr("当前暂无可整理的新内容或模型不可用。", "Nothing new to organize or no model available."));
        }
    } catch (err) {
        if (!disposed) {
            const msg = err instanceof Error ? err.message : String(err);
            if (/already running/i.test(msg)) {
                ctx.ui.toast.info(tr("已有场景整理任务正在进行中。", "Scene organization is already running."));
            } else if (/cooling down/i.test(msg)) {
                ctx.ui.toast.info(tr("场景整理冷却中，请稍后再试。", "Scene organization is cooling down; try again shortly."));
            } else if (/no new memories/i.test(msg)) {
                ctx.ui.toast.info(tr("当前暂无可整理的新记忆或活动。", "No new memories, turns, or activities to organize."));
            } else if (/no model available/i.test(msg)) {
                ctx.ui.toast.error(tr("当前没有可用于整理场景的模型。", "No model available for scene organization."));
            } else {
                ctx.ui.toast.error(msg);
            }
        }
    } finally {
        if (!disposed) organizing.value = false;
    }
}

async function handleBack() {
    if (isBusy.value) return;
    if (view.value === "edit") {
        if (!await confirmDiscardIfDirty()) return;
        saveError.value = "";
        isConflict.value = false;
        view.value = "read";
        return;
    }
    if (view.value === "create") {
        if (!await confirmDiscardIfDirty()) return;
        saveError.value = "";
        isConflict.value = false;
        view.value = "list";
        return;
    }
    detail.value = null;
    view.value = "list";
}

defineExpose({
    isBusy: () => isBusy.value,
    hasUnsavedChanges: () => isDirty.value,
    confirmDiscardIfDirty,
});
</script>

<template>
    <div class="flex flex-col flex-1 min-h-0 overflow-hidden">
        <header class="shrink-0 flex items-start gap-2 px-4 py-3 border-b border-base-300/70">
            <button
                v-if="view !== 'list'"
                type="button"
                class="btn btn-ghost btn-sm btn-circle shrink-0"
                :disabled="isBusy"
                :aria-label="tr('返回', 'Back')"
                @click="handleBack"
            >
                <ArrowLeftIcon class="w-5 h-5" />
            </button>
            <div class="min-w-0 flex-1 py-0.5">
                <h3 class="text-base font-semibold break-words leading-snug">{{ headerTitle }}</h3>
                <p class="text-xs text-base-content/60 mt-0.5 leading-relaxed break-words">{{ headerSubtitle }}</p>
            </div>
            <button
                type="button"
                class="btn btn-ghost btn-sm btn-circle shrink-0"
                :aria-label="tr('关闭', 'Close')"
                :disabled="isBusy"
                @click="emit('close')"
            >
                <XMarkIcon class="w-5 h-5" />
            </button>
        </header>

        <!-- ═══ 1. 列表视图 ═══ -->
        <template v-if="view === 'list'">
            <div class="shrink-0 px-4 py-2 border-b border-base-300/60 flex flex-wrap items-center justify-between gap-2">
                <div class="inline-flex items-center gap-0.5 rounded-lg bg-base-200 p-0.5" role="tablist" :aria-label="tr('来源筛选', 'Filter by origin')">
                    <button
                        type="button"
                        role="tab"
                        :aria-selected="originFilter === 'all'"
                        class="btn btn-xs min-h-8 h-8 px-2.5 border-0"
                        :class="originFilter === 'all' ? 'bg-base-100 shadow-xs text-base-content' : 'btn-ghost text-base-content/65'"
                        @click="originFilter = 'all'"
                    >
                        {{ tr(`全部 (${props.scenes.length})`, `All (${props.scenes.length})`) }}
                    </button>
                    <button
                        type="button"
                        role="tab"
                        :aria-selected="originFilter === 'auto'"
                        class="btn btn-xs min-h-8 h-8 px-2.5 border-0"
                        :class="originFilter === 'auto' ? 'bg-base-100 shadow-xs text-base-content' : 'btn-ghost text-base-content/65'"
                        @click="originFilter = 'auto'"
                    >
                        {{ tr(`自动 (${autoCount})`, `Auto (${autoCount})`) }}
                    </button>
                    <button
                        type="button"
                        role="tab"
                        :aria-selected="originFilter === 'manual'"
                        class="btn btn-xs min-h-8 h-8 px-2.5 border-0"
                        :class="originFilter === 'manual' ? 'bg-base-100 shadow-xs text-base-content' : 'btn-ghost text-base-content/65'"
                        @click="originFilter = 'manual'"
                    >
                        {{ tr(`手工 (${manualCount})`, `Manual (${manualCount})`) }}
                    </button>
                </div>

                <div class="flex flex-wrap items-center gap-1.5">
                    <button
                        type="button"
                        class="btn btn-ghost btn-sm gap-1"
                        :disabled="isBusy"
                        @click="openArchiveView"
                    >
                        <ArchiveBoxIcon class="w-4 h-4" />
                        <span>{{ tr("归档", "Archive") }}</span>
                        <span v-if="props.archivedCount > 0" class="badge badge-xs badge-ghost">{{ props.archivedCount }}</span>
                    </button>
                    <button
                        type="button"
                        class="btn btn-ghost btn-sm gap-1"
                        :disabled="isBusy"
                        :title="tr('手动触发后台场景整理', 'Run scene organization now')"
                        @click="triggerOrganize"
                    >
                        <ArrowPathIcon class="w-4 h-4" :class="organizing && 'animate-spin'" />
                        <span>{{ tr("整理", "Organize") }}</span>
                    </button>
                    <button
                        type="button"
                        class="btn btn-primary btn-sm gap-1"
                        :disabled="isBusy"
                        @click="openCreateForm"
                    >
                        <PlusIcon class="w-4 h-4" />
                        <span>{{ tr("新建场景", "New scene") }}</span>
                    </button>
                </div>
            </div>

            <div class="flex-1 min-h-0 overflow-y-auto px-4 py-2 divide-y divide-base-300/60">
                <div v-if="filteredScenes.length === 0" class="py-4 text-center flex flex-col items-center gap-2 text-base-content/55">
                    <SparklesIcon class="w-7 h-7 opacity-40" />
                    <p class="text-sm">
                        {{
                            props.scenes.length === 0
                                ? tr("暂无场景记忆", "No scene memories")
                                : tr("当前筛选下暂无场景记忆", "No matching scene memories")
                        }}
                    </p>
                </div>
                <button
                    v-for="sc in filteredScenes"
                    :key="sc.filename"
                    type="button"
                    class="select-none w-full min-h-10 py-2.5 flex flex-col gap-1 text-left hover:bg-base-200/50 rounded-lg px-2 -mx-2 cursor-pointer transition-colors"
                    @click="openScene(sc.filename)"
                >
                    <div class="w-full min-w-0 flex items-center gap-2">
                        <span class="text-sm font-medium truncate flex-1 min-w-0">{{ sc.title }}</span>
                        <span
                            class="badge badge-xs shrink-0"
                            :class="sc.origin === 'auto' ? 'badge-primary badge-soft' : 'badge-ghost'"
                        >
                            {{ originLabel(sc.origin) }}
                        </span>
                    </div>
                    <p v-if="sc.summary || sc.excerpt" class="text-xs text-base-content/65 line-clamp-2 break-words">
                        {{ sc.summary || sc.excerpt }}
                    </p>
                    <div class="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-base-content/50">
                        <span v-if="sc.topic" class="truncate max-w-[180px]">{{ sc.topic }}</span>
                        <span v-if="sc.updatedAt">{{ formatTime(sc.updatedAt) }}</span>
                        <span v-if="formatSources(sc.sourceCounts)">{{ formatSources(sc.sourceCounts) }}</span>
                    </div>
                </button>
            </div>
        </template>

        <!-- ═══ 2. 详情阅读态 ═══ -->
        <template v-else-if="view === 'read'">
            <div class="flex-1 min-h-0 min-w-0 overflow-y-auto px-4 py-3 flex flex-col gap-3">
                <div v-if="loadingDetail" class="flex flex-1 items-center justify-center gap-2 text-sm text-base-content/60" role="status">
                    <span class="loading loading-spinner loading-sm" />{{ tr("正在读取场景…", "Loading scene…") }}
                </div>
                <div v-else-if="detailError" class="flex flex-col gap-3 py-4 text-sm">
                    <p class="text-error break-words" role="alert">{{ detailError }}</p>
                    <button v-if="activeFilename" type="button" class="btn btn-outline btn-sm self-start" @click="loadSceneDetail(activeFilename)">
                        {{ tr("重试", "Retry") }}
                    </button>
                </div>
                <template v-else-if="detail">
                    <!-- 顶部紧凑元信息条 -->
                    <div class="rounded-xl bg-base-200/60 border border-base-300/60 px-3 py-2.5 flex flex-col gap-2 text-xs">
                        <div class="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-base-content/75">
                            <span
                                class="badge badge-xs"
                                :class="detail.meta.origin === 'auto' ? 'badge-primary badge-soft' : 'badge-ghost'"
                            >
                                {{ originLabel(detail.meta.origin) }}
                            </span>
                            <span v-if="detail.meta.topic" class="font-medium break-all">{{ detail.meta.topic }}</span>
                            <span class="text-base-content/50">v{{ detail.meta.version }}</span>
                            <span v-if="detail.meta.updated" class="text-base-content/55">{{ formatTime(detail.meta.updated) }}</span>
                            <span
                                v-if="formatSources({ records: detail.meta.sourceRecords.length, episodes: detail.meta.sourceEpisodes.length, activities: detail.meta.sourceActivities.length })"
                                class="text-base-content/55"
                            >
                                {{ formatSources({ records: detail.meta.sourceRecords.length, episodes: detail.meta.sourceEpisodes.length, activities: detail.meta.sourceActivities.length }) }}
                            </span>
                        </div>
                        <div v-if="detail.meta.keywords.length > 0" class="flex flex-wrap gap-1">
                            <span
                                v-for="kw in detail.meta.keywords"
                                :key="kw"
                                class="badge badge-xs badge-outline max-w-full truncate"
                            >
                                {{ kw }}
                            </span>
                        </div>
                    </div>

                    <div v-if="detail.sensitive" class="alert alert-warning alert-soft text-xs py-2" role="status">
                        {{ tr("此场景疑似包含敏感凭据或内部指令，已保存但不会注入模型上下文。", "This scene appears to contain sensitive content; it is saved locally and excluded from model context.") }}
                    </div>

                    <div v-if="detail.body.trim()" class="min-w-0 text-sm leading-relaxed break-words">
                        <MarkdownRenderer :content="detail.body" />
                    </div>
                    <p v-else class="text-sm text-base-content/55 py-4">{{ tr("尚无正文内容", "No content yet") }}</p>
                </template>
            </div>

            <footer v-if="detail && !loadingDetail && !detailError" class="shrink-0 flex flex-wrap items-center justify-between gap-2 px-4 py-2.5 border-t border-base-300/70 select-none">
                <button
                    type="button"
                    class="btn btn-ghost btn-sm text-error gap-1.5"
                    :disabled="isBusy"
                    @click="deleteCurrentScene"
                >
                    <TrashIcon class="w-4 h-4" />
                    <span>{{ tr("删除", "Delete") }}</span>
                </button>
                <div class="flex flex-wrap items-center gap-2">
                    <button
                        type="button"
                        class="btn btn-ghost btn-sm gap-1.5"
                        :disabled="isBusy"
                        @click="toggleSceneOrigin"
                    >
                        <LockClosedIcon class="w-4 h-4" />
                        <span>
                            {{
                                detail.meta.origin === "auto"
                                    ? tr("转为手工锁定", "Pin as manual")
                                    : tr("交回自动维护", "Return to auto")
                            }}
                        </span>
                    </button>
                    <button
                        type="button"
                        class="btn btn-primary btn-sm gap-1.5"
                        :disabled="isBusy"
                        @click="openEditForm"
                    >
                        <PencilSquareIcon class="w-4 h-4" />
                        <span>{{ tr("编辑", "Edit") }}</span>
                    </button>
                </div>
            </footer>
        </template>

        <!-- ═══ 3. 新建 / 编辑表单态 ═══ -->
        <template v-else-if="view === 'create' || view === 'edit'">
            <form class="flex-1 min-h-0 flex flex-col overflow-hidden" @submit.prevent="saveForm">
                <div class="flex-1 min-h-0 overflow-y-auto px-4 py-3 flex flex-col gap-3 text-sm">
                    <label class="flex flex-col gap-1">
                        <span class="text-xs font-medium text-base-content/75">{{ tr("标题", "Title") }}</span>
                        <input
                            v-model="form.title"
                            type="text"
                            maxlength="80"
                            required
                            :disabled="saving"
                            class="input input-bordered input-sm w-full"
                            :placeholder="tr('如：森林迷宫关卡设计与验收规范', 'e.g. Forest maze design & rules')"
                        />
                    </label>
                    <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
                        <label class="flex flex-col gap-1">
                            <span class="text-xs font-medium text-base-content/75">{{ tr("主题（可选）", "Topic (optional)") }}</span>
                            <input
                                v-model="form.topic"
                                type="text"
                                maxlength="80"
                                :disabled="saving"
                                class="input input-bordered input-sm w-full"
                                :placeholder="tr('如：project/gyjclient', 'e.g. project/app')"
                            />
                        </label>
                        <label class="flex flex-col gap-1">
                            <span class="text-xs font-medium text-base-content/75">{{ tr("检索关键词（逗号分隔）", "Keywords (comma-separated)") }}</span>
                            <input
                                v-model="form.keywords"
                                type="text"
                                :disabled="saving"
                                class="input input-bordered input-sm w-full"
                                :placeholder="tr('关键词1, 别名2', 'keyword1, alias2')"
                            />
                        </label>
                    </div>
                    <label class="flex flex-col gap-1">
                        <span class="text-xs font-medium text-base-content/75">{{ tr("摘要（可选）", "Summary (optional)") }}</span>
                        <input
                            v-model="form.summary"
                            type="text"
                            maxlength="200"
                            :disabled="saving"
                            class="input input-bordered input-sm w-full"
                            :placeholder="tr('一句话概括该场景的核心内容', 'One-line summary for quick recall')"
                        />
                    </label>
                    <label class="flex-1 min-h-[180px] flex flex-col gap-1">
                        <span class="text-xs font-medium text-base-content/75">{{ tr("正文（Markdown）", "Content (Markdown)") }}</span>
                        <textarea
                            v-model="form.body"
                            required
                            :disabled="saving"
                            rows="8"
                            class="textarea textarea-bordered textarea-sm text-sm font-mono leading-relaxed w-full flex-1 min-h-[160px]"
                            :placeholder="tr('记录背景、关键决策、经验教训或验收红线…', 'Capture context, key decisions, lessons, or rules…')"
                        />
                    </label>
                </div>

                <p v-if="saveError" role="alert" class="shrink-0 max-h-24 overflow-y-auto px-4 pb-2 text-sm text-error whitespace-pre-wrap break-words">
                    {{ saveError }}
                </p>

                <footer class="shrink-0 flex flex-wrap items-center justify-end gap-2 px-4 py-2.5 border-t border-base-300/70 select-none">
                    <button
                        v-if="view === 'edit' && (saveError || isConflict)"
                        type="button"
                        class="btn btn-ghost btn-sm mr-auto"
                        :disabled="isBusy"
                        @click="reloadEditingScene"
                    >
                        {{ tr("重新读取", "Reload") }}
                    </button>
                    <button
                        type="button"
                        class="btn btn-ghost btn-sm"
                        :disabled="isBusy"
                        @click="handleBack"
                    >
                        {{ tr("取消", "Cancel") }}
                    </button>
                    <button
                        type="submit"
                        class="btn btn-primary btn-sm"
                        :disabled="isBusy || !form.title.trim() || !form.body.trim() || (view === 'edit' && !isDirty)"
                    >
                        <span v-if="saving" class="loading loading-spinner loading-xs" />
                        {{ saving ? tr("保存中…", "Saving…") : tr("保存", "Save") }}
                    </button>
                </footer>
            </form>
        </template>

        <!-- ═══ 4. 归档列表态 ═══ -->
        <template v-else-if="view === 'archive'">
            <div class="flex-1 min-h-0 overflow-y-auto px-4 py-2 divide-y divide-base-300/60">
                <div v-if="loadingArchives" class="flex items-center justify-center gap-2 py-4 text-sm text-base-content/60" role="status">
                    <span class="loading loading-spinner loading-sm" />{{ tr("正在加载归档…", "Loading archive…") }}
                </div>
                <div v-else-if="archiveError" class="py-4 flex flex-col gap-3 text-sm">
                    <p class="text-error break-words" role="alert">{{ archiveError }}</p>
                    <button type="button" class="btn btn-outline btn-sm self-start" @click="loadArchives">{{ tr("重试", "Retry") }}</button>
                </div>
                <div v-else-if="archives.length === 0" class="py-4 text-center text-sm text-base-content/55">
                    {{ tr("暂无归档场景", "No archived scenes") }}
                </div>
                <div
                    v-for="item in archives"
                    :key="item.archiveName"
                    class="py-2.5 flex items-center gap-3"
                >
                    <div class="min-w-0 flex-1">
                        <div class="flex items-center gap-2 min-w-0">
                            <span class="text-sm font-medium truncate">{{ item.title }}</span>
                            <span class="badge badge-xs shrink-0" :class="item.origin === 'auto' ? 'badge-primary badge-soft' : 'badge-ghost'">
                                {{ originLabel(item.origin) }}
                            </span>
                        </div>
                        <div class="text-xs text-base-content/55 truncate mt-0.5">{{ item.originalFilename }}</div>
                        <div class="text-[11px] text-base-content/50 flex flex-wrap gap-x-2 mt-0.5">
                            <span>{{ formatTime(item.archivedAt) }}</span>
                            <span v-if="item.reason" class="break-all">{{ item.reason }}</span>
                        </div>
                    </div>
                    <button
                        type="button"
                        class="btn btn-outline btn-sm shrink-0 gap-1"
                        :disabled="isBusy"
                        @click="restoreArchive(item)"
                    >
                        <span v-if="restoringArchive === item.archiveName" class="loading loading-spinner loading-xs" />
                        <ArrowUturnLeftIcon v-else class="w-4 h-4" />
                        <span>{{ tr("恢复", "Restore") }}</span>
                    </button>
                </div>
            </div>
        </template>
    </div>
</template>
