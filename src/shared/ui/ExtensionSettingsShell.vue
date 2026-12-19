<script setup lang="ts">
import { computed } from "vue";
import { ArrowPathIcon, ExclamationTriangleIcon } from "@heroicons/vue/24/outline";
import { pickLocaleText, useHostContext } from "@seedagent/sdk/ui";

const props = withDefaults(
    defineProps<{
        loading?: boolean;
        saving?: boolean;
        error?: string;
        saveDisabled?: boolean;
        dirty?: boolean;
        hideSave?: boolean;
        statusMessage?: string;
        statusKind?: "info" | "success" | "error" | "warning";
    }>(),
    {
        loading: false,
        saving: false,
        error: "",
        saveDisabled: false,
        dirty: false,
        hideSave: false,
        statusMessage: "",
        statusKind: "info",
    },
);

const emit = defineEmits<{
    save: [];
    retry: [];
}>();

const ctx = useHostContext();
const tr = (zh: string, en: string) => pickLocaleText(ctx.locale, { zh, en });

const resolvedSaveLabel = computed(() =>
    props.saving
        ? tr("保存中…", "Saving…")
        : tr("保存设置", "Save"),
);

const effectiveStatusMessage = computed(() =>
    props.dirty && props.statusKind === "success" ? "" : props.statusMessage,
);

const statusClass = computed(() => {
    switch (props.statusKind) {
        case "success":
            return "text-success";
        case "error":
            return "text-error";
        case "warning":
            return "text-warning";
        default:
            return "text-base-content/70";
    }
});
</script>

<template>
    <div class="flex flex-col gap-4 text-sm">
        <div
            v-if="loading"
            class="flex items-center justify-center gap-2 py-10 text-base-content/60"
        >
            <span class="loading loading-spinner loading-sm" />
            <span>{{ tr("正在加载设置…", "Loading settings…") }}</span>
        </div>

        <div
            v-else-if="error"
            class="alert alert-error alert-soft flex items-start justify-between gap-3 text-xs"
        >
            <div class="flex items-start gap-2 min-w-0">
                <ExclamationTriangleIcon class="h-4 w-4 shrink-0 mt-0.5" />
                <span class="break-words">{{ error }}</span>
            </div>
            <button
                type="button"
                class="btn btn-xs btn-ghost shrink-0 gap-1"
                @click="emit('retry')"
            >
                <ArrowPathIcon class="h-3.5 w-3.5" />
                <span>{{ tr("重试", "Retry") }}</span>
            </button>
        </div>

        <template v-else>
            <slot />

            <div
                v-if="!hideSave || effectiveStatusMessage"
                class="flex flex-wrap items-center justify-between gap-2 border-t border-base-300 pt-3 mt-1"
            >
                <div class="flex items-center gap-2 min-w-0 text-xs">
                    <span v-if="effectiveStatusMessage" class="break-words" :class="statusClass">
                        {{ effectiveStatusMessage }}
                    </span>
                    <span v-else-if="dirty" class="text-warning/80">
                        {{ tr("有未保存的更改", "Unsaved changes") }}
                    </span>
                </div>
                <button
                    v-if="!hideSave"
                    type="button"
                    class="btn btn-primary btn-sm shrink-0"
                    :disabled="saveDisabled || saving"
                    @click="emit('save')"
                >
                    <span v-if="saving" class="loading loading-spinner loading-xs" />
                    <span>{{ resolvedSaveLabel }}</span>
                </button>
            </div>
        </template>
    </div>
</template>
