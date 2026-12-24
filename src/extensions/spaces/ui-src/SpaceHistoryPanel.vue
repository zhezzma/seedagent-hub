<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from "vue";
import { ArrowPathIcon } from "@heroicons/vue/24/outline";
import { pickLocaleText, useHostContext } from "@seedagent/sdk/ui";
import type { SpaceHistory, SpaceVersion } from "../types";
import { assembleHistoryPreview, readHostThemeVars } from "./spaces-shared";

const props = defineProps<{ appId: string; dirty: boolean }>();
const emit = defineEmits<{ restored: []; busy: [value: boolean] }>();
const ctx = useHostContext();
const t = (zh: string, en: string) => pickLocaleText(ctx.locale, { zh, en });
const base = `/apps/${encodeURIComponent(props.appId)}/history`;
const history = ref<SpaceHistory | null>(null);
const version = ref<SpaceVersion | null>(null);
const selected = ref<number | null>(null);
const loading = ref(false);
const previewLoading = ref(false);
const restoring = ref(false);
const error = ref("");
const source = ref(false);
const previewHtml = computed(() => version.value ? assembleHistoryPreview(version.value.html, readHostThemeVars()) : "");
let request = 0;
let previewRequest = 0;
let active = true;

async function selectVersion(revision: number) {
    if (restoring.value) return;
    const seq = ++previewRequest;
    selected.value = revision;
    version.value = null;
    previewLoading.value = true;
    error.value = "";
    try {
        const result = await ctx.api.ext<SpaceVersion>(`${base}/${revision}`, { silent: true });
        if (active && seq === previewRequest) version.value = result;
    } catch (err) {
        if (active && seq === previewRequest) error.value = err instanceof Error ? err.message : String(err);
    } finally {
        if (active && seq === previewRequest) previewLoading.value = false;
    }
}

async function refresh() {
    if (restoring.value) return;
    const seq = ++request;
    previewRequest++;
    const prior = selected.value;
    selected.value = null;
    version.value = null;
    previewLoading.value = false;
    history.value = null;
    loading.value = true;
    error.value = "";
    try {
        const result = await ctx.api.ext<SpaceHistory>(base, { silent: true });
        if (!active || seq !== request) return;
        history.value = result;
        const next = result.versions.find(v => v.revision === prior) ?? result.versions[0];
        if (next) void selectVersion(next.revision);
    } catch (err) {
        if (active && seq === request) error.value = err instanceof Error ? err.message : String(err);
    } finally {
        if (active && seq === request) loading.value = false;
    }
}

async function restore() {
    if (!history.value || !version.value || restoring.value) return;
    const revision = version.value.revision;
    const expectedRevision = history.value.currentRevision;
    restoring.value = true;
    emit("busy", true);
    error.value = "";
    try {
        const confirmed = await ctx.ui.confirm({
            title: t("恢复页面版本", "Restore page version"),
            message: t(
                `恢复版本 ${revision} 的 HTML？当前页面会保留为历史版本，业务数据与元信息不变。${props.dirty ? "未保存的编辑将被舍弃。" : ""}`,
                `Restore the HTML from version ${revision}? The current page will be archived; business data and metadata will stay unchanged.${props.dirty ? " Unsaved edits will be discarded." : ""}`,
            ),
            danger: true,
        });
        if (!confirmed || !active) return;
        await ctx.api.ext(`${base}/${revision}/restore`, {
            method: "POST", body: { expectedRevision }, silent: true,
        });
        if (active) emit("restored");
    } catch (err) {
        if (active) error.value = (err instanceof Error ? err.message : String(err)) + t("。请刷新历史后重试。", ". Refresh history and try again.");
    } finally {
        restoring.value = false;
        if (active) emit("busy", false);
    }
}

onMounted(refresh);
onBeforeUnmount(() => { active = false; request++; previewRequest++; });
</script>

