<script setup lang="ts">
import { computed, onMounted, ref } from "vue";
import {
    ArrowPathIcon,
    ClipboardDocumentCheckIcon,
    ClipboardDocumentIcon,
    KeyIcon,
    NoSymbolIcon,
} from "@heroicons/vue/24/outline";
import { pickLocaleText, useHostContext } from "@seedagent/sdk/ui";
import ExtensionSettingsShell from "../../../shared/ui/ExtensionSettingsShell.vue";
import type { McpAuditEntry } from "../audit.js";
import type { ExposedMcpEndpoint } from "../endpoints.js";
import type { McpServerPermissions } from "../config.js";
import type { McpServerSettingsPayload } from "../http-routes.js";

type TabId = "conn" | "roots" | "perms";

const ctx = useHostContext();
const tr = (zh: string, en: string) => pickLocaleText(ctx.locale, { zh, en });

const activeTab = ref<TabId>("conn");
const loading = ref(true);
const saving = ref(false);
const error = ref("");
const statusMessage = ref("");
const statusKind = ref<"info" | "success" | "error" | "warning">("info");

const actionPending = ref<"refresh" | "rotate" | "revoke" | null>(null);
const actionFeedback = ref("");
const actionFeedbackKind = ref<"info" | "success" | "error">("info");
const copiedKey = ref("");

// Live read-only state
const secretKey = ref("");
const primaryUrl = ref("");
const endpoints = ref<ExposedMcpEndpoint[]>([]);
const effectiveRootCount = ref(0);
const oauthActiveTokens = ref(0);
const auditEntries = ref<McpAuditEntry[]>([]);
const availableAgents = ref<string[]>([]);
const maxShellTimeoutSec = ref(600);

// Editable state
const publicOrigin = ref("");
const manualRootsText = ref("");
const allowedAgentWorkspaces = ref<string[]>([]);
const allowOAuth = ref(true);
const includeAgentsMd = ref(true);
const trustProxy = ref(false);
const defaultShellTimeoutSec = ref<number | string>(60);
const permissions = ref<McpServerPermissions>({
    allowRead: true,
    allowWrite: false,
    allowDelete: false,
    allowShell: false,
    allowCodemode: true,
    allowAgents: false,
});

const savedSnapshot = ref("");

const toNumOrEmpty = (v: unknown): number | string =>
    typeof v === "string" && v.trim() === "" ? "" : Number(v);

function buildSnapshot(): string {
    return JSON.stringify({
        publicOrigin: publicOrigin.value.trim(),
        manualRootsText: manualRootsText.value,
        allowedAgentWorkspaces: [...allowedAgentWorkspaces.value].sort(),
        allowOAuth: allowOAuth.value,
        includeAgentsMd: includeAgentsMd.value,
        trustProxy: trustProxy.value,
        defaultShellTimeoutSec: toNumOrEmpty(defaultShellTimeoutSec.value),
        permissions: permissions.value,
    });
}

const dirty = computed(() => !loading.value && buildSnapshot() !== savedSnapshot.value);

const hasWebAiReady = computed(() => endpoints.value.some((e) => e.webAiReady));

const deployHint = computed(() =>
    hasWebAiReady.value
        ? tr(
            "已检测到可用的 HTTPS 公网入口：将上方「推荐连接地址」直接粘贴到 Gemini / ChatGPT 网页端自定义 MCP（选无认证）即可连接；若客户端要求 OAuth，则粘贴不带密钥的 /mcp 地址并在授权页输入下方密钥。注意：含密钥链接等同密码，请勿泄露或通过明文 HTTP 传输。",
            "HTTPS public entry detected: paste the recommended URL above into Gemini / ChatGPT custom MCP (no auth). If OAuth is required, use the keyless /mcp URL and enter the secret key on the authorization page. Capability URLs act like passwords—do not leak or send over plaintext HTTP.",
        )
        : tr(
            "当前未检测到 HTTPS 公网入口：若部署在有公网 IP/域名的服务器，请配 HTTPS 反代并填写下方「公网基址」（公网直连启用 OAuth 时必须填写公网基址）；若运行在本机，请先开启公网穿透扩展的 HTTPS 入口后点击「刷新地址与状态」。",
            "No HTTPS public entry detected. For servers with a public IP/domain, configure an HTTPS reverse proxy and fill in Public Origin below (required for OAuth on public direct access). Locally, start an HTTPS tunnel and click Refresh.",
        ),
);

