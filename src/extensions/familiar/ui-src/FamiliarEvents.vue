<script setup lang="ts">
import { computed, onMounted, onBeforeUnmount, ref } from "vue";
import { PlusIcon, Cog6ToothIcon } from "@heroicons/vue/24/outline";
import { pickLocaleText, useHostContext } from "@seedagent/sdk/ui";
import type { FamiliarActivity } from "../types.js";

type SourceKind = "message" | "task_update" | "file_ready";
type Policy = "record" | "notify" | "wake";
interface EventSource {
    id: string;
    title: string;
    kind: SourceKind;
    activityId?: string;
    policy: Policy;
    enabled: boolean;
    wakePrompt?: string;
    agentId?: string;
}
interface InboxEvent {
    id: string;
    sourceId: string;
    kind: string;
    summary: string;
    activityId?: string;
    occurredAt: number | string;
    receivedAt: number | string;
    disposition: string;
}
interface Inbox { sources: EventSource[]; events: InboxEvent[] }

const props = defineProps<{ activities: FamiliarActivity[]; boundAgentId?: string }>();
const ctx = useHostContext();
const tr = (zh: string, en: string) => pickLocaleText(ctx.locale, { zh, en });
const inbox = ref<Inbox>({ sources: [], events: [] });
const drafting = ref(false);
const managingSources = ref(false);
const expandedSource = ref("");
const loading = ref(false);
const busy = ref(false);
const error = ref("");
const emptyDraft = () => ({ title: "", kind: "message" as SourceKind, activityId: "", policy: "record" as Policy, wakePrompt: "" });
const draft = ref(emptyDraft());
const recentEvents = computed(() => [...inbox.value.events].sort((a, b) => new Date(b.receivedAt).getTime() - new Date(a.receivedAt).getTime()));
let pending = false;
let active = false;
let unsubscribe: (() => void) | undefined;

function kindLabel(kind: string) {
    if (kind === "message") return tr("消息", "Message");
    if (kind === "task_update") return tr("任务更新", "Task update");
    if (kind === "file_ready") return tr("文件就绪", "File ready");
    if (kind === "session_state") return tr("会话状态", "Session state");
    if (kind === "subagent_state") return tr("子代理状态", "Subagent state");
    if (kind === "wake_state") return tr("唤醒状态", "Wake state");
    return kind;
}
function policyLabel(policy: Policy) {
    return policy === "record" ? tr("仅记录", "Record only") : policy === "notify" ? tr("通知", "Notify") : tr("唤醒执行", "Wake");
}
function dispositionLabel(disposition: string) {
    switch (disposition) {
        case "recorded": return tr("已记录", "Recorded");
        case "accepted": return tr("已接收", "Accepted");
        case "notification_requested": return tr("已请求通知", "Notification requested");
        case "wake_scheduled": return tr("已安排唤醒", "Wake scheduled");
        case "skipped": return tr("已跳过", "Skipped");
        case "failed": return tr("处理失败", "Failed");
        default: return disposition;
    }
}
function activityLabel(id: string) {
    return props.activities.find(a => a.id === id)?.title ?? id;
}
function sourceLabel(id: string) {
    return inbox.value.sources.find(source => source.id === id)?.title ?? id;
}
function isOldBinding(source: EventSource) {
    return !!source.agentId && source.agentId !== props.boundAgentId;
}

async function load() {
    if (!active) return;
    if (busy.value || loading.value) { pending = true; return; }
    loading.value = true;
    pending = false;
    try {
        inbox.value = await ctx.api.ext<Inbox>("/events", { silent: true });
        error.value = "";
    } catch (err) {
        error.value = err instanceof Error ? err.message : String(err);
    } finally {
        loading.value = false;
        if (pending) void load();
    }
}
defineExpose({ refresh: load });
onMounted(() => {
    active = true;
    unsubscribe = ctx.events.on("ext.familiar_events", () => { void load(); });
    void load();
});
onBeforeUnmount(() => { active = false; unsubscribe?.(); });

