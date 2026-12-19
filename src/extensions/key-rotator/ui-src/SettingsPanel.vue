<script setup lang="ts">
import { computed, onMounted, reactive, ref } from "vue";
import { ExclamationTriangleIcon, KeyIcon } from "@heroicons/vue/24/outline";
import { pickLocaleText, useHostContext } from "@seedagent/sdk/ui";
import ExtensionSettingsShell from "../../../shared/ui/ExtensionSettingsShell.vue";

interface KeyStatusSummary {
    masked: string;
    disabled: boolean;
    recoverAt: number | null;
    statusText: string;
}

interface ProviderSettingsEntry {
    id: string;
    keys: string;
    strategy: "round-robin" | "random";
    matchText: string;
    recover: "fixed" | "until-midnight";
    fixedMinutes: number;
    keyStatuses: KeyStatusSummary[];
}

interface KeyRotatorSettingsPayload {
    corrupted: boolean;
    modelsReadable: boolean;
    providers: ProviderSettingsEntry[];
    limits: {
        maxProviders: number;
        maxKeysPerProvider: number;
        maxKeyLength: number;
        maxMatchTextLength: number;
        minFixedMinutes: number;
        maxFixedMinutes: number;
        defaultFixedMinutes: number;
    };
}

interface ProviderDraft {
    keys: string;
    strategy: "round-robin" | "random";
    matchText: string;
    recover: "fixed" | "until-midnight";
    fixedMinutes: string | number;
}

const ctx = useHostContext();
const tr = (zh: string, en: string) => pickLocaleText(ctx.locale, { zh, en });

const loading = ref(true);
const saving = ref(false);
const error = ref("");
const statusMessage = ref("");
const statusKind = ref<"info" | "success" | "error" | "warning">("info");
const corrupted = ref(false);
const modelsReadable = ref(true);
const providers = ref<ProviderSettingsEntry[]>([]);
const limits = ref<KeyRotatorSettingsPayload["limits"]>({
    maxProviders: 1000,
    maxKeysPerProvider: 100,
    maxKeyLength: 4096,
    maxMatchTextLength: 1024,
    minFixedMinutes: 1,
    maxFixedMinutes: 527040,
    defaultFixedMinutes: 30,
});
const selectedProviderId = ref("");
const drafts = reactive<Record<string, ProviderDraft>>({});
const snapshot = ref("");

function serializeDrafts(): string {
    return JSON.stringify(drafts);
}

const dirty = computed(() => !loading.value && snapshot.value !== "" && serializeDrafts() !== snapshot.value);
const locked = computed(() => corrupted.value || !modelsReadable.value);
const selectedEntry = computed(() => providers.value.find((p) => p.id === selectedProviderId.value) ?? null);

function applyPayload(data: KeyRotatorSettingsPayload) {
    corrupted.value = Boolean(data.corrupted);
    modelsReadable.value = data.modelsReadable !== false;
    providers.value = Array.isArray(data.providers) ? data.providers : [];
    if (data.limits) {
        limits.value = data.limits;
    }

    for (const key of Object.keys(drafts)) {
        delete drafts[key];
    }
    for (const entry of providers.value) {
        drafts[entry.id] = {
            keys: entry.keys ?? "",
            strategy: entry.strategy === "random" ? "random" : "round-robin",
            matchText: entry.matchText ?? "",
            recover: entry.recover === "fixed" ? "fixed" : "until-midnight",
            fixedMinutes: entry.fixedMinutes ?? limits.value.defaultFixedMinutes,
        };
    }
    if (!providers.value.some((p) => p.id === selectedProviderId.value)) {
        selectedProviderId.value = providers.value[0]?.id ?? "";
    }
    snapshot.value = serializeDrafts();
}

async function load() {
    loading.value = true;
    error.value = "";
    statusMessage.value = "";
    try {
        const data = await ctx.api.ext<KeyRotatorSettingsPayload>("/settings", { silent: true });
        applyPayload(data);
    } catch (err) {
        error.value = err instanceof Error ? err.message : String(err);
    } finally {
        loading.value = false;
    }
}

async function save() {
    if (saving.value || locked.value) return;
    saving.value = true;
    statusMessage.value = "";
    try {
        const data = await ctx.api.ext<KeyRotatorSettingsPayload>("/settings", {
            method: "PUT",
            body: { providers: drafts },
            silent: true,
        });
        applyPayload(data);
        statusKind.value = "success";
        statusMessage.value = tr("已保存", "Saved");
        ctx.ui.toast.success(tr("Key 轮询设置已保存", "Key rotation settings saved"));
    } catch (err) {
        statusKind.value = "error";
        statusMessage.value = err instanceof Error ? err.message : String(err);
    } finally {
        saving.value = false;
    }
}

