<script setup lang="ts">
import { computed, onMounted, ref } from "vue";
import { pickLocaleText, useHostContext, type HostModelGroup } from "@seedagent/sdk/ui";
import ExtensionSettingsShell from "../../../shared/ui/ExtensionSettingsShell.vue";
import SessionModelOverrideField from "../../../shared/ui/SessionModelOverrideField.vue";

interface CompressorSettingsPayload {
    enabled: boolean;
    bash: boolean;
    grep: boolean;
    mcp: boolean;
    web: boolean;
    other: boolean;
    llmReducer: boolean;
    graceSends: number;
    useSessionModel: boolean;
    reducerModel: string;
    modelGroups?: HostModelGroup[];
}

const ctx = useHostContext();
const tr = (zh: string, en: string) => pickLocaleText(ctx.locale, { zh, en });

const loading = ref(true);
const saving = ref(false);
const loadError = ref("");
const statusMessage = ref("");
const statusKind = ref<"info" | "success" | "error" | "warning">("info");

const enabled = ref(true);
const bash = ref(true);
const grep = ref(true);
const mcp = ref(true);
const web = ref(true);
const other = ref(false);
const llmReducer = ref(false);
const graceSendsInput = ref<string | number>("2");
const reducerModel = ref("");
const modelGroups = ref<HostModelGroup[]>([]);
const savedSnapshot = ref("");

const toolToggles = computed(() => [
    { key: "bash" as const, model: bash, label: tr("压缩 bash 输出（日志/构建/测试）", "Compress bash output (logs/build/test)") },
    { key: "grep" as const, model: grep, label: tr("压缩 grep / 搜索结果", "Compress grep / search results") },
    { key: "mcp" as const, model: mcp, label: tr("压缩 MCP 工具输出（JSON）", "Compress MCP tool output (JSON)") },
    { key: "web" as const, model: web, label: tr("压缩 web 工具输出（web_search / web_fetch）", "Compress web tool output (web_search / web_fetch)") },
    { key: "other" as const, model: other, label: tr("压缩其他工具输出（保守，默认关）", "Compress other tool output (conservative, off by default)") },
]);

function snapshot(): string {
    return JSON.stringify({
        enabled: enabled.value,
        bash: bash.value,
        grep: grep.value,
        mcp: mcp.value,
        web: web.value,
        other: other.value,
        llmReducer: llmReducer.value,
        graceSendsInput: String(graceSendsInput.value ?? "").trim(),
        reducerModel: reducerModel.value,
    });
}

const dirty = computed(() => !loading.value && snapshot() !== savedSnapshot.value);

function applyPayload(data: CompressorSettingsPayload) {
    enabled.value = Boolean(data.enabled);
    bash.value = Boolean(data.bash);
    grep.value = Boolean(data.grep);
    mcp.value = Boolean(data.mcp);
    web.value = Boolean(data.web);
    other.value = Boolean(data.other);
    llmReducer.value = Boolean(data.llmReducer);
    graceSendsInput.value = String(data.graceSends ?? 2);
    reducerModel.value = data.useSessionModel ? "" : (data.reducerModel ?? "");
    if (Array.isArray(data.modelGroups)) {
        modelGroups.value = data.modelGroups;
    }
}

async function load() {
    loading.value = true;
    loadError.value = "";
    statusMessage.value = "";
    try {
        const data = await ctx.api.ext<CompressorSettingsPayload>("/settings", { silent: true });
        applyPayload(data);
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
        const trimmedGrace = String(graceSendsInput.value ?? "").trim();
        const parsedGrace = trimmedGrace === "" ? "" : Number(trimmedGrace);
        const body: Record<string, unknown> = {
            enabled: enabled.value,
            bash: bash.value,
            grep: grep.value,
            mcp: mcp.value,
            web: web.value,
            other: other.value,
            llmReducer: llmReducer.value,
            graceSends: trimmedGrace === "" ? "" : (Number.isNaN(parsedGrace) ? trimmedGrace : parsedGrace),
        };
        if (llmReducer.value) {
            body.useSessionModel = !reducerModel.value;
            body.reducerModel = reducerModel.value;
        }
        const res = await ctx.api.ext<CompressorSettingsPayload>("/settings", {
            method: "PUT",
            body,
            silent: true,
        });
        applyPayload(res);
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
            {{ tr("上下文压缩（headroom-lite × SoL-Pi）。", "Context compression (headroom-lite × SoL-Pi).") }}
        </p>

        <div class="rounded-box border border-base-300 bg-base-200/40 p-4 flex flex-col gap-3">
            <label class="flex items-center justify-between gap-3 cursor-pointer pb-2 border-b border-base-300/60">
                <span class="text-xs font-medium text-base-content/90">
                    {{ tr("启用上下文压缩（总开关）", "Enable context compression (master switch)") }}
                </span>
                <input
                    v-model="enabled"
                    type="checkbox"
                    :disabled="saving"
                    class="toggle toggle-primary toggle-sm shrink-0"
                />
            </label>

            <label
                v-for="item in toolToggles"
                :key="item.key"
                class="flex items-center justify-between gap-3 cursor-pointer"
            >
                <span class="text-xs text-base-content/80">{{ item.label }}</span>
                <input
                    v-model="item.model.value"
                    type="checkbox"
                    :disabled="saving"
                    class="checkbox checkbox-primary checkbox-sm shrink-0"
                />
            </label>

            <label v-if="enabled" class="flex flex-col gap-1.5 border-t border-base-300/60 pt-3">
                <span class="text-xs font-medium text-base-content/80">
                    {{ tr("宽限期（0–8）", "Grace period (0–8)") }}
                </span>
                <input
                    v-model="graceSendsInput"
                    type="number"
                    min="0"
                    max="8"
                    step="1"
                    :disabled="saving"
                    class="input input-bordered input-sm w-full"
                />
                <span class="text-xs text-base-content/60">
                    {{ tr("新压缩块前 N 次请求展示原文；0 = 关闭。", "Show original text for the first N requests after compression; 0 disables.") }}
                </span>
            </label>
        </div>

        <div class="rounded-box border border-base-300 bg-base-200/40 p-4 flex flex-col gap-3">
            <label class="flex items-start justify-between gap-3 cursor-pointer">
                <div class="flex flex-col gap-0.5 min-w-0">
                    <span class="text-xs font-medium text-base-content/90">
                        {{ tr("EPR LLM 回执兜底", "EPR LLM receipt fallback") }}
                    </span>
                    <span class="text-xs text-base-content/60 leading-relaxed">
                        {{ tr("启发式无收益的大日志交由 LLM 生成可核验回执（回执模型默认跟随会话当前模型）。", "Large logs without heuristic savings are summarized into verified receipts by an LLM (defaults to session model).") }}
                    </span>
                </div>
                <input
                    v-model="llmReducer"
                    type="checkbox"
                    :disabled="saving"
                    class="toggle toggle-primary toggle-sm shrink-0 mt-0.5"
                />
            </label>

            <div v-if="llmReducer" class="border-t border-base-300/60 pt-3">
                <SessionModelOverrideField
                    v-model="reducerModel"
                    :models="modelGroups"
                    :disabled="saving"
                    :label="tr('EPR 回执模型', 'EPR receipt model')"
                    :empty-label="tr('使用当前 session 模型（默认）', 'Use current session model (default)')"
                    :hint="tr('默认跟随当前会话模型；也可指定独立小模型生成回执。', 'Defaults to the current session model; or choose a dedicated model for receipts.')"
                />
            </div>
        </div>
    </ExtensionSettingsShell>
</template>
