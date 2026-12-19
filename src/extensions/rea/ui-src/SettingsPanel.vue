<script setup lang="ts">
import { computed, onMounted, reactive, ref } from "vue";
import { CheckCircleIcon, ExclamationTriangleIcon } from "@heroicons/vue/24/outline";
import { pickLocaleText, useHostContext } from "@seedagent/sdk/ui";
import ExtensionSettingsShell from "../../../shared/ui/ExtensionSettingsShell.vue";
import VendorInstallCard from "../../../shared/ui/VendorInstallCard.vue";

interface ReaEntryState {
    registered: boolean;
    foreign: boolean;
}

interface ReaSettingsPayload {
    serverId: string;
    agentIds: string[];
    agents: string[] | "*";
    nodePath: string;
    maxResponseBytes: number | null;
    node: { ok: boolean; message: string };
    entryState: ReaEntryState;
    entryText: string;
}

const ctx = useHostContext();
const tr = (zh: string, en: string) => pickLocaleText(ctx.locale, { zh, en });

const loading = ref(true);
const saving = ref(false);
const error = ref("");
const statusMessage = ref("");
const statusKind = ref<"info" | "success" | "error" | "warning">("info");

const serverId = ref("rea");
const agentIds = ref<string[]>([]);
const nodeProbe = ref<{ ok: boolean; message: string }>({ ok: true, message: "" });
const entryState = ref<ReaEntryState>({ registered: false, foreign: false });
const entryText = ref("");
const snapshot = ref("");

const form = reactive({
    nodePath: "",
    maxResponseBytes: "" as string | number,
    agentsAll: true,
    agentChecks: {} as Record<string, boolean>,
});

function serializeForm(): string {
    return JSON.stringify({
        nodePath: form.nodePath,
        maxResponseBytes: String(form.maxResponseBytes ?? "").trim(),
        agentsAll: form.agentsAll,
        agentChecks: form.agentChecks,
    });
}

const dirty = computed(() => !loading.value && snapshot.value !== "" && serializeForm() !== snapshot.value);

function applyPayload(data: ReaSettingsPayload) {
    serverId.value = data.serverId || "rea";
    agentIds.value = Array.isArray(data.agentIds) ? data.agentIds : [];
    nodeProbe.value = data.node ?? { ok: true, message: "" };
    entryState.value = data.entryState ?? { registered: false, foreign: false };
    entryText.value = data.entryText ?? "";

    form.nodePath = data.nodePath ?? "";
    form.maxResponseBytes = data.maxResponseBytes != null ? String(data.maxResponseBytes) : "";
    form.agentsAll = data.agents === "*";

    const nextChecks: Record<string, boolean> = {};
    for (const id of agentIds.value) {
        nextChecks[id] = Array.isArray(data.agents) && data.agents.includes(id);
    }
    form.agentChecks = nextChecks;
    snapshot.value = serializeForm();
}

function selectAllAgents() {
    const next: Record<string, boolean> = {};
    for (const id of agentIds.value) next[id] = true;
    form.agentChecks = next;
}

function clearAllAgents() {
    const next: Record<string, boolean> = {};
    for (const id of agentIds.value) next[id] = false;
    form.agentChecks = next;
}

function computeAgentsPayload(): string[] | "*" {
    if (form.agentsAll) return "*";
    return agentIds.value.filter((id) => form.agentChecks[id]);
}

async function load(preserveDraft = false) {
    if (!preserveDraft) {
        loading.value = true;
        error.value = "";
    }
    statusMessage.value = "";
    try {
        const data = await ctx.api.ext<ReaSettingsPayload>("/settings", { silent: true });
        if (preserveDraft) {
            nodeProbe.value = data.node ?? { ok: true, message: "" };
            entryState.value = data.entryState ?? { registered: false, foreign: false };
            entryText.value = data.entryText ?? "";
        } else {
            applyPayload(data);
        }
    } catch (err) {
        if (!preserveDraft) {
            error.value = err instanceof Error ? err.message : String(err);
        }
    } finally {
        if (!preserveDraft) {
            loading.value = false;
        }
    }
}

async function save() {
    if (saving.value) return;
    saving.value = true;
    statusMessage.value = "";
    try {
        const maxRaw = String(form.maxResponseBytes ?? "").trim();
        const data = await ctx.api.ext<ReaSettingsPayload>("/settings", {
            method: "PUT",
            body: {
                agents: computeAgentsPayload(),
                nodePath: form.nodePath,
                maxResponseBytes: maxRaw === "" ? null : maxRaw,
            },
            silent: true,
        });
        applyPayload(data);
        statusKind.value = "success";
        statusMessage.value = tr("已保存", "Saved");
        ctx.ui.toast.success(tr("REA 设置已保存", "REA settings saved"));
    } catch (err) {
        statusKind.value = "error";
        statusMessage.value = err instanceof Error ? err.message : String(err);
    } finally {
        saving.value = false;
    }
}

