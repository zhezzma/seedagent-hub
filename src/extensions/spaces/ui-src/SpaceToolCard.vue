<script setup lang="ts">
import { computed } from "vue";
import { ArrowsPointingOutIcon } from "@heroicons/vue/24/outline";
import { normalizeToolArgs, pickLocaleText, ToolCard, useHostContext } from "@seedagent/sdk/ui";
import { navigateToSpace } from "./spaces-shared";

const props = defineProps<{
    toolName: string;
    args?: Record<string, unknown> | string | null;
    result?: any;
    state?: "calling" | "success" | "error";
    errorMessage?: string;
    details?: Record<string, any>;
}>();

const ctx = useHostContext();
const t = (zh: string, en: string) => pickLocaleText(ctx.locale, { zh, en });

const parsedArgs = computed(() => normalizeToolArgs(props.args));
const action = computed(() => String(props.details?.action ?? parsedArgs.value?.action ?? ""));
const appId = computed(() => {
    const raw = props.details?.appId ?? parsedArgs.value?.appId;
    return typeof raw === "string" && raw.trim() ? raw.trim() : "";
});
const appName = computed(() => String(props.details?.appName ?? parsedArgs.value?.name ?? appId.value));
const collection = computed(() => String(props.details?.collection ?? parsedArgs.value?.collection ?? ""));

const canOpenSpace = computed(
    () => Boolean(appId.value) && !(props.toolName === "space_app" && action.value === "delete") && props.state === "success",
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

</script>

<template>
    <ToolCard
        :tool-name="toolName"
        :args="args"
        :result="result"
        :state="state"
        :error-message="errorMessage"
        :title="summaryText"
    >
        <template v-if="canOpenSpace" #actions>
            <button
                type="button"
                class="btn btn-ghost btn-xs gap-1"
                :title="t('全屏打开空间', 'Open Full Page')"
                :aria-label="t('全屏打开空间', 'Open Full Page')"
                @click="navigateToSpace(ctx, appId)"
            >
                <ArrowsPointingOutIcon class="w-3.5 h-3.5" />
                <span class="hidden sm:inline">{{ t("打开", "Open") }}</span>
            </button>
        </template>
    </ToolCard>
</template>
