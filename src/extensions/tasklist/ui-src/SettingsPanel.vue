<script setup lang="ts">
import { computed, onMounted, ref } from "vue";
import { pickLocaleText, useHostContext, type HostModelGroup } from "@seedagent/sdk/ui";
import ExtensionSettingsShell from "../../../shared/ui/ExtensionSettingsShell.vue";
import SessionModelOverrideField from "../../../shared/ui/SessionModelOverrideField.vue";

interface TasklistSettingsPayload {
    onlineCompactEnabled: boolean;
    cacheWriteReadRatio: number;
    useSessionModel: boolean;
    compactModel: string;
    modelGroups?: HostModelGroup[];
}

const ctx = useHostContext();
const tr = (zh: string, en: string) => pickLocaleText(ctx.locale, { zh, en });

const loading = ref(true);
const saving = ref(false);
const loadError = ref("");
const statusMessage = ref("");
const statusKind = ref<"info" | "success" | "error" | "warning">("info");

const onlineCompactEnabled = ref(false);
const ratioInput = ref<string | number>("12.5");
const compactModel = ref("");
const modelGroups = ref<HostModelGroup[]>([]);
const savedSnapshot = ref("");

function snapshot(): string {
    return JSON.stringify({
        onlineCompactEnabled: onlineCompactEnabled.value,
        ratioInput: String(ratioInput.value ?? "").trim(),
        compactModel: compactModel.value,
    });
}

const dirty = computed(() => !loading.value && snapshot() !== savedSnapshot.value);

async function load() {
    loading.value = true;
    loadError.value = "";
    statusMessage.value = "";
    try {
        const data = await ctx.api.ext<TasklistSettingsPayload>("/settings", { silent: true });
        onlineCompactEnabled.value = Boolean(data.onlineCompactEnabled);
        ratioInput.value = String(data.cacheWriteReadRatio ?? 12.5);
        compactModel.value = data.useSessionModel ? "" : (data.compactModel ?? "");
        modelGroups.value = Array.isArray(data.modelGroups) ? data.modelGroups : [];
        savedSnapshot.value = snapshot();
    } catch (err) {
        loadError.value = err instanceof Error ? err.message : String(err);
    } finally {
        loading.value = false;
    }
}

async function save() {
    if (saving.value) return;
    saving.value = true;
    statusMessage.value = "";
    try {
        const trimmedRatio = String(ratioInput.value ?? "").trim();
        const parsedRatio = trimmedRatio === "" ? "" : Number(trimmedRatio);
        const res = await ctx.api.ext<TasklistSettingsPayload>("/settings", {
            method: "PUT",
            body: {
                onlineCompactEnabled: onlineCompactEnabled.value,
                cacheWriteReadRatio: trimmedRatio === "" ? "" : (Number.isNaN(parsedRatio) ? trimmedRatio : parsedRatio),
                useSessionModel: !compactModel.value,
                compactModel: compactModel.value,
            },
            silent: true,
        });
        onlineCompactEnabled.value = Boolean(res.onlineCompactEnabled);
        ratioInput.value = String(res.cacheWriteReadRatio ?? 12.5);
        compactModel.value = res.useSessionModel ? "" : (res.compactModel ?? "");
        savedSnapshot.value = snapshot();
        statusKind.value = "success";
        statusMessage.value = tr("设置已保存", "Settings saved");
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
        :error="loadError"
        :dirty="dirty"
        :status-message="statusMessage"
        :status-kind="statusKind"
        @save="save"
        @retry="load"
    >
        <p class="text-xs text-base-content/70 leading-relaxed">
            {{ tr("在线压缩（工作步骤完成边界上的经济性压缩）。", "Online compaction triggered economically at task completion boundaries.") }}
        </p>

        <div class="rounded-box border border-base-300 bg-base-200/40 p-4 flex flex-col gap-4">
            <label class="flex items-start justify-between gap-3 cursor-pointer">
                <div class="flex flex-col gap-0.5 min-w-0">
                    <span class="text-xs font-medium text-base-content/90">
                        {{ tr("启用在线压缩", "Enable online compaction") }}
                    </span>
                    <span class="text-xs text-base-content/60 leading-relaxed">
                        {{ tr("默认关闭；启用后在步骤完成边界按缓存经济学决定是否压缩上下文。", "Off by default; when enabled, decides whether to compact context at task boundaries using cache economics.") }}
                    </span>
                </div>
                <input
                    v-model="onlineCompactEnabled"
                    type="checkbox"
                    :disabled="saving"
                    class="toggle toggle-primary toggle-sm shrink-0 mt-0.5"
                />
            </label>

            <label v-if="onlineCompactEnabled" class="flex flex-col gap-1.5 border-t border-base-300/60 pt-3">
                <span class="text-xs font-medium text-base-content/80">
                    {{ tr("缓存写读价比", "Cache write/read price ratio") }}
                </span>
                <input
                    v-model="ratioInput"
                    type="number"
                    min="1.01"
                    step="0.5"
                    :disabled="saving"
                    class="input input-bordered input-sm w-full"
                    placeholder="12.5"
                />
                <span class="text-xs text-base-content/60">
                    {{ tr("cache write ÷ cache read，默认 12.5；必须是大于 1 的数字。", "cache write ÷ cache read (default 12.5); must be greater than 1.") }}
                </span>
            </label>
        </div>

        <div class="rounded-box border border-base-300 bg-base-200/40 p-4 flex flex-col gap-2">
            <SessionModelOverrideField
                v-model="compactModel"
                :models="modelGroups"
                :disabled="saving"
                :label="tr('压缩摘要模型', 'Compaction summary model')"
                :empty-label="tr('使用当前 session 模型（默认）', 'Use current session model (default)')"
                :hint="tr('默认跟随会话主模型；也可指定独立模型生成压缩摘要。', 'Defaults to the session model; or choose a dedicated model for compaction summaries.')"
            />
        </div>
    </ExtensionSettingsShell>
</template>
