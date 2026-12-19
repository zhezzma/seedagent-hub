<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from "vue";
import { CheckIcon, ChevronUpIcon, ShieldCheckIcon } from "@heroicons/vue/24/outline";
import { pickLocaleText, useHostContext } from "@seedagent/sdk/ui";
import {
    currentMode,
    pendingMode,
    PERM_MODES,
    refreshSessionPermissionMode,
    setSessionPermissionMode,
    type PermissionMode,
} from "./permission-store";

const props = defineProps<{
    sessionKey?: string;
    isPendingMode?: boolean;
    capabilities?: { modelConfig?: boolean };
}>();

const ctx = useHostContext();
const open = ref(false);
const rootRef = ref<HTMLElement | null>(null);

const visible = computed(() => props.capabilities?.modelConfig !== false);
const activeMode = computed<PermissionMode>(() =>
    props.isPendingMode || !props.sessionKey ? (pendingMode.value ?? "autonomous") : currentMode.value,
);

const MODE_LABELS: Record<PermissionMode, { zh: string; en: string; zhCap: string; enCap: string }> = {
    careful: {
        zh: "谨慎",
        en: "Careful",
        zhCap: "写/删/执行工具操作前询问",
        enCap: "Ask before write, delete, or execute",
    },
    autonomous: {
        zh: "自主",
        en: "Autonomous",
        zhCap: "按默认智能体权限策略执行",
        enCap: "Follow default agent permission policy",
    },
    full: {
        zh: "完全放行",
        en: "Full",
        zhCap: "放开询问确认；显式拒绝规则仍生效",
        enCap: "Skip approval prompts; explicit deny rules still apply",
    },
};

const modeLabel = (m: PermissionMode) => pickLocaleText(ctx.locale, MODE_LABELS[m]);
const modeCaption = (m: PermissionMode) =>
    pickLocaleText(ctx.locale, { zh: MODE_LABELS[m].zhCap, en: MODE_LABELS[m].enCap });
const titleLabel = computed(() => pickLocaleText(ctx.locale, { zh: "权限模式", en: "Permission" }));

watch(
    () => props.sessionKey,
    (key) => {
        void refreshSessionPermissionMode(ctx, key);
    },
    { immediate: true },
);

const onSelect = (m: PermissionMode) => {
    open.value = false;
    void setSessionPermissionMode(ctx, props.isPendingMode ? undefined : props.sessionKey, m);
};

const onDocClick = (e: MouseEvent) => {
    if (!open.value) return;
    if (rootRef.value && e.target instanceof Node && !rootRef.value.contains(e.target)) {
        open.value = false;
    }
};

const onDocKeydown = (e: KeyboardEvent) => {
    if (e.key === "Escape" && open.value) {
        open.value = false;
        e.preventDefault();
        e.stopPropagation();
    }
};

watch(
    () => props.isPendingMode,
    (isPending, wasPending) => {
        if (wasPending && !isPending) {
            pendingMode.value = null;
        }
    },
);

onMounted(() => {
    document.addEventListener("click", onDocClick);
    document.addEventListener("keydown", onDocKeydown);
});
onUnmounted(() => {
    document.removeEventListener("click", onDocClick);
    document.removeEventListener("keydown", onDocKeydown);
    if (props.isPendingMode) {
        pendingMode.value = null;
    }
});
</script>

<template>
    <div
        v-if="visible"
        ref="rootRef"
        class="dropdown dropdown-top hidden sm:block"
        :class="{ 'dropdown-open': open }"
    >
        <button
            type="button"
            class="btn btn-ghost btn-sm gap-1 font-normal rounded-full border border-base-content/20 hover:border-base-content/40 hover:bg-base-300 transition-all"
            :title="titleLabel"
            @click="open = !open"
        >
            <ShieldCheckIcon class="h-4 w-4 hidden sm:inline" />
            <span class="sm:inline">
                {{ titleLabel }}<span class="hidden sm:inline">({{ modeLabel(activeMode) }})</span>
            </span>
            <ChevronUpIcon class="h-3 w-3 ml-0.5 opacity-50" />
        </button>
        <ul
            v-if="open"
            class="dropdown-content menu p-2 shadow-xl bg-base-100 rounded-box w-64 border border-base-300 mb-2 z-[100]"
        >
            <li class="menu-title">
                <span>{{ titleLabel }}</span>
            </li>
            <li v-for="m in PERM_MODES" :key="m">
                <a
                    class="flex flex-col items-start gap-0.5 rounded-lg py-1.5"
                    :class="{ 'bg-primary/10 text-primary': activeMode === m }"
                    @click="onSelect(m)"
                >
                    <span class="flex w-full items-center gap-2">
                        <span class="flex-1 text-sm">{{ modeLabel(m) }}</span>
                        <CheckIcon v-if="activeMode === m" class="h-4 w-4 shrink-0" />
                        <span v-else class="w-4 h-4 shrink-0"></span>
                    </span>
                    <span class="text-xs opacity-60">{{ modeCaption(m) }}</span>
                </a>
            </li>
        </ul>
    </div>
</template>
