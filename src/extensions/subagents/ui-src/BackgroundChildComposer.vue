<script setup lang="ts">
import { computed, onBeforeUnmount, reactive, watch } from "vue";
import { PaperAirplaneIcon, ArrowPathIcon } from "@heroicons/vue/24/outline";
import { useHostContext, pickLocaleText, type TraceDrawerTab } from "@seedagent/sdk/ui";

type InteractionStatus = "accepted" | "queued" | "placed" | "done" | "unanswered";
interface Interaction {
    canSend: boolean;
    status?: InteractionStatus;
    requestId?: string;
    reason?: string;
    submission?: { reason?: string; status: string };
}
interface Draft {
    text: string;
    canSend?: boolean;
    checking: boolean;
    sending: boolean;
    checkSeq: number;
    attemptedText?: string;
    attemptId?: string;
    receipt?: Interaction;
    error: string;
    accessError: string;
}
const props = defineProps<{ tab: TraceDrawerTab }>();
const ctx = useHostContext();
const tr = (zh: string, en: string) => pickLocaleText(ctx.locale, { zh, en });
const drafts = reactive(new Map<string, Draft>());
let disposed = false;
const identity = computed(() => {
    const meta = props.tab.meta as { sessionKey?: string; subId?: string; background?: boolean } | undefined;
    if (meta?.background !== true || !meta.sessionKey || !meta.subId) return null;
    return { key: JSON.stringify([meta.sessionKey, meta.subId]), path: `/sessions/${encodeURIComponent(meta.sessionKey)}/subagents/${encodeURIComponent(meta.subId)}/interaction` };
});
const draft = computed(() => identity.value ? drafts.get(identity.value.key) : undefined);
const workerStatus = computed(() => props.tab.status ?? "");
const working = computed(() => ["working", "thinking", "tool_running", "running"].includes(workerStatus.value));
const interrupted = computed(() => ["aborted", "interrupted", "error"].includes(workerStatus.value));
const actionLabel = computed(() => working.value ? tr("发送", "Send") : interrupted.value ? tr("恢复", "Resume") : tr("继续", "Continue"));

function ensureDraft(key: string): Draft {
    if (!drafts.has(key)) drafts.set(key, { text: "", checking: false, sending: false, checkSeq: 0, error: "", accessError: "" });
    return drafts.get(key)!;
}

function recordReceipt(d: Draft, response: Interaction) {
    if (!response.status || !response.requestId) return;
    d.receipt = response;
    // An uncertain transport response may still have committed the submission.
    // Clear an unchanged draft only after the server confirms its exact request.
    if (d.attemptId === response.requestId && d.attemptedText === d.text.trim()) {
        d.text = "";
        d.attemptId = undefined;
        d.attemptedText = undefined;
        d.error = "";
    }
}

async function refreshAccess() {
    const target = identity.value;
    if (!target || disposed) return;
    const d = ensureDraft(target.key);
    if (d.sending) return;
    const seq = ++d.checkSeq;
    d.checking = true;
    d.accessError = "";
    const requestId = d.attemptId ?? d.receipt?.requestId;
    try {
        const response = await ctx.api.ext<Interaction>(target.path + (requestId ? "?requestId=" + encodeURIComponent(requestId) : ""), { silent: true });
        if (disposed || seq !== d.checkSeq) return;
        d.canSend = response.canSend;
        recordReceipt(d, response);
    } catch {
        if (disposed || seq !== d.checkSeq) return;
        d.canSend = undefined;
        d.accessError = tr("无法确认子代理交互权限", "Unable to confirm subagent access");
    } finally {
        if (!disposed && seq === d.checkSeq) d.checking = false;
    }
}

watch(() => [identity.value?.key, props.tab.status, props.tab.turns], refreshAccess, { immediate: true });
onBeforeUnmount(() => { disposed = true; });

function requestId(): string {
    // getRandomValues is also available on HTTP clients that lack randomUUID().
    const bytes = globalThis.crypto.getRandomValues(new Uint8Array(16));
    return "ui-" + Array.from(bytes, b => b.toString(16).padStart(2, "0")).join("");
}

