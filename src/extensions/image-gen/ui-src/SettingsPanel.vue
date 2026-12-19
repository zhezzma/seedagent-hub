<script setup lang="ts">
import { computed, onMounted, ref } from "vue";
import { ExclamationTriangleIcon } from "@heroicons/vue/24/outline";
import { pickLocaleText, useHostContext, type HostModelGroup } from "@seedagent/sdk/ui";
import ExtensionSettingsShell from "../../../shared/ui/ExtensionSettingsShell.vue";
import SessionModelOverrideField from "../../../shared/ui/SessionModelOverrideField.vue";
import type {
    ImageGenDefaultModelStatus,
    ImageGenDefaultVisionModelStatus,
    ImageGenSettingsPayload,
} from "../settings-routes.js";

const ctx = useHostContext();
const tr = (zh: string, en: string) => pickLocaleText(ctx.locale, { zh, en });

const loading = ref(true);
const saving = ref(false);
const error = ref("");
const statusMessage = ref("");
const statusKind = ref<"info" | "success" | "error" | "warning">("info");

const defaultModel = ref("");
const defaultVisionModel = ref("");
const savedModel = ref("");
const savedVisionModel = ref("");
const modelGroups = ref<HostModelGroup[]>([]);
const visionModelGroups = ref<HostModelGroup[]>([]);
const defaultModelStatus = ref<ImageGenDefaultModelStatus>("ok");
const defaultVisionModelStatus = ref<ImageGenDefaultVisionModelStatus>("ok");

const dirty = computed(
    () => defaultModel.value !== savedModel.value || defaultVisionModel.value !== savedVisionModel.value,
);

const imageModelWarning = computed(() => {
    if (defaultModel.value !== savedModel.value || defaultModelStatus.value === "ok") return "";
    return defaultModelStatus.value === "disabled"
        ? tr(
            `当前默认模型「${defaultModel.value}」已被禁用，请切换到可用模型或改回随机选择。`,
            `Current default model "${defaultModel.value}" is disabled. Switch to an enabled model or reset to random.`,
        )
        : tr(
            `当前默认模型「${defaultModel.value}」已失效（不在配置列表中），请切换或改回随机选择。`,
            `Current default model "${defaultModel.value}" is no longer configured. Switch or reset to random.`,
        );
});

const visionModelWarning = computed(() => {
    if (defaultVisionModel.value !== savedVisionModel.value || defaultVisionModelStatus.value === "ok") return "";
    return tr(
        `当前默认识图模型「${defaultVisionModel.value}」已失效（不在配置列表中），请切换或改回随机选择。`,
        `Current default vision model "${defaultVisionModel.value}" is no longer configured. Switch or reset to random.`,
    );
});

function applyPayload(data: ImageGenSettingsPayload) {
    defaultModel.value = data.defaultModel;
    defaultVisionModel.value = data.defaultVisionModel;
    savedModel.value = data.defaultModel;
    savedVisionModel.value = data.defaultVisionModel;
    modelGroups.value = data.modelGroups;
    visionModelGroups.value = data.visionModelGroups;
    defaultModelStatus.value = data.defaultModelStatus;
    defaultVisionModelStatus.value = data.defaultVisionModelStatus;
}

async function loadSettings() {
    loading.value = true;
    error.value = "";
    statusMessage.value = "";
    try {
        const data = await ctx.api.ext<ImageGenSettingsPayload>("/settings", { silent: true });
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
        const updated = await ctx.api.ext<ImageGenSettingsPayload>("/settings", {
            method: "PUT",
            body: {
                defaultModel: defaultModel.value,
                defaultVisionModel: defaultVisionModel.value,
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
            <div class="flex flex-col gap-1.5">
                <SessionModelOverrideField
                    v-model="defaultModel"
                    :models="modelGroups"
                    :allow-empty="true"
                    :empty-label="tr('随机选择', 'Random')"
                    :label="tr('默认生图模型', 'Default image model')"
                    :hint="tr(
                        'generate_image 工具未显式指定模型时优先使用；留空则从已启用模型中随机选择。',
                        'Used when generate_image does not specify a model. Leave empty to pick randomly from enabled models.',
                    )"
                    :disabled="saving"
                />
                <div
                    v-if="imageModelWarning"
                    class="alert alert-warning alert-soft py-2 px-3 text-xs flex items-start gap-2"
                >
                    <ExclamationTriangleIcon class="h-4 w-4 shrink-0 mt-0.5" />
                    <span>{{ imageModelWarning }}</span>
                </div>
            </div>

            <div class="flex flex-col gap-1.5">
                <SessionModelOverrideField
                    v-model="defaultVisionModel"
                    :models="visionModelGroups"
                    :allow-empty="true"
                    :empty-label="tr('随机选择', 'Random')"
                    :label="tr('默认识图模型', 'Default vision model')"
                    :hint="tr(
                        '主模型不支持图片输入时，view_image 回退优先使用的识图模型。',
                        'Fallback vision model for view_image when the active chat model does not accept image inputs.',
                    )"
                    :disabled="saving"
                />
                <div
                    v-if="visionModelWarning"
                    class="alert alert-warning alert-soft py-2 px-3 text-xs flex items-start gap-2"
                >
                    <ExclamationTriangleIcon class="h-4 w-4 shrink-0 mt-0.5" />
                    <span>{{ visionModelWarning }}</span>
                </div>
            </div>

            <p class="text-[11px] text-base-content/50 leading-relaxed">
                {{ tr(
                    "模型清单（imageModels / visionModels）请在扩展配置中维护；上游图片压缩策略在各智能体设置页配置。",
                    "Manage imageModels / visionModels in extension config. Upstream image compression is configured per agent.",
                ) }}
            </p>
        </div>
    </ExtensionSettingsShell>
</template>