onMounted(() => {
    void load(false);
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
        @retry="load(false)"
    >
        <p class="text-xs text-base-content/70 leading-relaxed">
            {{
                tr(
                    "REA 逆向工程（Reverse Engineer Anything）：分析 native 二进制 / JS-Electron 应用 / .NET / APK / 网站等，工具经 MCP 子系统接入。",
                    "Reverse Engineer Anything (REA): analyze native binaries, JS/Electron apps, .NET, APKs, and websites via MCP.",
                )
            }}
        </p>

        <!-- Vendor install card -->
        <VendorInstallCard
            :title="tr('REA 运行时与工作流技能包', 'REA Runtime & Workflow Skills')"
            endpoint-prefix="/vendor"
            @installed="load(true)"
        />

        <!-- MCP entry status -->
        <div
            class="alert alert-soft flex items-start gap-2 text-xs py-2.5 px-3"
            :class="entryState.foreign ? 'alert-warning' : entryState.registered ? 'alert-success' : 'alert-info'"
        >
            <ExclamationTriangleIcon v-if="entryState.foreign || !entryState.registered" class="h-4 w-4 shrink-0 mt-0.5" />
            <CheckCircleIcon v-else class="h-4 w-4 shrink-0 mt-0.5" />
            <span class="break-words">{{ entryText }}</span>
        </div>

        <!-- Runtime & agent visibility settings -->
        <section class="rounded-box border border-base-300 bg-base-200/30 p-4 flex flex-col gap-4">
            <label class="form-control flex flex-col gap-1">
                <div class="flex flex-wrap items-center justify-between gap-2">
                    <span class="text-xs font-medium text-base-content/80">
                        {{ tr("node 可执行文件路径", "node executable path") }}
                    </span>
                    <span
                        v-if="nodeProbe.message"
                        class="badge badge-xs gap-1"
                        :class="nodeProbe.ok ? 'badge-success badge-soft' : 'badge-warning badge-soft'"
                    >
                        {{ nodeProbe.message }}
                    </span>
                </div>
                <input
                    v-model="form.nodePath"
                    type="text"
                    class="input input-bordered input-sm w-full font-mono"
                    :placeholder="tr('留空使用本进程 node', 'Leave empty to use current process node')"
                />
                <span class="text-[11px] text-base-content/60">
                    {{
                        tr(
                            "拉起 rea mcp 子进程的 node；要求 ^22.19.0 || ^24.11.0 || >=26.0.0。保存后自动重新探测。",
                            "Node binary used to spawn rea mcp (^22.19.0 || ^24.11.0 || >=26.0.0). Re-probed on save.",
                        )
                    }}
                </span>
            </label>

            <!-- Agents visibility -->
            <div class="flex flex-col gap-2">
                <div class="flex flex-wrap items-center justify-between gap-2">
                    <span class="text-xs font-medium text-base-content/80">
                        {{ tr("可见 Agent", "Visible Agents") }}
                    </span>
                    <div class="join">
                        <button
                            type="button"
                            class="btn btn-xs join-item"
                            :class="form.agentsAll ? 'btn-primary' : 'btn-ghost border border-base-300'"
                            @click="form.agentsAll = true"
                        >
                            {{ tr("全部智能体 (*)", "All agents (*)") }}
                        </button>
                        <button
                            type="button"
                            class="btn btn-xs join-item"
                            :class="!form.agentsAll ? 'btn-primary' : 'btn-ghost border border-base-300'"
                            @click="form.agentsAll = false"
                        >
                            {{ tr("指定智能体", "Specific agents") }}
                        </button>
                    </div>
                </div>

                <template v-if="!form.agentsAll">
                    <div v-if="agentIds.length > 0" class="flex items-center gap-1.5">
                        <button type="button" class="btn btn-xs btn-ghost border border-base-300" @click="selectAllAgents">
                            {{ tr("全选", "Select all") }}
                        </button>
                        <button type="button" class="btn btn-xs btn-ghost border border-base-300" @click="clearAllAgents">
                            {{ tr("清空", "Clear") }}
                        </button>
                    </div>

                    <div
                        v-if="agentIds.length === 0"
                        class="text-xs text-base-content/60"
                    >
                        {{ tr("暂无可选 Agent，当前按空列表 [] 保存（不向任何智能体暴露工具）。", "No agents listed; saves as [] (hidden from all agents).") }}
                    </div>
                    <div v-else class="grid grid-cols-2 sm:grid-cols-3 gap-2">
                        <label
                            v-for="id in agentIds"
                            :key="id"
                            class="flex items-center gap-2 rounded-lg border border-base-300/70 bg-base-100/50 px-2.5 py-1.5 cursor-pointer text-xs"
                        >
                            <input
                                v-model="form.agentChecks[id]"
                                type="checkbox"
                                class="checkbox checkbox-xs checkbox-primary shrink-0"
                            />
                            <span class="truncate">{{ id }}</span>
                        </label>
                    </div>
                </template>
                <span class="text-[11px] text-base-content/60 leading-relaxed">
                    {{
                        tr(
                            `限定哪些 agent 的工具目录出现 mcp__${serverId}__* 工具。「全部智能体 (*)」保存为 "*"（未来新增 agent 自动可见）；「指定智能体」按当前勾选列表保存（空列表 [] 表示对所有智能体隐藏）。`,
                            `Controls which agents receive mcp__${serverId}__* tools. "All agents (*)" saves as "*"; "Specific agents" saves the explicit list (empty [] hides from all agents).`,
                        )
                    }}
                </span>
            </div>

            <!-- maxResponseBytes -->
            <label class="form-control flex flex-col gap-1">
                <span class="text-xs font-medium text-base-content/80">
                    {{ tr("响应体上限（字节，可选）", "Max response bytes (optional)") }}
                </span>
                <input
                    v-model="form.maxResponseBytes"
                    type="number"
                    min="1"
                    class="input input-bordered input-sm w-full font-mono"
                    :placeholder="tr('留空使用 rea 默认值', 'Leave empty for rea default')"
                />
                <span class="text-[11px] text-base-content/60">
                    {{
                        tr(
                            "注入 REA_MCP_MAX_RESPONSE_BYTES，防止大型分析结果撑爆上下文。",
                            "Injects REA_MCP_MAX_RESPONSE_BYTES to guard context size.",
                        )
                    }}
                </span>
            </label>
        </section>
    </ExtensionSettingsShell>
</template>
