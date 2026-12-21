<script setup lang="ts">
import { computed, onMounted, ref } from "vue";
import { pickLocaleText, useHostContext } from "@seedagent/sdk/ui";
import ExtensionSettingsShell from "../../../shared/ui/ExtensionSettingsShell.vue";

interface SettingsPayload {
    apiKey: string;
    voice: string;
    language: string;
    listenModel: string;
}

const ctx = useHostContext();
const tr = (zh: string, en: string) => pickLocaleText(ctx.locale, { zh, en });

const loading = ref(true);
const saving = ref(false);
const error = ref("");
const statusMessage = ref("");
const statusKind = ref<"info" | "success" | "error" | "warning">("info");

const apiKey = ref("");
const voice = ref("");
const language = ref("");
const listenModel = ref("");
const saved = ref("");

const snapshot = () => JSON.stringify([apiKey.value, voice.value, language.value, listenModel.value]);
const dirty = computed(() => snapshot() !== saved.value);

function apply(data: SettingsPayload) {
    apiKey.value = data.apiKey;
    voice.value = data.voice;
    language.value = data.language;
    listenModel.value = data.listenModel;
    saved.value = snapshot();
}

async function load() {
    loading.value = true;
    error.value = "";
    try {
        apply(await ctx.api.ext<SettingsPayload>("/settings", { silent: true }));
    } catch (e) {
        error.value = e instanceof Error ? e.message : String(e);
    } finally {
        loading.value = false;
    }
}

async function save() {
    saving.value = true;
    statusMessage.value = "";
    try {
        apply(await ctx.api.ext<SettingsPayload>("/settings", {
            method: "PUT",
            body: {
                apiKey: apiKey.value,
                voice: voice.value,
                language: language.value,
                listenModel: listenModel.value,
            },
            silent: true,
        }));
        statusKind.value = "success";
        statusMessage.value = tr("语音通话设置已保存", "Voice call settings saved");
    } catch (e) {
        statusKind.value = "error";
        statusMessage.value = e instanceof Error ? e.message : String(e);
    } finally {
        saving.value = false;
    }
}

onMounted(() => void load());
</script>

<template>
    <ExtensionSettingsShell
        :loading="loading"
        :saving="saving"
        :error="error"
        :dirty="dirty"
        :status-message="statusMessage"
        :status-kind="statusKind"
        @save="save"
        @retry="load"
    >
        <div class="flex flex-col gap-4">
            <label class="flex flex-col gap-1.5">
                <span class="text-xs font-medium text-base-content/80">Deepgram API Key</span>
                <input
                    v-model="apiKey"
                    type="password"
                    class="input input-bordered input-sm w-full"
                    :disabled="saving"
                    placeholder="Deepgram API key"
                />
                <span class="text-[11px] text-base-content/50 leading-relaxed">
                    {{ tr(
                        "客户端用这个 key 直连 Deepgram。",
                        "The client connects to Deepgram directly with this key.",
                    ) }}
                </span>
            </label>
            <label class="flex flex-col gap-1.5">
                <span class="text-xs font-medium text-base-content/80">{{ tr("声音", "Voice") }}</span>
                <input v-model="voice" class="input input-bordered input-sm w-full" :disabled="saving" />
            </label>
            <label class="flex flex-col gap-1.5">
                <span class="text-xs font-medium text-base-content/80">{{ tr("语言", "Language") }}</span>
                <input v-model="language" class="input input-bordered input-sm w-full" :disabled="saving" />
            </label>
            <label class="flex flex-col gap-1.5">
                <span class="text-xs font-medium text-base-content/80">{{ tr("识别模型", "Listen model") }}</span>
                <input v-model="listenModel" class="input input-bordered input-sm w-full" :disabled="saving" />
                <span class="text-[11px] text-base-content/50 leading-relaxed">
                    {{ tr(
                        "默认 flux-general-multi（带说完判断）；不行可换 nova-3。",
                        "Default flux-general-multi (turn detection); switch to nova-3 if it misbehaves.",
                    ) }}
                </span>
            </label>
        </div>
    </ExtensionSettingsShell>
</template>
