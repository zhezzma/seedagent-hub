<script setup lang="ts">
import { computed, onMounted, ref } from "vue";
import { pickLocaleText, useHostContext, type HostModelGroup } from "@seedagent/sdk/ui";
import ExtensionSettingsShell from "../../../shared/ui/ExtensionSettingsShell.vue";
import SessionModelOverrideField from "../../../shared/ui/SessionModelOverrideField.vue";
import VendorInstallCard from "../../../shared/ui/VendorInstallCard.vue";
import type { OpenCodeReviewSettingsPayload } from "../settings-routes.js";

const ctx = useHostContext();
const tr = (zh: string, en: string) => pickLocaleText(ctx.locale, { zh, en });

const loading = ref(true);
const saving = ref(false);
const error = ref("");
const statusMessage = ref("");
const statusKind = ref<"info" | "success" | "error" | "warning">("info");

type TabId = "general" | "tuning" | "scan";
const activeTab = ref<TabId>("general");

const limits = ref({
    defaultTimeoutMinutes: 15,
    maxTimeoutMinutes: 120,
    defaultConcurrency: 2,
    maxConcurrency: 32,
});

const timeoutMinutes = ref("15");
const reviewModel = ref("");
const modelGroups = ref<HostModelGroup[]>([]);

const concurrency = ref("2");
const maxGitProcs = ref("");
const maxTokens = ref("");
const maxTokensBudget = ref("");
const maxTools = ref("");
const budgetMinutes = ref("");
const exclude = ref("");
const ruleFile = ref("");
const noFilter = ref(false);

const batch = ref("default");
const noPlan = ref(false);
const noDedup = ref(false);
const noSummary = ref(false);

const savedSnapshot = ref("");

function snapshot(): string {
    return JSON.stringify({
        timeoutMinutes: String(timeoutMinutes.value ?? "").trim(),
        reviewModel: reviewModel.value,
        concurrency: String(concurrency.value ?? "").trim(),
        maxGitProcs: String(maxGitProcs.value ?? "").trim(),
        maxTokens: String(maxTokens.value ?? "").trim(),
        maxTokensBudget: String(maxTokensBudget.value ?? "").trim(),
        maxTools: String(maxTools.value ?? "").trim(),
        budgetMinutes: String(budgetMinutes.value ?? "").trim(),
        exclude: exclude.value,
        ruleFile: ruleFile.value,
        noFilter: noFilter.value,
        batch: batch.value,
        noPlan: noPlan.value,
        noDedup: noDedup.value,
        noSummary: noSummary.value,
    });
}

const dirty = computed(() => !loading.value && snapshot() !== savedSnapshot.value);

const batchOptions = computed(() => [
    { value: "default", label: tr("跟随 ocr 默认", "OCR default") },
    { value: "none", label: tr("不分批", "None") },
    { value: "by-language", label: tr("按语言", "By language") },
    { value: "by-directory", label: tr("按目录", "By directory") },
]);

function applyPayload(data: OpenCodeReviewSettingsPayload) {
    limits.value = data.limits;
    timeoutMinutes.value = String(data.timeoutMinutes);
    reviewModel.value = data.useSessionModel ? "" : data.reviewModel;
    modelGroups.value = data.modelGroups;
    concurrency.value = String(data.concurrency);
    maxGitProcs.value = data.maxGitProcs;
    maxTokens.value = data.maxTokens;
    maxTokensBudget.value = data.maxTokensBudget;
    maxTools.value = data.maxTools;
    budgetMinutes.value = data.budgetMinutes;
    exclude.value = data.exclude;
    ruleFile.value = data.ruleFile;
    noFilter.value = data.noFilter;
    batch.value = data.batch;
    noPlan.value = data.noPlan;
    noDedup.value = data.noDedup;
    noSummary.value = data.noSummary;
    savedSnapshot.value = snapshot();
}

