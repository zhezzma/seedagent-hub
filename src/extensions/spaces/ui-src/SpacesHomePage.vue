<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from "vue";
import { PlusIcon, SparklesIcon, Squares2X2Icon, TrashIcon } from "@heroicons/vue/24/outline";
import { pickLocaleText, useHostContext } from "@seedagent/sdk/ui";
import {
    askAiWithSpace,
    navigateToSpace,
    startCreateSpaceChat,
    SPACES_CHANGED_EVENT,
    type SpacesChangedPayload,
    type SpaceSummary,
} from "./spaces-shared";

const ctx = useHostContext();
const t = (zh: string, en: string) => pickLocaleText(ctx.locale, { zh, en });

const apps = ref<SpaceSummary[]>([]);
const loading = ref(true);
const search = ref("");
let fetchSeq = 0;

const filteredApps = computed(() => {
    const q = search.value.trim().toLowerCase();
    if (!q) return apps.value;
    return apps.value.filter(
        (a) =>
            a.name.toLowerCase().includes(q) ||
            a.id.toLowerCase().includes(q) ||
            (a.description ?? "").toLowerCase().includes(q),
    );
});

async function loadAll() {
    const seq = ++fetchSeq;
    loading.value = true;
    try {
        const appsRes = await ctx.api.ext<{ apps: SpaceSummary[] }>("/apps", { silent: true });
        if (seq !== fetchSeq) return;
        apps.value = appsRes.apps ?? [];
    } catch (err: any) {
        if (seq === fetchSeq) ctx.ui.toast.error(err?.message || String(err));
    } finally {
        if (seq === fetchSeq) loading.value = false;
    }
}

async function togglePin(app: SpaceSummary) {
    try {
        await ctx.api.ext(`/apps/${encodeURIComponent(app.id)}`, {
            method: "PATCH",
            body: { pinned: !app.pinned },
            silent: true,
        });
        await loadAll();
    } catch (err: any) {
        ctx.ui.toast.error(err?.message || String(err));
    }
}

async function removeApp(app: SpaceSummary) {
    const ok = await ctx.ui.confirm({
        title: t("删除空间", "Delete Space"),
        message: t(
            `确定永久删除空间「${app.name}」及其所有数据吗？`,
            `Permanently delete space "${app.name}" and all its data?`,
        ),
        danger: true,
    });
    if (!ok) return;
    try {
        await ctx.api.ext(`/apps/${encodeURIComponent(app.id)}`, { method: "DELETE", silent: true });
        await loadAll();
    } catch (err: any) {
        ctx.ui.toast.error(err?.message || String(err));
    }
}

function openAiEdit(app: SpaceSummary) {
    askAiWithSpace(
        ctx,
        t(`修改空间「${app.name}」(id: ${app.id})：`, `Update space "${app.name}" (id: ${app.id}): `),
    );
}

let unsubEvents: (() => void) | null = null;

onMounted(() => {
    void loadAll();
    unsubEvents = ctx.events.on<SpacesChangedPayload>(
        SPACES_CHANGED_EVENT,
        (ev) => {
            if (!ev || ev.kind === "data_changed") return;
            void loadAll();
        },
        { replay: false },
    );
});

onBeforeUnmount(() => {
    unsubEvents?.();
});
</script>

<template>
    <div class="flex-1 min-h-0 overflow-y-auto p-4">
        <div class="w-full space-y-4">
            <div class="flex flex-wrap items-center justify-between gap-2">
                <div class="flex shrink-0 items-center gap-2">
                    <Squares2X2Icon class="w-5 h-5 text-primary" />
                    <h2 class="text-lg font-bold">{{ t("我的空间", "My Spaces") }}</h2>
                    <span class="badge badge-ghost badge-sm">{{ apps.length }}</span>
                </div>
                <div class="flex min-w-0 flex-1 items-center justify-end gap-2">
                    <input
                        v-if="apps.length > 0"
                        v-model="search"
                        type="text"
                        class="input input-bordered input-sm min-w-0 w-32 sm:w-48"
                        :placeholder="t('搜索空间...', 'Search spaces...')"
                    />
                    <button
                        type="button"
                        class="btn btn-sm btn-primary shrink-0 gap-1"
                        @click="startCreateSpaceChat(ctx)"
                    >
                        <PlusIcon class="w-4 h-4" />
                        {{ t("添加空间", "Add Space") }}
                    </button>
                </div>
            </div>

            <div v-if="loading" class="flex justify-center p-8">
                <span class="loading loading-spinner loading-lg text-primary"></span>
            </div>

            <div
                v-else-if="filteredApps.length === 0"
                class="text-center py-8 text-base-content/50"
            >
                <Squares2X2Icon class="w-10 h-10 mx-auto mb-2 opacity-40" />
                <p class="text-sm">{{
                    apps.length === 0
                        ? t("还没有空间，点击「添加空间」让 AI 帮你创建一个吧。", 'No spaces yet. Click "Add Space" to create one with AI.')
                        : t("没有匹配的空间。", "No matching spaces.")
                }}</p>
            </div>

            <div v-else class="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
                <div
                    v-for="app in filteredApps"
                    :key="app.id"
                    class="card bg-base-200 border border-base-300 shadow-sm hover:border-primary hover:shadow-md transition-colors h-full cursor-pointer"
                    tabindex="0"
                    @click="navigateToSpace(ctx, app.id)"
                    @keydown.enter.self.prevent="navigateToSpace(ctx, app.id)"
                >
                    <div class="card-body p-4 gap-2">
                        <div class="flex items-start justify-between gap-2 mb-2">
                            <div class="flex items-center gap-2 min-w-0">
                                <div class="w-8 h-8 rounded-lg bg-primary/10 text-primary flex items-center justify-center shrink-0 text-lg">
                                    {{ app.icon || "✦" }}
                                </div>
                                <div class="min-w-0">
                                    <h3 class="font-bold text-sm truncate">{{ app.name }}</h3>
                                    <p class="text-xs text-base-content/50 font-mono truncate">{{ app.id }}</p>
                                </div>
                            </div>
                            <span v-if="app.pinned" class="badge badge-ghost badge-sm shrink-0">{{ t("已置顶", "Pinned") }}</span>
                        </div>
                        <p v-if="app.description" class="text-sm text-base-content/70 line-clamp-2 mb-2">
                            {{ app.description }}
                        </p>

                        <div class="flex flex-wrap items-center justify-end gap-1 mt-auto pt-2 border-t border-base-300" @click.stop>
                            <button type="button" class="btn btn-ghost btn-xs" @click="togglePin(app)">
                                {{ app.pinned ? t("取消置顶", "Unpin") : t("置顶", "Pin") }}
                            </button>
                            <button
                                type="button"
                                class="btn btn-ghost btn-xs btn-square text-base-content"
                                :title="t('AI 改', 'AI Edit')"
                                :aria-label="t('AI 改', 'AI Edit')"
                                @click="openAiEdit(app)"
                            >
                                <SparklesIcon class="w-4 h-4" aria-hidden="true" />
                            </button>
                            <button
                                type="button"
                                class="btn btn-ghost btn-xs btn-square text-error"
                                :title="t('删除', 'Delete')"
                                :aria-label="t('删除', 'Delete')"
                                @click="removeApp(app)"
                            >
                                <TrashIcon class="w-4 h-4" />
                            </button>
                        </div>
                    </div>
                </div>
            </div>
        </div>
    </div>
</template>
