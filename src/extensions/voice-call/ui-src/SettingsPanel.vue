<script setup lang="ts">
import { computed, onMounted, ref } from "vue";
import { EyeIcon, EyeSlashIcon, SignalIcon } from "@heroicons/vue/24/outline";
import { pickLocaleText, useHostContext } from "@seedagent/sdk/ui";
import ExtensionSettingsShell from "../../../shared/ui/ExtensionSettingsShell.vue";

interface VoicePreset {
    value: string;
    labelZh: string;
    labelEn: string;
}

interface SettingsPayload {
    apiKey: string;
    hasApiKey: boolean;
    endpoint: string;
    listenModel: string;
    language: string;
    voice: string;
    autoInterrupt: boolean;
    voicePrompt: boolean;
    idleTimeoutSec: number;
    maxSpeakChars: number;
    presets?: {
        endpoints: string[];
        voices: VoicePreset[];
    };
}

const ctx = useHostContext();
const tr = (zh: string, en: string) => pickLocaleText(ctx.locale, { zh, en });

const loading = ref(true);
const saving = ref(false);
const testing = ref(false);
const error = ref("");
const statusMessage = ref("");
const statusKind = ref<"info" | "success" | "error" | "warning">("info");
// 独立展示连接测试结果，避免未保存（dirty=true）时被 ExtensionSettingsShell 的保存状态栏隐藏
const testMessage = ref("");
const testOk = ref(false);

const apiKey = ref("");
const showApiKey = ref(false);
const endpoint = ref("api.deepgram.com");
const listenModel = ref("flux-general-multi-v1.5");
const language = ref("zh-CN,en");
const voice = ref("flux-lijuan-zh");
const autoInterrupt = ref(true);
const voicePrompt = ref(true);
const idleTimeoutSec = ref<number | string>(180);
const maxSpeakChars = ref<number | string>(800);

const endpoints = ref<string[]>(["api.deepgram.com", "api.eu.deepgram.com", "api.au.deepgram.com"]);
const voices = ref<VoicePreset[]>([]);
const savedSnapshot = ref("");

const hasCustomVoice = computed(
    () => Boolean(voice.value) && !voices.value.some((v) => v.value === voice.value),
);
const hasCustomListenModel = computed(
    () => Boolean(listenModel.value) && listenModel.value !== "flux-general-multi-v1.5" && listenModel.value !== "nova-3",
);

const normalizeNumInput = (val: number | string, fallback: number): number => {
    if (val === "" || val === null || val === undefined) return fallback;
    const n = Number(val);
    return Number.isFinite(n) ? n : fallback;
};

const currentSnapshot = () =>
    JSON.stringify({
        apiKey: apiKey.value,
        endpoint: endpoint.value,
        listenModel: listenModel.value,
        language: language.value,
        voice: voice.value,
        autoInterrupt: autoInterrupt.value,
        voicePrompt: voicePrompt.value,
        idleTimeoutSec: normalizeNumInput(idleTimeoutSec.value, 180),
        maxSpeakChars: normalizeNumInput(maxSpeakChars.value, 800),
    });

const dirty = computed(() => !loading.value && currentSnapshot() !== savedSnapshot.value);

function applyPayload(data: SettingsPayload) {
    apiKey.value = data.apiKey ?? "";
    endpoint.value = data.endpoint || "api.deepgram.com";
    listenModel.value = data.listenModel || "flux-general-multi-v1.5";
    language.value = data.language || "zh-CN,en";
    voice.value = data.voice || "flux-lijuan-zh";
    autoInterrupt.value = data.autoInterrupt !== false;
    voicePrompt.value = data.voicePrompt !== false;
    idleTimeoutSec.value = Number(data.idleTimeoutSec ?? 180);
    maxSpeakChars.value = Number(data.maxSpeakChars ?? 800);
    if (data.presets?.endpoints?.length) endpoints.value = data.presets.endpoints;
    if (data.presets?.voices?.length) voices.value = data.presets.voices;
    savedSnapshot.value = currentSnapshot();
}

