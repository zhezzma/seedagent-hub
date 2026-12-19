<script setup lang="ts">
import { computed, onMounted, ref } from "vue";
import { pickLocaleText, useHostContext } from "@seedagent/sdk/ui";
import ExtensionSettingsShell from "../../../shared/ui/ExtensionSettingsShell.vue";
import VendorInstallCard from "../../../shared/ui/VendorInstallCard.vue";
import type { TunnelSettingsPayload } from "../settings-routes.js";

type ProviderTab = "ssh" | "devbridge" | "cloudflare";

const ctx = useHostContext();
const tr = (zh: string, en: string) => pickLocaleText(ctx.locale, { zh, en });

const activeTab = ref<ProviderTab>("ssh");
const loading = ref(true);
const saving = ref(false);
const error = ref("");
const statusMessage = ref("");
const statusKind = ref<"info" | "success" | "error" | "warning">("info");

const serverPort = ref(18789);
const ssh = ref({
    host: "",
    port: 22,
    remotePort: 18799,
    adminUsername: "root",
    adminPassword: "",
    autostart: false,
});
const devbridge = ref({
    apiKey: "",
    tunnelName: "seedagent",
    autostart: false,
});
const cloudflare = ref({
    token: "",
    publicUrl: "",
    autostart: false,
});

const savedSnapshot = ref("");

function buildSnapshot(): string {
    return JSON.stringify({
        ssh: ssh.value,
        devbridge: devbridge.value,
        cloudflare: cloudflare.value,
    });
}

const dirty = computed(() => !loading.value && buildSnapshot() !== savedSnapshot.value);

function applyPayload(data: TunnelSettingsPayload) {
    serverPort.value = data.serverPort;
    ssh.value = { ...data.ssh };
    devbridge.value = { ...data.devbridge };
    cloudflare.value = { ...data.cloudflare };
    savedSnapshot.value = buildSnapshot();
}

async function loadSettings() {
    loading.value = true;
    error.value = "";
    statusMessage.value = "";
    try {
        const data = await ctx.api.ext<TunnelSettingsPayload>("/settings", { silent: true });
        applyPayload(data);
    } catch (e) {
        error.value = e instanceof Error ? e.message : String(e);
    } finally {
        loading.value = false;
    }
}

const toPortOrEmpty = (v: unknown): number | string =>
    typeof v === "string" && v.trim() === "" ? "" : Number(v);

