<script setup lang="ts">
import { computed, ref } from "vue";
import {
    ArrowsPointingOutIcon,
    CheckCircleIcon,
    ChevronDownIcon,
    ChevronRightIcon,
    ExclamationCircleIcon,
    Squares2X2Icon,
} from "@heroicons/vue/24/outline";
import { pickLocaleText, useHostContext } from "@seedagent/sdk/ui";
import { navigateToSpace } from "./spaces-shared";

const props = defineProps<{
    toolName: string;
    args?: Record<string, any>;
    result?: any;
    state?: "calling" | "success" | "error";
    errorMessage?: string;
    details?: Record<string, any>;
}>();

const ctx = useHostContext();
const t = (zh: string, en: string) => pickLocaleText(ctx.locale, { zh, en });
const expanded = ref(false);

const action = computed(() => String(props.details?.action ?? props.args?.action ?? ""));
const appId = computed(() => {
    const raw = props.details?.appId ?? props.args?.appId;
    return typeof raw === "string" && raw.trim() ? raw.trim() : "";
});
const appName = computed(() => String(props.details?.appName ?? props.args?.name ?? appId.value));
const collection = computed(() => String(props.details?.collection ?? props.args?.collection ?? ""));

const canOpenSpace = computed(
    () => Boolean(appId.value) && action.value !== "delete" && props.state !== "error",
);

const summaryText = computed(() => {
    if (props.toolName === "space_app") {
        switch (action.value) {
            case "create":
                return t(`创建空间「${appName.value || "..."}」`, `Create space "${appName.value || "..."}"`);
            case "update":
                return t(`更新空间「${appName.value || "..."}」`, `Update space "${appName.value || "..."}"`);
            case "patch":
                return t(`局部修改空间「${appName.value || "..."}」`, `Patch space "${appName.value || "..."}"`);
            case "delete":
                return t(`删除空间「${appId.value || "..."}」`, `Delete space "${appId.value || "..."}"`);
            case "get":
                return t(`读取空间「${appName.value || "..."}」`, `Read space "${appName.value || "..."}"`);
            case "list":
                return t("列出全部空间", "List spaces");
            default:
                return t("操作空间", "Space app");
        }
    }
    const target = collection.value ? `${appId.value}/${collection.value}` : appId.value;
    switch (action.value) {
        case "query":
            return t(`查询空间数据 ${target}`, `Query ${target}`);
        case "create":
            return t(`新增空间数据 ${target}`, `Create record in ${target}`);
        case "update":
            return t(`更新空间数据 ${target}`, `Update record in ${target}`);
        case "delete":
            return t(`删除空间数据 ${target}`, `Delete record in ${target}`);
        case "batch":
            return t(`批量更新空间数据 ${appId.value}`, `Batch update ${appId.value}`);
        default:
            return t(`读写空间数据 ${target}`, `Space data ${target}`);
    }
});

function formatJson(val: unknown): string {
    if (typeof val === "string") return val;
    try {
        return JSON.stringify(val, null, 2);
    } catch {
        return String(val);
    }
}
</script>

<template>
    <div class="rounded-xl border border-base-300 bg-base-200/50 text-xs overflow-hidden my-1">
        <div class="flex items-center gap-2 px-3 py-2">
            <button
                type="button"
                class="flex items-center gap-2 flex-1 min-w-0 text-left cursor-pointer"
                @click="expanded = !expanded"
            >
                <span v-if="state === 'calling'" class="loading loading-spinner loading-xs text-primary shrink-0"></span>
                <ExclamationCircleIcon v-else-if="state === 'error'" class="w-4 h-4 text-error shrink-0" />
                <CheckCircleIcon v-else class="w-4 h-4 text-success shrink-0" />

                <Squares2X2Icon class="w-3.5 h-3.5 text-base-content/55 shrink-0" />
                <span class="font-medium text-base-content truncate">{{ summaryText }}</span>
                <ChevronDownIcon v-if="expanded" class="w-3.5 h-3.5 text-base-content/45 shrink-0" />
                <ChevronRightIcon v-else class="w-3.5 h-3.5 text-base-content/45 shrink-0" />
            </button>

            <div v-if="canOpenSpace" class="flex items-center gap-1 shrink-0">
                <button
                    type="button"
                    class="btn btn-xs btn-primary rounded-lg gap-1"
                    :title="t('全屏打开空间', 'Open Full Page')"
                    @click.stop="navigateToSpace(ctx, appId)"
                >
                    <ArrowsPointingOutIcon class="w-3.5 h-3.5" />
                    <span class="hidden sm:inline">{{ t("打开", "Open") }}</span>
                </button>
            </div>
        </div>

        <div v-if="expanded" class="border-t border-base-300 bg-base-100/70 p-2.5 space-y-2 font-mono text-[11px]">
            <div v-if="errorMessage" class="text-error whitespace-pre-wrap break-all">{{ errorMessage }}</div>
            <div v-if="args">
                <div class="text-base-content/50 mb-0.5">args</div>
                <pre class="overflow-x-auto max-h-40 whitespace-pre-wrap break-all">{{ formatJson(args) }}</pre>
            </div>
            <div v-if="result !== undefined">
                <div class="text-base-content/50 mb-0.5">result</div>
                <pre class="overflow-x-auto max-h-48 whitespace-pre-wrap break-all">{{ formatJson(result) }}</pre>
            </div>
        </div>
    </div>
</template>
