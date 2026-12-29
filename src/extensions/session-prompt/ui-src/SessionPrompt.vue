<script setup lang="ts">
import { ref, watch, onBeforeUnmount, nextTick, markRaw } from "vue";
import { DocumentTextIcon, ChevronRightIcon, XMarkIcon } from "@heroicons/vue/24/outline";
import { pickLocaleText, useHostContext } from "@seedagent/sdk/ui";

const props = defineProps<{ sessionKey: string; agentId: string }>();
const ctx = useHostContext();
const tr = (zh: string, en: string) => pickLocaleText(ctx.locale, { zh, en });
const dialog = ref<HTMLDialogElement | null>(null);
// Shared only within the extension's current gateway scope. Clean sessions leave no cached content.
type SaveState = { draft?: string; pending?: Promise<boolean> };
type Editor = {
    sessionId: string; gateway: string; key: string; state: SaveState; content: string; saved: string;
    loaded: boolean; loading: boolean; saving: boolean; recovered: boolean; detached: boolean; error: string;
    timer?: ReturnType<typeof setTimeout>;
};
const editor = ref<Editor | null>(null);
const endpoint = (id: string) => "/sessions/" + encodeURIComponent(id);
const message = (err: unknown) => err instanceof Error ? err.message : String(err);
function keepDraft(ed: Editor) {
    ed.state.draft = ed.content !== ed.saved || ed.state.pending ? ed.content : undefined;
    if (ed.state.draft !== undefined || ed.state.pending) ctx.shared.set(ed.key, ed.state);
    else if (ctx.shared.get(ed.key) === ed.state) ctx.shared.delete(ed.key);
}

async function open() {
    if (!props.sessionKey || editor.value) return;
    const gateway = ctx.api.getBaseUrl();
    const key = "prompt:" + JSON.stringify([gateway, props.sessionKey]);
    const state = (ctx.shared.get(key) as SaveState | undefined) ?? {};
    editor.value = { sessionId: props.sessionKey, gateway, key, state: markRaw(state), content: "", saved: "", loaded: false, loading: true, saving: false, recovered: false, detached: false, error: "" };
    const ed = editor.value;
    await nextTick();
    if (editor.value !== ed) return;
    dialog.value?.showModal();
    await load(ed);
}
async function load(ed: Editor) {
    ed.loading = true; ed.error = "";
    try {
        // A previously closed view may still have one request in flight. Wait before reading.
        await ed.state.pending;
        if (editor.value !== ed || ctx.api.getBaseUrl() !== ed.gateway) return;
        const res = await ctx.api.ext<{ content: string }>(endpoint(ed.sessionId), { silent: true });
        if (editor.value !== ed || ctx.api.getBaseUrl() !== ed.gateway) return;
        ed.saved = res.content;
        ed.content = ed.state.draft ?? ed.saved;
        ed.loaded = true;
        ed.recovered = ed.content !== ed.saved;
        // Recovered content never overwrites a newer server version without a deliberate save.
        if (ed.recovered) ed.error = tr("已恢复上次未保存的草稿，请确认后保存或放弃。", "Recovered unsaved draft. Confirm to save or discard it.");
        keepDraft(ed);
    } catch (err) { if (editor.value === ed) ed.error = message(err); }
    finally { ed.loading = false; }
}
function flush(ed: Editor): Promise<boolean> {
    clearTimeout(ed.timer);
    if (ed.state.pending) return ed.state.pending;
    if (!ed.loaded || ed.content === ed.saved) return Promise.resolve(true);
    ed.saving = true; ed.recovered = false; ed.error = "";
    ed.state.pending = (async () => {
        try {
            // Serial requests within the captured session; a detached view may finish its
            // current request, but only a live editor can start another one.
            while (!ed.detached && ed.content !== ed.saved) {
                if (ctx.api.getBaseUrl() !== ed.gateway) throw new Error(tr("连接已切换，未保存", "Connection changed; not saved"));
                const content = ed.content;
                const res = await ctx.api.ext<{ content: string }>(endpoint(ed.sessionId), {
                    method: "PUT", body: { content }, silent: true,
                });
                if (res.content !== content) throw new Error(tr("保存响应无效", "Invalid save response"));
                ed.saved = content;
            }
            return ed.content === ed.saved;
        } catch (err) {
            ed.error = message(err);
            return false;
        }
    })().finally(() => { ed.state.pending = undefined; ed.saving = false; keepDraft(ed); });
    keepDraft(ed);
    return ed.state.pending;
}
function edited() {
    const ed = editor.value;
    if (!ed?.loaded) return;
    keepDraft(ed);
    clearTimeout(ed.timer);
    if (ed.recovered && ed.content === ed.saved) { ed.recovered = false; ed.error = ""; }
    if (!ed.recovered) ed.timer = setTimeout(() => void flush(ed), 350);
}
async function close() {
    const ed = editor.value;
    if (!ed) return;
    // Closing a recovered draft is not consent to overwrite the latest server content.
    if (!ed.recovered && !await flush(ed) || editor.value !== ed) return;
    if (ed.recovered) keepDraft(ed);
    dialog.value?.close();
    editor.value = null;
}
function discard() {
    const ed = editor.value;
    if (!ed || ed.saving) return;
    clearTimeout(ed.timer);
    ed.content = ed.saved;
    keepDraft(ed);
    dialog.value?.close();
    editor.value = null;
}
function leave() {
    const ed = editor.value;
    if (!ed) return;
    clearTimeout(ed.timer);
    // Send the currently available edit before unmount if possible. Anything still unsaved
    // remains in the gateway-scoped draft and can be recovered on reopening the same session.
    if (ed.loaded && !ed.recovered && ctx.api.getBaseUrl() === ed.gateway) void flush(ed).then(ok => {
        if (!ok) ctx.ui.toast.warning(tr("会话指令尚未保存，重新打开可恢复草稿。", "Session instructions not saved; reopen to recover your draft."));
    });
    ed.detached = true;
    if (ed.loaded) keepDraft(ed);
    dialog.value?.close();
    editor.value = null;
}
watch(() => props.sessionKey, leave);
onBeforeUnmount(leave);
</script>

