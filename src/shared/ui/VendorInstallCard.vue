<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from "vue";
import { ArrowDownTrayIcon, ArrowPathIcon, CheckCircleIcon, ExclamationCircleIcon } from "@heroicons/vue/24/outline";
import { pickLocaleText, useHostContext } from "@seedagent/sdk/ui";

export interface VendorStatusSnapshot {
    title?: string;
    installed: boolean;
    installing: boolean;
    checking: boolean;
    statusText: string;
    installButtonLabel: string;
    latest?: string;
    error?: string;
}

const props = withDefaults(
    defineProps<{
        title?: string;
        endpointPrefix?: string;
        hint?: string;
    }>(),
    {
        endpointPrefix: "/vendor",
    },
);

const emit = defineEmits<{
    stateChange: [state: VendorStatusSnapshot];
    installed: [state: VendorStatusSnapshot];
}>();

const ctx = useHostContext();
const tr = (zh: string, en: string) => pickLocaleText(ctx.locale, { zh, en });

const normPrefix = computed(() =>
    props.endpointPrefix === "/" ? "" : props.endpointPrefix.replace(/\/+$/, ""),
);

const state = ref<VendorStatusSnapshot | null>(null);
const loading = ref(true);
const actionPending = ref<"install" | "check" | null>(null);
const localError = ref("");

let pollTimer: ReturnType<typeof setTimeout> | null = null;
let unmounted = false;

function stopPolling() {
    if (pollTimer !== null) {
        clearTimeout(pollTimer);
        pollTimer = null;
    }
}

function schedulePollingIfNeeded() {
    stopPolling();
    if (unmounted) return;
    if (state.value?.installing || state.value?.checking) {
        pollTimer = setTimeout(() => {
            void refresh(true);
        }, 1500);
    }
}

function applyState(next: VendorStatusSnapshot, fromInstallAction = false) {
    const wasInstalling = Boolean(state.value?.installing);
    state.value = next;
    localError.value = "";
    emit("stateChange", next);
    if ((wasInstalling || fromInstallAction) && !next.installing && next.installed && !next.error) {
        emit("installed", next);
    }
    schedulePollingIfNeeded();
}

async function refresh(silent = false) {
    if (!silent) {
        loading.value = true;
    }
    try {
        const next = await ctx.api.ext<VendorStatusSnapshot>(`${normPrefix.value}/status`, { silent });
        if (unmounted) return;
        applyState(next);
    } catch (err) {
        if (unmounted) return;
        localError.value = err instanceof Error ? err.message : String(err);
    } finally {
        if (!unmounted) {
            loading.value = false;
        }
    }
}

async function runInstall() {
    if (actionPending.value || state.value?.installing) return;
    actionPending.value = "install";
    localError.value = "";
    try {
        const next = await ctx.api.ext<VendorStatusSnapshot>(`${normPrefix.value}/install`, {
            method: "POST",
            silent: true,
        });
        if (unmounted) return;
        applyState(next, true);
    } catch (err) {
        if (unmounted) return;
        const msg = err instanceof Error ? err.message : String(err);
        await refresh(true);
        if (!state.value?.error && !state.value?.installing && !state.value?.checking) {
            localError.value = msg;
        }
    } finally {
        if (!unmounted) {
            actionPending.value = null;
        }
    }
}

async function runCheckUpdate() {
    if (actionPending.value || state.value?.installing || state.value?.checking) return;
    actionPending.value = "check";
    localError.value = "";
    try {
        const next = await ctx.api.ext<VendorStatusSnapshot>(`${normPrefix.value}/check-update`, {
            method: "POST",
            silent: true,
        });
        if (unmounted) return;
        applyState(next);
    } catch (err) {
        if (unmounted) return;
        const msg = err instanceof Error ? err.message : String(err);
        await refresh(true);
        if (!state.value?.error && !state.value?.installing && !state.value?.checking) {
            localError.value = msg;
        }
    } finally {
        if (!unmounted) {
            actionPending.value = null;
        }
    }
}

