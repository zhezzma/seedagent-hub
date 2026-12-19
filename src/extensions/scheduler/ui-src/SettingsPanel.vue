<script setup lang="ts">
import { computed, onMounted, reactive, ref } from "vue";
import { InformationCircleIcon } from "@heroicons/vue/24/outline";
import { pickLocaleText, useHostContext } from "@seedagent/sdk/ui";
import ExtensionSettingsShell from "../../../shared/ui/ExtensionSettingsShell.vue";

interface SchedulerSettingsPayload {
    every: string;
    defaultEvery: string;
    sessionMode: "singleSession" | "newSession";
    newBranchEachRun: boolean;
    deliveryTarget: "none" | "notification";
    extraDeliveryTargets: string[];
    smtpHost: string;
    smtpPort: string;
    smtpSecure: boolean;
    smtpUser: string;
    smtpPass: string;
    smtpFrom: string;
}

const ctx = useHostContext();
const tr = (zh: string, en: string) => pickLocaleText(ctx.locale, { zh, en });

const loading = ref(true);
const saving = ref(false);
const error = ref("");
const statusMessage = ref("");
const statusKind = ref<"info" | "success" | "error" | "warning">("info");
const defaultEvery = ref("30m");
const extraDeliveryTargets = ref<string[]>([]);
const snapshot = ref("");

const form = reactive({
    every: "30m",
    sessionMode: "singleSession" as "singleSession" | "newSession",
    newBranchEachRun: true,
    deliveryTarget: "none" as "none" | "notification",
    smtpHost: "",
    smtpPort: "",
    smtpSecure: false,
    smtpUser: "",
    smtpPass: "",
    smtpFrom: "",
});

function serializeForm(): string {
    return JSON.stringify(form);
}

const dirty = computed(() => !loading.value && snapshot.value !== "" && serializeForm() !== snapshot.value);

function applyPayload(data: SchedulerSettingsPayload) {
    defaultEvery.value = data.defaultEvery || "30m";
    extraDeliveryTargets.value = Array.isArray(data.extraDeliveryTargets) ? data.extraDeliveryTargets : [];
    form.every = data.every ?? "30m";
    form.sessionMode = data.sessionMode === "newSession" ? "newSession" : "singleSession";
    form.newBranchEachRun = data.newBranchEachRun !== false;
    form.deliveryTarget = data.deliveryTarget === "notification" ? "notification" : "none";
    form.smtpHost = data.smtpHost ?? "";
    form.smtpPort = data.smtpPort ?? "";
    form.smtpSecure = Boolean(data.smtpSecure);
    form.smtpUser = data.smtpUser ?? "";
    form.smtpPass = data.smtpPass ?? "";
    form.smtpFrom = data.smtpFrom ?? "";
    snapshot.value = serializeForm();
}

async function load() {
    loading.value = true;
    error.value = "";
    statusMessage.value = "";
    try {
        const data = await ctx.api.ext<SchedulerSettingsPayload>("/settings", { silent: true });
        applyPayload(data);
    } catch (err) {
        error.value = err instanceof Error ? err.message : String(err);
    } finally {
        loading.value = false;
    }
}

async function save() {
    if (saving.value) return;
    saving.value = true;
    statusMessage.value = "";
    try {
        const data = await ctx.api.ext<SchedulerSettingsPayload>("/settings", {
            method: "PUT",
            body: {
                every: form.every,
                sessionMode: form.sessionMode,
                newBranchEachRun: form.newBranchEachRun,
                deliveryTarget: form.deliveryTarget,
                smtpHost: form.smtpHost,
                smtpPort: form.smtpPort,
                smtpSecure: form.smtpSecure,
                smtpUser: form.smtpUser,
                smtpPass: form.smtpPass,
                smtpFrom: form.smtpFrom,
            },
            silent: true,
        });
        applyPayload(data);
        statusKind.value = "success";
        statusMessage.value = tr("已保存", "Saved");
        ctx.ui.toast.success(tr("定时任务设置已保存", "Scheduler settings saved"));
    } catch (err) {
        statusKind.value = "error";
        statusMessage.value = err instanceof Error ? err.message : String(err);
    } finally {
        saving.value = false;
    }
}