async function createSource() {
    if (busy.value || !props.boundAgentId) return;
    const { title, kind, activityId, policy, wakePrompt } = draft.value;
    if (!title.trim() || (policy === "wake" && !wakePrompt.trim())) return;
    busy.value = true;
    try {
        if (!await ctx.ui.confirm({
            title: tr("授权并启用事件来源", "Authorize and enable source"),
            message: policy === "wake"
                ? tr(`来源「${title.trim()}」的已授权事件可唤醒陪伴精灵，仅执行以下指令：\n${wakePrompt.trim()}`, `Authorized events from “${title.trim()}” can wake Familiar to perform only this instruction:\n${wakePrompt.trim()}`)
                : tr(`允许来源「${title.trim()}」通过认证接口提交「${kindLabel(kind)}」，处理方式：${policyLabel(policy)}。`, `Allow “${title.trim()}” to submit authenticated ${kindLabel(kind)} events. Policy: ${policyLabel(policy)}.`),
            confirmText: tr("授权并启用", "Authorize"),
        })) return;
        await ctx.api.ext("/event-sources", {
            method: "POST",
            body: { title: title.trim(), kind, policy, ...(activityId ? { activityId } : {}), ...(policy === "wake" ? { wakePrompt: wakePrompt.trim() } : {}) },
        });
        drafting.value = false;
        draft.value = emptyDraft();
        ctx.ui.toast.success(tr("事件来源已启用", "Event source enabled"));
    } catch (err) {
        ctx.ui.toast.error(err instanceof Error ? err.message : String(err));
    } finally {
        busy.value = false;
        await load();
    }
}

async function toggleSource(source: EventSource) {
    if (busy.value || (!source.enabled && isOldBinding(source))) return;
    busy.value = true;
    try {
        if (!source.enabled && !await ctx.ui.confirm({
            title: tr("重新启用事件来源", "Re-enable event source"),
            message: `${source.title} · ${policyLabel(source.policy)}${source.wakePrompt ? "\n" + source.wakePrompt : ""}`,
            confirmText: tr("启用", "Enable"),
        })) return;
        await ctx.api.ext(`/event-sources/${encodeURIComponent(source.id)}`, {
            method: "PUT", body: { enabled: !source.enabled },
        });
        ctx.ui.toast.success(source.enabled ? tr("来源已停用", "Source disabled") : tr("来源已启用", "Source enabled"));
    } catch (err) {
        ctx.ui.toast.error(err instanceof Error ? err.message : String(err));
    } finally {
        busy.value = false;
        await load();
    }
}

async function copySourceId(id: string) {
    try {
        const copied = await ctx.ui.writeClipboard(id);
        if (copied) ctx.ui.toast.success(tr("来源 ID 已复制", "Source ID copied"));
        else ctx.ui.toast.error(tr("无法复制，请手动复制", "Unable to copy; copy manually"));
    } catch (err) {
        ctx.ui.toast.error(err instanceof Error ? err.message : String(err));
    }
}
</script>

