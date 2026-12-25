<script setup lang="ts">
/**
 * FamiliarEntryPage.vue — 左侧导航「陪伴精灵」入口页（sidebar-page 插槽）：
 * - 已初始化且存在可用 Agent：自动唤醒并无缝跳转至隐藏原生会话 `/chat/:sessionId`；
 * - 首次使用或原绑定 Agent 被删：呈现清爽的初始化引导页（起名 / 选像素形象 / 选绑定 Agent / 立即开启）。
 */
import { computed, onBeforeUnmount, onMounted, ref } from "vue";
import { SparklesIcon, ArrowPathIcon, ExclamationTriangleIcon } from "@heroicons/vue/24/outline";
import { pickLocaleText, useHostContext } from "@seedagent/sdk/ui";
import type { FamiliarAvatarId } from "../types.js";
import { FAMILIAR_AVATAR_PRESETS } from "./avatars.js";
import FamiliarAvatar from "./FamiliarAvatar.vue";
import { useFamiliarStore } from "./familiar-store.js";
import { getExistingFamiliarRoute } from "./state-merge.js";

const props = defineProps<{ setTitle?: (title: string) => void }>();
const ctx = useHostContext();
const tr = (zh: string, en: string) => pickLocaleText(ctx.locale, { zh, en });
const store = useFamiliarStore(ctx);

const stage = ref<"checking" | "setup" | "opening" | "error">("checking");
const errMsg = ref("");
const nameInput = ref("Dot");
const avatarId = ref<FamiliarAvatarId>("owl");
const selectedAgentId = ref("");
const canSetInitialName = computed(() => store.state.value?.canSetInitialName === true);

const agents = computed(() => store.state.value?.agents ?? []);
const boundAgentMissing = computed(() => Boolean(store.state.value?.boundAgentMissing));
let disposed = false;
onBeforeUnmount(() => { disposed = true; });

async function openExistingOrGuide() {
    stage.value = "checking";
    errMsg.value = "";
    const data = await store.refreshState(ctx);
    if (disposed) return;
    if (!data) {
        stage.value = "error";
        errMsg.value = store.error.value || tr("加载陪伴精灵状态失败", "Failed to load Familiar status");
        return;
    }

    nameInput.value = data.config.name || "Dot";
    avatarId.value = data.config.avatarId || "owl";
    props.setTitle?.(data.config.name || tr("陪伴精灵", "Familiar"));

    if (data.initialized && !data.boundAgentMissing) {
        const existingRoute = getExistingFamiliarRoute(data);
        if (existingRoute) {
            ctx.ui.navigate(existingRoute);
            return;
        }
        await launchFamiliar(data.config.boundAgentId, false);
        return;
    }

    const defaultAgent = data.agents.find((a) => a.id === "main")?.id ?? data.agents[0]?.id ?? "";
    selectedAgentId.value = defaultAgent;
    stage.value = "setup";
}

async function launchFamiliar(agentId: string, withFormProfile = true) {
    if (!agentId) {
        ctx.ui.toast.warning(tr("请先选择一个要绑定的智能体", "Please select an agent to bind"));
        return;
    }
    stage.value = "opening";
    errMsg.value = "";
    try {
        const res = await ctx.api.ext<{ sessionId: string; state: unknown }>("/ensure", {
            method: "POST",
            body: withFormProfile
                ? {
                    agentId,
                    ...(canSetInitialName.value && nameInput.value.trim() ? { name: nameInput.value.trim() } : {}),
                    avatarId: avatarId.value,
                }
                : { agentId },
        });
        if (!res?.sessionId) {
            throw new Error(tr("未能创建陪伴精灵会话", "Failed to create Familiar session"));
        }
        if (disposed) return;
        store.applyIncomingState(res.state);
        ctx.ui.navigate(`/chat/${encodeURIComponent(res.sessionId)}`);
    } catch (err) {
        errMsg.value = err instanceof Error ? err.message : String(err);
        stage.value = "error";
    }
}

onMounted(() => {
    void openExistingOrGuide();
});
</script>

