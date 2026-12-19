<script setup lang="ts">
import { computed, onMounted, ref } from "vue";
import { ExclamationTriangleIcon } from "@heroicons/vue/24/outline";
import { pickLocaleText, useHostContext } from "@seedagent/sdk/ui";
import ExtensionSettingsShell from "../../../shared/ui/ExtensionSettingsShell.vue";
import type { AudioGenEnumOption, AudioGenSettingsPayload } from "../settings-routes.js";

const ctx = useHostContext();
const tr = (zh: string, en: string) => pickLocaleText(ctx.locale, { zh, en });

const loading = ref(true);
const saving = ref(false);
const error = ref("");
const statusMessage = ref("");
const statusKind = ref<"info" | "success" | "error" | "warning">("info");

type TabId = "elevenlabs" | "stepaudio" | "stepmusic" | "fishaudio";
const activeTab = ref<TabId>("elevenlabs");

const payload = ref<AudioGenSettingsPayload | null>(null);

const defaultProvider = ref("");
const defaultMusicProvider = ref("");
const defaultSpeechProvider = ref("");

const el = ref({ baseUrl: "", apiKey: "", model: "", outputFormat: "", enableLogging: true });
const sa = ref({ baseUrl: "", apiKey: "", model: "", responseFormat: "", sampleRate: "24000", textNormalization: "standard" });
const sm = ref({ baseUrl: "", apiKey: "", model: "", responseFormat: "" });
const fa = ref({ baseUrl: "", apiKey: "", model: "", defaultVoice: "", format: "", mp3Bitrate: "128", normalize: true });
const savedSnapshot = ref("");

function snapshot(): string {
    return JSON.stringify({
        defaultProvider: defaultProvider.value,
        defaultMusicProvider: defaultMusicProvider.value,
        defaultSpeechProvider: defaultSpeechProvider.value,
        el: el.value,
        sa: sa.value,
        sm: sm.value,
        fa: fa.value,
    });
}

const dirty = computed(() => !loading.value && snapshot() !== savedSnapshot.value);

function formatOptionLabel(opt: AudioGenEnumOption, suffix = ""): string {
    if (opt.rawStream) return `${opt.value}${tr("（裸流不可播放，请更换）", " (raw stream, unplayable)")}`;
    if (opt.deprecated) return `${opt.value}${tr("（已废弃，请切换）", " (deprecated, please switch)")}`;
    if (opt.invalid) return `${opt.value}${tr("（已失效，请切换）", " (invalid, please switch)")}`;
    if (opt.tier === "free") return `${opt.value}${tr("（默认，免费档）", " (default, free)")}`;
    if (opt.tier === "paid") return `${opt.value}${tr("（收费）", " (paid)")}`;
    if (opt.isDefault) return `${opt.value}${suffix}${tr("（默认）", " (default)")}`;
    return `${opt.value}${suffix}`;
}

function applyPayload(data: AudioGenSettingsPayload) {
    payload.value = data;
    defaultProvider.value = data.defaultProvider;
    defaultMusicProvider.value = data.defaultMusicProvider;
    defaultSpeechProvider.value = data.defaultSpeechProvider;
    el.value = { ...data.providers.elevenlabs };
    sa.value = { ...data.providers.stepaudio };
    sm.value = { ...data.providers.stepmusic };
    fa.value = { ...data.providers.fishaudio };
    savedSnapshot.value = snapshot();
}

