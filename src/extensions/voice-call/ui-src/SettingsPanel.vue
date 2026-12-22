<script setup lang="ts">
import { computed, onMounted, ref } from "vue";
import {
    EyeIcon,
    EyeSlashIcon,
    MicrophoneIcon,
    SignalIcon,
    SpeakerWaveIcon,
} from "@heroicons/vue/24/outline";
import { pickLocaleText, useHostContext } from "@seedagent/sdk/ui";
import ExtensionSettingsShell from "../../../shared/ui/ExtensionSettingsShell.vue";

interface PresetOption {
    value: string;
    labelZh: string;
    labelEn: string;
}

interface AsrProviderMeta {
    id: string;
    labelZh: string;
    labelEn: string;
    endpoints: string[];
    models: PresetOption[];
}

interface TtsProviderMeta {
    id: string;
    labelZh: string;
    labelEn: string;
    endpoints: string[];
    voices: PresetOption[];
}

interface AsrEngineForm {
    engine: string;
    apiKey: string;
    endpoint: string;
    model: string;
    language: string;
}

interface TtsEngineForm {
    engine: string;
    apiKey: string;
    endpoint: string;
    model: string;
    voice: string;
}

interface SettingsPayload {
    asrEngine: string;
    ttsEngine: string;
    asrConfigs: Record<string, AsrEngineForm & { hasApiKey?: boolean }>;
    ttsConfigs: Record<string, TtsEngineForm & { hasApiKey?: boolean }>;
    autoInterrupt: boolean;
    voicePrompt: boolean;
    idleTimeoutSec: number;
    maxSpeakChars: number;
    providers: {
        asr: AsrProviderMeta[];
        tts: TtsProviderMeta[];
    };
}

type SettingsTab = "asr" | "tts";

const ctx = useHostContext();
const tr = (zh: string, en: string) => pickLocaleText(ctx.locale, { zh, en });

const activeTab = ref<SettingsTab>("asr");
const loading = ref(true);
const saving = ref(false);
const error = ref("");
const statusMessage = ref("");
const statusKind = ref<"info" | "success" | "error" | "warning">("info");

// ASR / TTS 独立连接测试状态（未保存也可直接拿当前草稿探测）
const testingAsr = ref(false);
const asrTestMessage = ref("");
const asrTestOk = ref(false);

const testingTts = ref(false);
const ttsTestMessage = ref("");
const ttsTestOk = ref(false);

const showAsrKey = ref(false);
const showTtsKey = ref(false);

const asrEngine = ref("deepgram");
const ttsEngine = ref("deepgram");
const asrConfigs = ref<Record<string, AsrEngineForm>>({});
const ttsConfigs = ref<Record<string, TtsEngineForm>>({});
const asrProviders = ref<AsrProviderMeta[]>([]);
const ttsProviders = ref<TtsProviderMeta[]>([]);

const autoInterrupt = ref(true);
const voicePrompt = ref(true);
const idleTimeoutSec = ref<number | string>(180);
const maxSpeakChars = ref<number | string>(800);
const savedSnapshot = ref("");

const activeAsrMeta = computed(
    () => asrProviders.value.find((p) => p.id === asrEngine.value) ?? asrProviders.value[0],
);
const activeTtsMeta = computed(
    () => ttsProviders.value.find((p) => p.id === ttsEngine.value) ?? ttsProviders.value[0],
);
const activeAsrForm = computed<AsrEngineForm | undefined>(() => asrConfigs.value[asrEngine.value]);
const activeTtsForm = computed<TtsEngineForm | undefined>(() => ttsConfigs.value[ttsEngine.value]);

const hasCustomAsrModel = computed(() => {
    const model = activeAsrForm.value?.model;
    const models = activeAsrMeta.value?.models ?? [];
    return Boolean(model) && !models.some((m) => m.value === model);
});

const hasCustomTtsVoice = computed(() => {
    const voice = activeTtsForm.value?.voice;
    const voices = activeTtsMeta.value?.voices ?? [];
    return Boolean(voice) && !voices.some((v) => v.value === voice);
});

const asrReady = computed(() => Boolean(activeAsrForm.value?.apiKey.trim()));
const ttsReady = computed(() => Boolean(activeTtsForm.value?.apiKey.trim()));

const normalizeNumInput = (val: number | string, fallback: number): number => {
    if (val === "" || val === null || val === undefined) return fallback;
    const n = Number(val);
    return Number.isFinite(n) ? n : fallback;
};

