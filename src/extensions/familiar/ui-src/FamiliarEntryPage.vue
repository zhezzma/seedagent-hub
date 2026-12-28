<script setup lang="ts">
/** Dedicated Familiar launch and first-time name/avatar setup. */
import { computed, onBeforeUnmount, onMounted, ref } from "vue";
import { SparklesIcon, ArrowPathIcon, ExclamationTriangleIcon } from "@heroicons/vue/24/outline";
import { pickLocaleText, useHostContext, type HostModelGroup } from "@seedagent/sdk/ui";
import type { FamiliarAvatarId } from "../types.js";
import { FAMILIAR_AVATAR_PRESETS } from "./avatars.js";
import SessionModelOverrideField from "../../../shared/ui/SessionModelOverrideField.vue";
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
const model = ref("");
const modelGroups = ref<HostModelGroup[]>([]);
const needsModel = computed(() => store.state.value?.needsModel === true);
const avatarId = ref<FamiliarAvatarId>("owl");
const canSetInitialName = computed(() => store.state.value?.canSetInitialName === true);

const legacyBinding = computed(() => Boolean(store.state.value?.legacyBinding));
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

    if (data.initialized && !data.boundAgentMissing && !data.needsModel) {
        const existingRoute = getExistingFamiliarRoute(data);
        if (existingRoute) {
            ctx.ui.navigate(existingRoute);
            return;
        }
        await launchFamiliar(false);
        return;
    }

    if (data.needsModel) {
        try {
            const settings = await ctx.api.ext<{ modelGroups: HostModelGroup[] }>("/settings");
            modelGroups.value = settings.modelGroups;
        } catch (err) {
            errMsg.value = err instanceof Error ? err.message : String(err);
            stage.value = "error";
            return;
        }
    }
    stage.value = "setup";
}

async function launchFamiliar(withFormProfile = true) {
    stage.value = "opening";
    errMsg.value = "";
    try {
        const res = await ctx.api.ext<{ sessionId: string; state: unknown; created: boolean }>("/ensure", {
            method: "POST",
            body: withFormProfile
                ? {
                    confirmDedicated: legacyBinding.value,
                    ...(canSetInitialName.value && nameInput.value.trim() ? { name: nameInput.value.trim() } : {}),
                    avatarId: avatarId.value,
                    ...(model.value ? { model: model.value } : {}),
                }
                : {},
        });
        if (!res?.sessionId) {
            throw new Error(tr("未能创建陪伴精灵会话", "Failed to create Familiar session"));
        }
        if (model.value && !res.created) {
            const slash = model.value.indexOf("/");
            await ctx.api.post(`/api/chat/${encodeURIComponent(res.sessionId)}/model`, { provider: model.value.slice(0, slash), model: model.value.slice(slash + 1) });
        }
        if (disposed) return;
        store.applyIncomingState(res.state);
        if (model.value && !res.created) await store.refreshState(ctx);
        if (disposed) return;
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
    <div class="flex-1 min-h-0 overflow-y-auto px-4 py-4 flex items-center justify-center">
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
                            "一条始终在线的专属单线对话，由自己的专属智能体执行任务，同时拥有独立的长期记忆库与活动进度时间线。",
                            "One always-on private thread with its own dedicated Agent, memory and activity timeline.",
                        )
                    }}
                </p>
            </div>

            <div v-if="legacyBinding || boundAgentMissing" class="alert alert-warning alert-soft text-xs py-2.5">
                <ExclamationTriangleIcon class="w-4 h-4 shrink-0" />
                <span v-if="legacyBinding">{{ tr("开始专属智能体的新对话。旧会话和原智能体保持原样，独立记忆和活动继续保留。","Start a new conversation with the dedicated Agent. The previous chat and Agent remain unchanged; independent memory and activities are preserved.") }}</span>
                <span v-else>{{ tr("专属智能体不存在。点击下方重新创建。","The dedicated Agent is missing. Recreate it below.") }}</span>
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




            </div>

            <div v-if="needsModel" data-testid="familiar-chat-model">
                <SessionModelOverrideField v-model="model" :models="modelGroups" :allow-empty="false" :label="tr('对话模型', 'Chat model')" />
            </div>
            <button
                type="button"
                :disabled="needsModel && !model"
                class="btn btn-sm btn-primary self-end gap-2"
                @click="launchFamiliar(true)"
            >
                <SparklesIcon class="w-4 h-4" />
                <span>{{ tr("开启陪伴精灵对话", "Start Talking") }}</span>
            </button>
        </div>
    </div>
</template>
