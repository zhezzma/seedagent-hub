<script setup lang="ts">
import { computed, onMounted, reactive, ref } from "vue";
import { ExclamationTriangleIcon, LockClosedIcon } from "@heroicons/vue/24/outline";
import { pickLocaleText, useHostContext } from "@seedagent/sdk/ui";
import ExtensionSettingsShell from "../../../shared/ui/ExtensionSettingsShell.vue";

type PermissionAction = "allow" | "ask" | "deny";
type PermissionSurface = "read" | "write" | "delete" | "execute";

interface SurfaceView {
    default: PermissionAction;
    rules: string;
}

interface AgentPolicyEntry {
    agentId: string;
    policy: Record<PermissionSurface, SurfaceView> | null;
    error?: string;
}

interface PermissionGateSettingsPayload {
    agents: AgentPolicyEntry[];
    maxRulesPerSurface: number;
}

const SURFACES: PermissionSurface[] = ["read", "write", "delete", "execute"];
const ACTIONS: PermissionAction[] = ["allow", "ask", "deny"];

const ctx = useHostContext();
const tr = (zh: string, en: string) => pickLocaleText(ctx.locale, { zh, en });

const loading = ref(true);
const saving = ref(false);
const error = ref("");
const statusMessage = ref("");
const statusKind = ref<"info" | "success" | "error" | "warning">("info");
const maxRulesPerSurface = ref(100);
const agents = ref<AgentPolicyEntry[]>([]);
const selectedAgentId = ref("");
const drafts = reactive<Record<string, Record<PermissionSurface, SurfaceView>>>({});
const snapshot = ref("");

function serializeDrafts(): string {
    return JSON.stringify(drafts);
}

const dirty = computed(() => !loading.value && snapshot.value !== "" && serializeDrafts() !== snapshot.value);
const selectedEntry = computed(() => agents.value.find((a) => a.agentId === selectedAgentId.value) ?? null);
const hasEditableAgents = computed(() => agents.value.some((a) => a.policy !== null));

function surfaceTitle(surface: PermissionSurface): string {
    switch (surface) {
        case "read":
            return tr("读（read）", "Read");
        case "write":
            return tr("写（write / edit）", "Write");
        case "delete":
            return tr("删（delete）", "Delete");
        case "execute":
            return tr("执行（execute）", "Execute");
    }
}

function surfaceHint(surface: PermissionSurface): string {
    switch (surface) {
        case "read":
            return tr("read 工具 · bash/PowerShell 读命令", "read tool · shell read commands");
        case "write":
            return tr("write/edit · bash/PowerShell 写命令", "write/edit · shell write commands");
        case "delete":
            return tr("bash/PowerShell 删除命令", "shell delete commands");
        case "execute":
            return tr("未分类 bash/PowerShell 命令", "unclassified shell commands");
    }
}

function actionLabel(action: PermissionAction): string {
    switch (action) {
        case "allow":
            return tr("允许", "Allow");
        case "ask":
            return tr("询问", "Ask");
        case "deny":
            return tr("拒绝", "Deny");
    }
}

function actionBtnClass(current: PermissionAction, action: PermissionAction): string {
    if (current !== action) return "btn-ghost border border-base-300";
    if (action === "allow") return "btn-success";
    if (action === "ask") return "btn-warning";
    return "btn-error";
}

function applyPayload(data: PermissionGateSettingsPayload) {
    maxRulesPerSurface.value = data.maxRulesPerSurface || 100;
    agents.value = Array.isArray(data.agents) ? data.agents : [];

    for (const key of Object.keys(drafts)) {
        delete drafts[key];
    }
    for (const entry of agents.value) {
        if (!entry.policy) continue;
        drafts[entry.agentId] = {
            read: { default: entry.policy.read.default, rules: entry.policy.read.rules },
            write: { default: entry.policy.write.default, rules: entry.policy.write.rules },
            delete: { default: entry.policy.delete.default, rules: entry.policy.delete.rules },
            execute: { default: entry.policy.execute.default, rules: entry.policy.execute.rules },
        };
    }
    if (!agents.value.some((a) => a.agentId === selectedAgentId.value)) {
        selectedAgentId.value = agents.value[0]?.agentId ?? "";
    }
    snapshot.value = serializeDrafts();
}

async function load() {
    loading.value = true;
    error.value = "";
    statusMessage.value = "";
    try {
        const data = await ctx.api.ext<PermissionGateSettingsPayload>("/settings", { silent: true });
        applyPayload(data);
    } catch (err) {
        error.value = err instanceof Error ? err.message : String(err);
    } finally {
        loading.value = false;
    }
}