const currentSnapshot = () =>
    JSON.stringify({
        asrEngine: asrEngine.value,
        ttsEngine: ttsEngine.value,
        asrConfigs: asrConfigs.value,
        ttsConfigs: ttsConfigs.value,
        autoInterrupt: autoInterrupt.value,
        voicePrompt: voicePrompt.value,
        idleTimeoutSec: normalizeNumInput(idleTimeoutSec.value, 180),
        maxSpeakChars: normalizeNumInput(maxSpeakChars.value, 800),
    });

const dirty = computed(() => !loading.value && savedSnapshot.value !== "" && currentSnapshot() !== savedSnapshot.value);

function applyPayload(data: SettingsPayload): void {
    asrProviders.value = data.providers?.asr ?? [];
    ttsProviders.value = data.providers?.tts ?? [];
    asrEngine.value = data.asrEngine || asrProviders.value[0]?.id || "deepgram";
    ttsEngine.value = data.ttsEngine || ttsProviders.value[0]?.id || "deepgram";

    const nextAsr: Record<string, AsrEngineForm> = {};
    for (const [id, entry] of Object.entries(data.asrConfigs ?? {})) {
        nextAsr[id] = {
            engine: id,
            apiKey: entry.apiKey ?? "",
            endpoint: entry.endpoint ?? "",
            model: entry.model ?? "",
            language: entry.language ?? "",
        };
    }
    asrConfigs.value = nextAsr;

    const nextTts: Record<string, TtsEngineForm> = {};
    for (const [id, entry] of Object.entries(data.ttsConfigs ?? {})) {
        nextTts[id] = {
            engine: id,
            apiKey: entry.apiKey ?? "",
            endpoint: entry.endpoint ?? "",
            model: entry.model ?? "",
            voice: entry.voice ?? "",
        };
    }
    ttsConfigs.value = nextTts;

    autoInterrupt.value = data.autoInterrupt ?? true;
    voicePrompt.value = data.voicePrompt ?? true;
    idleTimeoutSec.value = data.idleTimeoutSec ?? 180;
    maxSpeakChars.value = data.maxSpeakChars ?? 800;
    savedSnapshot.value = currentSnapshot();
}

async function loadSettings(): Promise<void> {
    loading.value = true;
    error.value = "";
    statusMessage.value = "";
    try {
        const data = await ctx.api.ext<SettingsPayload>("/settings", { silent: true });
        applyPayload(data);
    } catch (err) {
        error.value = err instanceof Error ? err.message : String(err);
    } finally {
        loading.value = false;
    }
}

async function saveSettings(): Promise<void> {
    if (saving.value) return;
    saving.value = true;
    statusMessage.value = "";
    try {
        const data = await ctx.api.ext<SettingsPayload>("/settings", {
            method: "PUT",
            body: {
                asrEngine: asrEngine.value,
                ttsEngine: ttsEngine.value,
                asrConfigs: asrConfigs.value,
                ttsConfigs: ttsConfigs.value,
                autoInterrupt: autoInterrupt.value,
                voicePrompt: voicePrompt.value,
                idleTimeoutSec: normalizeNumInput(idleTimeoutSec.value, 180),
                maxSpeakChars: normalizeNumInput(maxSpeakChars.value, 800),
            },
            silent: true,
        });
        applyPayload(data);
        statusKind.value = "success";
        statusMessage.value = tr("配置已保存", "Settings saved");
    } catch (err) {
        statusKind.value = "error";
        statusMessage.value = err instanceof Error ? err.message : String(err);
    } finally {
        saving.value = false;
    }
}

async function testAsrConnection(): Promise<void> {
    const form = activeAsrForm.value;
    if (!form || testingAsr.value) return;
    testingAsr.value = true;
    asrTestMessage.value = "";
    try {
        const res = await ctx.api.ext<{ latencyMs: number }>("/test/asr", {
            method: "POST",
            body: { engine: asrEngine.value, config: form },
            silent: true,
        });
        asrTestOk.value = true;
        asrTestMessage.value = tr(
            `ASR 连接正常（延迟 ${res.latencyMs}ms）`,
            `ASR connected (${res.latencyMs}ms)`,
        );
    } catch (err) {
        asrTestOk.value = false;
        asrTestMessage.value = err instanceof Error ? err.message : String(err);
    } finally {
        testingAsr.value = false;
    }
}

