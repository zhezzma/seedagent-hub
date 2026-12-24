<script setup lang="ts">
import { computed, onMounted, ref } from "vue";
import { ExclamationTriangleIcon } from "@heroicons/vue/24/outline";
import { pickLocaleText, useHostContext } from "@seedagent/sdk/ui";
import ExtensionSettingsShell from "../../../shared/ui/ExtensionSettingsShell.vue";
import { getNotifyStore } from "./notify-store";

type AgentOverrideChoice = "default" | "enable" | "disable";

interface NotifySettingsPayload {
    corrupt: boolean;
    default: boolean;
    agentIds: string[];
    agents: Record<string, AgentOverrideChoice>;
    activeSession?: { sessionId: string; enabled: boolean };
}

const ctx = useHostContext();
const tr = (zh: string, en: string) => pickLocaleText(ctx.locale, { zh, en });

const loading = ref(true);
const saving = ref(false);
const error = ref("");
const statusMessage = ref("");
const statusKind = ref<"info" | "success" | "error" | "warning">("info");

const corrupt = ref(false);
const defaultEnabled = ref(false);
const agentIds = ref<string[]>([]);
const agentOverrides = ref<Record<string, AgentOverrideChoice>>({});
const savedSnapshot = ref("");

const overrideOptions = computed<Array<{ value: AgentOverrideChoice; label: string }>>(() => [
    { value: "default", label: tr("跟随全局默认", "Follow default") },
    { value: "enable", label: tr("启用", "Enable") },
    { value: "disable", label: tr("禁用", "Disable") },
]);

function currentSnapshot(): string {
    return JSON.stringify({
        default: defaultEnabled.value,
        agents: Object.fromEntries(agentIds.value.map((id) => [id, agentOverrides.value[id] ?? "default"])),
    });
}

const dirty = computed(() => !loading.value && !corrupt.value && currentSnapshot() !== savedSnapshot.value);

function applyPayload(data: NotifySettingsPayload) {
    corrupt.value = Boolean(data.corrupt);
    defaultEnabled.value = Boolean(data.default);
    agentIds.value = Array.isArray(data.agentIds) ? [...data.agentIds] : Object.keys(data.agents ?? {});
    const next: Record<string, AgentOverrideChoice> = {};
    for (const id of agentIds.value) {
        const val = data.agents?.[id];
        next[id] = val === "enable" || val === "disable" ? val : "default";
    }
    agentOverrides.value = next;
    savedSnapshot.value = currentSnapshot();
}

async function loadSettings() {
    loading.value = true;
    error.value = "";
    statusMessage.value = "";
    try {
        const data = await ctx.api.ext<NotifySettingsPayload>("/settings", { silent: true });
        applyPayload(data);
    } catch (e: unknown) {
        error.value = e instanceof Error ? e.message : tr("加载设置失败", "Failed to load settings");
    } finally {
        loading.value = false;
    }
}

async function saveSettings() {
    if (corrupt.value || saving.value) return;
    saving.value = true;
    statusMessage.value = "";
    try {
        const agentsPayload: Record<string, AgentOverrideChoice> = {};
        for (const id of agentIds.value) {
            agentsPayload[id] = agentOverrides.value[id] ?? "default";
        }
        const query = new URLSearchParams();
        if (ctx.session.key) {
            query.set("sessionId", ctx.session.key);
            if (ctx.session.agentId) query.set("agentId", ctx.session.agentId);
        }
        const qs = query.toString();
        const data = await ctx.api.ext<NotifySettingsPayload>(qs ? `/settings?${qs}` : "/settings", {
            method: "PUT",
            body: { default: defaultEnabled.value, agents: agentsPayload },
            silent: true,
        });
        applyPayload(data);
        if (data.activeSession && typeof data.activeSession.enabled === "boolean") {
            getNotifyStore(ctx).setEnabled(data.activeSession.sessionId, data.activeSession.enabled);
        }
        statusKind.value = "success";
        statusMessage.value = tr("设置已保存", "Settings saved");
    } catch (e: unknown) {
        statusKind.value = "error";
        statusMessage.value = e instanceof Error ? e.message : tr("保存失败", "Failed to save");
    } finally {
        saving.value = false;
    }
}

function setAgentOverride(id: string, value: AgentOverrideChoice) {
    agentOverrides.value = { ...agentOverrides.value, [id]: value };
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
        :save-disabled="corrupt"
        :status-message="statusMessage"
        :status-kind="statusKind"
        @retry="loadSettings"
        @save="saveSettings"
    >
        <div
            v-if="corrupt"
            class="alert alert-warning alert-soft text-xs flex items-start gap-2"
        >
            <ExclamationTriangleIcon class="h-4 w-4 shrink-0 mt-0.5" />
            <span>
                {{
                    tr(
                        "当前 notify 配置格式损坏，保存已被阻止以避免覆盖现有会话通知设置；请先通过宿主支持的配置管理方式修复 extensions.notify.autoNotifyOnAssistantEnd；不要直接修改加密配置。",
                        "The current notify configuration is corrupted. Saving is blocked to avoid overwriting existing session settings. Please repair extensions.notify.autoNotifyOnAssistantEnd using the host’s supported configuration management. Do not edit encrypted configuration directly.",
                    )
                }}
            </span>
        </div>

        <div class="rounded-xl border border-base-300 bg-base-200/40 p-4 flex items-center justify-between gap-4">
            <div class="space-y-0.5">
                <div class="font-medium text-sm">
                    {{ tr("任务结束后自动通知（全局默认）", "Auto-notify on task completion (Global Default)") }}
                </div>
                <p class="text-xs text-base-content/60">
                    {{ tr("未被智能体或会话单独覆盖时的默认通知行为。", "Default notification behavior when not overridden per agent or session.") }}
                </p>
            </div>
            <input
                v-model="defaultEnabled"
                type="checkbox"
                class="toggle toggle-primary toggle-sm shrink-0"
                :disabled="corrupt"
            />
        </div>

        <div class="space-y-2">
            <h4 class="font-medium text-sm">{{ tr("各智能体覆盖", "Per-agent overrides") }}</h4>
            <div
                v-if="agentIds.length === 0"
                class="rounded-xl border border-dashed border-base-300 p-4 text-xs text-base-content/60 text-center"
            >
                {{ tr("暂无可配置的智能体。", "No agents available.") }}
            </div>
            <div
                v-else
                class="rounded-xl border border-base-300 bg-base-200/40 divide-y divide-base-300"
            >
                <div
                    v-for="id in agentIds"
                    :key="id"
                    class="flex flex-wrap items-center justify-between gap-2 px-4 py-3"
                >
                    <span class="font-mono text-xs font-medium">{{ id }}</span>
                    <div class="join">
                        <button
                            v-for="opt in overrideOptions"
                            :key="opt.value"
                            type="button"
                            class="btn btn-xs join-item"
                            :class="(agentOverrides[id] ?? 'default') === opt.value ? 'btn-primary' : 'btn-ghost border border-base-300'"
                            :disabled="corrupt"
                            @click="setAgentOverride(id, opt.value)"
                        >
                            {{ opt.label }}
                        </button>
                    </div>
                </div>
            </div>
        </div>
    </ExtensionSettingsShell>
</template>