<template>
    <div class="flex flex-col flex-1 min-h-0 gap-2 overflow-hidden">
        <div class="flex items-center justify-between gap-2 shrink-0">
            <div class="min-w-0">
                <p v-if="history" class="text-sm font-medium">{{ t("当前版本", "Current version") }} #{{ history.currentRevision }}</p>
                <p class="text-xs text-base-content/60">{{ t("最多保留最近 12 份修改前的页面版本。", "Keeps the 12 latest page versions.") }}</p>
            </div>
            <button type="button" class="btn btn-ghost btn-xs btn-circle shrink-0" :title="t('刷新历史', 'Refresh history')" :aria-label="t('刷新历史', 'Refresh history')" :disabled="loading || restoring" @click="refresh">
                <ArrowPathIcon class="w-4 h-4" />
            </button>
        </div>
        <p v-if="error" role="alert" class="text-xs text-error shrink-0 break-words">{{ error }}</p>
        <div v-if="loading" class="flex-1 flex items-center justify-center" role="status"><span class="loading loading-spinner loading-sm"></span></div>
        <div v-else-if="history && !history.versions.length" class="flex-1 flex items-center justify-center text-sm text-base-content/60 text-center px-2">
            {{ t("还没有历史版本。页面首次修改后，旧版本将自动保留。", "No history yet. The original page will be archived after its first edit.") }}
        </div>
        <div v-else-if="history" class="flex flex-col sm:flex-row flex-1 min-h-0 overflow-hidden gap-2">
            <div class="flex flex-col max-h-28 sm:max-h-none sm:w-44 sm:shrink-0 overflow-y-auto rounded-lg border border-base-300 p-1 gap-1">
                <button v-for="item in history.versions" :key="item.revision" type="button"
                    class="text-left px-2 py-1.5 rounded-md text-sm hover:bg-base-200 shrink-0" :class="selected === item.revision && 'bg-base-200 font-medium'"
                    :aria-pressed="selected === item.revision" :disabled="restoring" @click="selectVersion(item.revision)">
                    <span class="block">{{ t("版本", "Version") }} #{{ item.revision }}</span>
                    <span class="block text-xs font-normal text-base-content/60" :title="t('归档时间', 'Archived at')">{{ new Date(item.archivedAt).toLocaleString() }}</span>
                </button>
            </div>
            <div class="flex flex-col flex-1 min-h-0 min-w-0 overflow-hidden rounded-lg border border-base-300">
                <div class="flex flex-wrap items-center justify-between gap-1 border-b border-base-300 p-1.5 shrink-0">
                    <div class="join">
                        <button type="button" class="btn btn-xs join-item" :class="!source ? 'btn-primary' : 'btn-ghost'" :aria-pressed="!source" @click="source = false">{{ t("预览", "Preview") }}</button>
                        <button type="button" class="btn btn-xs join-item" :class="source ? 'btn-primary' : 'btn-ghost'" :aria-pressed="source" @click="source = true">{{ t("源码", "Source") }}</button>
                    </div>
                    <button type="button" class="btn btn-xs btn-primary" :disabled="!version || previewLoading || restoring" @click="restore">
                        <span v-if="restoring" class="loading loading-spinner loading-xs"></span>{{ t("恢复此版本", "Restore version") }}
                    </button>
                </div>
                <div v-if="previewLoading" class="flex-1 flex items-center justify-center" role="status"><span class="loading loading-spinner loading-sm"></span></div>
                <template v-else-if="version">
                    <pre v-if="source" class="flex-1 min-h-0 overflow-auto p-2 text-xs font-mono select-text">{{ version.html }}</pre>
                    <template v-else>
                        <p class="text-xs text-base-content/60 px-2 py-1.5 shrink-0">{{ t("静态预览：不执行脚本、不读取业务数据或外链，动态内容可能不显示。", "Static preview: scripts, business data and external links are disabled. Dynamic content may not appear.") }}</p>
                        <iframe sandbox="" referrerpolicy="no-referrer" tabindex="-1" :title="t('历史页面静态预览', 'Static version preview')" :srcdoc="previewHtml" class="flex-1 min-h-0 w-full border-0 pointer-events-none" />
                    </template>
                </template>
            </div>
        </div>
    </div>
</template>