function applyPayload(data: McpServerSettingsPayload, resetEditable = true) {
    secretKey.value = data.secretKey;
    primaryUrl.value = data.primaryUrl;
    endpoints.value = data.endpoints;
    effectiveRootCount.value = data.effectiveRootCount;
    oauthActiveTokens.value = data.oauthActiveTokens;
    auditEntries.value = data.auditEntries;
    availableAgents.value = data.availableAgents;
    maxShellTimeoutSec.value = data.maxShellTimeoutSec;
    if (resetEditable) {
        publicOrigin.value = data.publicOrigin;
        manualRootsText.value = data.allowedRoots.join("\n");
        allowedAgentWorkspaces.value = [...data.allowedAgentWorkspaces];
        allowOAuth.value = data.allowOAuth;
        includeAgentsMd.value = data.includeAgentsMd;
        trustProxy.value = data.trustProxy;
        defaultShellTimeoutSec.value = data.defaultShellTimeoutSec;
        permissions.value = { ...data.permissions };
        savedSnapshot.value = buildSnapshot();
    }
}

async function loadSettings() {
    loading.value = true;
    error.value = "";
    statusMessage.value = "";
    try {
        const data = await ctx.api.ext<McpServerSettingsPayload>("/settings", { silent: true });
        applyPayload(data, true);
    } catch (e) {
        error.value = e instanceof Error ? e.message : String(e);
    } finally {
        loading.value = false;
    }
}

async function refreshLiveStatus() {
    if (actionPending.value) return;
    actionPending.value = "refresh";
    actionFeedback.value = "";
    try {
        const data = await ctx.api.ext<McpServerSettingsPayload>("/settings", { silent: true });
        applyPayload(data, false);
        const now = new Date().toLocaleTimeString(ctx.locale || "zh-CN", { hour12: false });
        actionFeedbackKind.value = "success";
        actionFeedback.value = tr(
            `已于 ${now} 刷新隧道与直连地址。`,
            `Refreshed tunnel and direct endpoints at ${now}.`,
        );
    } catch (e) {
        actionFeedbackKind.value = "error";
        actionFeedback.value = e instanceof Error ? e.message : String(e);
    } finally {
        actionPending.value = null;
    }
}

async function rotateSecret() {
    if (actionPending.value) return;
    actionPending.value = "rotate";
    actionFeedback.value = "";
    try {
        const res = await ctx.api.ext<{
            secretKey: string;
            revokedOAuthTokens: number;
            endpoints: ExposedMcpEndpoint[];
        }>("/rotate-secret", { method: "POST", silent: true });
        secretKey.value = res.secretKey;
        endpoints.value = res.endpoints;
        const webReady = res.endpoints.filter((e) => e.webAiReady);
        const primary = webReady[0] ?? res.endpoints[0];
        primaryUrl.value = primary ? primary.capabilityUrl : `/mcp/${res.secretKey}`;
        oauthActiveTokens.value = 0;
        actionFeedbackKind.value = "success";
        actionFeedback.value = tr(
            `已重新生成独立 MCP 访问密钥，所有旧能力链接与 ${res.revokedOAuthTokens} 个已签发 OAuth 令牌已立即失效。`,
            `Regenerated MCP secret key. Old capability URLs and ${res.revokedOAuthTokens} OAuth tokens are now invalidated.`,
        );
    } catch (e) {
        actionFeedbackKind.value = "error";
        actionFeedback.value = e instanceof Error ? e.message : String(e);
    } finally {
        actionPending.value = null;
    }
}