onMounted(() => {
    void load();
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
        @save="save"
        @retry="load"
    >
        <!-- Heartbeat card -->
        <section class="rounded-box border border-base-300 bg-base-200/30 p-4 flex flex-col gap-3.5">
            <h3 class="text-sm font-semibold">
                {{ tr("全局心跳配置", "Global Heartbeat") }}
            </h3>

            <label class="form-control flex flex-col gap-1">
                <span class="text-xs text-base-content/75">
                    {{ tr("心跳间隔（如 30m / 1h；0m 表示禁用）", "Interval (e.g. 30m / 1h; 0m to disable)") }}
                </span>
                <input
                    v-model="form.every"
                    type="text"
                    class="input input-bordered input-sm w-full font-mono"
                    placeholder="30m"
                />
            </label>

            <div class="flex flex-col gap-1.5">
                <span class="text-xs text-base-content/75">
                    {{ tr("心跳会话策略", "Session strategy") }}
                </span>
                <div class="flex flex-wrap gap-2">
                    <button
                        type="button"
                        class="btn btn-xs"
                        :class="form.sessionMode === 'singleSession' ? 'btn-primary' : 'btn-ghost border border-base-300'"
                        @click="form.sessionMode = 'singleSession'"
                    >
                        {{ tr("复用单个专用会话", "Reuse dedicated session") }}
                    </button>
                    <button
                        type="button"
                        class="btn btn-xs"
                        :class="form.sessionMode === 'newSession' ? 'btn-primary' : 'btn-ghost border border-base-300'"
                        @click="form.sessionMode = 'newSession'"
                    >
                        {{ tr("每次创建新会话", "Create new session each run") }}
                    </button>
                </div>
            </div>

            <label
                v-if="form.sessionMode === 'singleSession'"
                class="flex items-start gap-2.5 cursor-pointer rounded-lg border border-base-300/70 bg-base-100/50 px-3 py-2"
            >
                <input
                    v-model="form.newBranchEachRun"
                    type="checkbox"
                    class="toggle toggle-primary toggle-xs mt-0.5 shrink-0"
                />
                <span class="flex flex-col gap-0.5 min-w-0">
                    <span class="text-xs font-medium">
                        {{ tr("复用会话时每次从新分支开始", "Start a new branch on each run") }}
                    </span>
                    <span class="text-xs text-base-content/60">
                        {{ tr("清空上下文但保留同一会话 ID；关闭则延续上下文。", "Clears context while keeping the same session ID; disable to continue context.") }}
                    </span>
                </span>
            </label>

            <div class="flex flex-col gap-1.5">
                <span class="text-xs text-base-content/75">
                    {{ tr("心跳系统通知开关", "System notification") }}
                </span>
                <div class="flex flex-wrap gap-2">
                    <button
                        type="button"
                        class="btn btn-xs"
                        :class="form.deliveryTarget === 'none' ? 'btn-neutral' : 'btn-ghost border border-base-300'"
                        @click="form.deliveryTarget = 'none'"
                    >
                        {{ tr("关闭系统通知", "Off") }}
                    </button>
                    <button
                        type="button"
                        class="btn btn-xs"
                        :class="form.deliveryTarget === 'notification' ? 'btn-primary' : 'btn-ghost border border-base-300'"
                        @click="form.deliveryTarget = 'notification'"
                    >
                        {{ tr("开启系统通知", "On") }}
                    </button>
                </div>
            </div>

            <div
                v-if="extraDeliveryTargets.length > 0"
                class="alert alert-info alert-soft text-xs py-2 px-3 flex items-start gap-2"
            >
                <InformationCircleIcon class="h-4 w-4 shrink-0 mt-0.5" />
                <span class="break-words">
                    {{
                        tr(
                            `已配置并保留额外投递目标：${extraDeliveryTargets.join("、")}（保存此设置仅切换系统通知，不会移除上述目标）`,
                            `Preserved extra delivery targets: ${extraDeliveryTargets.join(", ")} (saving only toggles system notifications).`,
                        )
                    }}
                </span>
            </div>
        </section>

        <!-- SMTP card -->
        <section class="rounded-box border border-base-300 bg-base-200/30 p-4 flex flex-col gap-3">
            <div class="flex flex-col gap-0.5">
                <h3 class="text-sm font-semibold">
                    {{ tr("SMTP 邮件投递", "SMTP Email Delivery") }}
                </h3>
                <p class="text-xs text-base-content/60">
                    {{ tr("email 投递目标使用；全部留空保存 = 清除配置。", "Used by email delivery targets. Leave all fields empty and save to clear.") }}
                </p>
            </div>

            <div class="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <label class="form-control flex flex-col gap-1 sm:col-span-2">
                    <span class="text-xs text-base-content/75">
                        {{ tr("SMTP 服务器地址", "SMTP host") }}
                    </span>
                    <input
                        v-model="form.smtpHost"
                        type="text"
                        class="input input-bordered input-sm w-full"
                        placeholder="smtp.example.com"
                    />
                </label>

                <label class="form-control flex flex-col gap-1">
                    <span class="text-xs text-base-content/75">
                        {{ tr("端口（如 465 / 587）", "Port (e.g. 465 / 587)") }}
                    </span>
                    <input
                        v-model="form.smtpPort"
                        type="text"
                        inputmode="numeric"
                        class="input input-bordered input-sm w-full font-mono"
                        placeholder="465"
                    />
                </label>
            </div>

            <div class="flex flex-col gap-1.5">
                <span class="text-xs text-base-content/75">
                    {{ tr("加密方式（465 端口通常开 TLS；587 通常关）", "Encryption (TLS for 465; plain/STARTTLS for 587)") }}
                </span>
                <div class="flex flex-wrap gap-2">
                    <button
                        type="button"
                        class="btn btn-xs"
                        :class="form.smtpSecure ? 'btn-primary' : 'btn-ghost border border-base-300'"
                        @click="form.smtpSecure = true"
                    >
                        {{ tr("TLS（secure，通常 465）", "TLS (secure, usually 465)") }}
                    </button>
                    <button
                        type="button"
                        class="btn btn-xs"
                        :class="!form.smtpSecure ? 'btn-neutral' : 'btn-ghost border border-base-300'"
                        @click="form.smtpSecure = false"
                    >
                        {{ tr("不加密 / STARTTLS（通常 587）", "Plain / STARTTLS (usually 587)") }}
                    </button>
                </div>
            </div>

            <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <label class="form-control flex flex-col gap-1">
                    <span class="text-xs text-base-content/75">
                        {{ tr("SMTP 用户名", "SMTP username") }}
                    </span>
                    <input
                        v-model="form.smtpUser"
                        type="text"
                        class="input input-bordered input-sm w-full"
                    />
                </label>

                <label class="form-control flex flex-col gap-1">
                    <span class="text-xs text-base-content/75">
                        {{ tr("发件人地址", "From address") }}
                    </span>
                    <input
                        v-model="form.smtpFrom"
                        type="text"
                        class="input input-bordered input-sm w-full"
                        placeholder="seedagent@example.com"
                    />
                </label>
            </div>

            <label class="form-control flex flex-col gap-1">
                <span class="text-xs text-base-content/75">
                    {{
                        tr(
                            "SMTP 密码 / 授权码（已保存的密码不回显，保持掩码不动则保留原值）",
                            "SMTP password / auth token (saved secret is masked; leave unchanged to keep)",
                        )
                    }}
                </span>
                <input
                    v-model="form.smtpPass"
                    type="password"
                    autocomplete="off"
                    class="input input-bordered input-sm w-full"
                />
            </label>
        </section>

        <p class="text-xs text-base-content/60 leading-relaxed">
            {{
                tr(
                    `全局心跳配置，对所有 agent 生效（默认 every ${defaultEvery}）。改动保存后需重启服务（或重载 agent）生效。`,
                    `Global heartbeat config applies to all agents (default every ${defaultEvery}). Restart service or reload agents for changes to take effect.`,
                )
            }}
        </p>
    </ExtensionSettingsShell>
</template>