<template>
    <button type="button" class="select-none w-full flex items-center gap-3 text-left cursor-pointer"
        data-testid="session-prompt-open" :disabled="!sessionKey" @click="open">
        <DocumentTextIcon class="w-5 h-5 shrink-0 text-base-content/55" />
        <span class="min-w-0 flex-1">
            <span class="block text-sm font-medium">PROMPT.md</span>
            <span class="block text-xs text-base-content/60">{{ tr("本会话的附加指令", "Additional instructions for this session") }}</span>
        </span>
        <ChevronRightIcon class="w-4 h-4 shrink-0 text-base-content/50" />
    </button>
    <dialog ref="dialog" class="modal" aria-label="PROMPT.md" @cancel.prevent="close" @click.self="close">
        <div v-if="editor" class="modal-box w-[calc(100vw-1rem)] max-w-lg sm:max-w-2xl h-[min(680px,85dvh)] max-h-[calc(100dvh-1rem)] flex flex-col p-0 overflow-hidden bg-base-100 text-base-content">
            <header class="shrink-0 flex items-start gap-2 px-4 py-3 border-b border-base-300/70">
                <div class="min-w-0 flex-1">
                    <h3 class="text-base font-semibold break-all">PROMPT.md</h3>
                    <p class="text-xs text-base-content/60 mt-1">{{ tr("本会话的附加指令", "Additional instructions for this session") }}</p>
                    <p class="text-xs text-base-content/55 mt-1">{{ tr("仅对本会话生效。保存后从下一次模型请求开始使用，留空则不注入。", "Only applies to this session. Saved changes apply to the next model request. Leave empty to disable.") }}</p>
                </div>
                <button type="button" class="btn btn-ghost btn-sm btn-circle shrink-0" :aria-label="tr('关闭','Close')" @click="close"><XMarkIcon class="w-5 h-5" /></button>
            </header>
            <div class="min-h-0 min-w-0 flex-1 flex flex-col px-4 py-3 overflow-y-auto gap-2">
                <div v-if="editor.loading" class="flex flex-1 items-center justify-center gap-2 text-sm text-base-content/60" role="status">
                    <span class="loading loading-spinner loading-sm" />{{ tr("正在读取文档…", "Loading document…") }}
                </div>
                <textarea v-else-if="editor.loaded" v-model="editor.content" maxlength="100000" data-testid="session-prompt-editor" :aria-label="tr('Markdown 文档', 'Markdown document')"
                    class="textarea textarea-bordered text-sm font-mono leading-relaxed resize-none w-full flex-1 min-h-0"
                    :placeholder="tr('输入本会话的指令…','Enter instructions for this session…')" @input="edited" />
                <p v-if="editor.error" role="alert" class="text-sm text-error break-words">{{ editor.error }}</p>
                <button v-if="editor.error && !editor.loaded && !editor.loading" type="button" class="btn btn-sm btn-ghost self-start" @click="load(editor)">{{ tr("重新读取","Reload") }}</button>
                <button v-else-if="editor.error && editor.loaded" type="button" class="btn btn-sm btn-ghost self-start" @click="flush(editor)">{{ editor.recovered ? tr("保存草稿","Save recovered draft") : tr("重试保存","Retry save") }}</button>
            </div>
            <footer class="shrink-0 px-4 py-3 border-t border-base-300/70 flex items-center justify-between gap-2 select-none">
                <span role="status" class="text-xs text-base-content/60">{{ editor.saving ? tr("保存中…","Saving…") : editor.loaded && editor.content === editor.saved ? tr("已保存","Saved") : editor.loaded ? tr("等待保存","Pending save") : "" }}</span>
                <div class="flex gap-2">
                    <button v-if="editor.error && editor.loaded && !editor.saving && editor.content !== editor.saved" type="button" class="btn btn-sm btn-ghost text-error" @click="discard">{{ tr("放弃未保存","Discard unsaved") }}</button>
                    <button type="button" class="btn btn-sm" :class="editor.recovered ? 'btn-ghost' : 'btn-primary'" @click="close">{{ editor.recovered ? tr("关闭（保留草稿）","Close (keep draft)") : tr("完成","Done") }}</button>
                </div>
            </footer>
        </div>
    </dialog>
</template>