<template>
    <div class="flex-1 min-h-0 overflow-y-auto px-4 py-8 flex items-center justify-center">
        <!-- 加载 / 跳转中 -->
        <div
            v-if="stage === 'checking' || stage === 'opening'"
            class="flex flex-col items-center gap-4 text-center"
        >
            <FamiliarAvatar :avatar-id="avatarId" size="xl" />
            <div class="flex items-center gap-2 text-sm text-base-content/70">
                <span class="loading loading-spinner loading-sm text-primary" />
                <span>
                    {{
                        stage === "opening"
                            ? tr("正在唤醒你的陪伴精灵…", "Waking up your Familiar…")
                            : tr("正在连接陪伴精灵…", "Connecting to Familiar…")
                    }}
                </span>
            </div>
        </div>

        <!-- 错误回退 -->
        <div
            v-else-if="stage === 'error'"
            class="max-w-md w-full rounded-2xl border border-error/30 bg-base-200/70 p-6 flex flex-col items-center gap-4 text-center"
        >
            <ExclamationTriangleIcon class="w-8 h-8 text-error" />
            <div class="text-sm text-base-content/80 break-words">{{ errMsg }}</div>
            <button type="button" class="btn btn-sm btn-primary gap-1.5" @click="openExistingOrGuide">
                <ArrowPathIcon class="w-4 h-4" />
                <span>{{ tr("重试", "Retry") }}</span>
            </button>
        </div>

        <!-- 首次唤醒引导 -->
        <div
            v-else
            class="max-w-lg w-full rounded-3xl border border-base-300 bg-base-200/60 p-6 shadow-sm flex flex-col gap-5"
        >
            <div class="flex flex-col items-center gap-2 text-center">
                <FamiliarAvatar :avatar-id="avatarId" size="xl" />
                <h2 class="text-lg font-semibold">{{ tr("唤醒你的常驻陪伴精灵", "Awaken Your Familiar") }}</h2>
                <p class="text-xs text-base-content/65 leading-relaxed max-w-sm">
                    {{
                        tr(
                            "一条始终在线的专属单线对话，挂靠在你指定的智能体之下执行任务，同时拥有完全独立的长期记忆库与活动进度时间线。",
                            "One always-on private thread powered by your chosen agent, with its own independent memory vault and activity timeline.",
                        )
                    }}
                </p>
            </div>

            <div
                v-if="boundAgentMissing"
                class="alert alert-warning alert-soft text-xs py-2.5"
            >
                <ExclamationTriangleIcon class="w-4 h-4 shrink-0" />
                <span>
                    {{
                        tr(
                            "原先绑定的智能体已不存在，请重新选择一个智能体绑定。",
                            "The previously bound agent no longer exists. Please select a new agent.",
                        )
                    }}
                </span>
            </div>

            <div class="flex flex-col gap-3">
                <label v-if="canSetInitialName" class="flex flex-col gap-1.5">
                    <span class="text-xs font-medium text-base-content/75">{{ tr("陪伴精灵名字", "Name") }}</span>
                    <input
                        v-model="nameInput"
                        type="text"
                        maxlength="32"
                        class="input input-bordered input-sm w-full"
                        :placeholder="tr('例如 Dot / 小鸮 / 管家', 'e.g. Dot / Alfred')"
                    />
                </label>

                <div class="flex flex-col gap-1.5">
                    <span class="text-xs font-medium text-base-content/75">{{ tr("选择形象", "Choose Avatar") }}</span>
                    <div class="grid grid-cols-4 gap-2">
                        <button
                            v-for="preset in FAMILIAR_AVATAR_PRESETS"
                            :key="preset.id"
                            type="button"
                            class="flex flex-col items-center gap-1 p-2 rounded-2xl border transition-all cursor-pointer"
                            :class="avatarId === preset.id
                                ? 'border-primary bg-primary/10 ring-1 ring-primary'
                                : 'border-base-300 bg-base-100/70 hover:bg-base-100'"
                            @click="avatarId = preset.id"
                        >
                            <FamiliarAvatar :avatar-id="preset.id" size="md" :rounded="false" />
                            <span class="text-[11px] text-base-content/75 truncate max-w-full">
                                {{ pickLocaleText(ctx.locale, preset.label) }}
                            </span>
                        </button>
                    </div>
                </div>

                <label class="flex flex-col gap-1.5">
                    <span class="text-xs font-medium text-base-content/75">{{ tr("绑定宿主智能体", "Bind Host Agent") }}</span>
                    <select
                        v-model="selectedAgentId"
                        class="select select-bordered select-sm w-full"
                        :disabled="agents.length === 0"
                    >
                        <option v-if="agents.length === 0" value="">
                            {{ tr("暂无可用智能体", "No agents available") }}
                        </option>
                        <option v-for="ag in agents" :key="ag.id" :value="ag.id">
                            {{ ag.name }} ({{ ag.id }})
                        </option>
                    </select>
                    <span class="text-[11px] text-base-content/55">
                        {{
                            tr(
                                "将复用该智能体的工作区、模型、技能、子代理与语音通话；记忆与活动独立保存，后续可在「扩展管理 → 陪伴精灵 → 设置」中随时换绑。",
                                "Reuses this agent's workspace, model, skills, subagents, and MCP. Familiar's memory stays independent. You can rebind later in Extension Settings.",
                            )
                        }}
                    </span>
                </label>


            </div>

            <button
                type="button"
                class="btn btn-sm btn-primary self-end gap-2"
                :disabled="!selectedAgentId"
                @click="launchFamiliar(selectedAgentId, true)"
            >
                <SparklesIcon class="w-4 h-4" />
                <span>{{ tr("开启陪伴精灵对话", "Start Talking") }}</span>
            </button>
        </div>
    </div>
</template>
