<script setup lang="ts">
import { computed, onMounted, ref } from "vue";
import { ExclamationTriangleIcon } from "@heroicons/vue/24/outline";
import { pickLocaleText, useHostContext } from "@seedagent/sdk/ui";
import ExtensionSettingsShell from "../../../shared/ui/ExtensionSettingsShell.vue";
import type { VideoGenSettingsPayload } from "../settings-routes.js";

const ctx = useHostContext();
const tr = (zh: string, en: string) => pickLocaleText(ctx.locale, { zh, en });

const loading = ref(true);
const saving = ref(false);
const error = ref("");
const statusMessage = ref("");
const statusKind = ref<"info" | "success" | "error" | "warning">("info");

const payload = ref<VideoGenSettingsPayload | null>(null);
const defaultProvider = ref("");
const mmBaseUrl = ref("");
const mmApiKey = ref("");
const mmDefaultModel = ref("");
const mmDefaultResolution = ref("");
const mmDefaultDuration = ref("");
const mmAigcWatermark = ref(false);
const savedSnapshot = ref("");

function snapshot(): string {
    return JSON.stringify({
        defaultProvider: defaultProvider.value,
        mmBaseUrl: mmBaseUrl.value,
        mmApiKey: mmApiKey.value,
        mmDefaultModel: mmDefaultModel.value,
        mmDefaultResolution: mmDefaultResolution.value,
        mmDefaultDuration: mmDefaultDuration.value,
        mmAigcWatermark: mmAigcWatermark.value,
    });
}

const dirty = computed(() => !loading.value && snapshot() !== savedSnapshot.value);

const selectedModelSpec = computed(() =>
    payload.value?.options.models.find((m) => m.value === mmDefaultModel.value),
);

const invalidProviderWarning = computed(() => {
    if (!payload.value?.defaultProviderInvalid) return false;
    return defaultProvider.value === payload.value.defaultProvider;
});

const modelWarning = computed(() => {
    const spec = selectedModelSpec.value;
    if (!spec?.invalid) return "";
    return tr(
        `当前默认模型「${spec.value}」已失效，请切换为可用模型。`,
        `Current default model "${spec.value}" is invalid. Please select a supported model.`,
    );
});

const resolutionWarning = computed(() => {
    const opt = payload.value?.options.resolutions.find((r) => r.value === mmDefaultResolution.value);
    if (opt?.invalid) {
        return tr(
            `当前默认分辨率「${opt.value}」已失效，请切换。`,
            `Current default resolution "${opt.value}" is invalid. Please switch.`,
        );
    }
    const spec = selectedModelSpec.value;
    if (spec && !spec.invalid && !spec.supportedResolutions.includes(mmDefaultResolution.value)) {
        return tr(
            `${spec.value} 不支持分辨率 ${mmDefaultResolution.value}（支持：${spec.supportedResolutions.join(" / ")}）。`,
            `${spec.value} does not support ${mmDefaultResolution.value} (supported: ${spec.supportedResolutions.join(" / ")}).`,
        );
    }
    return "";
});

const durationWarning = computed(() => {
    const opt = payload.value?.options.durations.find((d) => d.value === mmDefaultDuration.value);
    if (opt?.invalid) {
        return tr(
            `当前默认时长「${opt.value}」已失效，请切换。`,
            `Current default duration "${opt.value}" is invalid. Please switch.`,
        );
    }
    const spec = selectedModelSpec.value;
    const sec = Number(mmDefaultDuration.value);
    if (spec && !spec.invalid && (!Number.isInteger(sec) || sec < spec.minDuration || sec > spec.maxDuration)) {
        return tr(
            `${spec.value} 仅支持 ${spec.minDuration}–${spec.maxDuration} 秒。`,
            `${spec.value} only supports ${spec.minDuration}–${spec.maxDuration} seconds.`,
        );
    }
    return "";
});

function applyPayload(data: VideoGenSettingsPayload) {
    payload.value = data;
    defaultProvider.value = data.defaultProvider;
    mmBaseUrl.value = data.minimax.baseUrl;
    mmApiKey.value = data.minimax.apiKey;
    mmDefaultModel.value = data.minimax.defaultModel;
    mmDefaultResolution.value = data.minimax.defaultResolution;
    mmDefaultDuration.value = data.minimax.defaultDuration;
    mmAigcWatermark.value = data.minimax.aigcWatermark;
    savedSnapshot.value = snapshot();
}

