<script setup lang="ts">
import { computed, onMounted, ref } from "vue";
import { pickLocaleText, useHostContext } from "@seedagent/sdk/ui";
import ExtensionSettingsShell from "../../../shared/ui/ExtensionSettingsShell.vue";
import type { FetchMode, SettingsPayload } from "../config.js";

const ctx = useHostContext();
const tr = (zh: string, en: string) => pickLocaleText(ctx.locale, { zh, en });
const loading = ref(true), saving = ref(false), error = ref(""), status = ref("");
const statusKind = ref<"success" | "error">("success");
const saved = ref<SettingsPayload>();
const mode = ref<FetchMode>("direct"), allowPrivateNetwork = ref(false);
const proxyInput = ref("");
const canEdit = computed(() => saved.value?.canEdit === true);
const dirty = computed(() => mode.value !== saved.value?.mode
    || (mode.value === "direct" ? allowPrivateNetwork.value !== saved.value?.allowPrivateNetwork : !!proxyInput.value.trim()));
const missing = computed(() => mode.value === "proxy" && !proxyInput.value.trim() && !saved.value?.hasProxy);
function apply(payload: SettingsPayload) {
    saved.value = payload;
    mode.value = payload.mode;
    allowPrivateNetwork.value = payload.allowPrivateNetwork;
    proxyInput.value = "";
}
function onModeChanged() {
    status.value = "";
    if (mode.value === "direct") proxyInput.value = "";
}
async function loadSettings() {
    loading.value = true; error.value = ""; status.value = "";
    try { apply(await ctx.api.ext<SettingsPayload>("/settings", { silent: true })); }
    catch { error.value = tr("无法读取网页读取设置，请检查连接和凭据保护状态。", "Web-fetch settings unavailable. Check the connection and credential protection."); }
    finally { loading.value = false; }
}
async function saveSettings(clear = false) {
    if (saving.value || !canEdit.value || (clear ? !saved.value?.hasProxy || mode.value !== "proxy" : !dirty.value)) return;
    saving.value = true; status.value = "";
    try {
        if (clear && !await ctx.ui.confirm({
            title: tr("清除代理", "Clear proxy"),
            message: tr("清除已保存的代理地址与认证信息，并切换到直连？", "Remove the saved proxy address and credentials, and switch to direct mode?"),
            confirmText: tr("清除并切换", "Clear and switch"),
            cancelText: tr("取消", "Cancel"),
            danger: true,
        })) return;
        apply(await ctx.api.ext<SettingsPayload>("/settings", {
            method: "PUT",
            body: {
                mode: clear ? "direct" : mode.value,
                allowPrivateNetwork: clear ? saved.value?.allowPrivateNetwork === true : mode.value === "direct" && allowPrivateNetwork.value,
                ...(clear ? { proxyUrl: null } : mode.value === "proxy" && proxyInput.value.trim() ? { proxyUrl: proxyInput.value.trim() } : {}),
            },
            silent: true,
        }));
        statusKind.value = "success"; status.value = tr("设置已保存", "Settings saved");
    } catch {
        statusKind.value = "error";
        status.value = tr("保存失败。请检查代理是否为 HTTP/HTTPS 地址（不含路径、参数或片段）及当前授权。",
            "Save failed. Check the HTTP/HTTPS proxy URL (no path, query or fragment) and your authorization.");
    } finally { saving.value = false; }
}
onMounted(loadSettings);
</script>

<template>
    <ExtensionSettingsShell :loading="loading" :saving="saving" :error="error" :dirty="dirty" :save-disabled="!dirty || !canEdit"
        :hide-save="!canEdit" :status-message="status" :status-kind="statusKind" @retry="loadSettings" @save="saveSettings()">
        <p v-if="!canEdit" class="text-xs text-base-content/60">
            {{ tr("当前设备可以使用已配置的网页读取功能，但只有主设备可修改连接与代理设置。", "This device can use the configured tool. Only the owner can change connection and proxy settings.") }}
        </p>
        <div class="space-y-2">
            <label for="web-fetch-mode" class="font-medium">{{ tr("连接方式", "Connection mode") }}</label>
            <select id="web-fetch-mode" v-model="mode" class="select select-bordered w-full" :disabled="saving || !canEdit" @change="onModeChanged">
                <option value="direct">{{ tr("直接连接", "Direct") }}</option>
                <option value="proxy">{{ tr("HTTP/HTTPS 代理", "HTTP/HTTPS proxy") }}</option>
            </select>
            <p class="text-xs text-base-content/60">{{ tr("仅影响网页读取工具，不修改系统代理，不自动回退其他连接方式。",
                "Affects only web_fetch. Does not modify the system proxy or automatically fall back.") }}</p>
        </div>
        <div v-if="mode === 'proxy'" class="rounded-lg border border-base-300 p-3 flex flex-col gap-2">
            <div class="flex items-center flex-wrap justify-between gap-2">
                <label for="web-fetch-proxy" class="font-medium">{{ tr("代理地址", "Proxy URL") }}</label>
                <span class="text-xs text-base-content/60">{{ saved?.hasProxy ? tr("已配置", "Configured") : tr("未配置", "Not configured") }}</span>
            </div>
            <code v-if="saved?.proxyAddress" class="text-xs break-all text-base-content/70">{{ saved.proxyAddress }}</code>
            <input id="web-fetch-proxy" v-model="proxyInput" type="password" autocomplete="new-password"
                class="input input-bordered w-full min-w-0" :disabled="saving || !canEdit"
                :placeholder="saved?.hasProxy ? tr('输入新地址（留空保留）', 'New URL (blank keeps existing)') : 'http://127.0.0.1:7890'" />
            <button v-if="saved?.hasProxy && canEdit" class="btn btn-sm btn-ghost self-start text-error" type="button"
                :disabled="saving" @click="saveSettings(true)">{{ tr("清除代理并切换直连", "Clear proxy and switch to direct") }}</button>
            <p v-if="missing" class="text-warning text-xs">{{ tr("代理模式需要有效代理地址", "Proxy mode requires a proxy URL") }}</p>
            <p class="text-xs text-base-content/60">
                {{ tr("例如 Clash/Mihomo 的 HTTP 或 mixed 端口。可含认证凭据，但使用可信代理；代理端 DNS 独立解析，不能保证代理内部的网络隔离。",
                    "For example, Clash/Mihomo HTTP or mixed port. Credentials are supported; use a trusted proxy. Proxy-side DNS is independent and is not a network isolation boundary.") }}
            </p>
        </div>
        <div v-if="mode === 'direct'" class="rounded-lg border border-base-300 p-3 flex flex-col gap-2">
            <label class="flex items-center justify-between gap-3">
                <span class="font-medium">{{ tr("允许访问内网（开发）", "Allow private network (development)") }}</span>
                <input v-model="allowPrivateNetwork" type="checkbox" class="toggle toggle-sm" :disabled="saving || !canEdit" />
            </label>
            <p class="text-xs text-base-content/60">
                {{ tr("默认只允许公共网页。仅在需要读取本机或受信任的局域网开发服务时开启；链路本地及云元数据地址始终阻止。",
                    "Public targets only by default. Enable only for trusted local development services; link-local and cloud metadata addresses remain blocked.") }}
            </p>
        </div>
    </ExtensionSettingsShell>
</template>