async function loadSettings() {
    loading.value = true;
    error.value = "";
    statusMessage.value = "";
    try {
        const data = await ctx.api.ext<SettingsPayload>("/settings", { silent: true });
        applyPayload(data);
    } catch (e: unknown) {
        error.value = e instanceof Error ? e.message : tr("加载设置失败", "Failed to load settings");
    } finally {
        loading.value = false;
    }
}

async function saveSettings() {
    if (saving.value) return;
    saving.value = true;
    statusMessage.value = "";
    try {
        const data = await ctx.api.ext<SettingsPayload>("/settings", {
            method: "PUT",
            body: {
                apiKey: apiKey.value,
                endpoint: endpoint.value,
                listenModel: listenModel.value,
                language: language.value,
                voice: voice.value,
                autoInterrupt: autoInterrupt.value,
                voicePrompt: voicePrompt.value,
                idleTimeoutSec: normalizeNumInput(idleTimeoutSec.value, 180),
                maxSpeakChars: normalizeNumInput(maxSpeakChars.value, 800),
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

async function testConnection() {
    if (testing.value) return;
    testing.value = true;
    testMessage.value = "";
    try {
        const res = await ctx.api.ext<{ latencyMs: number }>("/test", {
            method: "POST",
            body: {
                apiKey: apiKey.value,
                endpoint: endpoint.value,
                listenModel: listenModel.value,
                language: language.value,
                voice: voice.value,
            },
            silent: true,
        });
        testOk.value = true;
        testMessage.value = tr(
            `Deepgram STT + TTS 连通正常（${res.latencyMs}ms）`,
            `Deepgram STT + TTS connected (${res.latencyMs}ms)`,
        );
    } catch (e: unknown) {
        testOk.value = false;
        testMessage.value = e instanceof Error ? e.message : tr("连接测试失败", "Connection test failed");
    } finally {
        testing.value = false;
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
        <!-- 基础连接配置 -->
        <div class="flex flex-col gap-3">
            <label class="form-control w-full">
                <div class="label py-1">
                    <span class="label-text font-medium">Deepgram API Key</span>
                </div>
                <div class="flex gap-2">
                    <div class="relative flex-1">
                        <input
                            v-model="apiKey"
                            :type="showApiKey ? 'text' : 'password'"
                            autocomplete="off"
                            spellcheck="false"
                            class="input input-bordered input-sm w-full pr-8 font-mono"
                            :placeholder="tr('填入 Deepgram API Key', 'Enter Deepgram API Key')"
                        />
                        <button
                            type="button"
                            class="btn btn-ghost btn-xs btn-circle absolute right-1 top-1/2 -translate-y-1/2 text-base-content/60"
                            :title="showApiKey ? tr('隐藏', 'Hide') : tr('显示', 'Show')"
                            @click="showApiKey = !showApiKey"
                        >
                            <EyeSlashIcon v-if="showApiKey" class="h-3.5 w-3.5" />
                            <EyeIcon v-else class="h-3.5 w-3.5" />
                        </button>
                    </div>
                    <button
                        type="button"
                        class="btn btn-outline btn-sm gap-1.5 shrink-0"
                        :disabled="testing"
                        @click="testConnection"
                    >
                        <span v-if="testing" class="loading loading-spinner loading-xs" />
                        <SignalIcon v-else class="h-4 w-4" />
                        <span>{{ tr("测试连接", "Test") }}</span>
                    </button>
                </div>
                <p
                    v-if="testMessage"
                    class="mt-1.5 text-xs break-words"
                    :class="testOk ? 'text-success' : 'text-error'"
                >
                    {{ testMessage }}
                </p>
            </label>

            <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <label class="form-control w-full">
                    <div class="label py-1">
                        <span class="label-text font-medium">{{ tr("朗读音色（Flux TTS）", "Voice (Flux TTS)") }}</span>
                    </div>
                    <select v-model="voice" class="select select-bordered select-sm w-full">
                        <option v-if="hasCustomVoice" :value="voice">
                            {{ voice }} ({{ tr("自定义", "Custom") }})
                        </option>
                        <option
                            v-for="item in voices"
                            :key="item.value"
                            :value="item.value"
                        >
                            {{ tr(item.labelZh, item.labelEn) }}
                        </option>
                    </select>
                </label>

                <label class="form-control w-full">
                    <div class="label py-1">
                        <span class="label-text font-medium">{{ tr("识别语言提示", "Language hints") }}</span>
                    </div>
                    <input
                        v-model="language"
                        type="text"
                        class="input input-bordered input-sm w-full"
                        placeholder="zh-CN,en"
                    />
                </label>
            </div>

            <div class="flex flex-col gap-2 pt-1">
                <label class="flex items-center justify-between gap-3 cursor-pointer">
                    <div>
                        <div class="font-medium">{{ tr("开口自动打断 AI", "Auto-interrupt AI when speaking") }}</div>
                        <div class="text-xs text-base-content/60">
                            {{ tr("AI 播报时开口立即停播；若正在执行工具则自动平滑补充不强杀任务", "Stops playback on speech; safely steers when tools are running") }}
                        </div>
                    </div>
                    <input v-model="autoInterrupt" type="checkbox" class="toggle toggle-primary toggle-sm" />
                </label>

                <label class="flex items-center justify-between gap-3 cursor-pointer">
                    <div>
                        <div class="font-medium">{{ tr("通话时启用口语风格提示", "Spoken style prompt during call") }}</div>
                        <div class="text-xs text-base-content/60">
                            {{ tr("仅在通话期间让 Agent 回答更精炼自然，代码仍照常输出到聊天流", "Concise spoken replies only while in a call; code still renders in chat") }}
                        </div>
                    </div>
                    <input v-model="voicePrompt" type="checkbox" class="toggle toggle-primary toggle-sm" />
                </label>
            </div>

            <!-- 进阶参数折叠区 -->
            <details class="collapse collapse-arrow border border-base-300 bg-base-200/40 rounded-lg mt-1">
                <summary class="collapse-title text-xs font-medium min-h-0 py-2.5">
                    {{ tr("高级选项（节点 / 模型 / 超时）", "Advanced (Endpoint / Model / Limits)") }}
                </summary>
                <div class="collapse-content flex flex-col gap-3 pt-1">
                    <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
                        <label class="form-control w-full">
                            <div class="label py-1">
                                <span class="label-text text-xs">{{ tr("Deepgram 节点", "Endpoint") }}</span>
                            </div>
                            <select v-model="endpoint" class="select select-bordered select-sm w-full">
                                <option v-for="ep in endpoints" :key="ep" :value="ep">{{ ep }}</option>
                            </select>
                        </label>

                        <label class="form-control w-full">
                            <div class="label py-1">
                                <span class="label-text text-xs">{{ tr("识别模型", "STT Model") }}</span>
                            </div>
                            <select v-model="listenModel" class="select select-bordered select-sm w-full">
                                <option v-if="hasCustomListenModel" :value="listenModel">
                                    {{ listenModel }} ({{ tr("自定义", "Custom") }})
                                </option>
                                <option value="flux-general-multi-v1.5">flux-general-multi-v1.5（推荐 · 中英低延迟）</option>
                                <option value="nova-3">nova-3（传统多语种）</option>
                            </select>
                        </label>
                    </div>

                    <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
                        <label class="form-control w-full">
                            <div class="label py-1">
                                <span class="label-text text-xs">{{ tr("静默自动挂断（秒，0=关闭）", "Idle timeout (sec, 0=off)") }}</span>
                            </div>
                            <input
                                v-model.number="idleTimeoutSec"
                                type="number"
                                min="0"
                                max="3600"
                                class="input input-bordered input-sm w-full"
                            />
                        </label>

                        <label class="form-control w-full">
                            <div class="label py-1">
                                <span class="label-text text-xs">{{ tr("单轮朗读字数上限", "Max spoken chars per turn") }}</span>
                            </div>
                            <input
                                v-model.number="maxSpeakChars"
                                type="number"
                                min="100"
                                max="4000"
                                class="input input-bordered input-sm w-full"
                            />
                        </label>
                    </div>
                </div>
            </details>
        </div>
    </ExtensionSettingsShell>
</template>