async function saveSettings() {
    saving.value = true;
    statusMessage.value = "";
    try {
        const updated = await ctx.api.ext<TunnelSettingsPayload>("/settings", {
            method: "PUT",
            body: {
                ssh: {
                    ...ssh.value,
                    port: toPortOrEmpty(ssh.value.port),
                    remotePort: toPortOrEmpty(ssh.value.remotePort),
                },
                devbridge: { ...devbridge.value },
                cloudflare: { ...cloudflare.value },
            },
            silent: true,
        });
        applyPayload(updated);
        statusKind.value = "success";
        statusMessage.value = tr("隧道设置已保存", "Tunnel settings saved");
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
        <div class="flex flex-col gap-4">
            <div role="tablist" class="tabs tabs-box tabs-sm w-fit">
                <button
                    type="button"
                    role="tab"
                    class="tab"
                    :class="{ 'tab-active': activeTab === 'ssh' }"
                    @click="activeTab = 'ssh'"
                >
                    SSH
                </button>
                <button
                    type="button"
                    role="tab"
                    class="tab"
                    :class="{ 'tab-active': activeTab === 'devbridge' }"
                    @click="activeTab = 'devbridge'"
                >
                    DevBridge
                </button>
                <button
                    type="button"
                    role="tab"
                    class="tab"
                    :class="{ 'tab-active': activeTab === 'cloudflare' }"
                    @click="activeTab = 'cloudflare'"
                >
                    Cloudflare
                </button>
            </div>

            <!-- SSH Tab -->
            <div v-show="activeTab === 'ssh'" class="flex flex-col gap-3">
                <div class="rounded-box border border-base-300 bg-base-100 p-4 flex flex-col gap-3">
                    <div class="grid grid-cols-1 sm:grid-cols-3 gap-3">
                        <div class="flex flex-col gap-1 sm:col-span-1">
                            <label class="text-xs font-medium text-base-content/80">
                                {{ tr("VPS 地址", "VPS Host") }}
                            </label>
                            <input
                                v-model="ssh.host"
                                type="text"
                                class="input input-bordered input-sm w-full font-mono text-xs"
                                placeholder="1.2.3.4"
                                :disabled="saving"
                            />
                        </div>
                        <div class="flex flex-col gap-1">
                            <label class="text-xs font-medium text-base-content/80">
                                {{ tr("SSH 端口", "SSH Port") }}
                            </label>
                            <input
                                v-model.number="ssh.port"
                                type="number"
                                min="1"
                                max="65535"
                                class="input input-bordered input-sm w-full"
                                :disabled="saving"
                            />
                        </div>
                        <div class="flex flex-col gap-1">
                            <label class="text-xs font-medium text-base-content/80">
                                {{ tr("公网监听端口（VPS 侧）", "Remote Port (VPS)") }}
                            </label>
                            <input
                                v-model.number="ssh.remotePort"
                                type="number"
                                min="1"
                                max="65535"
                                class="input input-bordered input-sm w-full"
                                :disabled="saving"
                            />
                        </div>
                    </div>

                    <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
                        <div class="flex flex-col gap-1">
                            <label class="text-xs font-medium text-base-content/80">
                                {{ tr("管理账号（默认 root，用于自动配置 VPS）", "Admin Username (default root)") }}
                            </label>
                            <input
                                v-model="ssh.adminUsername"
                                type="text"
                                class="input input-bordered input-sm w-full font-mono text-xs"
                                placeholder="root"
                                :disabled="saving"
                            />
                        </div>
                        <div class="flex flex-col gap-1">
                            <label class="text-xs font-medium text-base-content/80">
                                {{ tr("管理密码", "Admin Password") }}
                            </label>
                            <input
                                v-model="ssh.adminPassword"
                                type="password"
                                class="input input-bordered input-sm w-full font-mono text-xs"
                                autocomplete="new-password"
                                :placeholder="tr('留空即清除已保存密码', 'Leave empty to clear saved password')"
                                :disabled="saving"
                            />
                        </div>
                    </div>

                    <div class="divider my-0" />

                    <label class="flex items-center gap-2.5 cursor-pointer text-xs">
                        <input
                            v-model="ssh.autostart"
                            type="checkbox"
                            class="checkbox checkbox-primary checkbox-sm"
                            :disabled="saving"
                        />
                        <span>{{ tr("服务端启动时自动连接远程隧道", "Auto-connect SSH tunnel on server start") }}</span>
                    </label>

                    <p class="text-[11px] leading-relaxed text-base-content/60">
                        {{ tr(
                            "在面板点「连接」即自动完成 VPS 配置并建立隧道（重复连接秒过，已配置则跳过重启）。局域网直连始终可用，无需任何配置。修改连接参数保存后仅会断开 SSH 隧道。",
                            "Click Connect in the panel to auto-provision the VPS and start the tunnel. LAN direct access always works without configuration. Saving changed SSH connection fields only stops the SSH provider.",
                        ) }}
                    </p>
                </div>
            </div>

            <!-- DevBridge Tab -->
            <div v-show="activeTab === 'devbridge'" class="flex flex-col gap-3">
                <VendorInstallCard
                    endpoint-prefix="/vendor/devbridge"
                    :title="tr('DevBridge CLI', 'DevBridge CLI')"
                />

                <div class="rounded-box border border-base-300 bg-base-100 p-4 flex flex-col gap-3">
                    <div class="flex flex-col gap-1">
                        <label class="text-xs font-medium text-base-content/80">
                            {{ tr("API Key（华为云）", "API Key (Huawei Cloud)") }}
                        </label>
                        <input
                            v-model="devbridge.apiKey"
                            type="password"
                            autocomplete="new-password"
                            class="input input-bordered input-sm w-full font-mono text-xs"
                            :placeholder="tr('留空即清除已保存 API Key', 'Leave empty to clear saved API Key')"
                            :disabled="saving"
                        />
                    </div>

                    <div class="flex flex-col gap-1">
                        <label class="text-xs font-medium text-base-content/80">
                            {{ tr("隧道名（按名复用/重建，全局唯一）", "Tunnel Name (unique, reused by name)") }}
                        </label>
                        <input
                            v-model="devbridge.tunnelName"
                            type="text"
                            class="input input-bordered input-sm w-full font-mono text-xs"
                            placeholder="seedagent"
                            :disabled="saving"
                        />
                    </div>

                    <div class="divider my-0" />

                    <label class="flex items-center gap-2.5 cursor-pointer text-xs">
                        <input
                            v-model="devbridge.autostart"
                            type="checkbox"
                            class="checkbox checkbox-primary checkbox-sm"
                            :disabled="saving"
                        />
                        <span>{{ tr("服务端启动时自动连接 DevBridge 隧道", "Auto-connect DevBridge tunnel on server start") }}</span>
                    </label>

                    <p class="text-[11px] leading-relaxed text-base-content/60">
                        {{ tr(
                            `API Key 在华为云 DevBridge 控制台获取；隧道建立后公网地址由面板展示，流量转发到本机内嵌服务端（当前端口 ${serverPort}）。隧道名变更不中断现有连接，下次启动生效；修改 API Key 保存后会断开 DevBridge。`,
                            `Get the API Key from Huawei Cloud DevBridge console. Traffic forwards to local port ${serverPort}. Changing tunnelName takes effect on next start; changing API Key stops DevBridge on save.`,
                        ) }}
                    </p>
                </div>
            </div>

            <!-- Cloudflare Tab -->
            <div v-show="activeTab === 'cloudflare'" class="flex flex-col gap-3">
                <VendorInstallCard
                    endpoint-prefix="/vendor/cloudflare"
                    :title="tr('cloudflared', 'cloudflared')"
                />

                <div class="rounded-box border border-base-300 bg-base-100 p-4 flex flex-col gap-3">
                    <div class="flex flex-col gap-1">
                        <label class="text-xs font-medium text-base-content/80">
                            {{ tr(
                                "Tunnel Token（仅与公网地址同时填写时生效：固定域名；单独填写走随机域名）",
                                "Tunnel Token (fixed domain only when paired with Public URL; otherwise quick tunnel)",
                            ) }}
                        </label>
                        <input
                            v-model="cloudflare.token"
                            type="password"
                            class="input input-bordered input-sm w-full font-mono text-xs"
                            autocomplete="new-password"
                            :placeholder="tr('留空即清除已保存 Token', 'Leave empty to clear saved Token')"
                            :disabled="saving"
                        />
                    </div>

                    <div class="flex flex-col gap-1">
                        <label class="text-xs font-medium text-base-content/80">
                            {{ tr(
                                "公网地址（仅与 Token 同时填写时生效：固定域名；任一留空则使用随机域名）",
                                "Public URL (fixed domain only when paired with Token; otherwise random domain)",
                            ) }}
                        </label>
                        <input
                            v-model="cloudflare.publicUrl"
                            type="text"
                            class="input input-bordered input-sm w-full font-mono text-xs"
                            placeholder="https://example.com"
                            :disabled="saving"
                        />
                    </div>

                    <div class="divider my-0" />

                    <label class="flex items-center gap-2.5 cursor-pointer text-xs">
                        <input
                            v-model="cloudflare.autostart"
                            type="checkbox"
                            class="checkbox checkbox-primary checkbox-sm"
                            :disabled="saving"
                        />
                        <span>{{ tr("服务端启动时自动连接 Cloudflare 隧道", "Auto-connect Cloudflare tunnel on server start") }}</span>
                    </label>

                    <p class="text-[11px] leading-relaxed text-base-content/60">
                        {{ tr(
                            `模式判定：Token 与公网地址两项都填 → 使用固定域名（Token 模式）；任一留空 → 使用随机域名（quick 模式，无需 Cloudflare 账号，每次重启域名变化）。Token 模式需把公共主机名的服务指向 http://localhost:${serverPort}。quick 模式零配置直连，但不适合长期生产。`,
                            `Mode: both Token and Public URL set → fixed domain (Token mode); either blank → random trycloudflare.com URL (quick mode, no account needed, URL changes on restart). For Token mode, point your Zero Trust ingress to http://localhost:${serverPort}.`,
                        ) }}
                    </p>
                </div>
            </div>
        </div>
    </ExtensionSettingsShell>
</template>
