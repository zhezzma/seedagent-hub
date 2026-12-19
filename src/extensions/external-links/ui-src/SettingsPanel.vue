<script setup lang="ts">
import { computed, onMounted, ref } from "vue";
import { ExclamationTriangleIcon, PlusIcon, TrashIcon } from "@heroicons/vue/24/outline";
import { pickLocaleText, useHostContext } from "@seedagent/sdk/ui";
import ExtensionSettingsShell from "../../../shared/ui/ExtensionSettingsShell.vue";

interface ExternalLinkItem {
    id: string;
    name: string;
    url: string;
    createdAt: number;
}

interface ExternalLinksSettingsPayload {
    links: ExternalLinkItem[];
    corrupt?: boolean;
    error?: string;
}

const ctx = useHostContext();
const tr = (zh: string, en: string) => pickLocaleText(ctx.locale, { zh, en });

const loading = ref(true);
const saving = ref(false);
const adding = ref(false);
const deletingId = ref<string | null>(null);
const error = ref("");
const statusMessage = ref("");
const statusKind = ref<"info" | "success" | "error" | "warning">("info");

const corrupt = ref(false);
const corruptError = ref("");
const items = ref<ExternalLinkItem[]>([]);
const newName = ref("");
const newUrl = ref("");
const savedSnapshot = ref("");

function snapshotOf(list: ExternalLinkItem[]): string {
    return JSON.stringify(list.map((l) => ({ id: l.id, name: l.name, url: l.url })));
}

const dirty = computed(
    () =>
        !loading.value
        && !corrupt.value
        && snapshotOf(items.value) !== savedSnapshot.value,
);

function applyLinks(links: ExternalLinkItem[]) {
    items.value = links.map((l) => ({ ...l }));
    savedSnapshot.value = snapshotOf(items.value);
}

async function loadSettings() {
    loading.value = true;
    error.value = "";
    statusMessage.value = "";
    try {
        const data = await ctx.api.ext<ExternalLinksSettingsPayload>("/settings", { silent: true });
        corrupt.value = Boolean(data.corrupt);
        corruptError.value = data.error ?? "";
        applyLinks(Array.isArray(data.links) ? data.links : []);
    } catch (e: unknown) {
        error.value = e instanceof Error ? e.message : tr("加载设置失败", "Failed to load settings");
    } finally {
        loading.value = false;
    }
}

async function addLink() {
    if (corrupt.value || adding.value) return;
    adding.value = true;
    statusMessage.value = "";
    try {
        const data = await ctx.api.ext<{ link: ExternalLinkItem; links: ExternalLinkItem[] }>(
            "/settings/links",
            {
                method: "POST",
                body: { name: newName.value, url: newUrl.value },
                silent: true,
            },
        );
        // 仅追加新项以保留用户尚未保存的内联编辑，同时更新基线快照中对应新项
        const created = data.link;
        if (created && !items.value.some((l) => l.id === created.id)) {
            const baseline = JSON.parse(savedSnapshot.value || "[]") as Array<{ id: string; name: string; url: string }>;
            baseline.push({ id: created.id, name: created.name, url: created.url });
            savedSnapshot.value = JSON.stringify(baseline);
            items.value = [...items.value, { ...created }];
        } else if (Array.isArray(data.links)) {
            applyLinks(data.links);
        }
        newName.value = "";
        newUrl.value = "";
        statusKind.value = "success";
        statusMessage.value = tr("链接已添加", "Link added");
    } catch (e: unknown) {
        statusKind.value = "error";
        statusMessage.value = e instanceof Error ? e.message : tr("添加失败", "Failed to add link");
    } finally {
        adding.value = false;
    }
}

async function deleteLink(id: string) {
    if (corrupt.value || deletingId.value !== null) return;
    deletingId.value = id;
    statusMessage.value = "";
    try {
        await ctx.api.ext<{ links: ExternalLinkItem[] }>(
            `/settings/links/${encodeURIComponent(id)}`,
            { method: "DELETE", silent: true },
        );
        items.value = items.value.filter((l) => l.id !== id);
        const baseline = JSON.parse(savedSnapshot.value || "[]") as Array<{ id: string; name: string; url: string }>;
        savedSnapshot.value = JSON.stringify(baseline.filter((l) => l.id !== id));
        statusKind.value = "success";
        statusMessage.value = tr("链接已删除", "Link deleted");
    } catch (e: unknown) {
        statusKind.value = "error";
        statusMessage.value = e instanceof Error ? e.message : tr("删除失败", "Failed to delete link");
    } finally {
        deletingId.value = null;
    }
}

async function saveSettings() {
    if (corrupt.value || saving.value) return;
    saving.value = true;
    statusMessage.value = "";
    try {
        const data = await ctx.api.ext<{ links: ExternalLinkItem[] }>("/settings", {
            method: "PUT",
            body: {
                items: items.value.map((l) => ({ name: l.name, url: l.url })),
            },
            silent: true,
        });
        applyLinks(Array.isArray(data.links) ? data.links : []);
        statusKind.value = "success";
        statusMessage.value = tr("设置已保存", "Settings saved");
    } catch (e: unknown) {
        statusKind.value = "error";
        statusMessage.value = e instanceof Error ? e.message : tr("保存失败", "Failed to save");
    } finally {
        saving.value = false;
    }
}