async function loadSettings() {
    loading.value = true;
    error.value = "";
    statusMessage.value = "";
    try {
        const data = await ctx.api.ext<AudioGenSettingsPayload>("/settings", { silent: true });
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
        const updated = await ctx.api.ext<AudioGenSettingsPayload>("/settings", {
            method: "PUT",
            body: {
                defaultProvider: defaultProvider.value,
                defaultMusicProvider: defaultMusicProvider.value,
                defaultSpeechProvider: defaultSpeechProvider.value,
                providers: {
                    elevenlabs: { ...el.value },
                    stepaudio: { ...sa.value },
                    stepmusic: { ...sm.value },
                    fishaudio: { ...fa.value },
                },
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

const tabs: Array<{ id: TabId; label: string }> = [
    { id: "elevenlabs", label: "ElevenLabs" },
    { id: "stepaudio", label: "StepAudio" },
    { id: "stepmusic", label: "StepMusic" },
    { id: "fishaudio", label: "Fish Audio" },
];

function isSelectedInvalid(options: AudioGenEnumOption[], value: string): boolean {
    return options.some((o) => o.value === value && o.invalid);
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
        <div v-if="payload" class="flex flex-col gap-4">
            <!-- 默认提供商路由 -->
            <div class="rounded-box border border-base-300 bg-base-200/40 p-4 grid grid-cols-1 md:grid-cols-3 gap-3">
                <label class="flex flex-col gap-1.5">
                    <span class="text-xs font-medium text-base-content/85">
                        {{ tr("默认声效提供商", "Default sound provider") }}
                    </span>
                    <select v-model="defaultProvider" class="select select-bordered select-sm w-full" :disabled="saving">
                        <option value="">{{ tr("随机选择", "Random") }}</option>
                        <option v-for="p in payload.soundProviders" :key="p.id" :value="p.id">
                            {{ p.configured ? p.label : `${p.label}${tr("（未配置密钥）", " (missing key)")}` }}
                        </option>
                        <option v-if="payload.invalidDefaults.defaultProvider" :value="payload.defaultProvider">
                            {{ payload.defaultProvider }}{{ tr("（已失效）", " (invalid)") }}
                        </option>
                    </select>
                    <span class="text-[11px] text-base-content/55">
                        {{ tr("用于 generate_sound", "Used by generate_sound") }}
                    </span>
                </label>

                <label class="flex flex-col gap-1.5">
                    <span class="text-xs font-medium text-base-content/85">
                        {{ tr("默认音乐提供商", "Default music provider") }}
                    </span>
                    <select v-model="defaultMusicProvider" class="select select-bordered select-sm w-full" :disabled="saving">
                        <option value="">{{ tr("随机选择", "Random") }}</option>
                        <option v-for="p in payload.musicProviders" :key="p.id" :value="p.id">
                            {{ p.configured ? p.label : `${p.label}${tr("（未配置密钥）", " (missing key)")}` }}
                        </option>
                        <option v-if="payload.invalidDefaults.defaultMusicProvider" :value="payload.defaultMusicProvider">
                            {{ payload.defaultMusicProvider }}{{ tr("（已失效）", " (invalid)") }}
                        </option>
                    </select>
                    <span class="text-[11px] text-base-content/55">
                        {{ tr("用于 generate_music（异步）", "Used by generate_music (async)") }}
                    </span>
                </label>

                <label class="flex flex-col gap-1.5">
                    <span class="text-xs font-medium text-base-content/85">
                        {{ tr("默认语音提供商", "Default speech provider") }}
                    </span>
                    <select v-model="defaultSpeechProvider" class="select select-bordered select-sm w-full" :disabled="saving">
                        <option value="">{{ tr("随机选择", "Random") }}</option>
                        <option v-for="p in payload.speechProviders" :key="p.id" :value="p.id">
                            {{ p.configured ? p.label : `${p.label}${tr("（未配置密钥）", " (missing key)")}` }}
                        </option>
                        <option v-if="payload.invalidDefaults.defaultSpeechProvider" :value="payload.defaultSpeechProvider">
                            {{ payload.defaultSpeechProvider }}{{ tr("（已失效）", " (invalid)") }}
                        </option>
                    </select>
                    <span class="text-[11px] text-base-content/55">
                        {{ tr("用于 generate_speech (TTS)", "Used by generate_speech (TTS)") }}
                    </span>
                </label>
            </div>

            <!-- 渠道 Tabs -->
            <div role="tablist" class="tabs tabs-box tabs-sm w-fit flex-wrap">
                <button
                    v-for="tab in tabs"
                    :key="tab.id"
                    type="button"
                    role="tab"
                    class="tab"
                    :class="{ 'tab-active': activeTab === tab.id }"
                    @click="activeTab = tab.id"
                >
                    {{ tab.label }}
                </button>
            </div>

            <!-- ElevenLabs -->
            <div
                v-show="activeTab === 'elevenlabs'"
                class="rounded-box border border-base-300 bg-base-200/40 p-4 flex flex-col gap-3.5"
            >
                <label class="flex flex-col gap-1.5">
                    <span class="text-xs font-medium text-base-content/85">
                        {{ tr(`Base URL（留空 = ${payload.defaults.elBaseUrl}）`, `Base URL (empty = ${payload.defaults.elBaseUrl})`) }}
                    </span>
                    <input v-model="el.baseUrl" type="url" class="input input-bordered input-sm w-full" :placeholder="payload.defaults.elBaseUrl" :disabled="saving" />
                </label>

                <label class="flex flex-col gap-1.5">
                    <span class="text-xs font-medium text-base-content/85">
                        {{ tr("API Key（elevenlabs.io → Profile → API Keys）", "API Key (elevenlabs.io → Profile → API Keys)") }}
                    </span>
                    <input v-model="el.apiKey" type="password" autocomplete="off" class="input input-bordered input-sm w-full font-mono" :placeholder="tr('输入 ElevenLabs API Key（留空即清空）', 'Enter ElevenLabs API Key (empty to clear)')" :disabled="saving" />
                </label>

                <div class="flex flex-col gap-1.5">
                    <span class="text-xs font-medium text-base-content/85">{{ tr("模型", "Model") }}</span>
                    <div class="flex flex-wrap gap-1.5">
                        <button
                            v-for="m in payload.options.elModels"
                            :key="m.value"
                            type="button"
                            class="btn btn-xs"
                            :class="el.model === m.value ? (m.invalid ? 'btn-warning' : 'btn-primary') : (m.invalid ? 'btn-warning btn-outline' : 'btn-ghost border border-base-300')"
                            :disabled="saving"
                            @click="el.model = m.value"
                        >
                            {{ formatOptionLabel(m) }}
                        </button>
                    </div>
                    <p v-if="isSelectedInvalid(payload.options.elModels, el.model)" class="text-xs text-warning flex items-center gap-1">
                        <ExclamationTriangleIcon class="h-3.5 w-3.5 shrink-0" />
                        <span>{{ tr(`当前模型「${el.model}」已废弃，请切换为 ${payload.defaults.elModel}。`, `Model "${el.model}" is deprecated. Switch to ${payload.defaults.elModel}.`) }}</span>
                    </p>
                </div>

                <label class="flex flex-col gap-1.5">
                    <span class="text-xs font-medium text-base-content/85">
                        {{ tr(`输出格式（默认 ${payload.defaults.elOutputFormat}）`, `Output format (default ${payload.defaults.elOutputFormat})`) }}
                    </span>
                    <select v-model="el.outputFormat" class="select select-bordered select-sm w-full" :disabled="saving">
                        <option v-for="f in payload.options.elFormats" :key="f.value" :value="f.value">
                            {{ formatOptionLabel(f) }}
                        </option>
                    </select>
                </label>

                <label class="flex items-center justify-between gap-3 cursor-pointer pt-1 border-t border-base-300/60">
                    <span class="text-xs text-base-content/85">
                        {{ tr("常规日志（关闭 = 零保留模式，仅企业版账号可用）", "Standard logging (off = zero retention, enterprise only)") }}
                    </span>
                    <input v-model="el.enableLogging" type="checkbox" class="toggle toggle-primary toggle-sm shrink-0" :disabled="saving" />
                </label>

                <p class="text-[11px] text-base-content/55 leading-relaxed border-t border-base-300/60 pt-2">
                    {{ tr(
                        "ElevenLabs 走 /v1/sound-generation 文生音效（最长约 30 秒），适合音效与环境音，英文描述效果最佳。默认 wav_44100。",
                        "ElevenLabs uses /v1/sound-generation (up to ~30s) for SFX and ambience. English prompts work best. Default wav_44100.",
                    ) }}
                </p>
            </div>

            <!-- StepAudio -->
            <div
                v-show="activeTab === 'stepaudio'"
                class="rounded-box border border-base-300 bg-base-200/40 p-4 flex flex-col gap-3.5"
            >
                <label class="flex flex-col gap-1.5">
                    <span class="text-xs font-medium text-base-content/85">
                        {{ tr(`Base URL（留空 = ${payload.defaults.saBaseUrl}）`, `Base URL (empty = ${payload.defaults.saBaseUrl})`) }}
                    </span>
                    <input v-model="sa.baseUrl" type="url" class="input input-bordered input-sm w-full" :placeholder="payload.defaults.saBaseUrl" :disabled="saving" />
                </label>

                <label class="flex flex-col gap-1.5">
                    <span class="text-xs font-medium text-base-content/85">
                        {{ tr("API Key（platform.stepfun.com → API Key 页）", "API Key (platform.stepfun.com → API Keys)") }}
                    </span>
                    <input v-model="sa.apiKey" type="password" autocomplete="off" class="input input-bordered input-sm w-full font-mono" :placeholder="tr('输入 StepAudio API Key（留空即清空）', 'Enter StepAudio API Key (empty to clear)')" :disabled="saving" />
                </label>

                <div class="flex flex-col gap-1.5">
                    <span class="text-xs font-medium text-base-content/85">{{ tr("模型", "Model") }}</span>
                    <div class="flex flex-wrap gap-1.5">
                        <button
                            v-for="m in payload.options.saModels"
                            :key="m.value"
                            type="button"
                            class="btn btn-xs"
                            :class="sa.model === m.value ? (m.invalid ? 'btn-warning' : 'btn-primary') : (m.invalid ? 'btn-warning btn-outline' : 'btn-ghost border border-base-300')"
                            :disabled="saving"
                            @click="sa.model = m.value"
                        >
                            {{ formatOptionLabel(m) }}
                        </button>
                    </div>
                </div>

                <div class="flex flex-col gap-1.5">
                    <span class="text-xs font-medium text-base-content/85">{{ tr("响应格式", "Response format") }}</span>
                    <div class="flex flex-wrap gap-1.5">
                        <button
                            v-for="f in payload.options.saFormats"
                            :key="f.value"
                            type="button"
                            class="btn btn-xs"
                            :class="sa.responseFormat === f.value ? (f.invalid ? 'btn-warning' : 'btn-primary') : (f.invalid ? 'btn-warning btn-outline' : 'btn-ghost border border-base-300')"
                            :disabled="saving"
                            @click="sa.responseFormat = f.value"
                        >
                            {{ formatOptionLabel(f) }}
                        </button>
                    </div>
                </div>

                <div class="flex flex-col gap-1.5">
                    <span class="text-xs font-medium text-base-content/85">{{ tr("采样率", "Sample rate") }}</span>
                    <div class="flex flex-wrap gap-1.5">
                        <button
                            v-for="r in payload.options.saSampleRates"
                            :key="r.value"
                            type="button"
                            class="btn btn-xs"
                            :class="sa.sampleRate === r.value ? 'btn-primary' : 'btn-ghost border border-base-300'"
                            :disabled="saving"
                            @click="sa.sampleRate = r.value"
                        >
                            {{ formatOptionLabel(r, " Hz") }}
                        </button>
                    </div>
                </div>

                <div class="flex flex-col gap-1.5">
                    <span class="text-xs font-medium text-base-content/85">{{ tr("文本归一化", "Text normalization") }}</span>
                    <div class="flex flex-wrap gap-1.5">
                        <button
                            v-for="n in payload.options.saTextNormalizations"
                            :key="n.value"
                            type="button"
                            class="btn btn-xs"
                            :class="sa.textNormalization === n.value ? 'btn-primary' : 'btn-ghost border border-base-300'"
                            :disabled="saving"
                            @click="sa.textNormalization = n.value"
                        >
                            {{ n.value === "standard" ? tr("standard（默认，实时对话友好）", "standard (default)") : tr("enhanced（播报类更佳）", "enhanced (broadcast)") }}
                        </button>
                    </div>
                </div>

                <p class="text-[11px] text-base-content/55 leading-relaxed border-t border-base-300/60 pt-2">
                    {{ tr(
                        "StepAudio 走 /v1/audio/generate，统一生成人声台词、音效、环境音与背景音乐。默认 wav；介意体积可改 mp3。",
                        "StepAudio uses /v1/audio/generate for dialogue, SFX, ambience, and BGM. Defaults to wav; switch to mp3 for smaller files.",
                    ) }}
                </p>
            </div>

            <!-- StepMusic -->
            <div
                v-show="activeTab === 'stepmusic'"
                class="rounded-box border border-base-300 bg-base-200/40 p-4 flex flex-col gap-3.5"
            >
                <label class="flex flex-col gap-1.5">
                    <span class="text-xs font-medium text-base-content/85">
                        {{ tr(`Base URL（留空 = ${payload.defaults.smBaseUrl}）`, `Base URL (empty = ${payload.defaults.smBaseUrl})`) }}
                    </span>
                    <input v-model="sm.baseUrl" type="url" class="input input-bordered input-sm w-full" :placeholder="payload.defaults.smBaseUrl" :disabled="saving" />
                </label>

                <label class="flex flex-col gap-1.5">
                    <span class="text-xs font-medium text-base-content/85">
                        {{ tr("API Key（platform.stepfun.com → API Key 页）", "API Key (platform.stepfun.com → API Keys)") }}
                    </span>
                    <input v-model="sm.apiKey" type="password" autocomplete="off" class="input input-bordered input-sm w-full font-mono" :placeholder="tr('输入 StepMusic API Key（留空即清空）', 'Enter StepMusic API Key (empty to clear)')" :disabled="saving" />
                </label>

                <div class="flex flex-col gap-1.5">
                    <span class="text-xs font-medium text-base-content/85">{{ tr("模型", "Model") }}</span>
                    <div class="flex flex-wrap gap-1.5">
                        <button
                            v-for="m in payload.options.smModels"
                            :key="m.value"
                            type="button"
                            class="btn btn-xs"
                            :class="sm.model === m.value ? (m.invalid ? 'btn-warning' : 'btn-primary') : (m.invalid ? 'btn-warning btn-outline' : 'btn-ghost border border-base-300')"
                            :disabled="saving"
                            @click="sm.model = m.value"
                        >
                            {{ formatOptionLabel(m) }}
                        </button>
                    </div>
                </div>

                <div class="flex flex-col gap-1.5">
                    <span class="text-xs font-medium text-base-content/85">{{ tr("响应格式", "Response format") }}</span>
                    <div class="flex flex-wrap gap-1.5">
                        <button
                            v-for="f in payload.options.smFormats"
                            :key="f.value"
                            type="button"
                            class="btn btn-xs"
                            :class="sm.responseFormat === f.value ? (f.invalid ? 'btn-warning' : 'btn-primary') : (f.invalid ? 'btn-warning btn-outline' : 'btn-ghost border border-base-300')"
                            :disabled="saving"
                            @click="sm.responseFormat = f.value"
                        >
                            {{ formatOptionLabel(f) }}
                        </button>
                    </div>
                </div>

                <p class="text-[11px] text-base-content/55 leading-relaxed border-t border-base-300/60 pt-2">
                    {{ tr(
                        "StepMusic 走 /v1/audio/music 异步任务（提交即返回，后台每 5 秒轮询，通常 1-3 分钟）。默认 wav；介意体积可改 mp3。",
                        "StepMusic uses async /v1/audio/music tasks polled every 5s (typically 1-3 min). Defaults to wav; switch to mp3 for smaller files.",
                    ) }}
                </p>
            </div>

            <!-- Fish Audio -->
            <div
                v-show="activeTab === 'fishaudio'"
                class="rounded-box border border-base-300 bg-base-200/40 p-4 flex flex-col gap-3.5"
            >
                <label class="flex flex-col gap-1.5">
                    <span class="text-xs font-medium text-base-content/85">
                        {{ tr(`Base URL（留空 = ${payload.defaults.faBaseUrl}；中转站须透传 model 请求头）`, `Base URL (empty = ${payload.defaults.faBaseUrl})`) }}
                    </span>
                    <input v-model="fa.baseUrl" type="url" class="input input-bordered input-sm w-full" :placeholder="payload.defaults.faBaseUrl" :disabled="saving" />
                </label>

                <label class="flex flex-col gap-1.5">
                    <span class="text-xs font-medium text-base-content/85">
                        {{ tr("API Key（fish.audio → API Keys）", "API Key (fish.audio → API Keys)") }}
                    </span>
                    <input v-model="fa.apiKey" type="password" autocomplete="off" class="input input-bordered input-sm w-full font-mono" :placeholder="tr('输入 Fish Audio API Key（留空即清空）', 'Enter Fish Audio API Key (empty to clear)')" :disabled="saving" />
                </label>

                <label class="flex flex-col gap-1.5">
                    <span class="text-xs font-medium text-base-content/85">
                        {{ tr(`模型（默认 ${payload.defaults.faModel}）`, `Model (default ${payload.defaults.faModel})`) }}
                    </span>
                    <select v-model="fa.model" class="select select-bordered select-sm w-full" :disabled="saving">
                        <option v-for="m in payload.options.faModels" :key="m.value" :value="m.value">
                            {{ formatOptionLabel(m) }}
                        </option>
                    </select>
                </label>

                <label class="flex flex-col gap-1.5">
                    <span class="text-xs font-medium text-base-content/85">
                        {{ tr("默认音色 ID（reference_id；留空使用服务端默认音色）", "Default voice ID (reference_id; leave empty for server default)") }}
                    </span>
                    <input v-model="fa.defaultVoice" type="text" class="input input-bordered input-sm w-full font-mono" :disabled="saving" />
                </label>

                <div class="flex flex-col gap-1.5">
                    <span class="text-xs font-medium text-base-content/85">{{ tr("输出格式", "Output format") }}</span>
                    <div class="flex flex-wrap gap-1.5">
                        <button
                            v-for="f in payload.options.faFormats"
                            :key="f.value"
                            type="button"
                            class="btn btn-xs"
                            :class="fa.format === f.value ? (f.invalid ? 'btn-warning' : 'btn-primary') : (f.invalid ? 'btn-warning btn-outline' : 'btn-ghost border border-base-300')"
                            :disabled="saving"
                            @click="fa.format = f.value"
                        >
                            {{ formatOptionLabel(f) }}
                        </button>
                    </div>
                </div>

                <div class="flex flex-col gap-1.5">
                    <span class="text-xs font-medium text-base-content/85">
                        {{ tr("MP3 码率（仅 mp3 格式生效）", "MP3 bitrate (mp3 format only)") }}
                    </span>
                    <div class="flex flex-wrap gap-1.5">
                        <button
                            v-for="b in payload.options.faMp3Bitrates"
                            :key="b.value"
                            type="button"
                            class="btn btn-xs"
                            :class="fa.mp3Bitrate === b.value ? 'btn-primary' : 'btn-ghost border border-base-300'"
                            :disabled="saving"
                            @click="fa.mp3Bitrate = b.value"
                        >
                            {{ formatOptionLabel(b, " kbps") }}
                        </button>
                    </div>
                </div>

                <label class="flex items-center justify-between gap-3 cursor-pointer pt-1 border-t border-base-300/60">
                    <span class="text-xs text-base-content/85">
                        {{ tr("文本归一化（数字、日期、缩写等转为自然口语读法）", "Text normalization (numbers, dates, abbreviations)") }}
                    </span>
                    <input v-model="fa.normalize" type="checkbox" class="toggle toggle-primary toggle-sm shrink-0" :disabled="saving" />
                </label>

                <p class="text-[11px] text-base-content/55 leading-relaxed border-t border-base-300/60 pt-2">
                    {{ tr(
                        "Fish Audio 走 POST /v1/tts 同步语音合成。s3-pro-free 免费但受 fair-use 限流，遇限流或 402 可切换至收费的 s3-pro。",
                        "Fish Audio uses synchronous POST /v1/tts. s3-pro-free is free with fair-use limits; switch to s3-pro if rate-limited.",
                    ) }}
                </p>
            </div>
        </div>
    </ExtensionSettingsShell>
</template>