async function revokeOAuth() {
    if (actionPending.value) return;
    actionPending.value = "revoke";
    actionFeedback.value = "";
    try {
        const res = await ctx.api.ext<{ revoked: number }>("/oauth/revoke", {
            method: "POST",
            silent: true,
        });
        oauthActiveTokens.value = 0;
        actionFeedbackKind.value = "success";
        actionFeedback.value = tr(
            `已吊销 ${res.revoked} 个 OAuth 访问令牌。`,
            `Revoked ${res.revoked} OAuth access tokens.`,
        );
    } catch (e) {
        actionFeedbackKind.value = "error";
        actionFeedback.value = e instanceof Error ? e.message : String(e);
    } finally {
        actionPending.value = null;
    }
}

async function copyText(key: string, text: string) {
    if (!text) return;
    const ok = await ctx.ui.writeClipboard(text);
    if (!ok) {
        ctx.ui.toast.error(tr("复制失败，请手动选中复制", "Copy failed — please copy manually"));
        return;
    }
    copiedKey.value = key;
    setTimeout(() => {
        if (copiedKey.value === key) copiedKey.value = "";
    }, 1600);
}

function toggleAgentWorkspace(id: string, checked: boolean) {
    const next = new Set(allowedAgentWorkspaces.value);
    if (checked) next.add(id);
    else next.delete(id);
    allowedAgentWorkspaces.value = [...next];
}

async function saveSettings() {
    saving.value = true;
    statusMessage.value = "";
    try {
        const allowedRoots = manualRootsText.value
            .split(/\r?\n/)
            .map((line) => line.trim())
            .filter(Boolean);
        const updated = await ctx.api.ext<McpServerSettingsPayload>("/settings", {
            method: "PUT",
            body: {
                publicOrigin: publicOrigin.value.trim(),
                allowedRoots,
                allowedAgentWorkspaces: allowedAgentWorkspaces.value,
                allowOAuth: allowOAuth.value,
                includeAgentsMd: includeAgentsMd.value,
                trustProxy: trustProxy.value,
                defaultShellTimeoutSec: toNumOrEmpty(defaultShellTimeoutSec.value),
                permissions: { ...permissions.value },
            },
            silent: true,
        });
        applyPayload(updated, true);
        statusKind.value = "success";
        statusMessage.value = tr("MCP 服务端设置已保存", "MCP server settings saved");
    } catch (e) {
        statusKind.value = "error";
        statusMessage.value = e instanceof Error ? e.message : String(e);
    } finally {
        saving.value = false;
    }
}