onMounted(() => {
    void loadSettings();
});
</script>

<template>
    <ExtensionSettingsShell
        :loading="loading"
        :saving="saving"
        :error="error"
        :dirty="dirty"
        :save-disabled="corrupt"
        :status-message="statusMessage"
        :status-kind="statusKind"
        @retry="loadSettings"
        @save="saveSettings"
    >
        <div
            v-if="corrupt"
            class="alert alert-warning alert-soft text-xs flex items-start gap-2"
        >
            <ExclamationTriangleIcon class="h-4 w-4 shrink-0 mt-0.5" />
            <span class="break-words">
                {{
                    corruptError
                        || tr(
                            "外部链接文件损坏，已阻止覆盖保存以保护原始数据。",
                            "External links file is corrupted. Saving is disabled to protect original data.",
                        )
                }}
            </span>
        </div>

        <p class="text-xs text-base-content/60 leading-relaxed">
            {{
                tr(
                    "侧边栏「外部链接」悬浮菜单展示的链接清单。「添加」「删除」即时生效；卡片内改名/改 URL 后点底部「保存」统一生效。",
                    "Links shown in the sidebar External Links menu. Add and delete apply immediately; click Save after editing existing entries inline.",
                )
            }}
        </p>

        <!-- 新增链接卡片 -->
        <div class="rounded-xl border border-base-300 bg-base-200/40 p-3 space-y-2">
            <div class="text-xs font-medium text-base-content/75">
                {{ tr("新增链接", "Add Link") }}
            </div>
            <div class="flex flex-col sm:flex-row gap-2 sm:items-end">
                <label class="flex flex-col gap-1 sm:w-2/5">
                    <span class="text-[11px] text-base-content/60">{{ tr("名称（可留空）", "Name (optional)") }}</span>
                    <input
                        v-model="newName"
                        type="text"
                        class="input input-bordered input-sm w-full"
                        :disabled="corrupt || adding"
                        :placeholder="tr('如：文档', 'e.g. Docs')"
                    />
                </label>
                <label class="flex flex-col gap-1 flex-1 min-w-0">
                    <span class="text-[11px] text-base-content/60">{{ tr("URL（http/https）", "URL (http/https)") }}</span>
                    <input
                        v-model="newUrl"
                        type="url"
                        class="input input-bordered input-sm w-full font-mono text-xs"
                        :disabled="corrupt || adding"
                        placeholder="https://example.com"
                        @keydown.enter.prevent="addLink"
                    />
                </label>
                <button
                    type="button"
                    class="btn btn-primary btn-sm shrink-0 gap-1"
                    :disabled="corrupt || adding"
                    @click="addLink"
                >
                    <span v-if="adding" class="loading loading-spinner loading-xs" />
                    <PlusIcon v-else class="h-3.5 w-3.5" />
                    <span>{{ tr("添加", "Add") }}</span>
                </button>
            </div>
        </div>

        <!-- 已有链接列表 -->
        <div v-if="items.length === 0" class="rounded-xl border border-dashed border-base-300 p-6 text-center text-xs text-base-content/60">
            {{ tr("暂无链接，在上方填写名称与 URL 后点「添加」。", "No links yet. Fill in name and URL above and click Add.") }}
        </div>
        <div v-else class="space-y-2.5">
            <div
                v-for="link in items"
                :key="link.id"
                class="rounded-xl border border-base-300 bg-base-200/40 p-3 space-y-2"
            >
                <label class="flex flex-col gap-1 w-full">
                    <span class="text-[11px] text-base-content/60">{{ tr("名称", "Name") }}</span>
                    <input
                        v-model="link.name"
                        type="text"
                        class="input input-bordered input-sm w-full"
                        :disabled="corrupt"
                    />
                </label>
                <div class="flex items-end gap-2">
                    <label class="flex flex-col gap-1 flex-1 min-w-0">
                        <span class="text-[11px] text-base-content/60">URL</span>
                        <input
                            v-model="link.url"
                            type="url"
                            class="input input-bordered input-sm w-full font-mono text-xs"
                            :disabled="corrupt"
                        />
                    </label>
                    <button
                        type="button"
                        class="btn btn-ghost btn-sm text-error/80 hover:text-error shrink-0 gap-1"
                        :disabled="corrupt || deletingId !== null"
                        :title="tr('删除', 'Delete')"
                        @click="deleteLink(link.id)"
                    >
                        <span v-if="deletingId === link.id" class="loading loading-spinner loading-xs" />
                        <TrashIcon v-else class="h-4 w-4" />
                        <span class="hidden sm:inline">{{ tr("删除", "Delete") }}</span>
                    </button>
                </div>
            </div>
        </div>
    </ExtensionSettingsShell>
</template>
