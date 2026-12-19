<script setup lang="ts">
import { computed, onMounted, ref } from "vue";
import { pickLocaleText, useHostContext, type HostModelGroup } from "@seedagent/sdk/ui";
import ExtensionSettingsShell from "../../../shared/ui/ExtensionSettingsShell.vue";
import SessionModelOverrideField from "../../../shared/ui/SessionModelOverrideField.vue";
import type { JudgeSettingsPayload } from "../settings-routes.js";

const ctx = useHostContext();
const tr = (zh: string, en: string) => pickLocaleText(ctx.locale, { zh, en });

const loading = ref(true);
const saving = ref(false);
const error = ref("");
const statusMessage = ref("");
const statusKind = ref<"info" | "success" | "error" | "warning">("info");

const defaultModel = ref("");
const savedModel = ref("");
const modelGroups = ref<HostModelGroup[]>([]);

const dirty = computed(() => defaultModel.value !== savedModel.value);

function applyPayload(data: JudgeSettingsPayload) {
    defaultModel.value = data.defaultModel;
    savedModel.value = data.defaultModel;
    modelGroups.value = data.modelGroups;
}

async function loadSettings() {
    loading.value = true;
    error.value = "";
    statusMessage.value = "";
    try {
        const data = await ctx.api.ext<JudgeSettingsPayload>("/settings", { silent: true });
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
        const updated = await ctx.api.ext<JudgeSettingsPayload>("/settings", {
            method: "PUT",
            body: { defaultModel: defaultModel.value },
            silent: true,
        });
        applyPayload(updated);
        statusKind.value = "success";
        statusMessage.value = tr("默认裁判模型已保存", "Default judge model saved");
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
        :save-disabled="!defaultModel"
        :status-message="statusMessage"
        :status-kind="statusKind"
        @save="saveSettings"
        @retry="loadSettings"
    >
        <div class="flex flex-col gap-3">
            <SessionModelOverrideField
                v-model="defaultModel"
                :models="modelGroups"
                :allow-empty="false"
                :label="tr('默认裁判模型', 'Default judge model')"
                :hint="tr(
                    'judge 工具未显式指定 model 时使用。清单来自模型注册表的 classifier 结构化决策模型（注册表无 classifier 模型或无可用凭据时为空）。',
                    'Used when the judge tool does not specify a model. Lists authorized classifier models from the model registry (empty if none are registered or authorized).',
                )"
                :disabled="saving"
            />

            <p
                v-if="modelGroups.length === 0"
                class="text-xs text-warning bg-warning/10 rounded-box px-3 py-2"
            >
                {{ tr(
                    "当前没有可用的已授权 classifier 模型，请先在模型配置中为对应 provider 添加凭据或注册 classifier 模型。",
                    "No authorized classifier models are available. Add credentials or register a classifier model first.",
                ) }}
            </p>
        </div>
    </ExtensionSettingsShell>
</template>
