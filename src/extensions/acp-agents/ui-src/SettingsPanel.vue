<script setup lang="ts">
import { computed, onMounted, ref } from "vue";
import { pickLocaleText, useHostContext } from "@seedagent/sdk/ui";
import ExtensionSettingsShell from "../../../shared/ui/ExtensionSettingsShell.vue";
import AcpPresetCard from "./AcpPresetCard.vue";
import type { AcpAgentsSettingsPayload, AcpPresetSettingsView } from "../settings-routes.js";

type TabId = "agents" | "advanced";
type PresetAction = "install" | "check" | "refresh" | "test" | "restart";

const ctx = useHostContext();
const tr = (zh: string, en: string) => pickLocaleText(ctx.locale, { zh, en });

const activeTab = ref<TabId>("agents");
const loading = ref(true);
const saving = ref(false);
const error = ref("");
const statusMessage = ref("");
const statusKind = ref<"info" | "success" | "error" | "warning">("info");

const overviewText = ref("");
const presets = ref<AcpPresetSettingsView[]>([]);
const customAliases = ref<string[]>([]);
const groupNames = ref<string[]>([]);

// Editable preset fields
const presetEdits = ref<Record<string, { enabled: boolean; model: string; thoughtLevel: string; mode: string }>>({});
// Editable advanced fields
const advanced = ref<{
    permission: "ask" | "allow" | "reject";
    promptTimeoutMin: number | string;
    stallTimeoutMin: number | string;
    idleTimeoutMin: number | string;
    handshakeTimeoutSec: number | string;
    debugLog: boolean;
}>({
    permission: "ask",
    promptTimeoutMin: 10,
    stallTimeoutMin: 5,
    idleTimeoutMin: 30,
    handshakeTimeoutSec: 30,
    debugLog: false,
});

const savedSnapshot = ref("");
const pendingByPreset = ref<Record<string, PresetAction | null>>({});
const feedbackByPreset = ref<Record<string, { text: string; kind: "info" | "success" | "error" }>>({});

const toNumOrEmpty = (v: unknown): number | string =>
    typeof v === "string" && v.trim() === "" ? "" : Number(v);

function buildSnapshot(): string {
    return JSON.stringify({
        presets: presetEdits.value,
        advanced: {
            ...advanced.value,
            promptTimeoutMin: toNumOrEmpty(advanced.value.promptTimeoutMin),
            stallTimeoutMin: toNumOrEmpty(advanced.value.stallTimeoutMin),
            idleTimeoutMin: toNumOrEmpty(advanced.value.idleTimeoutMin),
            handshakeTimeoutSec: toNumOrEmpty(advanced.value.handshakeTimeoutSec),
        },
    });
}

const dirty = computed(() => !loading.value && buildSnapshot() !== savedSnapshot.value);

function applyPayload(data: AcpAgentsSettingsPayload, resetEditable = true) {
    overviewText.value = data.overviewText;
    presets.value = data.presets;
    customAliases.value = data.customAliases;
    groupNames.value = data.groupNames;

    if (resetEditable) {
        const nextEdits: Record<string, { enabled: boolean; model: string; thoughtLevel: string; mode: string }> = {};
        for (const preset of data.presets) {
            nextEdits[preset.id] = {
                enabled: !preset.disabled,
                model: preset.defaults.model,
                thoughtLevel: preset.defaults.thoughtLevel,
                mode: preset.defaults.mode,
            };
        }
        presetEdits.value = nextEdits;
        advanced.value = { ...data.advanced };
        savedSnapshot.value = buildSnapshot();
    }
}

function setPresetFeedback(id: string, text: string, kind: "info" | "success" | "error") {
    feedbackByPreset.value = { ...feedbackByPreset.value, [id]: { text, kind } };
}

function setPresetPending(id: string, action: PresetAction | null) {
    pendingByPreset.value = { ...pendingByPreset.value, [id]: action };
}

function updateSinglePreset(updated: AcpPresetSettingsView, nextOverview?: string) {
    presets.value = presets.value.map((p) => (p.id === updated.id ? updated : p));
    if (nextOverview !== undefined) overviewText.value = nextOverview;
}

async function loadSettings() {
    loading.value = true;
    error.value = "";
    statusMessage.value = "";
    try {
        const data = await ctx.api.ext<AcpAgentsSettingsPayload>("/settings", { silent: true });
        applyPayload(data, true);
    } catch (e) {
        error.value = e instanceof Error ? e.message : String(e);
    } finally {
        loading.value = false;
    }
}

async function refreshLiveOnly() {
    try {
        const data = await ctx.api.ext<AcpAgentsSettingsPayload>("/settings", { silent: true });
        applyPayload(data, false);
    } catch {
        // Best-effort refresh
    }
}