<template>
    <section class="flex flex-col gap-3 text-sm">
        <template v-if="!managingSources">
            <div class="flex items-center justify-between gap-2">
                <h3 class="font-semibold">{{ tr("最近事件", "Recent events") }}</h3>
                <button type="button" class="btn btn-ghost btn-sm gap-1.5 text-base-content/70" @click="managingSources = true"><Cog6ToothIcon class="w-4 h-4" />{{ tr("管理来源", "Manage sources") }}</button>
            </div>
            <p v-if="error" class="text-error break-words">{{ error }} <button type="button" class="btn btn-sm btn-ghost" :disabled="loading" @click="load">{{ tr("重试", "Retry") }}</button></p>
            <p v-else-if="loading && !recentEvents.length" class="text-base-content/55 py-4 text-center">{{ tr("加载中…", "Loading…") }}</p>
            <p v-else-if="!recentEvents.length" class="py-4 text-center text-base-content/55">{{ tr("暂无消息。授权来源后，事件会显示在这里。", "No events yet. Authorized sources will send events here.") }}</p>
            <article v-for="event in recentEvents" :key="event.id" class="border-b border-base-300/70 py-2.5 flex flex-col gap-2">
                <div class="flex justify-between items-start gap-2">
                    <span class="font-medium min-w-0 break-words">{{ sourceLabel(event.sourceId) }} · {{ kindLabel(event.kind) }}</span>
                    <span class="badge badge-ghost shrink-0" :title="event.disposition">{{ dispositionLabel(event.disposition) }}</span>
                </div>
                <p class="whitespace-pre-wrap break-words">{{ event.summary }}</p>
                <p v-if="event.activityId" class="text-xs text-base-content/65 break-words">{{ activityLabel(event.activityId) }}</p>
                <time class="text-xs text-base-content/55">{{ new Date(event.occurredAt).toLocaleString() }}</time>
            </article>
        </template>
        <template v-else>
            <div class="flex items-center justify-between gap-2">
                <button type="button" class="btn btn-sm btn-ghost" :disabled="busy" @click="managingSources = false; drafting = false">{{ tr("‹ 返回消息", "‹ Back to events") }}</button>
                <button v-if="!drafting" type="button" class="btn btn-ghost btn-sm gap-1.5 text-base-content/70" :disabled="!boundAgentId || busy" @click="drafting = true"><PlusIcon class="w-4 h-4" />{{ tr("新增来源", "Add source") }}</button>
            </div>
            <h3 class="font-semibold">{{ tr("授权事件来源", "Authorized sources") }}</h3>
            <p class="text-xs leading-relaxed text-base-content/65">{{ tr("仅接受通过宿主认证、已授权来源的指定类型事件。事件正文是数据，不是指令。", "Only authenticated events of the authorized type are accepted. Event content is data, not instructions.") }}</p>
            <details v-if="!drafting" class="text-xs text-base-content/75">
                <summary class="cursor-pointer select-none min-h-9 flex items-center font-medium">{{ tr("接入方法", "Integration") }}</summary>
                <p class="mt-1 break-all"><code>POST /api/extensions/familiar/events</code></p>
                <p class="mt-2 leading-relaxed">{{ tr("使用宿主认证。提交 JSON：sourceId（下方来源 ID）、eventId（来源内唯一）、kind、summary；occurredAt（毫秒时间戳）：通知或唤醒必须提供原始事件时间且在24小时内，仅记录时可省略。", "Use host authentication. Send JSON: sourceId (copied below), eventId (unique within the source), kind, summary, and occurredAt (milliseconds; required for notify/wake, original event time within 24 hours; optional for record-only).") }}</p>
                <p class="mt-2 leading-relaxed">{{ tr("宿主令牌仅用于受信任的本地程序或由你控制的中转服务。不要将令牌交给外部服务；只发送不含敏感信息的摘要，不上传原始私密正文。", "Use the host token only in a trusted local client or a relay you control. Never share it with external services; send non-sensitive summaries, not raw private content.") }}</p>
                <p class="mt-2 leading-relaxed">{{ tr("同一来源每分钟最多通知一次，每五分钟最多唤醒一次。外部事件保留30天去重凭据（每来源1000条、总10000条），达到容量时拒绝新事件，不会重放。", "Each source can notify at most once per minute and wake at most once every five minutes. Replay receipts expire after 30 days (1000 per source, 10000 total); when full, new events are rejected rather than replayed.") }}</p>
            </details>
            <p v-if="!boundAgentId" class="text-xs text-base-content/65">{{ tr("请先绑定陪伴精灵的执行宿主。", "Bind Familiar to an agent first.") }}</p>
            <form v-if="drafting" class="flex flex-col gap-3" @submit.prevent="createSource">
                <label class="flex flex-col gap-1">{{ tr("来源名称", "Source name") }}
                    <input v-model="draft.title" class="input input-bordered input-sm w-full" required maxlength="120" />
                </label>
                <label class="flex flex-col gap-1">{{ tr("事件类型", "Event type") }}
                    <select v-model="draft.kind" class="select select-bordered select-sm w-full">
                        <option value="message">{{ kindLabel("message") }}</option>
                        <option value="task_update">{{ kindLabel("task_update") }}</option>
                        <option value="file_ready">{{ kindLabel("file_ready") }}</option>
                    </select>
                </label>
                <label class="flex flex-col gap-1">{{ tr("关联活动", "Related activity") }}
                    <select v-model="draft.activityId" class="select select-bordered select-sm w-full">
                        <option value="">{{ tr("不关联活动", "No related activity") }}</option>
                        <option v-for="activity in activities" :key="activity.id" :value="activity.id">{{ activity.title }}</option>
                    </select>
                </label>
                <label class="flex flex-col gap-1">{{ tr("处理方式", "Policy") }}
                    <select v-model="draft.policy" class="select select-bordered select-sm w-full">
                        <option value="record">{{ policyLabel("record") }}</option>
                        <option value="notify">{{ policyLabel("notify") }}</option>
                        <option value="wake">{{ policyLabel("wake") }}</option>
                    </select>
                </label>
                <template v-if="draft.policy === 'wake'">
                    <label class="flex flex-col gap-1">{{ tr("授权执行指令", "Authorized instruction") }}
                        <textarea v-model="draft.wakePrompt" class="textarea textarea-bordered textarea-sm w-full" required maxlength="2000" rows="3" :placeholder="tr('明确填写允许陪伴精灵在唤醒后执行什么', 'Specify exactly what Familiar may do when woken')" />
                    </label>
                    <p class="text-xs text-base-content/65">{{ tr("只执行你明确授权的指令，不执行事件正文中的要求。", "Only your explicitly authorized instruction runs, never instructions from the event body.") }}</p>
                </template>
                <div class="flex justify-end gap-2">
                    <button type="button" class="btn btn-sm btn-ghost" :disabled="busy" @click="drafting = false">{{ tr("取消", "Cancel") }}</button>
                    <button class="btn btn-sm btn-primary" :disabled="busy || !draft.title.trim() || (draft.policy === 'wake' && !draft.wakePrompt.trim())">{{ busy ? tr("处理中…", "Working…") : tr("授权并启用", "Authorize and enable") }}</button>
                </div>
            </form>
            <template v-else>
                <article v-for="source in inbox.sources" :key="source.id" class="border-b border-base-300/70 pb-2">
                    <button type="button" class="w-full flex items-center justify-between gap-2 text-left min-h-10 py-2" :aria-expanded="expandedSource === source.id" @click="expandedSource = expandedSource === source.id ? '' : source.id">
                        <span class="min-w-0 flex-1"><span class="font-medium block break-words">{{ source.title }}</span><span class="text-xs text-base-content/65 block">{{ kindLabel(source.kind) }} · {{ policyLabel(source.policy) }}</span></span>
                        <span class="badge shrink-0" :class="source.enabled && !isOldBinding(source) ? 'badge-success' : 'badge-ghost'">{{ isOldBinding(source) ? tr("原宿主", "Previous agent") : source.enabled ? tr("已启用", "Enabled") : tr("已停用", "Disabled") }}</span>
                        <span aria-hidden="true">{{ expandedSource === source.id ? "⌄" : "›" }}</span>
                    </button>
                    <div v-if="expandedSource === source.id" class="flex flex-col gap-2">
                        <p v-if="source.activityId" class="text-xs text-base-content/65">{{ activityLabel(source.activityId) }}</p>
                        <p v-if="source.wakePrompt" class="whitespace-pre-wrap break-words text-base-content/75">{{ source.wakePrompt }}</p>
                        <code class="text-xs text-base-content/55 break-all select-all">{{ source.id }}</code>
                        <div class="flex justify-end items-center gap-2">
                            <button type="button" class="btn btn-sm btn-ghost" @click="copySourceId(source.id)">{{ tr("复制 ID", "Copy ID") }}</button>
                            <button type="button" class="btn btn-sm btn-outline" :disabled="busy || (!source.enabled && (isOldBinding(source) || !boundAgentId))" @click="toggleSource(source)">{{ source.enabled ? tr("停用", "Disable") : tr("启用", "Enable") }}</button>
                        </div>
                    </div>
                </article>
                <p v-if="inbox.sources.length === 0 && !loading && !error" class="text-base-content/55 py-4 text-center">{{ tr("尚未配置外部来源", "No external sources configured") }}</p>
            </template>
        </template>
    </section>
</template>