const isInstalling = computed(() => actionPending.value === "install" || Boolean(state.value?.installing));
const isChecking = computed(() => actionPending.value === "check" || Boolean(state.value?.checking));
const resolvedTitle = computed(() => props.title ?? state.value?.title ?? "");
const statusText = computed(() => {
    if (isInstalling.value) {
        return state.value?.installing
            ? state.value.statusText
            : tr("正在下载安装中（需联网），请稍候…", "Downloading and installing, please wait…");
    }
    if (isChecking.value) {
        return tr("正在检查远程更新（需联网）…", "Checking for remote updates…");
    }
    return state.value?.statusText ?? "";
});
const hasServerError = computed(() => Boolean(state.value?.error && !isInstalling.value && !isChecking.value));
const errorText = computed(() => {
    if (localError.value) return localError.value;
    if (hasServerError.value && state.value?.error && !statusText.value.includes(state.value.error)) {
        return state.value.error;
    }
    return "";
});
const installBtnText = computed(() => {
    if (isInstalling.value) return tr("安装中…", "Installing…");
    const custom = state.value?.installButtonLabel;
    if (custom && custom !== "安装 / 更新依赖") return custom;
    return tr("安装 / 更新依赖", "Install / Update");
});

onMounted(() => {
    void refresh(false);
});

onBeforeUnmount(() => {
    unmounted = true;
    stopPolling();
});
</script>

<template>
    <div class="rounded-box border border-base-300 bg-base-200/40 p-4 flex flex-col gap-3">
        <div class="flex flex-wrap items-center justify-between gap-2">
            <div class="flex items-center gap-2 min-w-0">
                <h4 v-if="resolvedTitle" class="text-sm font-medium truncate">
                    {{ resolvedTitle }}
                </h4>
                <span
                    v-if="!loading && state"
                    class="badge badge-sm gap-1 shrink-0"
                    :class="state.installed ? 'badge-success badge-soft' : 'badge-warning badge-soft'"
                >
                    <CheckCircleIcon v-if="state.installed" class="h-3.5 w-3.5" />
                    <ExclamationCircleIcon v-else class="h-3.5 w-3.5" />
                    <span>{{ state.installed ? tr("已安装", "Installed") : tr("未安装", "Not Installed") }}</span>
                </span>
            </div>
        </div>

        <div v-if="loading" class="flex items-center gap-2 text-xs text-base-content/60 py-1">
            <span class="loading loading-spinner loading-xs" />
            <span>{{ tr("正在读取依赖状态…", "Checking dependency status…") }}</span>
        </div>

        <template v-else>
            <p
                v-if="statusText"
                class="text-xs leading-relaxed break-words"
                :class="hasServerError ? 'text-error' : 'text-base-content/80'"
            >
                {{ statusText }}
            </p>
            <p v-if="errorText" class="text-xs leading-relaxed text-error break-words">
                {{ errorText }}
            </p>
            <p v-if="hint" class="text-xs text-base-content/60 break-words">
                {{ hint }}
            </p>

            <div class="flex flex-wrap items-center gap-2 pt-1">
                <button
                    type="button"
                    class="btn btn-primary btn-sm gap-1.5"
                    :disabled="isInstalling || isChecking"
                    @click="runInstall"
                >
                    <span v-if="isInstalling" class="loading loading-spinner loading-xs" />
                    <ArrowDownTrayIcon v-else class="h-4 w-4" />
                    <span>{{ installBtnText }}</span>
                </button>
                <button
                    type="button"
                    class="btn btn-ghost btn-sm border border-base-300 gap-1.5"
                    :disabled="isInstalling || isChecking"
                    @click="runCheckUpdate"
                >
                    <span v-if="isChecking" class="loading loading-spinner loading-xs" />
                    <ArrowPathIcon v-else class="h-4 w-4" />
                    <span>{{ tr("检查更新", "Check Updates") }}</span>
                </button>
            </div>
        </template>
    </div>
</template>