async function installPreset(preset: AcpPresetSettingsView) {
    setPresetPending(preset.id, "install");
    setPresetFeedback(preset.id, tr(`正在安装 ${preset.displayName}…`, `Installing ${preset.displayName}…`), "info");
    try {
        const res = await ctx.api.ext<{ version: string; note?: string }>(`/agents/${preset.id}/install`, {
            method: "POST",
            silent: true,
        });
        await refreshLiveOnly();
        setPresetFeedback(
            preset.id,
            res.note || tr(`已安装 v${res.version}`, `Installed v${res.version}`),
            "success",
        );
    } catch (e) {
        setPresetFeedback(preset.id, e instanceof Error ? e.message : String(e), "error");
    } finally {
        setPresetPending(preset.id, null);
    }
}

async function checkPresetUpdate(preset: AcpPresetSettingsView) {
    setPresetPending(preset.id, "check");
    setPresetFeedback(preset.id, tr(`正在检查 ${preset.displayName} 更新…`, `Checking updates for ${preset.displayName}…`), "info");
    try {
        const res = await ctx.api.ext<{ preset: AcpPresetSettingsView; message?: string }>(
            `/agents/${preset.id}/check-update`,
            { method: "POST", silent: true },
        );
        updateSinglePreset(res.preset);
        setPresetFeedback(preset.id, res.message ?? "", "info");
    } catch (e) {
        setPresetFeedback(preset.id, e instanceof Error ? e.message : String(e), "error");
    } finally {
        setPresetPending(preset.id, null);
    }
}

async function refreshPreset(preset: AcpPresetSettingsView) {
    setPresetPending(preset.id, "refresh");
    setPresetFeedback(preset.id, tr(`正在重新检测 ${preset.displayName}…`, `Re-detecting ${preset.displayName}…`), "info");
    try {
        const res = await ctx.api.ext<{ overviewText: string; preset: AcpPresetSettingsView }>(
            `/agents/${preset.id}/refresh`,
            { method: "POST", silent: true },
        );
        updateSinglePreset(res.preset, res.overviewText);
        setPresetFeedback(preset.id, "", "info");
    } catch (e) {
        setPresetFeedback(preset.id, e instanceof Error ? e.message : String(e), "error");
    } finally {
        setPresetPending(preset.id, null);
    }
}

async function testPreset(preset: AcpPresetSettingsView) {
    setPresetPending(preset.id, "test");
    setPresetFeedback(preset.id, tr(`正在测试 ${preset.displayName} 连接…`, `Testing ${preset.displayName}…`), "info");
    try {
        const info = await ctx.api.ext<{
            protocol: string;
            agentInfo: { name?: string; version?: string };
            needsAuth?: boolean;
            options?: { models?: unknown[]; thoughtLevels?: unknown[]; modes?: unknown[] };
        }>(`/agents/${preset.id}/test`, { method: "POST", silent: true });
        await refreshLiveOnly();
        const name = info.agentInfo.name || preset.displayName;
        const version = info.agentInfo.version ? ` v${info.agentInfo.version}` : "";
        const parts = [
            info.options?.models?.length ? tr(`${info.options.models.length} 个模型`, `${info.options.models.length} models`) : "",
            info.options?.thoughtLevels?.length ? tr(`${info.options.thoughtLevels.length} 档思考深度`, `${info.options.thoughtLevels.length} thinking levels`) : "",
            info.options?.modes?.length ? tr(`${info.options.modes.length} 种模式`, `${info.options.modes.length} modes`) : "",
        ].filter(Boolean);
        const discovered = parts.length ? ` · ${tr("已获取", "Discovered")} ${parts.join(" / ")}` : "";
        const authNote = info.needsAuth ? ` · ${tr("首次使用前请在对话中完成登录", "Login required before first use")}` : "";
        setPresetFeedback(
            preset.id,
            `✅ ${tr("连接正常", "Connected")}（${name}${version} · ACP ${info.protocol}${discovered}${authNote}）`,
            "success",
        );
    } catch (e) {
        setPresetFeedback(preset.id, `❌ ${tr("连接失败", "Connection failed")}：${e instanceof Error ? e.message : String(e)}`, "error");
    } finally {
        setPresetPending(preset.id, null);
    }
}

async function restartPreset(preset: AcpPresetSettingsView) {
    setPresetPending(preset.id, "restart");
    setPresetFeedback(preset.id, tr(`正在重启 ${preset.displayName} 连接…`, `Restarting ${preset.displayName}…`), "info");
    try {
        await ctx.api.ext(`/agents/${preset.id}/restart`, { method: "POST", silent: true });
        await refreshLiveOnly();
        setPresetFeedback(
            preset.id,
            `✅ ${tr("已重启连接，下次使用时将重新建立会话。", "Restarted. Next turn will open a fresh session.")}`,
            "success",
        );
    } catch (e) {
        setPresetFeedback(preset.id, `❌ ${tr("重启失败", "Restart failed")}：${e instanceof Error ? e.message : String(e)}`, "error");
    } finally {
        setPresetPending(preset.id, null);
    }
}

