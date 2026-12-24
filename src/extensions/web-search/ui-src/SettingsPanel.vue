<script setup lang="ts">
import { computed, onMounted, ref } from "vue";
import { pickLocaleText, useHostContext } from "@seedagent/sdk/ui";
import ExtensionSettingsShell from "../../../shared/ui/ExtensionSettingsShell.vue";
import { PROVIDERS, type ProviderId, type SearchMode, type KeenableMode, type SettingsPayload } from "../config.js";

const ctx = useHostContext();
const tr = (zh: string, en: string) => pickLocaleText(ctx.locale, { zh, en });
const labels: Record<ProviderId, string> = { tavily: "Tavily", keenable: "Keenable" };
const loading = ref(true), saving = ref(false), error = ref("");
const status = ref(""), statusKind = ref<"success" | "error">("success");
const saved = ref<SettingsPayload>();
const canEdit = computed(() => saved.value?.canEdit === true);
const mode = ref<SearchMode>("tavily"), keenableMode = ref<KeenableMode>("pro");
const keys = ref<Record<ProviderId, string>>({ tavily: "", keenable: "" });
const clear = ref<Record<ProviderId, boolean>>({ tavily: false, keenable: false });

const keyReady = (provider: ProviderId) => keys.value[provider].trim().length > 0
    || (!clear.value[provider] && !!saved.value?.keyCounts[provider]);
const missing = computed(() => (mode.value === "mixed" ? [...PROVIDERS] : [mode.value])
    .filter(provider => !keyReady(provider)).map(provider => labels[provider]));
const dirty = computed(() => mode.value !== saved.value?.mode || keenableMode.value !== saved.value?.keenableMode
    || PROVIDERS.some(provider => !!keys.value[provider].trim() || clear.value[provider]));

function apply(payload: SettingsPayload) {
    saved.value = payload;
    mode.value = payload.mode;
    keenableMode.value = payload.keenableMode;
    keys.value = { tavily: "", keenable: "" };
    clear.value = { tavily: false, keenable: false };
}
async function loadSettings() {
    loading.value = true;
    error.value = "";
    status.value = "";
    try { apply(await ctx.api.ext<SettingsPayload>("/settings", { silent: true })); }
    catch { error.value = tr("无法读取搜索设置，请检查凭据保护状态后重试。", "Search settings unavailable. Check credential protection and retry."); }
    finally { loading.value = false; }
}
function toggleClear(provider: ProviderId) {
    if(!canEdit.value)return;
    clear.value[provider] = !clear.value[provider];
    keys.value[provider] = "";
}
async function saveSettings() {
    if (saving.value || !canEdit.value || !dirty.value) return;
    saving.value = true;
    status.value = "";
    const patch: Partial<Record<ProviderId, string | null>> = {};
    for (const provider of PROVIDERS) {
        if (keys.value[provider].trim()) patch[provider] = keys.value[provider].trim();
        else if (clear.value[provider]) patch[provider] = null;
    }
    try {
        apply(await ctx.api.ext<SettingsPayload>("/settings", {
            method: "PUT", body: { mode: mode.value, keenableMode: keenableMode.value, apiKeys: patch }, silent: true,
        }));
        statusKind.value = "success";
        status.value = tr("设置已保存", "Settings saved");
    } catch {
        statusKind.value = "error";
        status.value = tr("保存失败，请检查设置或凭据保护状态。", "Save failed. Check settings or credential protection.");
    } finally { saving.value = false; }
}
onMounted(loadSettings);
</script>

<template>
    <ExtensionSettingsShell :loading="loading" :saving="saving" :error="error" :dirty="dirty" :save-disabled="!dirty || !canEdit" :hide-save="!canEdit"
        :status-message="status" :status-kind="statusKind" @retry="loadSettings" @save="saveSettings">
        <p v-if="!canEdit" class="text-xs text-base-content/60">{{ tr("只有服务器所有者可以修改搜索平台和 API Key。", "Only the server owner can change search providers and API keys.") }}</p>
        <div class="flex flex-col gap-2">
            <label for="web-search-mode" class="font-medium">{{ tr("搜索模式", "Search mode") }}</label>
            <select id="web-search-mode" v-model="mode" class="select select-bordered w-full" :disabled="saving || !canEdit">
                <option value="tavily">Tavily</option>
                <option value="keenable">Keenable</option>
                <option value="mixed">{{ tr("混合搜索（Tavily + Keenable）", "Mixed (Tavily + Keenable)") }}</option>
            </select>
            <p class="text-xs text-base-content/60">
                {{ mode === "mixed"
                    ? tr("同时请求两个平台，各计一次请求，合并去重并标注来源。可能产生双平台费用。", "Both providers are queried in parallel and billed separately. Results are merged, deduplicated and attributed.")
                    : tr("只请求当前选择的平台，不会自动切换或重试其他平台。", "Only the selected provider is queried. No automatic retry or fallback.") }}
            </p>
            <p v-if="missing.length" class="text-warning text-xs">
                {{ tr("当前模式缺少 API Key：", "API key required for: ") }}{{ missing.join("、") }}
            </p>
        </div>
        <div v-for="provider in PROVIDERS" :key="provider" class="rounded-lg border border-base-300 p-3 flex flex-col gap-2">
            <div class="flex items-center flex-wrap justify-between gap-2">
                <span class="font-medium">{{ labels[provider] }}</span>
                <span class="text-xs text-base-content/60">
                    {{ clear[provider] ? tr("保存后清除", "Will clear on save")
                        : saved?.keyCounts[provider] ? tr(`已保存 ${saved.keyCounts[provider]} 个 Key`, `${saved.keyCounts[provider]} saved key(s)`)
                        : tr("未配置", "Not configured") }}
                </span>
            </div>
            <label :for="'web-search-key-'+provider" class="text-xs text-base-content/70">API Key</label>
            <div class="flex items-center gap-2">
                <input :id="'web-search-key-'+provider" v-model="keys[provider]" type="password" autocomplete="new-password"
                    class="input input-bordered w-full min-w-0" :disabled="saving || !canEdit"
                    :placeholder="tr('输入新 Key（留空保留原值）','New key (blank keeps existing)')"
                    @input="clear[provider] = false" />
                <button v-if="saved?.keyCounts[provider] && canEdit" type="button" class="btn btn-sm btn-ghost shrink-0" :disabled="saving || !canEdit"
                    @click="toggleClear(provider)">{{ clear[provider] ? tr("撤销","Undo") : tr("清除", "Clear") }}</button>
            </div>
            <p class="text-xs text-base-content/60">{{ tr("多个 Key 用英文冒号分隔，每次随机选用一个。", "Separate multiple keys with a colon; one is selected per request.") }}</p>
            <template v-if="provider === 'keenable'">
                <label for="web-search-keenable-mode" class="text-xs text-base-content/70">{{ tr("Keenable 查询模式", "Keenable search mode") }}</label>
                <select id="web-search-keenable-mode" v-model="keenableMode" class="select select-bordered w-full" :disabled="saving || !canEdit">
                    <option value="pro">{{ tr("Pro（索引搜索）","Pro (indexed search)") }}</option>
                    <option value="realtime">{{ tr("Realtime（实时搜索）","Realtime (live search)") }}</option>
                </select>
            </template>
        </div>
    </ExtensionSettingsShell>
</template>
