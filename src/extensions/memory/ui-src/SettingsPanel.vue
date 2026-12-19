<script setup lang="ts">
import { computed, onMounted, ref } from "vue";
import { pickLocaleText, useHostContext, type HostModelGroup } from "@seedagent/sdk/ui";
import ExtensionSettingsShell from "../../../shared/ui/ExtensionSettingsShell.vue";
import SessionModelOverrideField from "../../../shared/ui/SessionModelOverrideField.vue";
import VendorInstallCard from "../../../shared/ui/VendorInstallCard.vue";
import type { MemorySettingsPayload } from "../settings-routes.js";

const ctx = useHostContext();
const tr = (zh: string, en: string) => pickLocaleText(ctx.locale, { zh, en });

const loading = ref(true);
const saving = ref(false);
const error = ref("");
const statusMessage = ref("");
const statusKind = ref<"info" | "success" | "error" | "warning">("info");

type TabId = "behavior" | "model" | "embedding";
const activeTab = ref<TabId>("behavior");

const limits = ref({
    minEveryN: 1,
    maxEveryN: 50,
    minIdleEvict: 1,
    maxIdleEvict: 120,
    defaultEmbeddingDimensions: 1536,
});

const enabled = ref(true);
const injectContext = ref(true);
const recallStrategy = ref<"keyword" | "hybrid" | "embedding">("keyword");
const everyNConversations = ref("5");
const idleEvictMinutes = ref("10");

const memoryModel = ref("");
const modelGroups = ref<HostModelGroup[]>([]);

const embEnabled = ref(false);
const embBaseUrl = ref("");
const embApiKey = ref("");
const embModel = ref("");
const embDimensions = ref("1536");
const embSendDimensions = ref(true);

const savedSnapshot = ref("");

function snapshot(): string {
    return JSON.stringify({
        enabled: enabled.value,
        injectContext: injectContext.value,
        recallStrategy: recallStrategy.value,
        everyNConversations: String(everyNConversations.value ?? "").trim(),
        idleEvictMinutes: String(idleEvictMinutes.value ?? "").trim(),
        memoryModel: memoryModel.value,
        embEnabled: embEnabled.value,
        embBaseUrl: embBaseUrl.value,
        embApiKey: embApiKey.value,
        embModel: embModel.value,
        embDimensions: String(embDimensions.value ?? "").trim(),
        embSendDimensions: embSendDimensions.value,
    });
}

const dirty = computed(() => !loading.value && snapshot() !== savedSnapshot.value);

const strategyOptions = computed(() => [
    {
        value: "keyword" as const,
        label: tr("纯本地关键词（FTS5，零额外依赖）", "Keyword only (FTS5, no extra deps)"),
    },
    {
        value: "hybrid" as const,
        label: tr("混合检索（FTS5 + 远程向量 RRF）", "Hybrid (FTS5 + remote vector RRF)"),
    },
    {
        value: "embedding" as const,
        label: tr("纯向量检索（需配置远程 Embedding）", "Vector only (remote Embedding)"),
    },
]);

function applyPayload(data: MemorySettingsPayload) {
    limits.value = data.limits;
    enabled.value = data.enabled;
    injectContext.value = data.injectContext;
    recallStrategy.value = data.recallStrategy;
    everyNConversations.value = data.everyNConversations;
    idleEvictMinutes.value = data.idleEvictMinutes;
    memoryModel.value = data.useSessionModel ? "" : data.memoryModel;
    modelGroups.value = data.modelGroups;
    embEnabled.value = data.embedding.enabled;
    embBaseUrl.value = data.embedding.baseUrl;
    embApiKey.value = data.embedding.apiKey;
    embModel.value = data.embedding.model;
    embDimensions.value = data.embedding.dimensions;
    embSendDimensions.value = data.embedding.sendDimensions;
    savedSnapshot.value = snapshot();
}

async function loadSettings() {
    loading.value = true;
    error.value = "";
    statusMessage.value = "";
    try {
        const data = await ctx.api.ext<MemorySettingsPayload>("/settings", { silent: true });
        applyPayload(data);
    } catch (e) {
        error.value = e instanceof Error ? e.message : String(e);
    } finally {
        loading.value = false;
    }
}