async function testTtsConnection(): Promise<void> {
    const form = activeTtsForm.value;
    if (!form || testingTts.value) return;
    testingTts.value = true;
    ttsTestMessage.value = "";
    try {
        const res = await ctx.api.ext<{ latencyMs: number }>("/test/tts", {
            method: "POST",
            body: { engine: ttsEngine.value, config: form },
            silent: true,
        });
        ttsTestOk.value = true;
        ttsTestMessage.value = tr(
            `TTS 连接正常（延迟 ${res.latencyMs}ms）`,
            `TTS connected (${res.latencyMs}ms)`,
        );
    } catch (err) {
        ttsTestOk.value = false;
        ttsTestMessage.value = err instanceof Error ? err.message : String(err);
    } finally {
        testingTts.value = false;
    }
}

onMounted(() => {
    void loadSettings();
});
</script>

<template>
    <ExtensionSettingsShell
        :loading="loading"
        :error="error"
        :dirty="dirty"
        :saving="saving"
        :status-message="statusMessage"
        :status-kind="statusKind"
        @retry="loadSettings"
        @save="saveSettings"
    >
        <!-- ASR / TTS 双 Tab 切换 -->
        <div role="tablist" class="tabs tabs-box tabs-sm w-fit">
            <button
                type="button"
                role="tab"
                class="tab gap-1.5"
                :class="{ 'tab-active': activeTab === 'asr' }"
                @click="activeTab = 'asr'"
            >
                <MicrophoneIcon class="h-3.5 w-3.5" />
                <span>{{ tr("语音识别 (ASR)", "Speech Recognition (ASR)") }}</span>
                <span
                    class="h-1.5 w-1.5 rounded-full"
                    :class="asrReady ? 'bg-success' : 'bg-warning'"
                    :title="asrReady ? tr('已配置密钥', 'Key configured') : tr('未配置密钥', 'Key missing')"
                />
            </button>
            <button
                type="button"
                role="tab"
                class="tab gap-1.5"
                :class="{ 'tab-active': activeTab === 'tts' }"
                @click="activeTab = 'tts'"
            >
                <SpeakerWaveIcon class="h-3.5 w-3.5" />
                <span>{{ tr("语音合成 (TTS)", "Speech Synthesis (TTS)") }}</span>
                <span
                    class="h-1.5 w-1.5 rounded-full"
                    :class="ttsReady ? 'bg-success' : 'bg-warning'"
                    :title="ttsReady ? tr('已配置密钥', 'Key configured') : tr('未配置密钥', 'Key missing')"
                />
            </button>
        </div>

        <!-- Tab 1: ASR 语音识别 -->
        <div
            v-if="activeTab === 'asr' && activeAsrForm && activeAsrMeta"
            class="rounded-box border border-base-300 bg-base-200/40 p-4 flex flex-col gap-3.5"
        >
            <div class="flex flex-col gap-1.5">
                <span class="text-xs font-medium text-base-content/85">
                    {{ tr("识别引擎", "ASR Engine") }}
                </span>
                <select
                    v-model="asrEngine"
                    class="select select-bordered select-sm w-full"
                    :disabled="saving"
                    @change="asrTestMessage = ''"
                >
                    <option v-for="p in asrProviders" :key="p.id" :value="p.id">
                        {{ tr(p.labelZh, p.labelEn) }}
                    </option>
                </select>
            </div>

            <div class="flex flex-col gap-1.5">
                <span class="text-xs font-medium text-base-content/85">
                    {{ tr("API Key（ASR 专用）", "API Key (ASR)") }}
                </span>
                <div class="flex gap-2">
                    <div class="relative flex-1 min-w-0">
                        <input
                            v-model="activeAsrForm.apiKey"
                            :type="showAsrKey ? 'text' : 'password'"
                            autocomplete="off"
                            spellcheck="false"
                            :placeholder="tr(`填写 ${activeAsrMeta.labelZh} 的 API Key`, `Enter API Key for ${activeAsrMeta.labelEn}`)"
                            class="input input-bordered input-sm w-full pr-9"
                            :disabled="saving"
                        />
                        <button
                            type="button"
                            class="btn btn-ghost btn-xs btn-square absolute right-1 top-1/2 -translate-y-1/2 text-base-content/60 hover:text-base-content"
                            :aria-label="showAsrKey ? tr('隐藏密钥', 'Hide key') : tr('显示密钥', 'Show key')"
                            @click="showAsrKey = !showAsrKey"
                        >
                            <EyeSlashIcon v-if="showAsrKey" class="h-3.5 w-3.5" />
                            <EyeIcon v-else class="h-3.5 w-3.5" />
                        </button>
                    </div>
                    <button
                        type="button"
                        class="btn btn-sm btn-outline gap-1.5 shrink-0"
                        :disabled="testingAsr || saving"
                        @click="testAsrConnection"
                    >
                        <span v-if="testingAsr" class="loading loading-spinner loading-xs" />
                        <SignalIcon v-else class="h-3.5 w-3.5" />
                        <span>{{ tr("测试 ASR", "Test ASR") }}</span>
                    </button>
                </div>
                <p
                    v-if="asrTestMessage"
                    class="text-xs break-all"
                    :class="asrTestOk ? 'text-success' : 'text-error'"
                >
                    {{ asrTestMessage }}
                </p>
            </div>

            <div class="grid grid-cols-1 md:grid-cols-2 gap-3">
                <label class="flex flex-col gap-1.5">
                    <span class="text-xs font-medium text-base-content/85">
                        {{ tr("识别模型", "Recognition Model") }}
                    </span>
                    <select v-model="activeAsrForm.model" class="select select-bordered select-sm w-full" :disabled="saving">
                        <option v-if="hasCustomAsrModel" :value="activeAsrForm.model">
                            {{ activeAsrForm.model }}（{{ tr("自定义", "Custom") }}）
                        </option>
                        <option v-for="m in activeAsrMeta.models" :key="m.value" :value="m.value">
                            {{ tr(m.labelZh, m.labelEn) }}
                        </option>
                    </select>
                </label>

                <label class="flex flex-col gap-1.5">
                    <span class="text-xs font-medium text-base-content/85">
                        {{ tr("语言提示", "Language Hints") }}
                    </span>
                    <input
                        v-model="activeAsrForm.language"
                        type="text"
                        placeholder="zh-CN,en"
                        class="input input-bordered input-sm w-full"
                        :disabled="saving"
                    />
                </label>
            </div>

            <label class="flex flex-col gap-1.5">
                <span class="text-xs font-medium text-base-content/85">
                    {{ tr("服务节点", "API Endpoint") }}
                </span>
                <select v-model="activeAsrForm.endpoint" class="select select-bordered select-sm w-full" :disabled="saving">
                    <option v-for="ep in activeAsrMeta.endpoints" :key="ep" :value="ep">{{ ep }}</option>
                </select>
            </label>
        </div>

        <!-- Tab 2: TTS 语音合成 -->
        <div
            v-if="activeTab === 'tts' && activeTtsForm && activeTtsMeta"
            class="rounded-box border border-base-300 bg-base-200/40 p-4 flex flex-col gap-3.5"
        >
            <div class="flex flex-col gap-1.5">
                <span class="text-xs font-medium text-base-content/85">
                    {{ tr("合成引擎", "TTS Engine") }}
                </span>
                <select
                    v-model="ttsEngine"
                    class="select select-bordered select-sm w-full"
                    :disabled="saving"
                    @change="ttsTestMessage = ''"
                >
                    <option v-for="p in ttsProviders" :key="p.id" :value="p.id">
                        {{ tr(p.labelZh, p.labelEn) }}
                    </option>
                </select>
            </div>

            <div class="flex flex-col gap-1.5">
                <span class="text-xs font-medium text-base-content/85">
                    {{ tr("API Key（TTS 专用）", "API Key (TTS)") }}
                </span>
                <div class="flex gap-2">
                    <div class="relative flex-1 min-w-0">
                        <input
                            v-model="activeTtsForm.apiKey"
                            :type="showTtsKey ? 'text' : 'password'"
                            autocomplete="off"
                            spellcheck="false"
                            :placeholder="tr(`填写 ${activeTtsMeta.labelZh} 的 API Key`, `Enter API Key for ${activeTtsMeta.labelEn}`)"
                            class="input input-bordered input-sm w-full pr-9"
                            :disabled="saving"
                        />
                        <button
                            type="button"
                            class="btn btn-ghost btn-xs btn-square absolute right-1 top-1/2 -translate-y-1/2 text-base-content/60 hover:text-base-content"
                            :aria-label="showTtsKey ? tr('隐藏密钥', 'Hide key') : tr('显示密钥', 'Show key')"
                            @click="showTtsKey = !showTtsKey"
                        >
                            <EyeSlashIcon v-if="showTtsKey" class="h-3.5 w-3.5" />
                            <EyeIcon v-else class="h-3.5 w-3.5" />
                        </button>
                    </div>
                    <button
                        type="button"
                        class="btn btn-sm btn-outline gap-1.5 shrink-0"
                        :disabled="testingTts || saving"
                        @click="testTtsConnection"
                    >
                        <span v-if="testingTts" class="loading loading-spinner loading-xs" />
                        <SignalIcon v-else class="h-3.5 w-3.5" />
                        <span>{{ tr("测试 TTS", "Test TTS") }}</span>
                    </button>
                </div>
                <p
                    v-if="ttsTestMessage"
                    class="text-xs break-all"
                    :class="ttsTestOk ? 'text-success' : 'text-error'"
                >
                    {{ ttsTestMessage }}
                </p>
            </div>

            <div class="grid grid-cols-1 md:grid-cols-2 gap-3">
                <label class="flex flex-col gap-1.5">
                    <span class="text-xs font-medium text-base-content/85">
                        {{ tr("朗读音色", "Voice") }}
                    </span>
                    <select v-model="activeTtsForm.voice" class="select select-bordered select-sm w-full" :disabled="saving">
                        <option v-if="hasCustomTtsVoice" :value="activeTtsForm.voice">
                            {{ activeTtsForm.voice }}（{{ tr("自定义", "Custom") }}）
                        </option>
                        <option v-for="v in activeTtsMeta.voices" :key="v.value" :value="v.value">
                            {{ tr(v.labelZh, v.labelEn) }}
                        </option>
                    </select>
                </label>

                <label class="flex flex-col gap-1.5">
                    <span class="text-xs font-medium text-base-content/85">
                        {{ tr("服务节点", "API Endpoint") }}
                    </span>
                    <select v-model="activeTtsForm.endpoint" class="select select-bordered select-sm w-full" :disabled="saving">
                        <option v-for="ep in activeTtsMeta.endpoints" :key="ep" :value="ep">{{ ep }}</option>
                    </select>
                </label>
            </div>
        </div>

        <!-- 通话行为通用设置 -->
        <div class="rounded-box border border-base-300 bg-base-200/40 p-4 flex flex-col gap-3">
            <div class="text-xs font-medium text-base-content/65">
                {{ tr("通话行为", "Call Behavior") }}
            </div>

            <label class="flex items-center justify-between gap-4 cursor-pointer">
                <div class="flex flex-col">
                    <span class="text-xs font-medium text-base-content/85">
                        {{ tr("开口自动打断（Barge-in）", "Auto Interrupt (Barge-in)") }}
                    </span>
                    <span class="text-[11px] text-base-content/55">
                        {{ tr("AI 播报时你直接开口说话，自动停播并听取新指令", "Automatically stop AI speech when you start talking") }}
                    </span>
                </div>
                <input
                    v-model="autoInterrupt"
                    type="checkbox"
                    class="toggle toggle-sm toggle-primary shrink-0"
                    :disabled="saving"
                />
            </label>

            <label class="flex items-center justify-between gap-4 cursor-pointer">
                <div class="flex flex-col">
                    <span class="text-xs font-medium text-base-content/85">
                        {{ tr("语音口语风格提示", "Spoken Style Prompt") }}
                    </span>
                    <span class="text-[11px] text-base-content/55">
                        {{ tr("仅在通话期间自动提示 Agent 用更简洁自然的口语回复", "Instruct the Agent to reply concisely while in a call") }}
                    </span>
                </div>
                <input
                    v-model="voicePrompt"
                    type="checkbox"
                    class="toggle toggle-sm toggle-primary shrink-0"
                    :disabled="saving"
                />
            </label>

            <div class="grid grid-cols-1 md:grid-cols-2 gap-3 pt-1">
                <label class="flex flex-col gap-1.5">
                    <span class="text-xs font-medium text-base-content/85">
                        {{ tr("静默自动挂断（秒，0 表示不限）", "Idle Auto-Hangup (sec, 0 = off)") }}
                    </span>
                    <input
                        v-model="idleTimeoutSec"
                        type="number"
                        min="0"
                        max="3600"
                        class="input input-bordered input-sm w-full"
                        :disabled="saving"
                    />
                </label>

                <label class="flex flex-col gap-1.5">
                    <span class="text-xs font-medium text-base-content/85">
                        {{ tr("单轮朗读上限（字符）", "Max Spoken Chars / Turn") }}
                    </span>
                    <input
                        v-model="maxSpeakChars"
                        type="number"
                        min="100"
                        max="4000"
                        class="input input-bordered input-sm w-full"
                        :disabled="saving"
                    />
                </label>
            </div>
        </div>
    </ExtensionSettingsShell>
</template>