async function loadSettings() {
    loading.value = true;
    error.value = "";
    statusMessage.value = "";
    try {
        const data = await ctx.api.ext<OpenCodeReviewSettingsPayload>("/settings", { silent: true });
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
        const updated = await ctx.api.ext<OpenCodeReviewSettingsPayload>("/settings", {
            method: "PUT",
            body: {
                timeoutMinutes: String(timeoutMinutes.value ?? "").trim(),
                useSessionModel: !reviewModel.value,
                reviewModel: reviewModel.value,
                concurrency: String(concurrency.value ?? "").trim(),
                maxGitProcs: String(maxGitProcs.value ?? "").trim(),
                maxTokens: String(maxTokens.value ?? "").trim(),
                maxTokensBudget: String(maxTokensBudget.value ?? "").trim(),
                maxTools: String(maxTools.value ?? "").trim(),
                budgetMinutes: String(budgetMinutes.value ?? "").trim(),
                exclude: exclude.value,
                ruleFile: ruleFile.value,
                noFilter: noFilter.value,
                batch: batch.value,
                noPlan: noPlan.value,
                noDedup: noDedup.value,
                noSummary: noSummary.value,
            },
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
            <!-- 依赖安装卡片 -->
            <VendorInstallCard
                endpoint-prefix="/vendor"
                :title="tr('OpenCodeReview 运行时（ocr CLI）', 'OpenCodeReview Runtime (ocr CLI)')"
            />

            <!-- 分页 Tabs -->
            <div role="tablist" class="tabs tabs-box tabs-sm w-fit">
                <button
                    type="button"
                    role="tab"
                    class="tab"
                    :class="{ 'tab-active': activeTab === 'general' }"
                    @click="activeTab = 'general'"
                >
                    {{ tr("基本与模型", "General & Model") }}
                </button>
                <button
                    type="button"
                    role="tab"
                    class="tab"
                    :class="{ 'tab-active': activeTab === 'tuning' }"
                    @click="activeTab = 'tuning'"
                >
                    {{ tr("调优参数", "Tuning") }}
                </button>
                <button
                    type="button"
                    role="tab"
                    class="tab"
                    :class="{ 'tab-active': activeTab === 'scan' }"
                    @click="activeTab = 'scan'"
                >
                    {{ tr("全库扫描 (scan)", "Full Scan (scan)") }}
                </button>
            </div>

            <!-- 基本与模型 -->
            <div
                v-show="activeTab === 'general'"
                class="rounded-box border border-base-300 bg-base-200/40 p-4 flex flex-col gap-4"
            >
                <label class="flex flex-col gap-1.5">
                    <span class="text-xs font-medium text-base-content/85">
                        {{ tr("超时（分钟）", "Timeout (minutes)") }}
                    </span>
                    <input
                        v-model="timeoutMinutes"
                        type="number"
                        min="1"
                        :max="limits.maxTimeoutMinutes"
                        class="input input-bordered input-sm w-full"
                        :disabled="saving"
                    />
                    <span class="text-xs text-base-content/60">
                        {{ tr(
                            `单次审查的兜底超时（${limits.defaultTimeoutMinutes}~${limits.maxTimeoutMinutes}）；保存后即时生效，无需重启会话。`,
                            `Safety timeout per review (${limits.defaultTimeoutMinutes}–${limits.maxTimeoutMinutes} min); applies immediately.`,
                        ) }}
                    </span>
                </label>

                <div class="border-t border-base-300/60 pt-3">
                    <SessionModelOverrideField
                        v-model="reviewModel"
                        :models="modelGroups"
                        :label="tr('审查模型', 'Review model')"
                        :empty-label="tr('使用当前 session 模型（默认）', 'Use current session model (default)')"
                        :hint="tr(
                            '默认跟随当前会话模型；也可指定独立审查模型。',
                            'Defaults to the current session model; or choose a dedicated review model.',
                        )"
                        :disabled="saving"
                    />
                </div>
            </div>

            <!-- 调优参数 -->
            <div
                v-show="activeTab === 'tuning'"
                class="rounded-box border border-base-300 bg-base-200/40 p-4 flex flex-col gap-3.5"
            >
                <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <label class="flex flex-col gap-1">
                        <span class="text-xs font-medium text-base-content/85">
                            {{ tr(`并发数（1~${limits.maxConcurrency}）`, `Concurrency (1–${limits.maxConcurrency})`) }}
                        </span>
                        <input v-model="concurrency" type="number" min="1" :max="limits.maxConcurrency" class="input input-bordered input-sm w-full" :disabled="saving" />
                    </label>

                    <label class="flex flex-col gap-1">
                        <span class="text-xs font-medium text-base-content/85">
                            {{ tr("Git 并发进程数（默认 16）", "Git concurrency (default 16)") }}
                        </span>
                        <input v-model="maxGitProcs" type="number" min="1" class="input input-bordered input-sm w-full" :placeholder="tr('留空使用默认', 'Default')" :disabled="saving" />
                    </label>

                    <label class="flex flex-col gap-1">
                        <span class="text-xs font-medium text-base-content/85">
                            {{ tr("单组 token 上限", "Max tokens per batch") }}
                        </span>
                        <input v-model="maxTokens" type="number" min="1" class="input input-bordered input-sm w-full" :placeholder="tr('留空 = ocr 模板', 'OCR template')" :disabled="saving" />
                    </label>

                    <label class="flex flex-col gap-1">
                        <span class="text-xs font-medium text-base-content/85">
                            {{ tr("总 token 预算", "Total token budget") }}
                        </span>
                        <input v-model="maxTokensBudget" type="number" min="1" class="input input-bordered input-sm w-full" :placeholder="tr('默认不限', 'Unlimited')" :disabled="saving" />
                    </label>

                    <label class="flex flex-col gap-1">
                        <span class="text-xs font-medium text-base-content/85">
                            {{ tr("工具轮数上限", "Max tool rounds") }}
                        </span>
                        <input v-model="maxTools" type="number" min="1" class="input input-bordered input-sm w-full" :placeholder="tr('留空 = ocr 模板', 'OCR template')" :disabled="saving" />
                    </label>

                    <label class="flex flex-col gap-1">
                        <span class="text-xs font-medium text-base-content/85">
                            {{ tr("审查预算（分钟，默认 15）", "Review budget (min, default 15)") }}
                        </span>
                        <input v-model="budgetMinutes" type="number" min="1" class="input input-bordered input-sm w-full" :placeholder="tr('留空使用默认', 'Default')" :disabled="saving" />
                    </label>
                </div>

                <label class="flex flex-col gap-1">
                    <span class="text-xs font-medium text-base-content/85">
                        {{ tr("排除模式（--exclude）", "Exclude patterns (--exclude)") }}
                    </span>
                    <input v-model="exclude" type="text" class="input input-bordered input-sm w-full font-mono" placeholder="**/generated/*,**/testdata/*" :disabled="saving" />
                </label>

                <label class="flex flex-col gap-1">
                    <span class="text-xs font-medium text-base-content/85">
                        {{ tr("审查规则文件（--rule）", "Rule file path (--rule)") }}
                    </span>
                    <input v-model="ruleFile" type="text" class="input input-bordered input-sm w-full font-mono" placeholder="/rules/team.json" :disabled="saving" />
                </label>

                <label class="flex items-center justify-between gap-3 cursor-pointer pt-1 border-t border-base-300/60">
                    <span class="text-xs text-base-content/85">
                        {{ tr("保留全部评论（跳过 LLM 后过滤，仅 review 生效）", "Keep all comments (skip post-filtering, review only)") }}
                    </span>
                    <input v-model="noFilter" type="checkbox" class="toggle toggle-primary toggle-sm shrink-0" :disabled="saving" />
                </label>

                <p class="text-[11px] text-base-content/55 leading-relaxed">
                    {{ tr(
                        "审查预算必须不超过上方兜底超时，否则部分结果产出前会被工具层终止。各可选字段留空即跟随 ocr 内置默认。",
                        "Review budget must not exceed timeout above. Leave optional fields empty to follow ocr defaults.",
                    ) }}
                </p>
            </div>

            <!-- 全库扫描 -->
            <div
                v-show="activeTab === 'scan'"
                class="rounded-box border border-base-300 bg-base-200/40 p-4 flex flex-col gap-3.5"
            >
                <div class="flex flex-col gap-1.5">
                    <span class="text-xs font-medium text-base-content/85">
                        {{ tr("批处理策略", "Batch strategy") }}
                    </span>
                    <div class="flex flex-wrap gap-1.5">
                        <button
                            v-for="opt in batchOptions"
                            :key="opt.value"
                            type="button"
                            class="btn btn-xs"
                            :class="batch === opt.value ? 'btn-primary' : 'btn-ghost border border-base-300'"
                            :disabled="saving"
                            @click="batch = opt.value"
                        >
                            {{ opt.label }}
                        </button>
                    </div>
                </div>

                <label class="flex items-center justify-between gap-3 cursor-pointer">
                    <span class="text-xs text-base-content/85">{{ tr("跳过逐文件 PLAN 预处理", "Skip per-file PLAN pass") }}</span>
                    <input v-model="noPlan" type="checkbox" class="checkbox checkbox-primary checkbox-sm shrink-0" :disabled="saving" />
                </label>

                <label class="flex items-center justify-between gap-3 cursor-pointer">
                    <span class="text-xs text-base-content/85">{{ tr("跳过逐批 DEDUP", "Skip per-batch DEDUP") }}</span>
                    <input v-model="noDedup" type="checkbox" class="checkbox checkbox-primary checkbox-sm shrink-0" :disabled="saving" />
                </label>

                <label class="flex items-center justify-between gap-3 cursor-pointer">
                    <span class="text-xs text-base-content/85">{{ tr("跳过收尾项目摘要", "Skip final project summary") }}</span>
                    <input v-model="noSummary" type="checkbox" class="checkbox checkbox-primary checkbox-sm shrink-0" :disabled="saving" />
                </label>

                <p class="text-[11px] text-base-content/55 leading-relaxed border-t border-base-300/60 pt-2">
                    {{ tr(
                        "仅 scan（全库审计）生效：跳过对应预处理/收尾阶段可加速扫描，但可能损失召回。",
                        "Applies to scan mode only: skipping stages speeds up scanning at potential recall cost.",
                    ) }}
                </p>
            </div>
        </div>
    </ExtensionSettingsShell>
</template>