async function saveSettings() {
    saving.value = true;
    statusMessage.value = "";
    try {
        const body: Record<string, unknown> = {
            enabled: enabled.value,
            injectContext: injectContext.value,
            recallStrategy: recallStrategy.value,
            everyNConversations: String(everyNConversations.value ?? "").trim(),
            idleEvictMinutes: String(idleEvictMinutes.value ?? "").trim(),
            useSessionModel: !memoryModel.value,
            memoryModel: memoryModel.value,
            embedding: embEnabled.value
                ? {
                    enabled: true,
                    baseUrl: embBaseUrl.value,
                    apiKey: embApiKey.value,
                    model: embModel.value,
                    dimensions: String(embDimensions.value ?? "").trim(),
                    sendDimensions: embSendDimensions.value,
                }
                : { enabled: false },
        };
        const updated = await ctx.api.ext<MemorySettingsPayload>("/settings", {
            method: "PUT",
            body,
            silent: true,
        });
        applyPayload(updated);
        statusKind.value = "success";
        statusMessage.value = tr("设置已保存", "Settings saved");
    } catch (e) {
        statusKind.value = "error";
        statusMessage.value = e instanceof Error ? e.message : String(e);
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
        :status-message="statusMessage"
        :status-kind="statusKind"
        @save="saveSettings"
        @retry="loadSettings"
    >
        <div class="flex flex-col gap-4">
            <!-- 引擎安装卡片 -->
            <VendorInstallCard
                endpoint-prefix="/vendor"
                :title="tr('记忆引擎（TencentDB Agent Memory）', 'Memory Engine (TencentDB Agent Memory)')"
                :hint="tr(
                    '存储布局：白盒画像与场景块（persona.md / scene_blocks/*.md）保存在每个 agent 目录下的 memory/；数据库索引与运行态隔离在 extension-data/memory/。',
                    'Storage: whitebox persona & scenes live in <agentDir>/memory/; SQLite index & runtime stay isolated in extension-data/memory/.',
                )"
            />

            <!-- 分页 Tabs -->
            <div role="tablist" class="tabs tabs-box tabs-sm w-fit">
                <button
                    type="button"
                    role="tab"
                    class="tab"
                    :class="{ 'tab-active': activeTab === 'behavior' }"
                    @click="activeTab = 'behavior'"
                >
                    {{ tr("捕获与检索", "Capture & Recall") }}
                </button>
                <button
                    type="button"
                    role="tab"
                    class="tab"
                    :class="{ 'tab-active': activeTab === 'model' }"
                    @click="activeTab = 'model'"
                >
                    {{ tr("记忆模型", "Memory Model") }}
                </button>
                <button
                    type="button"
                    role="tab"
                    class="tab"
                    :class="{ 'tab-active': activeTab === 'embedding' }"
                    @click="activeTab = 'embedding'"
                >
                    {{ tr("远程 Embedding", "Remote Embedding") }}
                </button>
            </div>

            <!-- 捕获与检索 -->
            <div
                v-show="activeTab === 'behavior'"
                class="rounded-box border border-base-300 bg-base-200/40 p-4 flex flex-col gap-4"
            >
                <label class="flex items-center justify-between gap-3 cursor-pointer">
                    <span class="text-xs text-base-content/85">
                        {{ tr(
                            "启用自动记忆沉淀（对话结束后异步记录 L0 并提炼 L1/L2/L3）",
                            "Enable automatic memory capture (L0 → L1/L2/L3 after turns)",
                        ) }}
                    </span>
                    <input v-model="enabled" type="checkbox" class="toggle toggle-primary toggle-sm shrink-0" :disabled="saving" />
                </label>

                <label class="flex items-center justify-between gap-3 cursor-pointer">
                    <span class="text-xs text-base-content/85">
                        {{ tr(
                            "会话启动自动注入画像与场景索引（会话期冻结以保护前缀缓存）",
                            "Inject persona & scene index on session start (frozen per session)",
                        ) }}
                    </span>
                    <input v-model="injectContext" type="checkbox" class="toggle toggle-primary toggle-sm shrink-0" :disabled="saving" />
                </label>

                <div class="flex flex-col gap-1.5 border-t border-base-300/60 pt-3">
                    <span class="text-xs font-medium text-base-content/85">
                        {{ tr("检索策略", "Recall strategy") }}
                    </span>
                    <div class="flex flex-wrap gap-1.5">
                        <button
                            v-for="opt in strategyOptions"
                            :key="opt.value"
                            type="button"
                            class="btn btn-xs"
                            :class="recallStrategy === opt.value ? 'btn-primary' : 'btn-ghost border border-base-300'"
                            :disabled="saving"
                            @click="recallStrategy = opt.value"
                        >
                            {{ opt.label }}
                        </button>
                    </div>
                </div>

                <div class="grid grid-cols-1 sm:grid-cols-2 gap-3 border-t border-base-300/60 pt-3">
                    <label class="flex flex-col gap-1">
                        <span class="text-xs font-medium text-base-content/85">
                            {{ tr(
                                `L1 提炼触发间隔（${limits.minEveryN}–${limits.maxEveryN} 轮）`,
                                `L1 extraction interval (${limits.minEveryN}–${limits.maxEveryN} turns)`,
                            ) }}
                        </span>
                        <input v-model="everyNConversations" type="number" :min="limits.minEveryN" :max="limits.maxEveryN" class="input input-bordered input-sm w-full" :disabled="saving" />
                    </label>

                    <label class="flex flex-col gap-1">
                        <span class="text-xs font-medium text-base-content/85">
                            {{ tr(
                                `空闲内存回收时间（${limits.minIdleEvict}–${limits.maxIdleEvict} 分钟）`,
                                `Idle eviction (${limits.minIdleEvict}–${limits.maxIdleEvict} min)`,
                            ) }}
                        </span>
                        <input v-model="idleEvictMinutes" type="number" :min="limits.minIdleEvict" :max="limits.maxIdleEvict" class="input input-bordered input-sm w-full" :disabled="saving" />
                    </label>
                </div>
            </div>

            <!-- 记忆模型 -->
            <div
                v-show="activeTab === 'model'"
                class="rounded-box border border-base-300 bg-base-200/40 p-4 flex flex-col gap-3"
            >
                <SessionModelOverrideField
                    v-model="memoryModel"
                    :models="modelGroups"
                    :label="tr('记忆提取与画像模型', 'Extraction & persona model')"
                    :empty-label="tr('使用当前 session 模型（默认）', 'Use current session model (default)')"
                    :hint="tr(
                        '默认跟随当前会话模型；也可指定独立记忆提取模型。',
                        'Defaults to the current session model; or choose a dedicated memory model.',
                    )"
                    :disabled="saving"
                />
            </div>

            <!-- 远程 Embedding -->
            <div
                v-show="activeTab === 'embedding'"
                class="rounded-box border border-base-300 bg-base-200/40 p-4 flex flex-col gap-3.5"
            >
                <label class="flex items-center justify-between gap-3 cursor-pointer">
                    <span class="text-xs font-medium text-base-content/85">
                        {{ tr(
                            "启用远程 OpenAI 兼容 Embedding 服务（hybrid / embedding 策略必填）",
                            "Enable remote OpenAI-compatible Embedding (required for hybrid/embedding)",
                        ) }}
                    </span>
                    <input v-model="embEnabled" type="checkbox" class="toggle toggle-primary toggle-sm shrink-0" :disabled="saving" />
                </label>

                <div v-if="embEnabled" class="flex flex-col gap-3 border-t border-base-300/60 pt-3">
                    <label class="flex flex-col gap-1">
                        <span class="text-xs font-medium text-base-content/85">
                            {{ tr("Embedding Base URL（如 https://api.openai.com/v1）", "Embedding Base URL") }}
                        </span>
                        <input v-model="embBaseUrl" type="url" class="input input-bordered input-sm w-full" placeholder="https://api.openai.com/v1" :disabled="saving" />
                    </label>

                    <label class="flex flex-col gap-1">
                        <span class="text-xs font-medium text-base-content/85">
                            {{ tr("Embedding API Key", "Embedding API Key") }}
                        </span>
                        <input v-model="embApiKey" type="password" autocomplete="off" class="input input-bordered input-sm w-full font-mono" :disabled="saving" />
                    </label>

                    <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
                        <label class="flex flex-col gap-1">
                            <span class="text-xs font-medium text-base-content/85">
                                {{ tr("Embedding 模型名", "Embedding model name") }}
                            </span>
                            <input v-model="embModel" type="text" class="input input-bordered input-sm w-full font-mono" placeholder="text-embedding-3-small" :disabled="saving" />
                        </label>

                        <label class="flex flex-col gap-1">
                            <span class="text-xs font-medium text-base-content/85">
                                {{ tr(`向量维度（64–8192，默认 ${limits.defaultEmbeddingDimensions}）`, `Dimensions (64–8192, default ${limits.defaultEmbeddingDimensions})`) }}
                            </span>
                            <input v-model="embDimensions" type="number" min="64" max="8192" class="input input-bordered input-sm w-full" :disabled="saving" />
                        </label>
                    </div>

                    <label class="flex items-center justify-between gap-3 cursor-pointer">
                        <span class="text-xs text-base-content/85">
                            {{ tr(
                                "请求体携带 dimensions 参数（BGE-M3 等非 Matryoshka 模型请关闭）",
                                "Send dimensions field in request (disable for non-Matryoshka models like BGE-M3)",
                            ) }}
                        </span>
                        <input v-model="embSendDimensions" type="checkbox" class="checkbox checkbox-primary checkbox-sm shrink-0" :disabled="saving" />
                    </label>
                </div>

                <p v-else class="text-[11px] text-base-content/55">
                    {{ tr(
                        "关闭远程 Embedding 时仅保存启用状态为关闭，已填写的 URL/密钥/模型/维度会保留以便随时恢复。",
                        "Disabling keeps previously saved URL, key, model, and dimensions intact.",
                    ) }}
                </p>
            </div>
        </div>
    </ExtensionSettingsShell>
</template>
