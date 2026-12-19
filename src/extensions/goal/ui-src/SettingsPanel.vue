<script setup lang="ts">
import { computed, onMounted, ref } from "vue";
import { pickLocaleText, useHostContext, type HostModelGroup } from "@seedagent/sdk/ui";
import ExtensionSettingsShell from "../../../shared/ui/ExtensionSettingsShell.vue";
import SessionModelOverrideField from "../../../shared/ui/SessionModelOverrideField.vue";

interface GoalSettingsPayload {
    turns: number | null;
    turnPrompt: string;
    useSessionModel: boolean;
    judgeModel: string;
    modelGroups?: HostModelGroup[];
}

const ctx = useHostContext();
const tr = (zh: string, en: string) => pickLocaleText(ctx.locale, { zh, en });

const loading = ref(true);
const saving = ref(false);
const loadError = ref("");
const statusMessage = ref("");
const statusKind = ref<"info" | "success" | "error" | "warning">("info");

const turnsInput = ref<string | number>("");
const turnPrompt = ref("");
const judgeModel = ref("");
const modelGroups = ref<HostModelGroup[]>([]);
const savedSnapshot = ref("");

function snapshot(): string {
    return JSON.stringify({
        turnsInput: String(turnsInput.value ?? "").trim(),
        turnPrompt: turnPrompt.value,
        judgeModel: judgeModel.value,
    });
}

const dirty = computed(() => !loading.value && snapshot() !== savedSnapshot.value);

async function load() {
    loading.value = true;
    loadError.value = "";
    statusMessage.value = "";
    try {
        const data = await ctx.api.ext<GoalSettingsPayload>("/settings", { silent: true });
        turnsInput.value = data.turns !== null && data.turns !== undefined ? String(data.turns) : "";
        turnPrompt.value = data.turnPrompt ?? "";
        judgeModel.value = data.useSessionModel ? "" : (data.judgeModel ?? "");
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
        const trimmedTurns = String(turnsInput.value ?? "").trim();
        const turns = trimmedTurns === "" ? null : Number(trimmedTurns);
        const res = await ctx.api.ext<GoalSettingsPayload>("/settings", {
            method: "PUT",
            body: {
                turns: trimmedTurns === "" ? null : (Number.isNaN(turns) ? trimmedTurns : turns),
                turnPrompt: turnPrompt.value,
                useSessionModel: !judgeModel.value,
                judgeModel: judgeModel.value,
            },
            silent: true,
        });
        turnsInput.value = res.turns !== null && res.turns !== undefined ? String(res.turns) : "";
        turnPrompt.value = res.turnPrompt ?? "";
        judgeModel.value = res.useSessionModel ? "" : (res.judgeModel ?? "");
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
        <p class="text-xs text-base-content/70 leading-relaxed">
            {{ tr("未在命令行显式传入时使用的默认参数；命令行参数永远优先。", "Default arguments used when not explicitly specified on the command line; CLI arguments always take precedence.") }}
        </p>

        <div class="rounded-box border border-base-300 bg-base-200/40 p-4 flex flex-col gap-4">
            <label class="flex flex-col gap-1.5">
                <span class="text-xs font-medium text-base-content/80">
                    {{ tr("默认轮数（--turns）", "Default max turns (--turns)") }}
                </span>
                <input
                    v-model="turnsInput"
                    type="number"
                    min="1"
                    step="1"
                    :disabled="saving"
                    class="input input-bordered input-sm w-full"
                    :placeholder="tr('留空 = 不限轮数', 'Leave empty = unlimited')"
                />
                <span class="text-xs text-base-content/60">
                    {{ tr("正整数；留空表示不限轮数（仅由裁判、中止或异常停止）。", "Positive integer; leave empty for unlimited turns (stopped only by judge, abort, or error).") }}
                </span>
            </label>

            <label class="flex flex-col gap-1.5">
                <span class="text-xs font-medium text-base-content/80">
                    {{ tr("默认续跑消息（--turn-prompt）", "Default turn prompt (--turn-prompt)") }}
                </span>
                <textarea
                    v-model="turnPrompt"
                    rows="3"
                    :disabled="saving"
                    class="textarea textarea-bordered textarea-sm w-full leading-relaxed"
                    :placeholder="tr('留空 = 内置完成核对纪律', 'Leave empty = built-in completion checklist')"
                />
                <span class="text-xs text-base-content/60">
                    {{ tr("固定轮数模式下每轮发送此消息；裁判模式下仅在裁判 continueMessage 为空时作为 fallback。", "Sent every turn in fixed-turn mode; used as fallback in judge mode when continueMessage is empty.") }}
                </span>
            </label>

            <SessionModelOverrideField
                v-model="judgeModel"
                :models="modelGroups"
                :disabled="saving"
                :label="tr('裁判模型', 'Judge model')"
                :empty-label="tr('使用当前 session 模型（默认）', 'Use current session model (default)')"
                :hint="tr('默认跟随当前会话模型；也可指定独立裁判模型。', 'Defaults to the current session model; or choose a dedicated judge model.')"
            />
        </div>
    </ExtensionSettingsShell>
</template>
