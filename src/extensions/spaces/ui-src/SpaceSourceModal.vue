<script setup lang="ts">
import { computed, onMounted, ref, watch } from "vue";
import { pickLocaleText, useHostContext } from "@seedagent/sdk/ui";
import type { SpaceDetail } from "./spaces-shared";
import SpaceHistoryPanel from "./SpaceHistoryPanel.vue";

const props = defineProps<{
    appId: string;
}>();

const ctx = useHostContext();
const t = (zh: string, en: string) => pickLocaleText(ctx.locale, { zh, en });

const tab = ref<"html" | "manifest" | "data" | "history">("html");
const loading = ref(true);
const saving = ref(false);
const htmlText = ref("");
const manifestText = ref("");
const historyRestoring = ref(false);
const originalHtml = ref("");
const originalManifest = ref("");
const dirty = computed(() => htmlText.value !== originalHtml.value || manifestText.value !== originalManifest.value);
const loadedRevision = ref<number | null>(null);
const dataSnapshot = ref<Record<string, unknown>>({});
const dataLoading = ref(false);
const dataLoaded = ref(false);

async function load() {
    loading.value = true;
    try {
        const detail = await ctx.api.ext<SpaceDetail>(`/apps/${encodeURIComponent(props.appId)}`, { silent: true });
        loadedRevision.value = detail.manifest.revision ?? null;
        htmlText.value = detail.html;
        manifestText.value = JSON.stringify(detail.manifest, null, 2);
        originalHtml.value = htmlText.value;
        originalManifest.value = manifestText.value;
    } catch (err: any) {
        ctx.ui.toast.error(err?.message || String(err));
    } finally {
        loading.value = false;
    }
}

async function loadData() {
    if (dataLoaded.value || dataLoading.value) return;
    dataLoading.value = true;
    try {
        const detail = await ctx.api.ext<SpaceDetail>(`/apps/${encodeURIComponent(props.appId)}`, { silent: true });
        const dataMap: Record<string, unknown> = {};
        const kvRes = await ctx.api.ext<{ kv: Record<string, unknown> }>(
            `/apps/${encodeURIComponent(props.appId)}/kv`,
            { silent: true },
        );
        dataMap._kv = kvRes.kv ?? {};
        for (const col of Object.keys(detail.collectionCounts ?? {})) {
            const colRes = await ctx.api.ext<{ records: unknown[] }>(
                `/apps/${encodeURIComponent(props.appId)}/db/${encodeURIComponent(col)}`,
                { silent: true },
            );
            dataMap[col] = colRes.records ?? [];
        }
        dataSnapshot.value = dataMap;
        dataLoaded.value = true;
    } catch (err: any) {
        ctx.ui.toast.error(err?.message || String(err));
    } finally {
        dataLoading.value = false;
    }
}

watch(tab, (current) => { if (current === "data") void loadData(); });

async function save() {
    if (saving.value || historyRestoring.value || loading.value || loadedRevision.value === null || (tab.value !== "html" && tab.value !== "manifest")) return;
    saving.value = true;
    try {
        if (tab.value === "html") {
            await ctx.api.ext(`/apps/${encodeURIComponent(props.appId)}`, {
                method: "PATCH",
                body: {
                    expectedRevision: loadedRevision.value,
                    html: htmlText.value,
                },
                silent: true,
            });
        } else if (tab.value === "manifest") {
            const parsed = JSON.parse(manifestText.value);
            if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
                throw new Error(t("manifest.json 必须是 JSON 对象", "manifest.json must be a JSON object"));
            }
            await ctx.api.ext(`/apps/${encodeURIComponent(props.appId)}`, {
                method: "PATCH",
                body: {
                    expectedRevision: loadedRevision.value,
                    name: parsed.name,
                    icon: parsed.icon ?? null,
                    description: parsed.description ?? null,
                    pinned: parsed.pinned,
                    collections: parsed.collections ?? null,
                    aiGuide: parsed.aiGuide ?? null,
                },
                silent: true,
            });
        }
        ctx.ui.toast.success(t("已保存", "Saved"));
        ctx.ui.closeSelf?.();
    } catch (err: any) {
        ctx.ui.toast.error(err?.message || String(err));
    } finally {
        saving.value = false;
    }
}

function onRestored() {
    ctx.ui.toast.success(t("页面版本已恢复", "Page version restored"));
    ctx.ui.closeSelf?.();
}

onMounted(load);
</script>

<template>
    <div class="flex flex-col gap-3 h-[68vh] min-h-0">
        <div class="flex flex-wrap items-center justify-between gap-2 shrink-0">
            <div class="join">
                <button
                    type="button"
                    class="btn btn-xs join-item"
                    :class="tab === 'html' ? 'btn-primary' : 'btn-ghost'"
                    :disabled="saving || historyRestoring"
                    @click="tab = 'html'"
                    title="index.html"
                >
                    <span class="hidden sm:inline">index.html</span><span class="sm:hidden">HTML</span>
                </button>
                <button
                    type="button"
                    class="btn btn-xs join-item"
                    :class="tab === 'manifest' ? 'btn-primary' : 'btn-ghost'"
                    :disabled="saving || historyRestoring"
                    @click="tab = 'manifest'"
                    title="manifest.json"
                >
                    <span class="hidden sm:inline">manifest.json</span><span class="sm:hidden">Manifest</span>
                </button>
                <button
                    type="button"
                    class="btn btn-xs join-item"
                    :class="tab === 'data' ? 'btn-primary' : 'btn-ghost'"
                    :disabled="saving || historyRestoring"
                    @click="tab = 'data'"
                >
                    {{ t("数据", "Data") }}
                </button>
                <button type="button" class="btn btn-xs join-item" :class="tab === 'history' ? 'btn-primary' : 'btn-ghost'" :disabled="saving || historyRestoring" @click="tab = 'history'">
                    {{ t("历史", "History") }}
                </button>
            </div>
            <button
                v-if="tab === 'html' || tab === 'manifest'"
                type="button"
                class="btn btn-primary btn-xs"
                :disabled="saving || loading || loadedRevision === null"
                @click="save"
            >
                <span v-if="saving" class="loading loading-spinner loading-xs"></span>
                <span>{{ t("保存", "Save") }}</span>
            </button>
        </div>

        <div v-if="loading || (tab === 'data' && dataLoading)" class="flex-1 flex items-center justify-center">
            <span class="loading loading-spinner loading-md"></span>
        </div>

        <textarea
            v-else-if="tab === 'html'"
            v-model="htmlText"
            spellcheck="false"
            class="textarea textarea-bordered flex-1 w-full font-mono text-xs leading-relaxed resize-none"
        />

        <textarea
            v-else-if="tab === 'manifest'"
            v-model="manifestText"
            spellcheck="false"
            class="textarea textarea-bordered flex-1 w-full font-mono text-xs leading-relaxed resize-none"
        />

        <SpaceHistoryPanel v-else-if="tab === 'history'" :app-id="appId" :dirty="dirty" @busy="historyRestoring = $event" @restored="onRestored" />

        <pre
            v-else
            class="flex-1 overflow-auto rounded-xl bg-base-200 p-3 font-mono text-xs leading-relaxed select-text"
        >{{ JSON.stringify(dataSnapshot, null, 2) }}</pre>
    </div>
</template>
