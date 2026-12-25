<script setup lang="ts">
import { computed, onMounted, ref } from "vue";
import { pickLocaleText, useHostContext } from "@seedagent/sdk/ui";
import ExtensionSettingsShell from "../../../shared/ui/ExtensionSettingsShell.vue";

import ModelPoolEditor from "./ModelPoolEditor.vue";
import { firstIncompleteRow, newPoolRow, serializeRows, type PoolDraft } from "./model-pool-editor";
import type { PoolCatalog, PoolSettings } from "../model-pool-types";

type BackgroundDeliveryMode = "steer" | "followUp";

interface MountableExtension {
    id: string;
    name: string;
}

interface SubagentSettingsPayload extends PoolCatalog, PoolSettings {
    availableExtensions: MountableExtension[];
    defaultExtensions: string[];
    backgroundDeliveryMode: BackgroundDeliveryMode;
    stallTimeoutMinutes: number | null;
    defaultStallTimeoutMinutes: number;
}

const ctx = useHostContext();
const tr = (zh: string, en: string) => pickLocaleText(ctx.locale, { zh, en });

const loading = ref(true);
const saving = ref(false);
const error = ref("");
const statusMessage = ref("");
const statusKind = ref<"info" | "success" | "error" | "warning">("info");

const availableExtensions = ref<MountableExtension[]>([]);
const defaultExtensions = ref<string[]>([]);
const backgroundDeliveryMode = ref<BackgroundDeliveryMode>("steer");
const stallTimeoutInput = ref<string | number>("");
const defaultStallTimeoutMinutes = ref(10);
const filterQuery = ref("");
const savedSnapshot = ref("");
const catalog = ref<PoolCatalog>({ modelGroups: [], unavailableGroups: [], builtinTags: [] });
const pool = ref<PoolDraft>({ autoSelectModel: true, customTags: [], tagDescriptionOverrides: {}, modelPool: [] });
const poolPayload = computed(() => ({ ...pool.value, modelPool: serializeRows(pool.value.modelPool) }));

const filteredExtensions = computed(() => {
    const q = filterQuery.value.trim().toLowerCase();
    if (!q) return availableExtensions.value;
    return availableExtensions.value.filter(
        (item) => item.id.toLowerCase().includes(q) || item.name.toLowerCase().includes(q),
    );
});

function currentSnapshot(): string {
    return JSON.stringify({
        ...poolPayload.value,
        defaultExtensions: [...defaultExtensions.value].sort(),
        backgroundDeliveryMode: backgroundDeliveryMode.value,
        stallTimeoutInput: String(stallTimeoutInput.value ?? "").trim(),
    });
}

const dirty = computed(() => !loading.value && currentSnapshot() !== savedSnapshot.value);

function applyPayload(data: SubagentSettingsPayload) {
    availableExtensions.value = Array.isArray(data.availableExtensions) ? data.availableExtensions : [];
    defaultExtensions.value = Array.isArray(data.defaultExtensions) ? [...data.defaultExtensions] : [];
    backgroundDeliveryMode.value = data.backgroundDeliveryMode === "followUp" ? "followUp" : "steer";
    defaultStallTimeoutMinutes.value =
        typeof data.defaultStallTimeoutMinutes === "number" && Number.isFinite(data.defaultStallTimeoutMinutes)
            ? data.defaultStallTimeoutMinutes
            : 10;
    stallTimeoutInput.value =
        data.stallTimeoutMinutes === null || data.stallTimeoutMinutes === undefined
            ? ""
            : String(data.stallTimeoutMinutes);
    const { modelGroups, unavailableGroups, builtinTags, autoSelectModel, customTags, tagDescriptionOverrides, modelPool } = data;
    catalog.value = { modelGroups, unavailableGroups, builtinTags };
    pool.value = { autoSelectModel, customTags, tagDescriptionOverrides, modelPool: modelPool.map(newPoolRow) };
    savedSnapshot.value = currentSnapshot();
}

function toggleExtension(id: string) {
    if (defaultExtensions.value.includes(id)) {
        defaultExtensions.value = defaultExtensions.value.filter((item) => item !== id);
    } else {
        defaultExtensions.value = [...defaultExtensions.value, id];
    }
}