onMounted(() => {
    void load();
});
</script>

<template>
    <ExtensionSettingsShell
        :loading="loading"
        :saving="saving"
        :error="error"
        :dirty="dirty"
        :save-disabled="locked"
        :hide-save="providers.length === 0 || locked"
        :status-message="statusMessage"
        :status-kind="statusKind"
        @save="save"
        @retry="load"
    >
        <!-- Corruption lock alert -->
        <div
            v-if="corrupted"
            class="alert alert-error alert-soft flex items-start gap-2 text-xs"
        >
            <ExclamationTriangleIcon class="h-4 w-4 shrink-0 mt-0.5" />
            <span class="break-words">
                {{
                    tr(
                        "当前 <DATA_DIR>/extension-data/key-rotator/key-rotator.json 配置文件损坏或无法读取，保存已被阻止以保护现有 API Key；请先手动修复或备份该文件。",
                        "key-rotator.json is corrupted or unreadable. Saving is locked to protect existing API keys; please repair or back up the file first.",
                    )
                }}
            </span>
        </div>

        <!-- Unreadable models.json lock alert -->
        <div
            v-if="!modelsReadable"
            class="alert alert-warning alert-soft flex items-start gap-2 text-xs"
        >
            <ExclamationTriangleIcon class="h-4 w-4 shrink-0 mt-0.5" />
            <span class="break-words">
                {{
                    tr(
                        "无法读取 models.json 中的提供商列表，为避免误清空轮询配置已锁定保存。",
                        "Unable to read provider list from models.json. Saving is locked to avoid wiping rotation configs.",
                    )
                }}
            </span>
        </div>

        <p class="text-xs text-base-content/70 leading-relaxed">
            {{
                tr(
                    "多 API Key 轮流使用，全部禁用时请求将直接报错直至恢复或手工解禁。keys 用逗号分隔（不支持 ! 开头的命令式写法）；matchText 留空关闭自动禁用（仅对 Agent 会话内请求生效）。仅列出 models.json 中已配置 apiKey 的提供商。",
                    "Rotate across multiple API keys; when all keys are disabled, requests fail immediately until recovery or manual re-enable. Separate keys with commas (no ! command-style prefix). Leave matchText empty to disable auto-disable.",
                )
            }}
        </p>

        <div
            v-if="modelsReadable && providers.length === 0"
            class="rounded-box border border-base-300 bg-base-200/30 p-6 text-center text-xs text-base-content/60"
        >
            {{
                tr(
                    "未检测到可配置轮询的提供商（仅支持 models.json 中有 apiKey 且非 authMode=none 的提供商）。",
                    "No rotation-capable providers found (requires apiKey and authMode !== 'none' in models.json).",
                )
            }}
        </div>

        <template v-else>
            <!-- Provider tabs / chips -->
            <div v-if="providers.length > 1" class="flex flex-wrap items-center gap-1.5">
                <button
                    v-for="entry in providers"
                    :key="entry.id"
                    type="button"
                    class="btn btn-xs gap-1.5"
                    :class="selectedProviderId === entry.id ? 'btn-primary' : 'btn-ghost border border-base-300'"
                    @click="selectedProviderId = entry.id"
                >
                    <span>{{ entry.id }}</span>
                    <span
                        v-if="entry.keyStatuses.length > 0"
                        class="badge badge-xs"
                        :class="selectedProviderId === entry.id ? 'badge-neutral' : 'badge-ghost'"
                    >
                        {{ entry.keyStatuses.length }}
                    </span>
                </button>
            </div>

            <!-- Selected provider card -->
            <section
                v-if="selectedEntry && drafts[selectedEntry.id]"
                class="rounded-box border border-base-300 bg-base-200/30 p-4 flex flex-col gap-3.5"
            >
                <div class="flex flex-wrap items-center justify-between gap-2">
                    <div class="flex items-center gap-2 min-w-0">
                        <KeyIcon class="h-4 w-4 text-base-content/70 shrink-0" />
                        <h3 class="text-sm font-semibold truncate">{{ selectedEntry.id }}</h3>
                    </div>
                    <span class="text-xs text-base-content/60">
                        {{
                            selectedEntry.keyStatuses.length > 0
                                ? tr(`已配置 ${selectedEntry.keyStatuses.length} 个 key`, `${selectedEntry.keyStatuses.length} key(s) configured`)
                                : tr("未配置轮询 key", "No rotation keys")
                        }}
                    </span>
                </div>

                <!-- Key status badges -->
                <div v-if="selectedEntry.keyStatuses.length > 0" class="flex flex-wrap gap-1.5">
                    <span
                        v-for="(ks, idx) in selectedEntry.keyStatuses"
                        :key="`${selectedEntry.id}-ks-${idx}`"
                        class="badge badge-sm font-mono"
                        :class="ks.disabled ? 'badge-error badge-soft' : 'badge-success badge-soft'"
                    >
                        {{ ks.statusText }}
                    </span>
                </div>

                <label class="form-control flex flex-col gap-1">
                    <span class="text-xs text-base-content/75">
                        {{ tr(`keys（逗号分隔，最多 ${limits.maxKeysPerProvider} 个）`, `Keys (comma-separated, max ${limits.maxKeysPerProvider})`) }}
                    </span>
                    <input
                        v-model="drafts[selectedEntry.id]!.keys"
                        type="text"
                        autocomplete="off"
                        class="input input-bordered input-sm w-full font-mono"
                        :disabled="locked"
                        placeholder="sk-xxx, sk-yyy"
                    />
                </label>

                <div class="flex flex-col gap-1.5">
                    <span class="text-xs text-base-content/75">
                        {{ tr("轮询策略", "Rotation strategy") }}
                    </span>
                    <div class="flex flex-wrap gap-2">
                        <button
                            type="button"
                            class="btn btn-xs"
                            :class="drafts[selectedEntry.id]!.strategy === 'round-robin' ? 'btn-primary' : 'btn-ghost border border-base-300'"
                            :disabled="locked"
                            @click="drafts[selectedEntry.id]!.strategy = 'round-robin'"
                        >
                            {{ tr("轮询（按序）", "Round-robin") }}
                        </button>
                        <button
                            type="button"
                            class="btn btn-xs"
                            :class="drafts[selectedEntry.id]!.strategy === 'random' ? 'btn-primary' : 'btn-ghost border border-base-300'"
                            :disabled="locked"
                            @click="drafts[selectedEntry.id]!.strategy = 'random'"
                        >
                            {{ tr("随机", "Random") }}
                        </button>
                    </div>
                </div>

                <label class="form-control flex flex-col gap-1">
                    <span class="text-xs text-base-content/75">
                        {{ tr("自动禁用关键词（错误文本包含时禁用当前 key，留空关闭）", "Auto-disable keyword (leave empty to disable)") }}
                    </span>
                    <input
                        v-model="drafts[selectedEntry.id]!.matchText"
                        type="text"
                        class="input input-bordered input-sm w-full font-mono"
                        :disabled="locked"
                        placeholder="429"
                    />
                </label>

                <div class="grid grid-cols-1 sm:grid-cols-2 gap-3 items-end">
                    <div class="flex flex-col gap-1.5">
                        <span class="text-xs text-base-content/75">
                            {{ tr("解冻方式", "Recovery mode") }}
                        </span>
                        <div class="flex flex-wrap gap-2">
                            <button
                                type="button"
                                class="btn btn-xs"
                                :class="drafts[selectedEntry.id]!.recover === 'fixed' ? 'btn-primary' : 'btn-ghost border border-base-300'"
                                :disabled="locked"
                                @click="drafts[selectedEntry.id]!.recover = 'fixed'"
                            >
                                {{ tr("固定分钟", "Fixed minutes") }}
                            </button>
                            <button
                                type="button"
                                class="btn btn-xs"
                                :class="drafts[selectedEntry.id]!.recover === 'until-midnight' ? 'btn-primary' : 'btn-ghost border border-base-300'"
                                :disabled="locked"
                                @click="drafts[selectedEntry.id]!.recover = 'until-midnight'"
                            >
                                {{ tr("到明天 0 点", "Until midnight") }}
                            </button>
                        </div>
                    </div>

                    <label
                        v-if="drafts[selectedEntry.id]!.recover === 'fixed'"
                        class="form-control flex flex-col gap-1"
                    >
                        <span class="text-xs text-base-content/75">
                            {{
                                tr(
                                    `固定禁用分钟数（${limits.minFixedMinutes}–${limits.maxFixedMinutes}）`,
                                    `Fixed cooldown minutes (${limits.minFixedMinutes}–${limits.maxFixedMinutes})`,
                                )
                            }}
                        </span>
                        <input
                            v-model="drafts[selectedEntry.id]!.fixedMinutes"
                            type="number"
                            :min="limits.minFixedMinutes"
                            :max="limits.maxFixedMinutes"
                            class="input input-bordered input-sm w-full font-mono"
                            :disabled="locked"
                        />
                    </label>
                </div>
            </section>
        </template>
    </ExtensionSettingsShell>
</template>