async function loadSettings() {
    loading.value = true;
    error.value = "";
    statusMessage.value = "";
    try {
        const data = await ctx.api.ext<VideoGenSettingsPayload>("/settings", { silent: true });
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
        const updated = await ctx.api.ext<VideoGenSettingsPayload>("/settings", {
            method: "PUT",
            body: {
                defaultProvider: defaultProvider.value,
                minimax: {
                    baseUrl: mmBaseUrl.value,
                    apiKey: mmApiKey.value,
                    defaultModel: mmDefaultModel.value,
                    defaultResolution: mmDefaultResolution.value,
                    defaultDuration: mmDefaultDuration.value,
                    aigcWatermark: mmAigcWatermark.value,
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

function isResolutionSupported(resValue: string): boolean {
    const spec = selectedModelSpec.value;
    if (!spec || spec.invalid) return true;
    return spec.supportedResolutions.includes(resValue);
}

function isDurationSupported(seconds: number | undefined): boolean {
    if (seconds === undefined) return false;
    const spec = selectedModelSpec.value;
    if (!spec || spec.invalid) return true;
    return seconds >= spec.minDuration && seconds <= spec.maxDuration;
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
            <!-- 默认视频提供商 -->
            <div class="rounded-box border border-base-300 bg-base-200/40 p-4 flex flex-col gap-2">
                <label class="text-xs font-medium text-base-content/85">
                    {{ tr("默认视频提供商", "Default video provider") }}
                </label>
                <select
                    v-model="defaultProvider"
                    class="select select-bordered select-sm w-full"
                    :disabled="saving"
                >
                    <option value="">{{ tr("随机选择", "Random") }}</option>
                    <option
                        v-for="p in payload.providers"
                        :key="p.id"
                        :value="p.id"
                    >
                        {{ p.configured ? p.label : `${p.label}${tr("（未配置密钥）", " (missing API key)")}` }}
                    </option>
                    <option
                        v-if="payload.defaultProviderInvalid"
                        :value="payload.defaultProvider"
                    >
                        {{ payload.defaultProvider }}{{ tr("（已失效，请切换）", " (invalid, please switch)") }}
                    </option>
                </select>
                <p class="text-xs text-base-content/60 leading-relaxed">
                    {{ tr(
                        "generate_video 未指定 provider 且按 model 反查不中时使用；留空则从已配置提供商中随机选择；已选但未配置密钥时将直接报错。",
                        "Used when generate_video omits provider and model lookup misses. Leave empty to pick randomly from configured providers.",
                    ) }}
                </p>
                <div
                    v-if="invalidProviderWarning"
                    class="alert alert-warning alert-soft py-2 px-3 text-xs flex items-start gap-2"
                >
                    <ExclamationTriangleIcon class="h-4 w-4 shrink-0 mt-0.5" />
                    <span>
                        {{ tr(
                            `当前默认渠道「${defaultProvider}」不在注册表中，请切换或改回随机选择。`,
                            `Default provider "${defaultProvider}" is not registered. Switch or reset to random.`,
                        ) }}
                    </span>
                </div>
            </div>

            <!-- MiniMax 配置页 -->
            <div class="rounded-box border border-base-300 bg-base-200/40 p-4 flex flex-col gap-4">
                <h3 class="text-sm font-medium text-base-content/90">MiniMax</h3>
                <label class="flex flex-col gap-1.5">
                    <span class="text-xs font-medium text-base-content/85">
                        {{ tr(
                            `Base URL（留空 = 默认 ${payload.defaults.baseUrl}；中转站可改）`,
                            `Base URL (empty = default ${payload.defaults.baseUrl})`,
                        ) }}
                    </span>
                    <input
                        v-model="mmBaseUrl"
                        type="url"
                        class="input input-bordered input-sm w-full"
                        :placeholder="payload.defaults.baseUrl"
                        :disabled="saving"
                    />
                </label>

                <label class="flex flex-col gap-1.5">
                    <span class="text-xs font-medium text-base-content/85">
                        {{ tr(
                            "API Key（platform.minimax.cn → 用户中心 → 接口密钥）",
                            "API Key (platform.minimax.cn → User Center → API Keys)",
                        ) }}
                    </span>
                    <input
                        v-model="mmApiKey"
                        type="password"
                        autocomplete="off"
                        class="input input-bordered input-sm w-full font-mono"
                        :placeholder="tr('输入 MiniMax API Key（留空即清空）', 'Enter MiniMax API Key')"
                        :disabled="saving"
                    />
                </label>

                <!-- 默认模型 -->
                <div class="flex flex-col gap-1.5">
                    <span class="text-xs font-medium text-base-content/85">
                        {{ tr("默认模型", "Default model") }}
                    </span>
                    <div class="flex flex-wrap gap-1.5">
                        <button
                            v-for="m in payload.options.models"
                            :key="m.value"
                            type="button"
                            class="btn btn-xs"
                            :class="[
                                mmDefaultModel === m.value
                                    ? (m.invalid ? 'btn-warning' : 'btn-primary')
                                    : (m.invalid ? 'btn-warning btn-outline' : 'btn-ghost border border-base-300'),
                            ]"
                            :disabled="saving"
                            @click="mmDefaultModel = m.value"
                        >
                            {{ m.value }}
                            <span v-if="m.isDefault" class="opacity-75">{{ tr("（默认）", " (default)") }}</span>
                            <span v-else-if="m.invalid">{{ tr("（已失效）", " (invalid)") }}</span>
                        </button>
                    </div>
                    <p v-if="modelWarning" class="text-xs text-warning flex items-center gap-1">
                        <ExclamationTriangleIcon class="h-3.5 w-3.5 shrink-0" />
                        <span>{{ modelWarning }}</span>
                    </p>
                </div>

                <!-- 默认分辨率 -->
                <div class="flex flex-col gap-1.5">
                    <span class="text-xs font-medium text-base-content/85">
                        {{ tr("默认分辨率", "Default resolution") }}
                    </span>
                    <div class="flex flex-wrap gap-1.5">
                        <button
                            v-for="r in payload.options.resolutions"
                            :key="r.value"
                            type="button"
                            class="btn btn-xs"
                            :class="[
                                mmDefaultResolution === r.value
                                    ? (r.invalid || !isResolutionSupported(r.value) ? 'btn-warning' : 'btn-primary')
                                    : (r.invalid ? 'btn-warning btn-outline' : !isResolutionSupported(r.value) ? 'btn-ghost border border-dashed border-base-300 opacity-55' : 'btn-ghost border border-base-300'),
                            ]"
                            :disabled="saving"
                            @click="mmDefaultResolution = r.value"
                        >
                            {{ r.value }}
                            <span v-if="r.isDefault" class="opacity-75">{{ tr("（默认）", " (default)") }}</span>
                            <span v-else-if="r.invalid">{{ tr("（已失效）", " (invalid)") }}</span>
                        </button>
                    </div>
                    <p v-if="resolutionWarning" class="text-xs text-warning flex items-center gap-1">
                        <ExclamationTriangleIcon class="h-3.5 w-3.5 shrink-0" />
                        <span>{{ resolutionWarning }}</span>
                    </p>
                </div>

                <!-- 默认时长 -->
                <div class="flex flex-col gap-1.5">
                    <span class="text-xs font-medium text-base-content/85">
                        {{ tr("默认时长（秒）", "Default duration (seconds)") }}
                    </span>
                    <div class="flex flex-wrap gap-1.5">
                        <button
                            v-for="d in payload.options.durations"
                            :key="d.value"
                            type="button"
                            class="btn btn-xs"
                            :class="[
                                mmDefaultDuration === d.value
                                    ? (d.invalid || !isDurationSupported(d.seconds) ? 'btn-warning' : 'btn-primary')
                                    : (d.invalid ? 'btn-warning btn-outline' : !isDurationSupported(d.seconds) ? 'btn-ghost border border-dashed border-base-300 opacity-55' : 'btn-ghost border border-base-300'),
                            ]"
                            :disabled="saving"
                            @click="mmDefaultDuration = d.value"
                        >
                            {{ d.invalid ? `${d.value}${tr("（已失效）", " (invalid)")}` : `${d.value}${tr(" 秒", "s")}` }}
                            <span v-if="d.isDefault" class="opacity-75">{{ tr("（默认）", " (default)") }}</span>
                        </button>
                    </div>
                    <p v-if="durationWarning" class="text-xs text-warning flex items-center gap-1">
                        <ExclamationTriangleIcon class="h-3.5 w-3.5 shrink-0" />
                        <span>{{ durationWarning }}</span>
                    </p>
                </div>

                <label class="flex items-center justify-between gap-3 cursor-pointer pt-1 border-t border-base-300/60">
                    <span class="text-xs text-base-content/85">
                        {{ tr("在生成视频中添加 AIGC 标识水印（上游默认关闭）", "Add AIGC watermark to generated videos (off by default)") }}
                    </span>
                    <input
                        v-model="mmAigcWatermark"
                        type="checkbox"
                        class="toggle toggle-primary toggle-sm shrink-0"
                        :disabled="saving"
                    />
                </label>

                <p class="text-[11px] text-base-content/55 leading-relaxed border-t border-base-300/60 pt-2.5">
                    {{ tr(
                        "MiniMax 视频生成 V2 走 /v2/video_generation 异步任务（提交即返回，后台每 10 秒轮询，完成后自动把 /assets 播放链接注入会话）。默认分辨率与默认时长会按所选模型的档位校验（如 H3-Max 不支持 4 秒、非 H3 不支持 2K），非法组合保存会被拒绝。",
                        "MiniMax Video Generation V2 uses async /v2/video_generation jobs polled every 10s. Default resolution and duration are validated against the selected model (e.g. H3-Max does not support 4s; only H3 supports 2K).",
                    ) }}
                </p>
            </div>
        </div>
    </ExtensionSettingsShell>
</template>