const allVisibleSelected = computed(
    () =>
        filteredExtensions.value.length > 0
        && filteredExtensions.value.every((ext) => defaultExtensions.value.includes(ext.id)),
);

function toggleSelectAllVisible() {
    if (allVisibleSelected.value) {
        const visibleIds = new Set(filteredExtensions.value.map((ext) => ext.id));
        defaultExtensions.value = defaultExtensions.value.filter((id) => !visibleIds.has(id));
    } else {
        const merged = new Set([...defaultExtensions.value, ...filteredExtensions.value.map((ext) => ext.id)]);
        defaultExtensions.value = [...merged];
    }
}

async function loadSettings() {
    loading.value = true;
    error.value = "";
    statusMessage.value = "";
    try {
        const data = await ctx.api.ext<SubagentSettingsPayload>("/settings", { silent: true });
        applyPayload(data);
    } catch (e: unknown) {
        error.value = e instanceof Error ? e.message : tr("加载设置失败", "Failed to load settings");
    } finally {
        loading.value = false;
    }
}

async function saveSettings() {
    if (saving.value) return;
    const missing = firstIncompleteRow(pool.value.modelPool);
    if (missing) {
        statusKind.value = "error";
        statusMessage.value = tr(`请为第 ${missing} 行选择模型或移除该行`, `Select a model for row ${missing} or remove it`);
        return;
    }
    const rawStall = String(stallTimeoutInput.value ?? "").trim();
    let stallTimeoutMinutes: number | null = null;
    if (rawStall !== "") {
        const n = Number(rawStall);
        if (!Number.isFinite(n) || n < 0 || n > 1440) {
            statusKind.value = "error";
            statusMessage.value = tr(
                `无进展判定必须是 0-1440 的分钟数（0 = 禁用，留空 = 默认 ${defaultStallTimeoutMinutes.value} 分钟）`,
                `Stall timeout must be a number between 0 and 1440 minutes (0 = disable, empty = default ${defaultStallTimeoutMinutes.value} min)`,
            );
            return;
        }
        stallTimeoutMinutes = n;
    }

    saving.value = true;
    statusMessage.value = "";
    try {
        const data = await ctx.api.ext<SubagentSettingsPayload>("/settings", {
            method: "PUT",
            body: {
                ...poolPayload.value,
                defaultExtensions: defaultExtensions.value,
                backgroundDeliveryMode: backgroundDeliveryMode.value,
                stallTimeoutMinutes,
            },
            silent: true,
        });
        applyPayload(data);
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
        :status-message="statusMessage"
        :status-kind="statusKind"
        @retry="loadSettings"
        @save="saveSettings"
    >
        <ModelPoolEditor v-model="pool" :catalog="catalog" />
        <div class="divider my-0" />

        <!-- 动态子代理默认扩展集 -->
        <section class="space-y-2">
            <div class="flex items-center justify-between gap-2">
                <h4 class="font-medium text-sm">
                    {{ tr("动态子代理默认扩展集", "Default Extensions for Dynamic Subagents") }}
                </h4>
                <button
                    v-if="filteredExtensions.length > 0"
                    type="button"
                    class="btn btn-ghost btn-xs"
                    @click="toggleSelectAllVisible"
                >
                    {{ allVisibleSelected ? tr("取消全选", "Clear all") : tr("全选", "Select all") }}
                </button>
            </div>
            <p class="text-xs text-base-content/60 leading-relaxed">
                {{
                    tr(
                        "LLM 通过 subagent 工具临时创建的动态子代理（无配置文件）创建时挂载此处勾选的扩展。白名单语义：基线不挂载任何扩展，勾选即挂载；预设子代理不受影响（在其编辑表单的「扩展挂载」区块中单独配置）。已全局禁用的扩展不在此列出。",
                        "Extensions checked here are mounted when dynamic subagents are spawned inline via the subagent tool. Allowlist semantics: none are mounted by default. Preset subagents configure their own extensions separately. Globally disabled extensions are hidden.",
                    )
                }}
            </p>
            <input
                v-if="availableExtensions.length > 5"
                v-model="filterQuery"
                type="text"
                class="input input-bordered input-xs w-full"
                :placeholder="tr('筛选扩展名称或 ID…', 'Filter extensions by name or ID…')"
            />
            <div class="rounded-xl border border-base-300 bg-base-200/40 p-3 max-h-56 overflow-y-auto space-y-1.5">
                <div
                    v-if="filteredExtensions.length === 0"
                    class="text-xs text-base-content/50 text-center py-3"
                >
                    {{ tr("没有匹配的扩展", "No matching extensions") }}
                </div>
                <label
                    v-for="ext in filteredExtensions"
                    :key="ext.id"
                    class="flex items-center gap-2.5 rounded-lg px-2 py-1.5 cursor-pointer hover:bg-base-300/60 transition-colors"
                >
                    <input
                        type="checkbox"
                        class="checkbox checkbox-xs checkbox-primary"
                        :checked="defaultExtensions.includes(ext.id)"
                        @change="toggleExtension(ext.id)"
                    />
                    <span class="text-xs font-medium truncate">{{ ext.name }}</span>
                    <span class="font-mono text-[11px] text-base-content/50 shrink-0">({{ ext.id }})</span>
                </label>
            </div>
        </section>

        <div class="divider my-0" />

        <!-- 后台交付模式 -->
        <section class="space-y-2">
            <h4 class="font-medium text-sm">{{ tr("后台交付模式", "Background Delivery Mode") }}</h4>
            <p class="text-xs text-base-content/60 leading-relaxed">
                {{
                    tr(
                        "主会话正在执行多步任务时，后台子代理完成后的报告投递时机：「立即插入」在当前工具轮刚结束即注入主会话（不打断正在执行的工具，推荐）；「排队等待」等主会话本轮全部完成再统一交付。修改后对后续交付立即生效。",
                        "Controls when completed background subagent reports are delivered while the parent session is busy. Changes apply to subsequent deliveries immediately.",
                    )
                }}
            </p>
            <div class="flex flex-wrap gap-2">
                <button
                    type="button"
                    class="btn btn-sm"
                    :class="backgroundDeliveryMode === 'steer' ? 'btn-primary' : 'btn-outline border-base-300'"
                    @click="backgroundDeliveryMode = 'steer'"
                >
                    {{ tr("立即插入（当前工具轮结束即注入）", "Steer (inject after current tool turn)") }}
                </button>
                <button
                    type="button"
                    class="btn btn-sm"
                    :class="backgroundDeliveryMode === 'followUp' ? 'btn-primary' : 'btn-outline border-base-300'"
                    @click="backgroundDeliveryMode = 'followUp'"
                >
                    {{ tr("排队等待（本轮全部完成后交付）", "Follow-up (queue until turn ends)") }}
                </button>
            </div>
        </section>

        <div class="divider my-0" />

        <!-- 无进展看门狗 -->
        <section class="space-y-2">
            <h4 class="font-medium text-sm">{{ tr("无进展看门狗", "Stall Watchdog") }}</h4>
            <p class="text-xs text-base-content/60 leading-relaxed">
                {{
                    tr(
                        `子代理超过该时长没有任何模型/工具进展时主动中止（默认 ${defaultStallTimeoutMinutes} 分钟；0 = 禁用看门狗；留空 = 使用默认）。修改后对后续 spawn/resume 立即生效。`,
                        `Abort a subagent if it produces no model or tool progress for this duration (default ${defaultStallTimeoutMinutes} min; 0 = disable; empty = use default). Applies to subsequent spawn/resume.`,
                    )
                }}
            </p>
            <label class="flex flex-col gap-1 max-w-xs">
                <span class="text-xs font-medium text-base-content/75">
                    {{
                        tr(
                            `无进展判定（分钟，0 表示禁用，留空使用默认 ${defaultStallTimeoutMinutes} 分钟）`,
                            `Timeout (minutes, 0 to disable, empty for default ${defaultStallTimeoutMinutes})`,
                        )
                    }}
                </span>
                <input
                    v-model="stallTimeoutInput"
                    type="number"
                    min="0"
                    max="1440"
                    step="any"
                    class="input input-bordered input-sm w-full"
                    :placeholder="String(defaultStallTimeoutMinutes)"
                />
            </label>
        </section>
    </ExtensionSettingsShell>
</template>