async function saveSettings() {
    saving.value = true;
    statusMessage.value = "";
    try {
        const updated = await ctx.api.ext<AcpAgentsSettingsPayload>("/settings", {
            method: "PUT",
            body: {
                presets: presetEdits.value,
                advanced: {
                    ...advanced.value,
                    promptTimeoutMin: toNumOrEmpty(advanced.value.promptTimeoutMin),
                    stallTimeoutMin: toNumOrEmpty(advanced.value.stallTimeoutMin),
                    idleTimeoutMin: toNumOrEmpty(advanced.value.idleTimeoutMin),
                    handshakeTimeoutSec: toNumOrEmpty(advanced.value.handshakeTimeoutSec),
                },
            },
            silent: true,
        });
        applyPayload(updated, true);
        statusKind.value = "success";
        statusMessage.value = tr("ACP Agents 设置已保存", "ACP Agents settings saved");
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
            <div role="tablist" class="tabs tabs-box tabs-sm w-fit">
                <button
                    type="button"
                    role="tab"
                    class="tab"
                    :class="{ 'tab-active': activeTab === 'agents' }"
                    @click="activeTab = 'agents'"
                >
                    {{ tr("助手管理", "Agents") }}
                </button>
                <button
                    type="button"
                    role="tab"
                    class="tab"
                    :class="{ 'tab-active': activeTab === 'advanced' }"
                    @click="activeTab = 'advanced'"
                >
                    {{ tr("高级设置", "Advanced") }}
                </button>
            </div>

            <!-- Tab 1: Agents -->
            <div v-show="activeTab === 'agents'" class="flex flex-col gap-3">
                <p class="text-xs leading-relaxed text-base-content/75">
                    {{ tr(
                        "在这里安装、启用、测试内置外部编码助手（Antigravity、Claude Code、Codex）并设置默认模型 / 思考深度 / 模式。安装新助手或开关启用状态后需重启服务生效；默认模型与高级设置保存后立即生效。",
                        "Install, enable, test, and configure built-in external coding agents (Antigravity, Claude Code, Codex). Installing new agents or toggling enabled state requires a server restart; defaults and advanced settings apply immediately.",
                    ) }}
                </p>

                <div class="flex flex-col gap-3">
                    <p v-if="overviewText" class="text-xs text-base-content/65 break-words">
                        {{ overviewText }}
                    </p>

                    <div class="flex flex-col gap-3">
                        <AcpPresetCard
                            v-for="preset in presets"
                            :key="preset.id"
                            :preset="preset"
                            :enabled="presetEdits[preset.id]?.enabled ?? !preset.disabled"
                            :model="presetEdits[preset.id]?.model ?? ''"
                            :thought-level="presetEdits[preset.id]?.thoughtLevel ?? ''"
                            :mode="presetEdits[preset.id]?.mode ?? ''"
                            :saving="saving"
                            :pending-action="pendingByPreset[preset.id] ?? null"
                            :feedback="feedbackByPreset[preset.id]?.text ?? ''"
                            :feedback-kind="feedbackByPreset[preset.id]?.kind ?? 'info'"
                            @update:enabled="presetEdits[preset.id] && (presetEdits[preset.id].enabled = $event)"
                            @update:model="presetEdits[preset.id] && (presetEdits[preset.id].model = $event)"
                            @update:thought-level="presetEdits[preset.id] && (presetEdits[preset.id].thoughtLevel = $event)"
                            @update:mode="presetEdits[preset.id] && (presetEdits[preset.id].mode = $event)"
                            @install="installPreset(preset)"
                            @check-update="checkPresetUpdate(preset)"
                            @refresh="refreshPreset(preset)"
                            @test="testPreset(preset)"
                            @restart="restartPreset(preset)"
                        />
                    </div>
                </div>
            </div>

            <!-- Tab 2: Advanced -->
            <div v-show="activeTab === 'advanced'" class="flex flex-col gap-3">
                <p class="text-xs text-base-content/65">
                    {{ tr("以下偏好点击「保存设置」后立即生效，无需重启服务。", "These preferences take effect immediately after saving.") }}
                </p>

                <div class="rounded-box border border-base-300 bg-base-100 p-4 flex flex-col gap-2">
                    <h4 class="text-sm font-medium">{{ tr("权限与安全", "Permissions & Security") }}</h4>
                    <label class="text-xs font-medium text-base-content/80">
                        {{ tr("外部助手请求修改文件或运行命令时", "When external agent requests file edit or command execution") }}
                    </label>
                    <select
                        v-model="advanced.permission"
                        class="select select-bordered select-sm w-full max-w-md"
                        :disabled="saving"
                    >
                        <option value="ask">
                            {{ tr("保守拦截（默认，当前拒绝权限请求并让助手改用其它方式）", "Ask / Conservative (currently denies and lets agent adapt)") }}
                        </option>
                        <option value="allow">
                            {{ tr("自动允许（信任助手，直接放行）", "Allow automatically (trust agent)") }}
                        </option>
                        <option value="reject">
                            {{ tr("一律拒绝（严格模式，当前与保守拦截行为一致）", "Always reject (strict mode)") }}
                        </option>
                    </select>
                </div>

                <div class="rounded-box border border-base-300 bg-base-100 p-4 flex flex-col gap-3">
                    <h4 class="text-sm font-medium">{{ tr("超时与资源回收", "Timeouts & Cleanup") }}</h4>
                    <p class="text-[11px] text-base-content/60">
                        {{ tr(
                            "任务等待 / 卡住判定 / 闲置回收填 0 表示不限制；连接启动握手上限需在 1–600 秒之间。",
                            "0 disables prompt/stall/idle timeouts. Handshake timeout must be 1–600 seconds.",
                        ) }}
                    </p>
                    <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
                        <div class="flex flex-col gap-1">
                            <label class="text-xs font-medium text-base-content/80">
                                {{ tr("单次任务最长等待（分钟，0 表示不限）", "Prompt timeout (min, 0 = unlimited)") }}
                            </label>
                            <input
                                v-model.number="advanced.promptTimeoutMin"
                                type="number"
                                min="0"
                                max="1440"
                                step="any"
                                class="input input-bordered input-sm w-full"
                                :disabled="saving"
                            />
                        </div>
                        <div class="flex flex-col gap-1">
                            <label class="text-xs font-medium text-base-content/80">
                                {{ tr("无响应卡住判定（分钟，0 表示不检测）", "Stall timeout (min, 0 = disabled)") }}
                            </label>
                            <input
                                v-model.number="advanced.stallTimeoutMin"
                                type="number"
                                min="0"
                                max="1440"
                                step="any"
                                class="input input-bordered input-sm w-full"
                                :disabled="saving"
                            />
                        </div>
                        <div class="flex flex-col gap-1">
                            <label class="text-xs font-medium text-base-content/80">
                                {{ tr("会话闲置自动回收（分钟，0 表示不回收）", "Idle session cleanup (min, 0 = never)") }}
                            </label>
                            <input
                                v-model.number="advanced.idleTimeoutMin"
                                type="number"
                                min="0"
                                max="10080"
                                step="any"
                                class="input input-bordered input-sm w-full"
                                :disabled="saving"
                            />
                        </div>
                        <div class="flex flex-col gap-1">
                            <label class="text-xs font-medium text-base-content/80">
                                {{ tr("连接启动握手上限（秒，1–600）", "Handshake timeout (sec, 1–600)") }}
                            </label>
                            <input
                                v-model.number="advanced.handshakeTimeoutSec"
                                type="number"
                                min="1"
                                max="600"
                                step="any"
                                class="input input-bordered input-sm w-full"
                                :disabled="saving"
                            />
                        </div>
                    </div>
                </div>

                <div class="rounded-box border border-base-300 bg-base-100 p-4 flex flex-col gap-2">
                    <h4 class="text-sm font-medium">{{ tr("诊断与排障", "Diagnostics") }}</h4>
                    <label class="flex items-start gap-2.5 cursor-pointer text-xs">
                        <input
                            v-model="advanced.debugLog"
                            type="checkbox"
                            class="checkbox checkbox-primary checkbox-sm mt-0.5"
                            :disabled="saving"
                        />
                        <span>{{ tr(
                            "开启协议调试日志（会明文记录提示词、文件内容与终端输出，仅按常见密钥字段名脱敏；排查异常时临时开启，用完请关闭并清理）",
                            "Enable protocol debug log (records prompts, file content, and terminal output in plaintext; use temporarily and clear after debugging)",
                        ) }}</span>
                    </label>
                </div>

                <p
                    v-if="customAliases.length > 0 || groupNames.length > 0"
                    class="text-[11px] text-base-content/55 break-words"
                >
                    <span v-if="customAliases.length">
                        {{ tr(`自定义助手：${customAliases.join("、")}`, `Custom agents: ${customAliases.join(", ")}`) }}
                    </span>
                    <span v-if="customAliases.length && groupNames.length"> · </span>
                    <span v-if="groupNames.length">
                        {{ tr(`助手组合：${groupNames.join("、")}`, `Agent groups: ${groupNames.join(", ")}`) }}
                    </span>
                    {{ tr("（配置文件中维护，保存时会自动保留。）", "(Maintained in config file and preserved on save.)") }}
                </p>
            </div>
        </div>
    </ExtensionSettingsShell>
</template>
