<script setup lang="ts">
/** Familiar memory model and extension-owned memory statistics. */
import { computed, onMounted, reactive, ref } from "vue";
import { BookOpenIcon } from "@heroicons/vue/24/outline";
import { pickLocaleText, useHostContext, type HostModelGroup } from "@seedagent/sdk/ui";
import ExtensionSettingsShell from "../../../shared/ui/ExtensionSettingsShell.vue";
import SessionModelOverrideField from "../../../shared/ui/SessionModelOverrideField.vue";
import type { FamiliarConfig, FamiliarMemoryOverview } from "../types.js";
import { useFamiliarStore } from "./familiar-store.js";

interface SettingsPayload {
    config: FamiliarConfig;
    sessionExists: boolean;
    memory?: FamiliarMemoryOverview;
    modelGroups?: HostModelGroup[];
}

const ctx = useHostContext();
const tr = (zh: string, en: string) => pickLocaleText(ctx.locale, { zh, en });
const store = useFamiliarStore(ctx);

const loading = ref(true);
const saving = ref(false);
const error = ref("");
const statusMessage = ref("");
const statusKind = ref<"info" | "success" | "error" | "warning">("info");

const modelGroups = ref<HostModelGroup[]>([]);
const memoryInfo = ref<FamiliarMemoryOverview | undefined>(undefined);
const snapshot = ref("");

const form = reactive({
    memoryModel: "",
});

function serializeForm(): string {
    return JSON.stringify(form);
}

const dirty = computed(() => !loading.value && snapshot.value !== "" && serializeForm() !== snapshot.value);
function applyPayload(data: SettingsPayload) {
    if (Array.isArray(data.modelGroups)) {
        modelGroups.value = data.modelGroups;
    }
    memoryInfo.value = data.memory;

    form.memoryModel = data.config.memoryModel
        ? `${data.config.memoryModel.provider}/${data.config.memoryModel.modelId}`
        : "";
    snapshot.value = serializeForm();
}

async function load() {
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

async function save() {
    if (saving.value) return;

    saving.value = true;
    statusMessage.value = "";
    try {
        let memoryModelPayload: { provider: string; modelId: string } | null = null;
        if (form.memoryModel) {
            const slash = form.memoryModel.indexOf("/");
            if (slash > 0 && slash < form.memoryModel.length - 1) {
                memoryModelPayload = {
                    provider: form.memoryModel.slice(0, slash),
                    modelId: form.memoryModel.slice(slash + 1),
                };
            }
        }
        const res = await ctx.api.ext<SettingsPayload>("/settings", {
            method: "PUT",
            body: {
                memoryModel: memoryModelPayload,
            },
        });
        applyPayload(res);
        await store.refreshState(ctx, { silent: true });

        statusKind.value = "success";
        statusMessage.value = tr("设置已保存","Settings saved");
    } catch (err) {
        statusKind.value = "error";
        statusMessage.value = err instanceof Error ? err.message : String(err);
    } finally {
        saving.value = false;
    }
}

onMounted(() => {
    void load();
});
</script>

<template>
    <ExtensionSettingsShell
        :loading="loading"
        :saving="saving"
        :error="error"
        :dirty="dirty"
        :save-disabled="!dirty"
        :status-message="statusMessage"
        :status-kind="statusKind"
        @retry="load"
        @save="save"
    >
        <SessionModelOverrideField
            v-model="form.memoryModel"
            :models="modelGroups"
            :disabled="saving"
            :label="tr('记忆模型', 'Memory model')"
            :empty-label="tr('使用当前 session 模型（默认）', 'Use current session model (default)')"
            :hint="tr('默认跟随当前会话模型；也可为记忆整理指定独立模型。', 'Defaults to the current session model; or choose a dedicated model for memory organization.')"
        />

        <div class="rounded-xl border border-base-300/80 bg-base-200/35 p-3 flex flex-col gap-2">
            <div class="min-w-0">
                <div class="text-xs font-medium flex items-center gap-1.5">
                    <BookOpenIcon class="w-4 h-4 text-primary" />
                    <span>{{ tr("陪伴精灵独立长期记忆", "Independent Long-Term Memory") }}</span>
                </div>
                <p class="text-[11px] text-base-content/60 mt-0.5 leading-relaxed">
                    {{
                        tr(
                            "记忆独立存储于扩展专属目录（extension-data/familiar/memory/），不跟随任何智能体，清空聊天时完整保留。",
                            "Stored independently under extension-data/familiar/memory/, preserved across chat clears.",
                        )
                    }}
                </p>
            </div>

            <div v-if="memoryInfo" class="text-[11px] text-base-content/60 pt-2 border-t border-base-300/60 flex flex-wrap gap-x-4 gap-y-1">
                <span>
                    {{ tr("存储位置：", "Storage: ") }}
                    <strong>{{ tr("陪伴精灵独立目录", "Familiar Vault") }}</strong>
                </span>
                <span>
                    {{ tr("场景记忆：", "Scene memories: ") }}
                    <strong>{{ memoryInfo.sceneCount }}</strong>
                    <span class="opacity-75">
                        ({{ tr(`自动 ${memoryInfo.autoSceneCount ?? 0} / 手工 ${memoryInfo.manualSceneCount ?? 0}`, `Auto ${memoryInfo.autoSceneCount ?? 0} / Manual ${memoryInfo.manualSceneCount ?? 0}`) }})
                    </span>
                </span>
                <span>
                    {{ tr("记忆条目：", "Memory entries: ") }}
                    <strong>{{ memoryInfo.recordCount }}</strong>
                </span>
                <span>
                    {{ tr("原始对话：", "Captured turns: ") }}
                    <strong>{{ memoryInfo.episodeCount }}</strong>
                </span>
            </div>
        </div>
    </ExtensionSettingsShell>
</template>
