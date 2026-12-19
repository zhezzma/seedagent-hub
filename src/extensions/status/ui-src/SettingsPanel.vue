<script setup lang="ts">
import { computed, onMounted, reactive, ref } from "vue";
import { pickLocaleText, useHostContext } from "@seedagent/sdk/ui";
import ExtensionSettingsShell from "../../../shared/ui/ExtensionSettingsShell.vue";
import type { StatusDisplayConfig } from "../config.js";

type ToggleKey = keyof StatusDisplayConfig;

const ctx = useHostContext();
const tr = (zh: string, en: string) => pickLocaleText(ctx.locale, { zh, en });

const loading = ref(true);
const saving = ref(false);
const error = ref("");
const statusMessage = ref("");
const statusKind = ref<"info" | "success" | "error" | "warning">("info");

const form = reactive<StatusDisplayConfig>({
    tokens: true,
    model: true,
    cpu: true,
    memory: true,
    disk: true,
});
const saved = reactive<StatusDisplayConfig>({ ...form });

const dirty = computed(() =>
    (Object.keys(form) as ToggleKey[]).some((k) => form[k] !== saved[k]),
);

const options = computed<Array<{ key: ToggleKey; label: string; desc: string }>>(() => [
    {
        key: "tokens",
        label: tr("Token 用量统计", "Token usage"),
        desc: tr(
            "↑↓ 输入输出 / T 思考 / R·W 缓存 / 费用 / 上下文占比",
            "Input/output tokens, reasoning, cache read/write, cost, context ratio",
        ),
    },
    {
        key: "model",
        label: tr("模型与思考等级", "Model & thinking level"),
        desc: tr("当前会话使用的 provider/model 与 thinking 档位", "Active provider/model and thinking level"),
    },
    {
        key: "cpu",
        label: tr("CPU 使用率", "CPU usage"),
        desc: tr("宿主机当前 CPU 占用百分比", "Current host CPU utilization"),
    },
    {
        key: "memory",
        label: tr("内存使用率", "Memory usage"),
        desc: tr("宿主机当前内存占用百分比", "Current host memory utilization"),
    },
    {
        key: "disk",
        label: tr("磁盘使用率", "Disk usage"),
        desc: tr("数据目录所在分区磁盘占用百分比", "Disk utilization of the data directory partition"),
    },
]);

function applyPayload(data: StatusDisplayConfig) {
    form.tokens = data.tokens;
    form.model = data.model;
    form.cpu = data.cpu;
    form.memory = data.memory;
    form.disk = data.disk;
    Object.assign(saved, form);
}

async function loadSettings() {
    loading.value = true;
    error.value = "";
    statusMessage.value = "";
    try {
        const data = await ctx.api.ext<StatusDisplayConfig>("/settings", { silent: true });
        applyPayload(data);
    } catch (e) {
        error.value = e instanceof Error ? e.message : String(e);
    } finally {
        loading.value = false;
    }
}

async function saveSettings() {
    saving.value = true;
    statusMessage.value = "";
    try {
        const updated = await ctx.api.ext<StatusDisplayConfig>("/settings", {
            method: "PUT",
            body: {
                tokens: form.tokens,
                model: form.model,
                cpu: form.cpu,
                memory: form.memory,
                disk: form.disk,
            },
            silent: true,
        });
        applyPayload(updated);
        statusKind.value = "success";
        statusMessage.value = tr("已保存，将在下次状态推送时生效", "Saved; takes effect on the next status update");
    } catch (e) {
        statusKind.value = "error";
        statusMessage.value = e instanceof Error ? e.message : String(e);
    } finally {
        saving.value = false;
    }
}

onMounted(() => {
    void loadSettings();
});
</script>

<template>
    <ExtensionSettingsShell
        :loading="loading"
        :saving="saving"
        :error="error"
        :dirty="dirty"
        :status-message="statusMessage"
        :status-kind="statusKind"
        @save="saveSettings"
        @retry="loadSettings"
    >
        <div class="flex flex-col gap-2">
            <h3 class="text-sm font-medium text-base-content">
                {{ tr("状态推送显示内容", "Status tooltip fields") }}
            </h3>
            <p class="text-xs text-base-content/60">
                {{ tr("控制顶栏连接指示器 Tooltip 中包含哪些数据段。", "Choose which sections appear in the top-bar connection tooltip.") }}
            </p>
        </div>

        <div class="rounded-box border border-base-300 bg-base-100 divide-y divide-base-200">
            <label
                v-for="item in options"
                :key="item.key"
                class="flex items-start justify-between gap-4 px-3.5 py-2.5 cursor-pointer hover:bg-base-200/40 transition-colors"
            >
                <div class="min-w-0">
                    <div class="text-xs font-medium text-base-content">{{ item.label }}</div>
                    <div class="text-[11px] text-base-content/60 leading-relaxed">{{ item.desc }}</div>
                </div>
                <input
                    v-model="form[item.key]"
                    type="checkbox"
                    class="toggle toggle-primary toggle-sm shrink-0 mt-0.5"
                    :disabled="saving"
                />
            </label>
        </div>
    </ExtensionSettingsShell>
</template>
