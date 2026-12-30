<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from "vue";
import { useHostContext } from "@seedagent/sdk/ui";

type PanelData = {
    requestId: string; sessionId: string; tool: string; subject: string;
    surfaces: string[]; rules: string[]; sessionAllowDescription: string;
};
type Status = { pending: boolean; settling: boolean; result: string };
type Decision = "allow-once" | "allow-session" | "deny" | "cancel";
const props = defineProps<{ data?: PanelData | null }>();
const ctx = useHostContext();
const currentSession = ref(ctx.state.get().sessionKey);
const offSession = ctx.events.onSessionChange(key => { currentSession.value = key; });
const status = ref<Status>();
const error = ref("");
const note = ref("");
const submitting = ref(false);
let generation = 0;
let timer: ReturnType<typeof setTimeout> | undefined;
const path = computed(() => {
    const data = props.data;
    return data && data.sessionId === currentSession.value && typeof data.sessionId === "string" && typeof data.requestId === "string"
        ? `/sessions/${encodeURIComponent(data.sessionId)}/permissions/${encodeURIComponent(data.requestId)}`
        : undefined;
});
const ready = computed(() => status.value?.pending === true && !status.value.settling && !submitting.value && !error.value);
function stop() { if (timer) clearTimeout(timer); timer = undefined; }
function unavailable(cause: unknown): boolean {
    const code = (cause as { code?: number } | null)?.code;
    return code === 403 || code === 404;
}
function schedule(g: number) {
    stop();
    if (g === generation && (status.value?.pending || error.value)) timer = setTimeout(() => void refresh(g), 1500);
}
async function refresh(g: number) {
    const url = path.value;
    if (!url || submitting.value || g !== generation) return;
    try {
        const next = await ctx.api.ext<Status>(url, { silent: true });
        if (g !== generation || submitting.value) return;
        status.value = next;
        error.value = "";
    } catch (cause) {
        if (g === generation) {
            if (unavailable(cause)) { status.value = {pending:false,settling:false,result:"审批已失效或不可用。"}; error.value = ""; }
            else { status.value = undefined; error.value = "审批状态不可用，操作未确认。"; }
        }
    }
    schedule(g);
}
async function submit(decision: Decision, withNote = false) {
    const url = path.value;
    if (!url || !ready.value) return;
    const g = ++generation;
    submitting.value = true;
    stop();
    try {
        const next = await ctx.api.ext<Status>(url, { method: "POST", body: { decision, ...(withNote ? { note: note.value } : {}) }, silent: true });
        if (g === generation) { status.value = next; error.value = ""; }
    } catch {
        if (g === generation) { status.value = undefined; error.value = "提交未确认，请等待状态刷新。"; }
    } finally {
        if (g === generation) { submitting.value = false; schedule(g); }
    }
}
watch(path, () => {
    ++generation;
    stop();
    status.value = undefined;
    error.value = "";
    note.value = "";
    submitting.value = false;
    void refresh(generation);
}, { immediate: true });
onBeforeUnmount(() => { ++generation; stop(); offSession(); });
</script>

<template>
    <section v-if="data" class="rounded-lg border border-base-300 p-3 my-2 space-y-2 min-w-0" data-testid="permission-panel">
        <div class="font-medium">需要权限</div>
        <div class="text-sm break-words">工具：{{ data.tool }} · 涉及 {{ data.surfaces?.join("、") }}</div>
        <div class="text-sm break-all whitespace-pre-wrap">命令/路径：{{ data.subject }}</div>
        <div v-for="(rule, i) in data.rules" :key="i" class="text-xs text-base-content/70 break-all">{{ rule }}</div>
        <div v-if="path && status?.pending" class="space-y-2">
            <p class="text-xs text-base-content/70">面板常驻会话，可以稍后处理；未提交前工具调用被挂起。</p>
            <div class="flex flex-wrap gap-2">
                <button class="btn btn-sm btn-primary" type="button" :disabled="!ready" @click="submit('allow-once')">允许一次</button>
                <button class="btn btn-sm" type="button" :disabled="!ready" @click="submit('allow-session')">本会话始终允许</button>
                <button class="btn btn-sm" type="button" :disabled="!ready" @click="submit('deny')">拒绝</button>
                <button class="btn btn-sm btn-ghost" type="button" :disabled="!ready" @click="submit('cancel')">取消</button>
            </div>
            <p class="text-xs text-base-content/70">{{ data.sessionAllowDescription }}</p>
            <label class="block text-xs text-base-content/70" :for="'permission-note-' + data.requestId">告诉模型接下来应该怎么做（提交 = 拒绝并附言）</label>
            <div class="flex gap-2">
                <input :id="'permission-note-' + data.requestId" v-model="note" class="input input-sm flex-1 min-w-0" maxlength="2000" :disabled="!ready">
                <button class="btn btn-sm" type="button" :disabled="!ready" @click="submit('deny', true)">提交</button>
            </div>
        </div>
        <div class="text-sm break-words" role="status">{{ !path ? '此审批不属于当前会话。' : error || status?.result || (submitting || status?.settling ? "正在确认…" : !status ? "正在读取审批状态…" : "") }}</div>
    </section>
</template>