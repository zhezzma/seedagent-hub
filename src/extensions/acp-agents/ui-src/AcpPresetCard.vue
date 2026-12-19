<script setup lang="ts">
import {
    ArrowDownTrayIcon,
    ArrowPathIcon,
    BoltIcon,
    CheckCircleIcon,
    ExclamationCircleIcon,
} from "@heroicons/vue/24/outline";
import { pickLocaleText, useHostContext } from "@seedagent/sdk/ui";
import type { AcpPresetSettingsView } from "../settings-routes.js";

const props = defineProps<{
    preset: AcpPresetSettingsView;
    enabled: boolean;
    model: string;
    thoughtLevel: string;
    mode: string;
    saving: boolean;
    pendingAction: "install" | "check" | "refresh" | "test" | "restart" | null;
    feedback: string;
    feedbackKind: "info" | "success" | "error";
}>();

const emit = defineEmits<{
    "update:enabled": [value: boolean];
    "update:model": [value: string];
    "update:thoughtLevel": [value: string];
    "update:mode": [value: string];
    install: [];
    checkUpdate: [];
    refresh: [];
    test: [];
    restart: [];
}>();

const ctx = useHostContext();
const tr = (zh: string, en: string) => pickLocaleText(ctx.locale, { zh, en });

function buildLabel(id: string, name: string): string {
    return name && name.toLowerCase() !== id.toLowerCase() ? `${name}（${id}）` : id;
}

const isBusy = () => props.pendingAction !== null || props.preset.installing;
</script>