function formatAuditTime(ts: number): string {
    return new Date(ts).toLocaleTimeString(ctx.locale || "zh-CN", { hour12: false });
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
                    :class="{ 'tab-active': activeTab === 'conn' }"
                    @click="activeTab = 'conn'"
                >
                    {{ tr("连接与状态", "Connection & Status") }}
                </button>
                <button
                    type="button"
                    role="tab"
                    class="tab"
                    :class="{ 'tab-active': activeTab === 'roots' }"
                    @click="activeTab = 'roots'"
                >
                    {{ tr("目录白名单", "Allowed Roots") }}
                </button>
                <button
                    type="button"
                    role="tab"
                    class="tab"
                    :class="{ 'tab-active': activeTab === 'perms' }"
                    @click="activeTab = 'perms'"
                >
                    {{ tr("权限与高级", "Permissions & Advanced") }}
                </button>
            </div>

            <!-- Tab 1: Connection & Status -->
            <div v-show="activeTab === 'conn'" class="flex flex-col gap-3">
                <div class="rounded-box border border-base-300 bg-base-200/40 p-3.5 flex flex-col gap-1.5">
                    <div class="flex flex-wrap items-center gap-2 text-xs font-medium">
                        <span>
                            {{ tr(
                                `当前已授权根目录：${effectiveRootCount} 个`,
                                `Authorized roots: ${effectiveRootCount}`,
                            ) }}
                        </span>
                        <span class="text-base-content/30">|</span>
                        <span>
                            {{ tr(
                                `已签发有效 OAuth 令牌：${oauthActiveTokens} 个`,
                                `Active OAuth tokens: ${oauthActiveTokens}`,
                            ) }}
                        </span>
                    </div>
                    <p class="text-[11px] leading-relaxed text-base-content/70">
                        {{ deployHint }}
                    </p>
                </div>

                <div class="rounded-box border border-base-300 bg-base-100 p-3.5 flex flex-col gap-3">
                    <div class="flex flex-col gap-1">
                        <label class="text-xs font-medium text-base-content/80">
                            {{ tr("推荐 MCP 连接地址（只读展示，直接粘贴到网页端）", "Recommended MCP URL (read-only)") }}
                        </label>
                        <div class="join w-full">
                            <input
                                type="text"
                                readonly
                                class="input input-bordered input-sm join-item w-full font-mono text-xs bg-base-200/50"
                                :value="primaryUrl"
                            />
                            <button
                                type="button"
                                class="btn btn-sm btn-ghost border border-base-300 join-item"
                                @click="copyText('primary', primaryUrl)"
                            >
                                <ClipboardDocumentCheckIcon v-if="copiedKey === 'primary'" class="h-4 w-4 text-success" />
                                <ClipboardDocumentIcon v-else class="h-4 w-4" />
                            </button>
                        </div>
                    </div>

                    <div class="flex flex-col gap-1">
                        <label class="text-xs font-medium text-base-content/80">
                            {{ tr(
                                "MCP 独立访问密钥（只读，与 BEARER_TOKEN 隔离；更换请点「轮换密钥」）",
                                "MCP Secret Key (isolated from BEARER_TOKEN; use Rotate Secret to change)",
                            ) }}
                        </label>
                        <div class="join w-full">
                            <input
                                type="text"
                                readonly
                                class="input input-bordered input-sm join-item w-full font-mono text-xs bg-base-200/50"
                                :value="secretKey"
                            />
                            <button
                                type="button"
                                class="btn btn-sm btn-ghost border border-base-300 join-item"
                                @click="copyText('secret', secretKey)"
                            >
                                <ClipboardDocumentCheckIcon v-if="copiedKey === 'secret'" class="h-4 w-4 text-success" />
                                <ClipboardDocumentIcon v-else class="h-4 w-4" />
                            </button>
                        </div>
                    </div>

                    <div class="flex flex-col gap-1">
                        <label class="text-xs font-medium text-base-content/80">
                            {{ tr(
                                "公网基址（可选：服务器公网域名或 IP，如 https://mcp.example.com）",
                                "Public Origin (optional, e.g. https://mcp.example.com)",
                            ) }}
                        </label>
                        <input
                            v-model="publicOrigin"
                            type="text"
                            class="input input-bordered input-sm w-full font-mono text-xs"
                            placeholder="https://mcp.example.com"
                            :disabled="saving"
                        />
                    </div>

                    <div v-if="endpoints.length > 0" class="flex flex-col gap-1.5 pt-1">
                        <span class="text-[11px] font-medium text-base-content/60">
                            {{ tr("全部可用连接地址（能力密钥模式 / OAuth 2.1 入口）", "All Available Endpoints") }}
                        </span>
                        <div class="rounded-box border border-base-300 bg-base-200/30 divide-y divide-base-200 max-h-48 overflow-y-auto">
                            <div
                                v-for="ep in endpoints"
                                :key="ep.id"
                                class="px-3 py-2 flex flex-col gap-1 text-xs"
                            >
                                <div class="flex items-center gap-2">
                                    <span
                                        class="badge badge-xs"
                                        :class="ep.webAiReady ? 'badge-success badge-soft' : 'badge-ghost'"
                                    >
                                        {{ ep.webAiReady ? tr("HTTPS·可连网页AI", "HTTPS · Web AI") : "HTTP" }}
                                    </span>
                                    <span class="font-medium truncate">{{ ep.label }}</span>
                                </div>
                                <div class="font-mono text-[11px] text-base-content/75 break-all">
                                    {{ ep.capabilityUrl }}
                                </div>
                                <div class="font-mono text-[10px] text-base-content/50 break-all">
                                    OAuth: {{ ep.oauthUrl }}
                                </div>
                            </div>
                        </div>
                    </div>
                </div>

                <div class="rounded-box border border-base-300 bg-base-200/30 p-3 flex flex-col gap-2">
                    <div class="flex flex-wrap items-center gap-2">
                        <button
                            type="button"
                            class="btn btn-primary btn-sm gap-1.5"
                            :disabled="actionPending !== null"
                            @click="refreshLiveStatus"
                        >
                            <span v-if="actionPending === 'refresh'" class="loading loading-spinner loading-xs" />
                            <ArrowPathIcon v-else class="h-4 w-4" />
                            <span>{{ tr("刷新地址与状态", "Refresh") }}</span>
                        </button>
                        <button
                            type="button"
                            class="btn btn-sm btn-ghost border border-base-300 gap-1.5"
                            :disabled="actionPending !== null"
                            @click="rotateSecret"
                        >
                            <span v-if="actionPending === 'rotate'" class="loading loading-spinner loading-xs" />
                            <KeyIcon v-else class="h-4 w-4" />
                            <span>{{ tr("轮换密钥", "Rotate Secret") }}</span>
                        </button>
                        <button
                            type="button"
                            class="btn btn-sm btn-ghost border border-base-300 gap-1.5"
                            :disabled="actionPending !== null"
                            @click="revokeOAuth"
                        >
                            <span v-if="actionPending === 'revoke'" class="loading loading-spinner loading-xs" />
                            <NoSymbolIcon v-else class="h-4 w-4" />
                            <span>{{ tr("吊销全部 OAuth 令牌", "Revoke All OAuth Tokens") }}</span>
                        </button>
                    </div>
                    <p
                        v-if="actionFeedback"
                        class="text-xs break-words"
                        :class="actionFeedbackKind === 'error' ? 'text-error' : actionFeedbackKind === 'success' ? 'text-success' : 'text-base-content/70'"
                    >
                        {{ actionFeedback }}
                    </p>
                </div>

                <div class="rounded-box border border-base-300 bg-base-100 p-3 flex flex-col gap-1.5">
                    <span class="text-xs font-medium text-base-content/70">
                        {{ tr("最近工具调用审计（最新 8 条）", "Recent Tool Audit Log (latest 8)") }}
                    </span>
                    <div v-if="auditEntries.length === 0" class="text-xs text-base-content/50">
                        {{ tr("暂无外部 MCP 工具调用记录。", "No external MCP tool calls yet.") }}
                    </div>
                    <div v-else class="flex flex-col gap-1 font-mono text-[11px] max-h-36 overflow-y-auto">
                        <div
                            v-for="entry in auditEntries"
                            :key="entry.id"
                            class="flex items-center gap-2 text-base-content/80"
                        >
                            <span class="text-base-content/50">[{{ formatAuditTime(entry.timestamp) }}]</span>
                            <span class="font-semibold">{{ entry.tool }}</span>
                            <span class="text-base-content/50">({{ entry.durationMs }}ms)</span>
                            <span :class="entry.ok ? 'text-success' : 'text-error'">
                                {{ entry.ok ? "OK" : `ERR(${entry.error ?? "failed"})` }}
                            </span>
                        </div>
                    </div>
                </div>
            </div>

            <!-- Tab 2: Allowed Roots -->
            <div v-show="activeTab === 'roots'" class="flex flex-col gap-3">
                <div class="rounded-box border border-base-300 bg-base-100 p-3.5 flex flex-col gap-2">
                    <label class="text-xs font-medium text-base-content/80">
                        {{ tr(
                            "手动授权的本地绝对目录（每行一个路径，首个目录为默认工作根）",
                            "Manually allowed absolute directories (one per line; first is default root)",
                        ) }}
                    </label>
                    <textarea
                        v-model="manualRootsText"
                        class="textarea textarea-bordered w-full font-mono text-xs leading-relaxed min-h-32"
                        placeholder="/path/to/workspace"
                        :disabled="saving"
                    />
                    <p class="text-[11px] text-base-content/60 leading-relaxed">
                        {{ tr(
                            "所有文件类工具（read/write/edit/ls/find/grep/move/delete）均严格限制在白名单目录内，禁止符号链接、系统根目录与数据根目录。注：若开启「终端命令」或「跨 Agent 编排」，其能力受限于宿主机系统用户/Agent 自身权限，不属于文件沙箱隔离。",
                            "File tools are strictly sandboxed to allowed roots (no symlinks, filesystem roots, or DATA_DIR). Shell execution and cross-agent orchestration inherit host/agent permissions outside the file sandbox.",
                        ) }}
                    </p>
                </div>

                <div class="rounded-box border border-base-300 bg-base-100 p-3.5 flex flex-col gap-2">
                    <span class="text-xs font-medium text-base-content/80">
                        {{ tr("勾选要暴露的本地 Agent 工作区", "Expose local Agent workspaces") }}
                    </span>
                    <div v-if="availableAgents.length === 0" class="text-xs text-base-content/50">
                        {{ tr("当前暂无可用 Agent。", "No agents available.") }}
                    </div>
                    <div v-else class="divide-y divide-base-200 border border-base-300 rounded-box">
                        <label
                            v-for="id in availableAgents"
                            :key="id"
                            class="flex items-center justify-between gap-3 px-3 py-2 cursor-pointer hover:bg-base-200/40"
                        >
                            <span class="text-xs font-mono">{{ id }}</span>
                            <input
                                type="checkbox"
                                class="checkbox checkbox-primary checkbox-sm"
                                :checked="allowedAgentWorkspaces.includes(id)"
                                :disabled="saving"
                                @change="toggleAgentWorkspace(id, ($event.target as HTMLInputElement).checked)"
                            />
                        </label>
                    </div>
                </div>
            </div>

            <!-- Tab 3: Permissions & Advanced -->
            <div v-show="activeTab === 'perms'" class="flex flex-col gap-3">
                <div class="rounded-box border border-base-300 bg-base-100 p-3.5 flex flex-col gap-2.5">
                    <span class="text-xs font-medium text-base-content/80">
                        {{ tr("功能权限开关（保存后实时生效，无需重启）", "Permissions (effective immediately on save)") }}
                    </span>
                    <label class="flex items-start gap-2.5 cursor-pointer text-xs">
                        <input v-model="permissions.allowRead" type="checkbox" class="checkbox checkbox-primary checkbox-sm mt-0.5" :disabled="saving" />
                        <span>{{ tr("允许读取与搜索（list_roots / read / ls / find / grep）", "Allow read & search (list_roots / read / ls / find / grep)") }}</span>
                    </label>
                    <label class="flex items-start gap-2.5 cursor-pointer text-xs">
                        <input v-model="permissions.allowWrite" type="checkbox" class="checkbox checkbox-primary checkbox-sm mt-0.5" :disabled="saving" />
                        <span>{{ tr("允许写入与编辑（write / edit[需同时开启读取] / move_path）", "Allow write & edit (write / edit [requires read] / move_path)") }}</span>
                    </label>
                    <label class="flex items-start gap-2.5 cursor-pointer text-xs">
                        <input v-model="permissions.allowDelete" type="checkbox" class="checkbox checkbox-primary checkbox-sm mt-0.5" :disabled="saving" />
                        <span>{{ tr("允许删除与覆写目标（delete_path / move_path overwrite，永不删根目录）", "Allow delete & overwrite (never deletes root directories)") }}</span>
                    </label>
                    <label class="flex items-start gap-2.5 cursor-pointer text-xs">
                        <input v-model="permissions.allowShell" type="checkbox" class="checkbox checkbox-warning checkbox-sm mt-0.5" :disabled="saving" />
                        <span>{{ tr("⚠️ 允许执行终端命令（bash/powershell；仅约束初始 cwd 并剥离敏感 env，无 OS 容器隔离，公网请谨慎开启）", "⚠️ Allow shell commands (bash/powershell; no OS container isolation)") }}</span>
                    </label>
                    <label class="flex items-start gap-2.5 cursor-pointer text-xs">
                        <input v-model="permissions.allowCodemode" type="checkbox" class="checkbox checkbox-primary checkbox-sm mt-0.5" :disabled="saving" />
                        <span>{{ tr("允许 QuickJS 沙箱批量脚本（codemode，仅可调已开启的子集工具）", "Allow QuickJS sandbox scripts (codemode)") }}</span>
                    </label>
                    <label class="flex items-start gap-2.5 cursor-pointer text-xs">
                        <input v-model="permissions.allowAgents" type="checkbox" class="checkbox checkbox-warning checkbox-sm mt-0.5" :disabled="saving" />
                        <span>{{ tr("⚠️ 允许跨 Agent 编排（仅限已勾选工作区的 Agent；等价于授予该 Agent 全部自身工具权限，请谨慎开启）", "⚠️ Allow cross-agent orchestration (grants that agent's full toolset)") }}</span>
                    </label>
                </div>

                <div class="rounded-box border border-base-300 bg-base-100 p-3.5 flex flex-col gap-3">
                    <span class="text-xs font-medium text-base-content/80">
                        {{ tr("高级选项", "Advanced Options") }}
                    </span>
                    <label class="flex items-start gap-2.5 cursor-pointer text-xs">
                        <input v-model="allowOAuth" type="checkbox" class="checkbox checkbox-primary checkbox-sm mt-0.5" :disabled="saving" />
                        <span>{{ tr("启用内置 OAuth 2.1（PKCE + 自动发现，兼容企业端/强制 OAuth 客户端）", "Enable built-in OAuth 2.1 (PKCE + discovery)") }}</span>
                    </label>
                    <label class="flex items-start gap-2.5 cursor-pointer text-xs">
                        <input v-model="includeAgentsMd" type="checkbox" class="checkbox checkbox-primary checkbox-sm mt-0.5" :disabled="saving" />
                        <span>{{ tr("将白名单目录的 AGENTS.md 自动注入 MCP 指令上下文", "Inject AGENTS.md from allowed roots into MCP instructions") }}</span>
                    </label>
                    <label class="flex items-start gap-2.5 cursor-pointer text-xs">
                        <input v-model="trustProxy" type="checkbox" class="checkbox checkbox-primary checkbox-sm mt-0.5" :disabled="saving" />
                        <span>{{ tr("信任反向代理的 X-Forwarded-* / X-Real-IP 头（部署在已覆写代理头的 Nginx/Caddy 后方时开启）", "Trust reverse proxy X-Forwarded-* / X-Real-IP headers") }}</span>
                    </label>
                    <div class="flex flex-col gap-1 max-w-xs">
                        <label class="text-xs font-medium text-base-content/80">
                            {{ tr(`Shell 默认超时（秒，1 ~ ${maxShellTimeoutSec}）`, `Default shell timeout (1 - ${maxShellTimeoutSec}s)`) }}
                        </label>
                        <input
                            v-model.number="defaultShellTimeoutSec"
                            type="number"
                            class="input input-bordered input-sm w-full"
                            :min="1"
                            :max="maxShellTimeoutSec"
                            :disabled="saving"
                        />
                    </div>
                </div>
            </div>
        </div>
    </ExtensionSettingsShell>
</template>
