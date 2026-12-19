<script setup lang="ts">
import { computed, onMounted, ref } from "vue";
import { pickLocaleText, useHostContext, type HostModelGroup } from "@seedagent/sdk/ui";
import ExtensionSettingsShell from "../../../shared/ui/ExtensionSettingsShell.vue";
import SessionModelOverrideField from "../../../shared/ui/SessionModelOverrideField.vue";
import type { ChannelWechatSettingsPayload } from "../settings-routes.js";

const ctx = useHostContext();
const tr = (zh: string, en: string) => pickLocaleText(ctx.locale, { zh, en });

const loading = ref(true);
const saving = ref(false);
const error = ref("");
const statusMessage = ref("");
const statusKind = ref<"info" | "success" | "error" | "warning">("info");

const availableAgents = ref<string[]>([]);
const allowAgents = ref<string[]>([]);
const savedAllowAgents = ref<string[]>([]);
const defaultModel = ref("");
const savedModel = ref("");
const modelGroups = ref<HostModelGroup[]>([]);

function sameSet(a: string[], b: string[]): boolean {
    if (a.length !== b.length) return false;
    const setA = new Set(a);
    return b.every((item) => setA.has(item));
}

const dirty = computed(
    () => defaultModel.value !== savedModel.value || !sameSet(allowAgents.value, savedAllowAgents.value),
);

function toggleAgent(id: string, checked: boolean) {
    const next = new Set(allowAgents.value);
    if (checked) {
        next.add(id);
    } else {
        next.delete(id);
    }
    allowAgents.value = [...next];
}

function applyPayload(data: ChannelWechatSettingsPayload) {
    availableAgents.value = data.availableAgents;
    allowAgents.value = [...data.allowAgents];
    savedAllowAgents.value = [...data.allowAgents];
    defaultModel.value = data.defaultModel;
    savedModel.value = data.defaultModel;
    modelGroups.value = data.modelGroups;
}

async function loadSettings() {
    loading.value = true;
    error.value = "";
    statusMessage.value = "";
    try {
        const data = await ctx.api.ext<ChannelWechatSettingsPayload>("/settings", { silent: true });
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
        const updated = await ctx.api.ext<ChannelWechatSettingsPayload>("/settings", {
            method: "PUT",
            body: {
                allowAgents: allowAgents.value,
                defaultModel: defaultModel.value,
            },
            silent: true,
        });
        applyPayload(updated);
        statusKind.value = "success";
        statusMessage.value = tr("微信通道设置已保存", "WeChat channel settings saved");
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
        <div class="flex flex-col gap-4">
            <div class="flex flex-col gap-2">
                <label class="text-xs font-medium text-base-content/80">
                    {{ tr("允许接管微信会话的智能体", "Agents allowed to handle WeChat sessions") }}
                </label>

                <div
                    v-if="availableAgents.length === 0"
                    class="rounded-box border border-base-300 bg-base-200/40 px-3 py-2.5 text-xs text-base-content/60"
                >
                    {{ tr("暂无可用智能体", "No agents available") }}
                </div>

                <div
                    v-else
                    class="rounded-box border border-base-300 bg-base-100 divide-y divide-base-200"
                >
                    <label
                        v-for="id in availableAgents"
                        :key="id"
                        class="flex items-center justify-between gap-3 px-3.5 py-2 cursor-pointer hover:bg-base-200/40 transition-colors"
                    >
                        <span class="text-xs font-mono text-base-content">{{ id }}</span>
                        <input
                            type="checkbox"
                            class="checkbox checkbox-primary checkbox-sm"
                            :checked="allowAgents.includes(id)"
                            :disabled="saving"
                            @change="toggleAgent(id, ($event.target as HTMLInputElement).checked)"
                        />
                    </label>
                </div>
            </div>

            <SessionModelOverrideField
                v-model="defaultModel"
                :models="modelGroups"
                :allow-empty="false"
                :label="tr('微信新建智能体的默认模型', 'Default model for new WeChat agents')"
                :hint="tr(
                    '必填（provider/model 成对保存）。扫码登录自动创建微信专属智能体时使用。',
                    'Required (saved as provider/model pair). Used when auto-creating a dedicated WeChat agent on login.',
                )"
                :disabled="saving"
            />

            <p class="text-[11px] text-base-content/50 leading-relaxed">
                {{ tr(
                    "入站用户白名单（allowPeers）可在扩展配置中维护，保存时会自动保留。",
                    "The inbound peer allowlist (allowPeers) is managed in extension config and preserved on save.",
                ) }}
            </p>
        </div>
    </ExtensionSettingsShell>
</template>
