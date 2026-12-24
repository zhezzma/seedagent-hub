<script setup lang="ts">
/**
 * FamiliarSettingsPanel.vue — 扩展设置弹窗（extension-settings 插槽）：
 * - 支持切换绑定的宿主 Agent，并明确提示「换绑会清空聊天记录」（陪伴精灵独立存储的记忆、活动与形象保留）；
 * - 保存换绑时触发危险操作二次确认；
 * - 展示陪伴精灵独立记忆库统计（画像 / 场景块 / 已沉淀对话轮次）。
 */
import { computed, onMounted, reactive, ref } from "vue";
import { ExclamationTriangleIcon, BookOpenIcon } from "@heroicons/vue/24/outline";
import { pickLocaleText, useHostContext } from "@seedagent/sdk/ui";
import ExtensionSettingsShell from "../../../shared/ui/ExtensionSettingsShell.vue";
import type { FamiliarAgentOption, FamiliarConfig, FamiliarMemoryOverview } from "../types.js";
import { useFamiliarStore } from "./familiar-store.js";

interface SettingsPayload {
    config: FamiliarConfig;
    agents: FamiliarAgentOption[];
    sessionExists: boolean;
    memory?: FamiliarMemoryOverview;
}

const ctx = useHostContext();
const tr = (zh: string, en: string) => pickLocaleText(ctx.locale, { zh, en });
const store = useFamiliarStore(ctx);

const loading = ref(true);
const saving = ref(false);
const error = ref("");
const statusMessage = ref("");
const statusKind = ref<"info" | "success" | "error" | "warning">("info");

const agents = ref<FamiliarAgentOption[]>([]);
const originalBoundAgentId = ref("");
const currentSessionId = ref("");
const sessionExists = ref(false);
const memoryInfo = ref<FamiliarMemoryOverview | undefined>(undefined);
const snapshot = ref("");

const form = reactive({
    boundAgentId: "",
    name: "Dot",
    memorySyncEnabled: true,
});

function serializeForm(): string {
    return JSON.stringify(form);
}

const dirty = computed(() => !loading.value && snapshot.value !== "" && serializeForm() !== snapshot.value);
const isSwitchingAgent = computed(
    () => Boolean(originalBoundAgentId.value && form.boundAgentId && form.boundAgentId !== originalBoundAgentId.value),
);