async function send() {
    const target = identity.value;
    const d = draft.value;
    const message = d?.text.trim();
    if (!target || !d || !message || d.canSend !== true || d.checking || d.sending) return;
    if (!d.attemptId || d.attemptedText !== message) {
        d.attemptId = requestId();
        d.attemptedText = message;
    }
    d.sending = true;
    d.error = "";
    try {
        const response = await ctx.api.ext<Interaction>(target.path, {
            method: "POST", silent: true,
            body: { message, requestId: d.attemptId, followUp: true },
        });
        if (disposed) return;
        d.canSend = response.canSend;
        if (!response.status || response.requestId !== d.attemptId) {
            d.error = tr("未确认提交，草稿已保留", "Submission not confirmed; draft preserved");
            return;
        }
        recordReceipt(d, response);
    } catch (err) {
        if (!disposed) d.error = err instanceof Error ? err.message : String(err);
    } finally {
        if (!disposed) {
            d.sending = false;
            if (identity.value?.key === target.key) void refreshAccess();
        }
    }
}

function receiptLabel(r?: Interaction) {
    switch (r?.status) {
        case "accepted": return tr("已受理，等待入队", "Accepted; waiting to queue");
        case "queued": return tr("已排队，等待子代理处理", "Queued; awaiting subagent");
        case "placed": return tr("已投递，等待回复", "Delivered; awaiting a reply");
        case "done": return tr("子代理已回复", "Subagent replied");
        case "unanswered": return (r.submission?.reason ?? r.reason) === "aborted" ? tr("本次已中止，未收到回复", "Aborted without a reply") : tr("本次未收到回复", "No reply received");
        default: return "";
    }
}
</script>

<template>
    <section v-if="identity && draft" class="border-t border-base-300/70 bg-base-100 px-3 py-2 shrink-0" style="padding-bottom:max(0.5rem,env(safe-area-inset-bottom))">
        <div v-if="draft.accessError && draft.canSend !== true" class="flex items-center gap-2 text-xs text-base-content/60">
            <span>{{ draft.accessError }}</span>
            <button type="button" class="btn btn-ghost btn-sm ml-auto" :disabled="draft.checking" @click="refreshAccess"><ArrowPathIcon class="w-4 h-4" />{{ tr("重试", "Retry") }}</button>
        </div>
        <p v-else-if="draft.checking && draft.canSend === undefined" class="text-xs text-base-content/55 py-1" role="status">{{ tr("正在确认交互权限…", "Checking access…") }}</p>
        <p v-else-if="draft.canSend === false" class="text-xs text-base-content/55 py-1">{{ tr("当前只可查看此子代理", "This subagent is read-only") }}</p>
        <form v-else-if="draft.canSend === true" class="flex flex-col gap-1.5" @submit.prevent="send">
            <div class="flex items-center justify-between gap-2 text-xs text-base-content/60">
                <span class="truncate">{{ tr("直接与子代理对话", "Talk directly to this subagent") }}</span>
                <span v-if="working" class="shrink-0">{{ tr("运行中 · 追加下一轮", "Running · queues next turn") }}</span>
            </div>
            <div class="flex items-end gap-2">
                <textarea v-model="draft.text" rows="2" maxlength="12000" :disabled="draft.sending"
                    class="w-full min-w-0 min-h-12 flex-1 resize-none rounded-xl border border-base-300 bg-base-100 px-3 py-2 text-base sm:text-sm leading-relaxed placeholder:text-base-content/40 focus:outline-none focus:border-primary/60 focus:ring-1 focus:ring-primary/35 disabled:opacity-60"
                    :aria-label="tr('给子代理发送消息', 'Message this subagent')"
                    :placeholder="tr('给子代理补充要求或追问…', 'Add instructions or ask a question…')"></textarea>
                <button type="submit" class="btn btn-primary btn-sm rounded-full shrink-0 gap-1.5" :disabled="!draft.text.trim() || draft.checking || draft.sending">
                    <span v-if="draft.sending" class="loading loading-spinner loading-xs" />
                    <PaperAirplaneIcon v-else class="w-4 h-4" />{{ actionLabel }}
                </button>
            </div>
        </form>
        <p v-if="draft.receipt" class="text-xs text-base-content/65 break-words" role="status">{{ receiptLabel(draft.receipt) }}</p>
        <p v-if="draft.error" class="text-xs text-error break-words" role="alert">{{ draft.error }}</p>
    </section>
</template>
