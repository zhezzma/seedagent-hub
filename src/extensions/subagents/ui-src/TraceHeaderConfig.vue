<script setup lang="ts">
import { computed, ref, watch } from "vue";
import {
    ModelPicker,
    pickLocaleText,
    splitModelId,
    ThinkingLevelPicker,
    useAvailableModels,
    useHostContext,
    type TraceDrawerTab,
} from "@seedagent/sdk/ui";

interface SubagentRuntimeConfig {
    provider?: string;
    model?: string;
    thinkingLevel: string;
    thinkingLevels: string[];
}

const props = defineProps<{ tab: TraceDrawerTab }>();
const ctx = useHostContext();
const tr = (zh: string, en: string) => pickLocaleText(ctx.locale, { zh, en });

const actualModelRef = computed(() => (props.tab?.meta as { actualModelRef?: string } | undefined)?.actualModelRef);
const availableModels = useAvailableModels(ctx);
const runtimeConfig = ref<SubagentRuntimeConfig | null>(null);
const configError = ref("");

// save 代际（竞态防线，发起时递增占代）：
// - 连续两次保存时，后发 PUT 使先发 PUT 的晚到响应（成功/失败）一律作废；
// - GET 发起时快照 saveEpoch，期间发起过 save 则晚到的 GET 响应丢弃，防止旧值覆盖新保存状态。
let saveEpoch = 0;

const tabMeta = computed(() => {
    const meta = props.tab?.meta as { sessionKey?: string; subId?: string } | undefined;
    const sessionKey = typeof meta?.sessionKey === "string" ? meta.sessionKey : "";
    const subId = typeof meta?.subId === "string" ? meta.subId : "";
    return { sessionKey, subId };
});

const configKey = computed(() => {
    const { sessionKey, subId } = tabMeta.value;
    return sessionKey && subId ? `${sessionKey}::${subId}` : "";
});

const currentModelId = computed(() => {
    const c = runtimeConfig.value;
    return c?.provider && c?.model ? `${c.provider}/${c.model}` : "";
});

const thinkingLevelOptions = computed<string[]>(() => {
    const c = runtimeConfig.value;
    if (!c) return [];
    const levels = Array.isArray(c.thinkingLevels) ? c.thinkingLevels : [];
    if (!c.thinkingLevel) return levels;
    return levels.includes(c.thinkingLevel) ? levels : [c.thinkingLevel, ...levels];
});

const isLoading = computed(() => runtimeConfig.value === null && !configError.value);

async function loadRuntimeConfig(): Promise<void> {
    const key = configKey.value;
    const epoch = saveEpoch;
    const { sessionKey, subId } = tabMeta.value;
    if (!key || !sessionKey || !subId) return;
    try {
        const res = await ctx.api.ext<SubagentRuntimeConfig>(
            `/sessions/${encodeURIComponent(sessionKey)}/subagents/${encodeURIComponent(subId)}/config`,
            { silent: true },
        );
        if (configKey.value !== key) return;
        if (epoch !== saveEpoch) return;
        runtimeConfig.value = {
            ...(res?.provider ? { provider: res.provider } : {}),
            ...(res?.model ? { model: res.model } : {}),
            thinkingLevel: typeof res?.thinkingLevel === "string" ? res.thinkingLevel : "off",
            thinkingLevels: Array.isArray(res?.thinkingLevels) ? res.thinkingLevels : [],
        };
        configError.value = "";
    } catch (e: any) {
        if (configKey.value !== key) return;
        if (epoch !== saveEpoch) return;
        configError.value = e?.message || tr("加载失败", "Failed to load");
    }
}

async function saveRuntimeConfig(patch: { provider?: string; model?: string; thinkingLevel?: string }): Promise<void> {
    const key = configKey.value;
    const { sessionKey, subId } = tabMeta.value;
    if (!key || !sessionKey || !subId) return;
    const epoch = ++saveEpoch;
    configError.value = "";
    try {
        const res = await ctx.api.ext<SubagentRuntimeConfig>(
            `/sessions/${encodeURIComponent(sessionKey)}/subagents/${encodeURIComponent(subId)}/config`,
            { method: "PUT", body: patch },
        );
        if (configKey.value !== key) return;
        if (epoch !== saveEpoch) return;
        runtimeConfig.value = {
            ...(res?.provider ? { provider: res.provider } : {}),
            ...(res?.model ? { model: res.model } : {}),
            thinkingLevel: typeof res?.thinkingLevel === "string" ? res.thinkingLevel : "off",
            thinkingLevels: Array.isArray(res?.thinkingLevels) ? res.thinkingLevels : [],
        };
        configError.value = "";
    } catch (e: any) {
        if (configKey.value !== key) return;
        if (epoch !== saveEpoch) return;
        // 宿主 api-client 对 404/409 静默不弹全局 toast，内联展示服务端错误信息
        if (e?.code === 404 || e?.code === 409) {
            configError.value = e?.message || tr("更新失败", "Update failed");
        }
    }
}

function onModelSelect(modelId: string): void {
    const split = splitModelId(modelId);
    if (!split) return;
    if (split.provider === runtimeConfig.value?.provider && split.model === runtimeConfig.value?.model) return;
    void saveRuntimeConfig({ provider: split.provider, model: split.model });
}

function onThinkingLevelSelect(level: string): void {
    if (!level || level === runtimeConfig.value?.thinkingLevel) return;
    void saveRuntimeConfig({ thinkingLevel: level });
}

watch(configKey, (key) => {
    runtimeConfig.value = null;
    configError.value = "";
    if (key) {
        void loadRuntimeConfig();
    }
}, { immediate: true });
</script>

<template>
    <template v-if="configKey">
        <ModelPicker
            :model-value="currentModelId"
            :models="availableModels"
            :placeholder="isLoading ? tr('加载中...', 'Loading...') : tr('未设置', 'Not set')"
            :disabled="isLoading"
            variant="pill"
            @select="onModelSelect"
        />

        <ThinkingLevelPicker
            :model-value="runtimeConfig?.thinkingLevel ?? ''"
            :levels="thinkingLevelOptions"
            :disabled="isLoading"
            variant="pill"
            @select="onThinkingLevelSelect"
        />

        <span v-if="actualModelRef" class="break-all text-base-content/70">{{ tr("实际模型", "Actual") }}: {{ actualModelRef }}</span>
        <span v-if="configError" class="text-error truncate max-w-[240px]" :title="configError">
            {{ configError }}
        </span>
    </template>
</template>