function applyPayload(data: SettingsPayload) {
    agents.value = Array.isArray(data.agents) ? data.agents : [];
    originalBoundAgentId.value = data.config.boundAgentId || "";
    currentSessionId.value = data.config.sessionId || "";
    sessionExists.value = Boolean(data.sessionExists);
    memoryInfo.value = data.memory;

    form.boundAgentId = data.config.boundAgentId || "";
    form.name = data.config.name || "Dot";
    form.memorySyncEnabled = data.config.memorySyncEnabled !== false;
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

    if (isSwitchingAgent.value) {
        const targetAgent = agents.value.find((a) => a.id === form.boundAgentId);
        const ok = await ctx.ui.confirm({
            title: tr("确认切换绑定智能体？", "Confirm Agent Rebinding?"),
            message: tr(
                `切换绑定到「${targetAgent?.name || form.boundAgentId}」将会清空陪伴精灵当前的聊天记录，并在新智能体下开启新对话（陪伴精灵独立存储的长期记忆、活动进度与形象配置会完整保留）。确定继续吗？`,
                `Rebinding to "${targetAgent?.name || form.boundAgentId}" will clear the current Familiar chat history and open a new thread under the new agent (independent memory, activities, and profile are preserved). Continue?`,
            ),
            confirmText: tr("确认换绑并清空聊天记录", "Rebind & Clear Chat"),
            danger: true,
        });
        if (!ok) return;
    }

    saving.value = true;
    statusMessage.value = "";
    const previousSessionId = currentSessionId.value;
    try {
        const res = await ctx.api.ext<SettingsPayload & { rebound?: boolean; sessionId?: string }>("/settings", {
            method: "PUT",
            body: {
                boundAgentId: form.boundAgentId,
                name: form.name.trim() || "Dot",
                memorySyncEnabled: form.memorySyncEnabled,
                ...(isSwitchingAgent.value ? { confirmRebind: true } : {}),
            },
        });
        applyPayload(res);
        await store.refreshState(ctx, { silent: true });

        if (res.rebound) {
            statusKind.value = "warning";
            statusMessage.value = tr("已完成换绑并清空旧聊天记录，新会话已就绪。", "Rebound agent and cleared previous chat history.");
            ctx.ui.toast.success(tr("陪伴精灵已换绑并开启新会话", "Familiar rebound to new agent"));
            if (res.sessionId && ctx.session.key && ctx.session.key === previousSessionId) {
                ctx.ui.navigate(`/chat/${encodeURIComponent(res.sessionId)}`);
            }
        } else {
            statusKind.value = "success";
            statusMessage.value = tr("设置已保存", "Settings saved");
        }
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
        <div class="flex flex-col gap-1.5">
            <label class="text-xs font-medium text-base-content/80">
                {{ tr("绑定的宿主智能体", "Bound Host Agent") }}
            </label>
            <select
                v-model="form.boundAgentId"
                class="select select-bordered select-sm w-full"
                :disabled="agents.length === 0"
            >
                <option value="" disabled>
                    {{ tr("请选择要绑定的智能体…", "Select an agent…") }}
                </option>
                <option v-for="ag in agents" :key="ag.id" :value="ag.id">
                    {{ ag.name }} ({{ ag.id }})
                </option>
            </select>
            <p class="text-[11px] text-base-content/60 leading-relaxed">
                {{
                    tr(
                        "陪伴精灵作为该智能体下的一条隐藏原生会话运行，原生复用其工作区、模型、后台子代理、定时任务、技能与语音通话。切换绑定智能体会清空当前聊天记录。",
                        "Familiar runs as a hidden native session under this agent, reusing its workspace, models, subagents, schedules, skills, and voice calls. Switching the bound agent will clear current chat history.",
                    )
                }}
            </p>
        </div>

        <div
            v-if="isSwitchingAgent"
            class="alert alert-warning alert-soft text-xs py-2.5 flex items-start gap-2"
        >
            <ExclamationTriangleIcon class="w-4 h-4 shrink-0 mt-0.5" />
            <div class="leading-relaxed">
                <div class="font-semibold">{{ tr("注意：换绑会清空聊天记录", "Warning: Rebinding will clear chat history") }}</div>
                <div>
                    {{
                        tr(
                            "保存后将销毁当前陪伴精灵隐藏会话并清空聊天记录，在新绑定的智能体下开启新会话；陪伴精灵独立存储的长期记忆、活动进度与形象配置会完整保留。",
                            "Saving will delete the current Familiar chat session and start fresh under the new agent. Independent memory, activities, and profile remain intact.",
                        )
                    }}
                </div>
            </div>
        </div>

        <div class="flex flex-col gap-1.5">
            <label class="text-xs font-medium text-base-content/80">
                {{ tr("陪伴精灵显示名称", "Familiar Display Name") }}
            </label>
            <input
                v-model="form.name"
                type="text"
                maxlength="32"
                class="input input-bordered input-sm w-full"
                :placeholder="tr('例如 Dot', 'e.g. Dot')"
            />
        </div>

        <div class="rounded-xl border border-base-300/80 bg-base-200/35 p-3 flex flex-col gap-2">
            <label class="flex items-center justify-between gap-3 cursor-pointer">
                <div class="min-w-0">
                    <div class="text-xs font-medium flex items-center gap-1.5">
                        <BookOpenIcon class="w-4 h-4 text-primary" />
                        <span>{{ tr("启用陪伴精灵独立长期记忆", "Independent Long-Term Memory") }}</span>
                    </div>
                    <p class="text-[11px] text-base-content/60 mt-0.5 leading-relaxed">
                        {{
                            tr(
                                "记忆独立存储于扩展专属目录（extension-data/familiar/memory/），不跟随任何智能体，自动捕获每轮对话并注入独立画像与知识块。",
                                "Stored independently under extension-data/familiar/memory/, auto-capturing turns and injecting persona/scenes across agent rebinds.",
                            )
                        }}
                    </p>
                </div>
                <input
                    v-model="form.memorySyncEnabled"
                    type="checkbox"
                    class="toggle toggle-primary toggle-sm shrink-0"
                />
            </label>

            <div v-if="memoryInfo" class="text-[11px] text-base-content/60 pt-2 border-t border-base-300/60 flex flex-wrap gap-x-4 gap-y-1">
                <span>
                    {{ tr("存储位置：", "Storage: ") }}
                    <strong>{{ tr("陪伴精灵独立目录", "Familiar Vault") }}</strong>
                </span>
                <span>
                    {{ tr("画像：", "Persona: ") }}
                    <strong>{{ memoryInfo.hasPersona ? tr("已有", "Present") : tr("暂无", "Empty") }}</strong>
                </span>
                <span>
                    {{ tr("场景块：", "Scenes: ") }}
                    <strong>{{ memoryInfo.sceneCount }}</strong>
                </span>
                <span>
                    {{ tr("已沉淀对话：", "Episodes: ") }}
                    <strong>{{ memoryInfo.episodeCount }}</strong>
                </span>
            </div>
        </div>
    </ExtensionSettingsShell>
</template>