<template>
    <div class="rounded-box border border-base-300 bg-base-100 p-4 flex flex-col gap-3">
        <div class="flex flex-wrap items-center justify-between gap-2">
            <div class="flex items-center gap-2 min-w-0">
                <h4 class="text-sm font-medium">{{ preset.displayName }}</h4>
                <span
                    class="badge badge-sm gap-1"
                    :class="preset.installed ? 'badge-success badge-soft' : 'badge-warning badge-soft'"
                >
                    <CheckCircleIcon v-if="preset.installed" class="h-3.5 w-3.5" />
                    <ExclamationCircleIcon v-else class="h-3.5 w-3.5" />
                    <span>{{ preset.installed ? tr("已安装", "Installed") : tr("未安装", "Not Installed") }}</span>
                </span>
                <span v-if="!enabled" class="badge badge-sm badge-ghost">
                    {{ tr("已禁用", "Disabled") }}
                </span>
            </div>

            <label class="flex items-center gap-2 cursor-pointer text-xs">
                <input
                    type="checkbox"
                    class="toggle toggle-primary toggle-xs"
                    :checked="enabled"
                    :disabled="saving"
                    @change="emit('update:enabled', ($event.target as HTMLInputElement).checked)"
                />
                <span>{{ tr(`启用 ${preset.displayName}`, `Enable ${preset.displayName}`) }}</span>
            </label>
        </div>

        <p class="text-xs leading-relaxed text-base-content/75 break-words">
            {{ preset.statusText }}
        </p>

        <p
            v-if="feedback"
            class="text-xs leading-relaxed break-words"
            :class="feedbackKind === 'error' ? 'text-error' : feedbackKind === 'success' ? 'text-success' : 'text-base-content/70'"
        >
            {{ feedback }}
        </p>

        <!-- Default options when installed -->
        <div v-if="preset.installed" class="flex flex-col gap-2">
            <div
                v-if="preset.options.models.length || preset.options.thoughtLevels.length || preset.options.modes.length || model || thoughtLevel || mode"
                class="grid grid-cols-1 sm:grid-cols-3 gap-2.5"
            >
                <div v-if="preset.options.models.length || model" class="flex flex-col gap-1">
                    <label class="text-[11px] font-medium text-base-content/70">
                        {{ tr("默认模型", "Default Model") }}
                    </label>
                    <select
                        class="select select-bordered select-xs w-full"
                        :value="model"
                        :disabled="saving"
                        @change="emit('update:model', ($event.target as HTMLSelectElement).value)"
                    >
                        <option value="">
                            {{ preset.options.currentModel
                                ? tr(`跟随助手默认（当前：${preset.options.currentModel}）`, `Agent default (${preset.options.currentModel})`)
                                : tr("跟随助手默认", "Agent default") }}
                        </option>
                        <option
                            v-for="item in preset.options.models"
                            :key="item.id"
                            :value="item.id"
                        >
                            {{ buildLabel(item.id, item.name) }}
                        </option>
                        <option
                            v-if="model && !preset.options.models.some((item) => item.id === model)"
                            :value="model"
                        >
                            {{ tr(`${model}（当前配置）`, `${model} (configured)`) }}
                        </option>
                    </select>
                </div>

                <div v-if="preset.options.thoughtLevels.length || thoughtLevel" class="flex flex-col gap-1">
                    <label class="text-[11px] font-medium text-base-content/70">
                        {{ tr("默认思考深度", "Default Thinking Level") }}
                    </label>
                    <select
                        class="select select-bordered select-xs w-full"
                        :value="thoughtLevel"
                        :disabled="saving"
                        @change="emit('update:thoughtLevel', ($event.target as HTMLSelectElement).value)"
                    >
                        <option value="">
                            {{ preset.options.currentThoughtLevel
                                ? tr(`跟随助手默认（当前：${preset.options.currentThoughtLevel}）`, `Agent default (${preset.options.currentThoughtLevel})`)
                                : tr("跟随助手默认", "Agent default") }}
                        </option>
                        <option
                            v-for="item in preset.options.thoughtLevels"
                            :key="item.id"
                            :value="item.id"
                        >
                            {{ buildLabel(item.id, item.name) }}
                        </option>
                        <option
                            v-if="thoughtLevel && !preset.options.thoughtLevels.some((item) => item.id === thoughtLevel)"
                            :value="thoughtLevel"
                        >
                            {{ tr(`${thoughtLevel}（当前配置）`, `${thoughtLevel} (configured)`) }}
                        </option>
                    </select>
                </div>

                <div v-if="preset.options.modes.length || mode" class="flex flex-col gap-1">
                    <label class="text-[11px] font-medium text-base-content/70">
                        {{ tr("默认模式", "Default Mode") }}
                    </label>
                    <select
                        class="select select-bordered select-xs w-full"
                        :value="mode"
                        :disabled="saving"
                        @change="emit('update:mode', ($event.target as HTMLSelectElement).value)"
                    >
                        <option value="">
                            {{ preset.options.currentModeId
                                ? tr(`跟随助手默认（当前：${preset.options.currentModeId}）`, `Agent default (${preset.options.currentModeId})`)
                                : tr("跟随助手默认", "Agent default") }}
                        </option>
                        <option
                            v-for="item in preset.options.modes"
                            :key="item.id"
                            :value="item.id"
                        >
                            {{ buildLabel(item.id, item.name) }}
                        </option>
                        <option
                            v-if="mode && !preset.options.modes.some((item) => item.id === mode)"
                            :value="mode"
                        >
                            {{ tr(`${mode}（当前配置）`, `${mode} (configured)`) }}
                        </option>
                    </select>
                </div>
            </div>

            <p v-else class="text-[11px] text-base-content/55">
                {{ tr(
                    "点击「测试连接」可拉取该助手支持的模型、思考深度与模式，并在此设置默认值。",
                    "Click Test Connection to discover supported models, thinking levels, and modes.",
                ) }}
            </p>
        </div>

        <!-- Actions -->
        <div class="flex flex-wrap items-center gap-2 pt-0.5">
            <template v-if="preset.winScript">
                <button
                    type="button"
                    class="btn btn-sm btn-ghost border border-base-300 gap-1.5"
                    :disabled="isBusy()"
                    @click="emit('refresh')"
                >
                    <span v-if="pendingAction === 'refresh'" class="loading loading-spinner loading-xs" />
                    <ArrowPathIcon v-else class="h-3.5 w-3.5" />
                    <span>{{ tr("重新检测", "Re-detect") }}</span>
                </button>
            </template>
            <template v-else>
                <button
                    type="button"
                    class="btn btn-sm gap-1.5"
                    :class="!preset.installed ? 'btn-primary' : 'btn-ghost border border-base-300'"
                    :disabled="isBusy()"
                    @click="emit('install')"
                >
                    <span v-if="pendingAction === 'install' || preset.installing" class="loading loading-spinner loading-xs" />
                    <ArrowDownTrayIcon v-else class="h-3.5 w-3.5" />
                    <span>{{ pendingAction === 'install' || preset.installing ? tr("安装中…", "Installing…") : preset.buttonLabel }}</span>
                </button>
                <button
                    v-if="preset.sourceKind === 'npm' && preset.installed"
                    type="button"
                    class="btn btn-sm btn-ghost border border-base-300 gap-1.5"
                    :disabled="isBusy()"
                    @click="emit('checkUpdate')"
                >
                    <span v-if="pendingAction === 'check'" class="loading loading-spinner loading-xs" />
                    <ArrowPathIcon v-else class="h-3.5 w-3.5" />
                    <span>{{ tr("检查更新", "Check Updates") }}</span>
                </button>
            </template>

            <button
                v-if="preset.installed"
                type="button"
                class="btn btn-sm btn-ghost border border-base-300 gap-1.5"
                :disabled="isBusy()"
                @click="emit('test')"
            >
                <span v-if="pendingAction === 'test'" class="loading loading-spinner loading-xs" />
                <BoltIcon v-else class="h-3.5 w-3.5" />
                <span>{{ tr("测试连接", "Test Connection") }}</span>
            </button>

            <button
                v-if="preset.showRestart"
                type="button"
                class="btn btn-sm btn-ghost border border-base-300 gap-1.5"
                :disabled="isBusy()"
                @click="emit('restart')"
            >
                <span v-if="pendingAction === 'restart'" class="loading loading-spinner loading-xs" />
                <ArrowPathIcon v-else class="h-3.5 w-3.5" />
                <span>{{ tr("重启连接", "Restart") }}</span>
            </button>
        </div>
    </div>
</template>