async function save() {
    if (saving.value || !hasEditableAgents.value) return;
    saving.value = true;
    statusMessage.value = "";
    try {
        const data = await ctx.api.ext<PermissionGateSettingsPayload>("/settings", {
            method: "PUT",
            body: { policies: drafts },
            silent: true,
        });
        applyPayload(data);
        statusKind.value = "success";
        statusMessage.value = tr("已保存", "Saved");
        ctx.ui.toast.success(tr("权限门禁策略已保存", "Permission gate policies saved"));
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
        :save-disabled="selectedEntry?.policy === null"
        :hide-save="!hasEditableAgents"
        :status-message="statusMessage"
        :status-kind="statusKind"
        @save="save"
        @retry="load"
    >
        <p class="text-xs text-base-content/70 leading-relaxed">
            {{
                tr(
                    `每个 agent 独立配置四面三态策略。规则优先于默认动作：每行一条 pattern => allow|ask|deny（glob 通配，最后一个命中者胜，单面最多 ${maxRulesPerSurface} 条）。`,
                    `Per-agent 4-surface policy. Rules take precedence over defaults: one per line as pattern => allow|ask|deny (glob match, last match wins, max ${maxRulesPerSurface} per surface).`,
                )
            }}
        </p>

        <div
            v-if="agents.length === 0"
            class="rounded-box border border-base-300 bg-base-200/30 p-6 text-center text-xs text-base-content/60"
        >
            {{ tr("暂无可配置的 Agent。", "No configurable agents found.") }}
        </div>

        <template v-else>
            <!-- Agent chips -->
            <div class="flex flex-wrap items-center gap-1.5">
                <button
                    v-for="entry in agents"
                    :key="entry.agentId"
                    type="button"
                    class="btn btn-xs gap-1"
                    :class="selectedAgentId === entry.agentId ? 'btn-primary' : 'btn-ghost border border-base-300'"
                    @click="selectedAgentId = entry.agentId"
                >
                    <LockClosedIcon v-if="entry.policy === null" class="h-3 w-3 text-error" />
                    <span>{{ entry.agentId }}</span>
                </button>
            </div>

            <!-- Read-failure lock -->
            <div
                v-if="selectedEntry && selectedEntry.policy === null"
                class="alert alert-error alert-soft flex items-start gap-2 text-xs"
            >
                <ExclamationTriangleIcon class="h-4 w-4 shrink-0 mt-0.5" />
                <span class="break-words">{{ selectedEntry.error }}</span>
            </div>

            <!-- 4-surface editor grid -->
            <div
                v-else-if="selectedEntry && drafts[selectedEntry.agentId]"
                class="grid grid-cols-1 md:grid-cols-2 gap-3"
            >
                <section
                    v-for="surface in SURFACES"
                    :key="`${selectedEntry.agentId}-${surface}`"
                    class="rounded-box border border-base-300 bg-base-200/30 p-3.5 flex flex-col gap-2.5"
                >
                    <div class="flex flex-col gap-0.5">
                        <h4 class="text-xs font-semibold">{{ surfaceTitle(surface) }}</h4>
                        <span class="text-[11px] text-base-content/60">{{ surfaceHint(surface) }}</span>
                    </div>

                    <div class="flex flex-wrap items-center gap-1.5">
                        <span class="text-[11px] text-base-content/60 mr-1">{{ tr("默认：", "Default:") }}</span>
                        <button
                            v-for="action in ACTIONS"
                            :key="action"
                            type="button"
                            class="btn btn-xs"
                            :class="actionBtnClass(drafts[selectedEntry.agentId]![surface].default, action)"
                            @click="drafts[selectedEntry.agentId]![surface].default = action"
                        >
                            {{ actionLabel(action) }}
                        </button>
                    </div>

                    <label class="form-control flex flex-col gap-1">
                        <span class="text-[11px] text-base-content/65">
                            {{ tr("规则（每行一条：pattern => allow|ask|deny）", "Rules (one per line: pattern => allow|ask|deny)") }}
                        </span>
                        <textarea
                            v-model="drafts[selectedEntry.agentId]![surface].rules"
                            rows="4"
                            class="textarea textarea-bordered textarea-xs w-full font-mono leading-relaxed"
                            :placeholder="surface === 'delete' ? 'sudo * => ask' : '*.env => ask'"
                        />
                    </label>
                </section>
            </div>
        </template>
    </ExtensionSettingsShell>
</template>
