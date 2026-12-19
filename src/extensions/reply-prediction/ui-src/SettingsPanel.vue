<script setup lang="ts">
import { computed, onMounted, ref } from "vue";
import { pickLocaleText, useHostContext, type HostModelGroup } from "@seedagent/sdk/ui";
import ExtensionSettingsShell from "../../../shared/ui/ExtensionSettingsShell.vue";
import SessionModelOverrideField from "../../../shared/ui/SessionModelOverrideField.vue";

interface ReplyPredictionSettingsPayload {
    useSessionModel: boolean;
    model: string;
    injectText: string;
    tailTurns: number | null;
    tailTurnsDefault?: number;
    tailTurnsMin?: number;
    tailTurnsMax?: number;
    modelGroups?: HostModelGroup[];
}

const ctx = useHostContext();
const tr = (zh: string, en: string) => pickLocaleText(ctx.locale, { zh, en });

const loading = ref(true);
const saving = ref(false);
const loadError = ref("");
const statusMessage = ref("");
const statusKind = ref<"info" | "success" | "error" | "warning">("info");

const model = ref("");
const injectText = ref("");
const tailTurnsInput = ref<string | number>("");
const tailTurnsDefault = ref(6);
const tailTurnsMin = ref(2);
const tailTurnsMax = ref(20);
const modelGroups = ref<HostModelGroup[]>([]);
const savedSnapshot = ref("");

function snapshot(): string {
    return JSON.stringify({
        model: model.value,
        injectText: injectText.value,
        tailTurnsInput: String(tailTurnsInput.value ?? "").trim(),
    });
}

const dirty = computed(() => !loading.value && snapshot() !== savedSnapshot.value);

async function load() {
    loading.value = true;
    loadError.value = "";
    statusMessage.value = "";
    try {
        const data = await ctx.api.ext<ReplyPredictionSettingsPayload>("/settings", { silent: true });
        model.value = data.useSessionModel ? "" : (data.model ?? "");
        injectText.value = data.injectText ?? "";
        tailTurnsDefault.value = data.tailTurnsDefault ?? 6;
        tailTurnsMin.value = data.tailTurnsMin ?? 2;
        tailTurnsMax.value = data.tailTurnsMax ?? 20;
        tailTurnsInput.value = data.tailTurns !== null && data.tailTurns !== undefined ? String(data.tailTurns) : "";
        modelGroups.value = Array.isArray(data.modelGroups) ? data.modelGroups : [];
        savedSnapshot.value = snapshot();
    } catch (err) {
        loadError.value = err instanceof Error ? err.message : String(err);
    } finally {
        loading.value = false;
    }
}

async function save() {
    if (saving.value) return;
    saving.value = true;
    statusMessage.value = "";
    try {
        const trimmedTail = String(tailTurnsInput.value ?? "").trim();
        const parsedTail = trimmedTail === "" ? "" : Number(trimmedTail);
        const res = await ctx.api.ext<ReplyPredictionSettingsPayload>("/settings", {
            method: "PUT",
            body: {
                useSessionModel: !model.value,
                model: model.value,
                injectText: injectText.value,
                tailTurns: trimmedTail === "" ? "" : (Number.isNaN(parsedTail) ? trimmedTail : parsedTail),
            },
            silent: true,
        });
        model.value = res.useSessionModel ? "" : (res.model ?? "");
        injectText.value = res.injectText ?? "";
        tailTurnsInput.value = res.tailTurns !== null && res.tailTurns !== undefined ? String(res.tailTurns) : "";
        savedSnapshot.value = snapshot();
        statusKind.value = "success";
        statusMessage.value = tr("设置已保存", "Settings saved");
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
        :error="loadError"
        :dirty="dirty"
        :status-message="statusMessage"
        :status-kind="statusKind"
        @save="save"
        @retry="load"
    >
        <div class="rounded-box border border-base-300 bg-base-200/40 p-4 flex flex-col gap-3">
            <SessionModelOverrideField
                v-model="model"
                :models="modelGroups"
                :disabled="saving"
                :label="tr('预测模型', 'Prediction model')"
                :empty-label="tr('使用当前 session 模型（默认）', 'Use current session model (default)')"
                :hint="tr('默认跟随当前会话模型预测；也可指定更快的轻量模型。', 'Defaults to the current session model; or choose a faster lightweight model.')"
            />
        </div>

        <div class="rounded-box border border-base-300 bg-base-200/40 p-4 flex flex-col gap-1.5">
            <div class="flex items-center justify-between gap-2">
                <span class="text-xs font-medium text-base-content/80">
                    {{ tr("自我说明（可选）", "Persona note (optional)") }}
                </span>
                <span
                    class="text-[11px] tabular-nums"
                    :class="injectText.length > 500 ? 'text-error' : 'text-base-content/50'"
                >
                    {{ injectText.length }}/500
                </span>
            </div>
            <textarea
                v-model="injectText"
                rows="3"
                maxlength="500"
                :disabled="saving"
                class="textarea textarea-bordered textarea-sm w-full leading-relaxed"
                :placeholder="tr('例如：我是中文用户，说话简短随意，常谈代码。', 'e.g. I write short, casual messages mostly about coding.')"
            />
            <span class="text-xs text-base-content/60 leading-relaxed">
                {{ tr("用一两句话描述你的说话习惯或身份背景，预测结果会更贴近你的口吻。", "Describe your tone or background in a sentence or two so predictions match your voice.") }}
            </span>
        </div>

        <div class="rounded-box border border-base-300 bg-base-200/40 p-4 flex flex-col gap-1.5">
            <span class="text-xs font-medium text-base-content/80">
                {{ tr(`上下文回合数（${tailTurnsMin}~${tailTurnsMax}）`, `Context turns (${tailTurnsMin}–${tailTurnsMax})`) }}
            </span>
            <input
                v-model="tailTurnsInput"
                type="number"
                :min="tailTurnsMin"
                :max="tailTurnsMax"
                step="1"
                :disabled="saving"
                :placeholder="tr(`留空 = 默认 ${tailTurnsDefault}`, `Leave empty = default ${tailTurnsDefault}`)"
                class="input input-bordered input-sm w-full"
            />
            <span class="text-xs text-base-content/60 leading-relaxed">
                {{
                    tr(
                        `预测可见的最近对话轮数，默认 ${tailTurnsDefault}，范围 ${tailTurnsMin}~${tailTurnsMax}（一次提问连发多条 + AI 一条回复算一回合）。`,
                        `Recent turns visible to the predictor (default ${tailTurnsDefault}, range ${tailTurnsMin}–${tailTurnsMax}; consecutive user messages plus one AI reply count as one turn).`,
                    )
                }}
            </span>
        </div>
    </ExtensionSettingsShell>
</template>
