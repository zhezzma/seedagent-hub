<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { ArrowPathIcon, PlusIcon, CommandLineIcon, ArrowsPointingOutIcon, Bars3Icon, XMarkIcon, StopIcon } from "@heroicons/vue/24/outline";
import { pickLocaleText, useHostContext } from "@seedagent/sdk/ui";
import TerminalSurface from "./TerminalSurface.vue";

interface TerminalRow {
    id: string; agentId: string; sessionId?: string; name: string; cwd: string;
    status: "opening" | "running" | "exited" | "stopped" | "interrupted" | "failed";
    pid?: number; startedAt: number; exitCode?: number; cols: number; rows: number; reason?: string; needsCleanup?: true;
}
interface TerminalList { terminals: TerminalRow[]; available: boolean; supported: boolean; installing: boolean; reason?: string }
interface OutputChunk { from: number; end: number; skipped: boolean | number; dataBase64: string; terminal: TerminalRow }
const props = defineProps<{ agentId: string; sessionKey?: string; mobile: boolean; selectedId: string; onExpand?: () => void }>();
const emit = defineEmits<{ "update:selectedId": [id: string] }>();
const ctx = useHostContext();
const tr = (zh: string, en: string) => pickLocaleText(ctx.locale, { zh, en });
const rows = ref<TerminalRow[]>([]);
const terminal = ref<InstanceType<typeof TerminalSurface>>();
const available = ref(false);
const supported = ref(false);
const installing = ref(false);
const loading = ref(false);
const creating = ref(false);
const stopping = ref(false);
const listOpen = ref(false);
const tabStrip = ref<HTMLElement>();
const error = ref("");
const operationError = ref("");
const inputError = ref("");
const streamError = ref("");
const reason = ref("");
const streamReady = ref(false);
const selected = computed(() => rows.value.find(row => row.id === props.selectedId));
const running = computed(() => selected.value?.status === "running" || selected.value?.status === "opening");
function canStop(row: TerminalRow) { return row.status === "running" || row.status === "opening" || row.needsCleanup === true; }
const interactive = computed(() => selected.value?.status === "running" && !selected.value?.needsCleanup && streamReady.value);
const base = computed(() => `/agents/${encodeURIComponent(props.agentId)}/terminals`);
const endpoint = (id: string) => `${base.value}/${encodeURIComponent(id)}`;
let disposed = false;
let listSeq = 0;
let outputSeq = 0;
let timer: ReturnType<typeof setTimeout> | undefined;
let installTimer: ReturnType<typeof setTimeout> | undefined;
let resizeTimer: ReturnType<typeof setTimeout> | undefined;
let cursor = 0;
let inputGeneration = 0;
let inputQueue = Promise.resolve();
let lastResize = "";
let resizeInFlight = false;
let desiredResize: { cols: number; rows: number } | undefined;
let createRequestId: string | undefined;
let createName: string | undefined;
let offChanges: (() => void) | undefined;

function label(status: TerminalRow["status"]) {
    switch(status) {
        case "opening": return tr("正在启动", "Starting");
        case "running": return tr("运行中", "Running");
        case "exited": return tr("已退出", "Exited");
        case "stopped": return tr("已停止", "Stopped");
        case "interrupted": return tr("已中断", "Interrupted");
        case "failed": return tr("失败", "Failed");
    }
}
function updateRow(row: TerminalRow) {
    const index = rows.value.findIndex(item => item.id === row.id);
    if (index >= 0) rows.value[index] = row;
    else rows.value.push(row);
}
function select(id: string) { listOpen.value = false; emit("update:selectedId", id); }
function sameAgent() { return ctx.state.get().agentId === props.agentId; }
async function refresh() {
    if (disposed || !props.agentId || !sameAgent()) return;
    const seq = ++listSeq;
    loading.value = true; error.value = "";
    try {
        const result = await ctx.api.ext<TerminalList>(base.value, { silent: true });
        if (disposed || seq !== listSeq) return;
        rows.value = result.terminals;
        available.value = result.available; supported.value = result.supported; installing.value = result.installing; reason.value = result.reason ?? "";
        if (!rows.value.some(row => row.id === props.selectedId)) select(rows.value.find(row => row.status === "running")?.id || rows.value[0]?.id || "");
        if (installing.value) {
            clearTimeout(installTimer); installTimer = setTimeout(() => void refresh(), 2000);
        }
    } catch (err) {
        if (!disposed && seq === listSeq) error.value = err instanceof Error ? err.message : String(err);
    } finally { if (!disposed && seq === listSeq) loading.value = false; }
}
async function install() {
    if (installing.value || !sameAgent()) return;
    installing.value = true; error.value = "";
    try { await ctx.api.ext("/terminal-engine/install", { method: "POST", silent: true }); }
    catch (err) { if (!disposed) error.value = err instanceof Error ? err.message : String(err); }
    finally { if (!disposed) { installing.value = false; void refresh(); } }
}
function makeRequestId() {
    return "ui-" + Array.from(crypto.getRandomValues(new Uint8Array(16)), b => b.toString(16).padStart(2, "0")).join("");
}
async function createTerminal() {
    if (creating.value || !available.value || !sameAgent()) return;
    const agent = props.agentId;
    const sessionId = ctx.session.agentId === agent ? ctx.session.key : props.sessionKey;
    creating.value = true; error.value = "";
    if (!createRequestId) {
        createRequestId = makeRequestId();
        let number = 1;
        while (rows.value.some(row => row.name === tr(`终端 ${number}`, `Terminal ${number}`))) number++;
        createName = tr(`终端 ${number}`, `Terminal ${number}`);
    }
    try {
        const dim = terminal.value?.dimensions() ?? { cols: 80, rows: 24 };
        const row = await ctx.api.ext<TerminalRow>(base.value, { method: "POST", silent: true, body: { ...(sessionId ? { sessionId } : {}), ...dim, name: createName, requestId: createRequestId } });
        if (disposed || agent !== props.agentId) return;
        createRequestId = undefined; createName = undefined;
        updateRow(row); select(row.id);
    } catch (err) {
        if (!disposed && agent === props.agentId) error.value = tr("启动未确认。刷新或重试，不会重复创建。", "Start not confirmed. Refresh or retry; the request is idempotent.") + " " + (err instanceof Error ? err.message : String(err));
    } finally { if (!disposed && agent === props.agentId) creating.value = false; }
}
function stopOutput() {
    ++outputSeq; ++inputGeneration; inputQueue = Promise.resolve(); clearTimeout(timer); clearTimeout(resizeTimer);
    streamReady.value = false; lastResize = ""; desiredResize = undefined; resizeInFlight = false; inputError.value = ""; streamError.value = ""; cursor = 0;
}
function stillCurrent(seq: number, id: string) { return !disposed && sameAgent() && seq === outputSeq && id === props.selectedId; }
async function readOutput(seq: number, id: string) {
    if (!stillCurrent(seq, id) || !terminal.value) return;
    try {
        const chunk = await ctx.api.ext<OutputChunk>(`${endpoint(id)}/output?from=${cursor}`, { silent: true });
        if (!stillCurrent(seq, id) || !terminal.value) return;
        if (chunk.skipped || chunk.from !== cursor) terminal.value.reset();
        const bytes = Uint8Array.from(atob(chunk.dataBase64), c => c.charCodeAt(0));
        if (bytes.length) await terminal.value.write(bytes);
        if (!stillCurrent(seq, id)) return;
        cursor = chunk.end;
        updateRow(chunk.terminal);
        streamReady.value = true;
        streamError.value = "";
        if (running.value || bytes.length > 0) timer = setTimeout(() => void readOutput(seq, id), 250);
    } catch (err) {
        if (!stillCurrent(seq, id)) return;
        streamReady.value = false;
        streamError.value = tr("连接已断开，终端可能仍在运行。", "Disconnected; the terminal may still be running.") + " " + (err instanceof Error ? err.message : String(err));
        timer = setTimeout(() => void readOutput(seq, id), 1200);
    }
}
async function openSelected() {
    stopOutput();
    const id = props.selectedId;
    const seq = outputSeq;
    if (!id) return;
    await nextTick();
    if (!stillCurrent(seq, id) || !terminal.value) return;
    terminal.value.reset();
    void readOutput(seq, id);
}
function queueInput(data: string, binary = false) {
    if (!interactive.value || !data) return;
    if ((binary ? data.length : new TextEncoder().encode(data).byteLength) > 65536) {
        inputError.value = tr("输入过长，请分段粘贴。", "Input is too long. Paste in smaller chunks."); return;
    }
    const seq = outputSeq, gen = inputGeneration, id = props.selectedId;
    const body = binary ? { dataBase64: btoa(data) } : { data };
    inputQueue = inputQueue.then(async () => {
        if (!stillCurrent(seq, id) || gen !== inputGeneration || !interactive.value) return;
        try {
            await ctx.api.ext(`${endpoint(id)}/input`, { method: "POST", body, silent: true });
            if (stillCurrent(seq, id) && gen === inputGeneration) inputError.value = "";
        } catch {
            if (stillCurrent(seq, id) && gen === inputGeneration) {
                ++inputGeneration;
                inputError.value = tr("输入未确认，未自动重发。请检查终端后继续。", "Input was not confirmed. Check the terminal before continuing.");
            }
        }
    });
}
async function flushResize(seq: number, id: string) {
    if (resizeInFlight || !stillCurrent(seq, id) || !interactive.value || !desiredResize) return;
    const size = desiredResize;
    const key = `${size.cols}x${size.rows}`;
    if (key === lastResize) return;
    resizeInFlight = true;
    try {
        await ctx.api.ext(`${endpoint(id)}/resize`, { method: "POST", body: size, silent: true });
        if (stillCurrent(seq, id)) lastResize = key;
    } catch { /* next fit retries */ }
    finally {
        if (stillCurrent(seq, id)) {
            resizeInFlight = false;
            if (desiredResize !== size) void flushResize(seq, id);
        }
    }
}
function sizeChanged(cols: number, rows: number) {
    if (!interactive.value || cols < 2 || rows < 2) return;
    if (desiredResize?.cols === cols && desiredResize?.rows === rows && lastResize === `${cols}x${rows}`) return;
    desiredResize = { cols, rows };
    clearTimeout(resizeTimer);
    const seq = outputSeq, id = props.selectedId;
    resizeTimer = setTimeout(() => void flushResize(seq, id), 120);
}
watch(interactive, ready => { if (ready) { const dim = terminal.value?.dimensions(); if (dim) sizeChanged(dim.cols, dim.rows); } });
async function manageTerminal(target: TerminalRow, close: boolean) {
    if (stopping.value || !sameAgent() || (!close && !canStop(target))) return;
    const stop = canStop(target);
    stopping.value = true;
    operationError.value = "";
    const path = endpoint(target.id);
    const current = () => !disposed && sameAgent() && rows.value.some(row => row.id === target.id);
    let attempted = false;
    try {
        if (stop) {
            const message = close
                ? tr(`关闭 ${target.name}？将停止其托管进程并删除终端记录和输出。`, `Close ${target.name}? Its managed process will stop and the terminal record and output will be deleted.`)
                : tr(`停止 ${target.name} 及其托管进程？保留终端记录和输出。`, `Stop ${target.name} and its managed process? The terminal record and output will be retained.`);
            if (!await ctx.ui.confirm({ message, danger: true, confirmText: close ? tr("关闭终端", "Close terminal") : tr("停止终端", "Stop terminal") })) return;
        }
        if (!current() || (!close && props.selectedId !== target.id)) return;
        attempted = true;
        if (stop) {
            const row = await ctx.api.ext<TerminalRow>(`${path}/stop`, { method: "POST", silent: true });
            if (!current()) return;
            updateRow(row);
            if (canStop(row)) throw new Error(row.reason || tr("尚未确认终端已停止。", "Terminal stop has not been confirmed."));
        }
        if (close && current()) {
            await ctx.api.ext(path, { method: "DELETE", silent: true });
            if (current()) {
                const wasSelected = props.selectedId === target.id;
                if (wasSelected) stopOutput();
                rows.value = rows.value.filter(row => row.id !== target.id);
                if (wasSelected) select(rows.value.find(row => row.status === "running")?.id || rows.value[0]?.id || "");
            }
        }
    } catch (err) {
        if (!disposed && sameAgent()) operationError.value = err instanceof Error ? err.message : String(err);
    } finally {
        if (!disposed && sameAgent()) { stopping.value = false; if (attempted) void refresh(); }
    }
}
function closeLabel(row: TerminalRow) { return tr("关闭终端", "Close terminal") + " " + row.name; }
const mobileKeys = [ { label: "Ctrl+C", data: "\x03" }, { label: "Esc", data: "\x1b" }, { label: "Tab", data: "\t" },
    { label: "←", data: "\x1b[D" }, { label: "↑", data: "\x1b[A" }, { label: "↓", data: "\x1b[B" }, { label: "→", data: "\x1b[C" } ];
watch([() => props.selectedId, () => selected.value?.id], openSelected);
watch([() => props.selectedId, () => rows.value.length], () => {
    const strip = tabStrip.value;
    const item = strip?.querySelector('[aria-pressed="true"]')?.parentElement;
    if (!strip || !item) return;
    const outer = strip.getBoundingClientRect(), inner = item.getBoundingClientRect();
    if (inner.left < outer.left) strip.scrollLeft -= outer.left - inner.left;
    else if (inner.right > outer.right) strip.scrollLeft += inner.right - outer.right;
}, { flush: "post" });
onMounted(() => { offChanges = ctx.events.on<{agentId?: string}>("ext.project_runtime_changed", payload => { if (payload.agentId === props.agentId) void refresh(); }, { replay: false }); void refresh(); });
onBeforeUnmount(() => { disposed = true; offChanges?.(); ++listSeq; stopOutput(); clearTimeout(installTimer); });
</script>

<template>
    <section class="relative flex flex-col flex-1 min-h-0 min-w-0" @keydown.esc="listOpen = false">
        <div class="flex items-center gap-1 px-1 py-0.5 border-b border-base-300/60 shrink-0">
            <div ref="tabStrip" class="flex flex-initial min-w-0 items-center overflow-x-auto" role="group" :aria-label="tr('终端标签', 'Terminal tabs')">
                <div v-for="row in rows" :key="row.id" class="flex items-center shrink-0 max-w-40 rounded-md" :class="selectedId === row.id ? 'bg-base-300/70' : 'hover:bg-base-200'">
                    <button type="button" class="h-8 px-2 min-w-0 truncate text-xs font-medium" :aria-pressed="selectedId === row.id" :title="row.name + ' · ' + label(row.status)" @click="select(row.id)">{{ row.name }}</button>
                    <button type="button" class="btn btn-ghost btn-xs btn-square shrink-0" :disabled="stopping" :title="closeLabel(row)" :aria-label="closeLabel(row)" @click="manageTerminal(row, true)"><XMarkIcon class="h-3.5 w-3.5" /></button>
                </div>
                <span v-if="!rows.length" class="px-2 text-xs text-base-content/60 truncate">{{ tr('暂无终端', 'No terminals') }}</span>
            </div>
            <button class="btn btn-ghost btn-sm btn-square shrink-0" :title="tr('新建终端', 'New terminal')" :aria-label="tr('新建终端', 'New terminal')" :disabled="!available || creating" @click="createTerminal"><span v-if="creating" class="loading loading-spinner loading-xs"/><PlusIcon v-else class="h-4 w-4" /></button>
        </div>
        <div class="flex items-center gap-1 px-2 border-b border-base-300/40 shrink-0 min-h-8">
            <div class="min-w-0 flex-1 flex items-center gap-1 text-xs text-base-content/60">
                <template v-if="selected">
                    <span :class="interactive ? 'text-success' : ''" class="shrink-0">{{ label(selected.status) }}</span>
                    <span v-if="selected.needsCleanup" class="text-warning shrink-0">{{ tr('待清理', 'Cleanup needed') }}</span>
                    <span v-if="selected.exitCode !== undefined" class="shrink-0">{{ tr('退出码', 'Exit') }} {{ selected.exitCode }}</span>
                    <span class="min-w-0 truncate font-mono" :title="selected.cwd + (selected.sessionId ? ' · ' + selected.sessionId : '')">{{ selected.cwd }}</span>
                </template>
            </div>
            <button v-if="selected && canStop(selected)" type="button" class="btn btn-ghost btn-sm btn-square shrink-0" :disabled="stopping" :title="tr('停止终端', 'Stop terminal')" :aria-label="tr('停止终端', 'Stop terminal')" @click="manageTerminal(selected, false)"><StopIcon class="h-4 w-4" /></button>
            <button class="btn btn-ghost btn-sm btn-square" :disabled="loading" :title="tr('刷新终端', 'Refresh terminals')" :aria-label="tr('刷新终端', 'Refresh terminals')" @click="refresh"><ArrowPathIcon class="h-4 w-4" :class="loading && 'animate-spin'" /></button>
            <button v-if="onExpand" type="button" class="btn btn-ghost btn-sm btn-square" :title="tr('展开终端面板', 'Expand terminal panel')" :aria-label="tr('展开终端面板', 'Expand terminal panel')" @click="onExpand"><ArrowsPointingOutIcon class="h-4 w-4" /></button>
            <button type="button" class="btn btn-ghost btn-sm btn-square" :aria-expanded="listOpen" :title="tr('终端列表', 'Terminal list')" :aria-label="tr('终端列表', 'Terminal list')" @click="listOpen = !listOpen"><Bars3Icon class="h-4 w-4" /></button>
        </div>
        <p v-if="error" class="text-xs text-error px-2 py-1 break-words shrink-0" role="alert">{{ error }}</p>
        <p v-if="operationError && !listOpen" class="text-xs text-error px-2 py-1 break-words shrink-0" role="alert">{{ operationError }}</p>
        <p v-if="streamError" class="text-xs text-warning px-2 py-1 break-words shrink-0" role="alert">{{ streamError }}</p>
        <p v-if="inputError" class="text-xs text-warning px-2 py-1 break-words shrink-0" role="alert">{{ inputError }}</p>
        <div v-if="selected" class="flex-1 min-h-0 min-w-0 p-1 overflow-hidden">
            <TerminalSurface :key="selected.id" ref="terminal" :interactive="interactive" @input="queueInput" @binary="queueInput($event, true)" @resize="sizeChanged" />
        </div>
        <div v-else class="flex-1 min-h-0 flex flex-col items-center justify-center p-4 gap-3 text-center">
            <CommandLineIcon class="h-8 w-8 text-base-content/35" />
            <p v-if="installing" class="text-sm text-base-content/70" role="status">{{ tr('正在安装终端引擎…', 'Installing terminal engine…') }}</p>
            <p v-else-if="!supported && !loading" class="text-sm text-base-content/70">{{ tr('当前服务器平台尚不支持交互终端。', 'Interactive terminals are not supported on this server platform.') }}</p>
            <template v-else-if="!available && !loading">
                <p class="text-sm text-base-content/70">{{ tr('交互终端需要在服务器上安装终端引擎。', 'Interactive terminals require the terminal engine on the server.') }}</p>
                <p v-if="reason" class="text-xs text-base-content/50 break-words">{{ reason }}</p>
                <button class="btn btn-sm btn-primary" @click="install">{{ tr('安装终端引擎', 'Install terminal engine') }}</button>
            </template>
            <template v-else-if="!loading">
                <p class="text-sm text-base-content/60">{{ tr('在项目工作区启动交互终端。关闭面板不会停止进程。', 'Start an interactive terminal in the project. Closing this panel will not stop the process.') }}</p>
                <button class="btn btn-sm btn-primary" :disabled="creating" @click="createTerminal">{{ tr('新建终端', 'New terminal') }}</button>
            </template>
            <span v-else class="loading loading-spinner loading-sm"/>
        </div>
        <div v-if="selected && mobile" class="flex items-center gap-0.5 p-1 overflow-x-auto shrink-0 border-t border-base-300/60">
            <button type="button" class="btn btn-xs btn-ghost h-8 px-1.5 min-w-0 shrink-0" :disabled="!interactive" @click="terminal?.focus()">{{ tr('键盘', 'Keys') }}</button>
            <button v-for="key in mobileKeys" :key="key.label" type="button" class="btn btn-xs btn-ghost h-8 px-1.5 min-w-0 shrink-0" :disabled="!interactive" :title="key.label === 'Ctrl+C' ? tr('发送 Ctrl+C；Windows 部分程序不会中断，必要时停止终端', 'Send Ctrl+C; some Windows programs may not interrupt. Stop the terminal if needed.') : key.label" @click="queueInput(key.data)">{{ key.label }}</button>
        </div>
        <div v-if="listOpen" class="absolute inset-0 z-20 flex justify-end">
            <button type="button" class="absolute inset-0 bg-black/20" :aria-label="tr('关闭终端列表', 'Close terminal list')" @click="listOpen = false" />
            <div class="relative w-64 max-w-[85%] h-full bg-base-100 shadow-lg border-l border-base-300 flex flex-col">
                <div class="flex items-center justify-between p-2 border-b border-base-300/60">
                    <span class="text-sm font-medium">{{ tr('终端列表', 'Terminal list') }}</span>
                    <button type="button" class="btn btn-ghost btn-sm btn-square" :aria-label="tr('收起列表', 'Dismiss list')" @click="listOpen = false"><XMarkIcon class="h-4 w-4" /></button>
                </div>
                <p v-if="operationError" class="text-xs text-error px-2 py-1 break-words shrink-0" role="alert">{{ operationError }}</p>
                <div class="flex-1 min-h-0 overflow-y-auto p-1">
                    <div v-for="row in rows" :key="row.id" class="flex items-center gap-1 rounded-md" :class="selectedId === row.id ? 'bg-base-200' : 'hover:bg-base-200/60'">
                        <button type="button" class="flex-1 min-w-0 px-2 py-2 text-left" :aria-pressed="selectedId === row.id" @click="select(row.id)">
                            <span class="block truncate text-sm">{{ row.name }}</span><span class="block text-xs text-base-content/60">{{ label(row.status) }}</span>
                        </button>
                        <button type="button" class="btn btn-ghost btn-sm btn-square shrink-0" :disabled="stopping" :title="closeLabel(row)" :aria-label="closeLabel(row)" @click="manageTerminal(row, true)"><XMarkIcon class="h-4 w-4" /></button>
                    </div>
                    <p v-if="!rows.length" class="p-3 text-center text-xs text-base-content/60">{{ tr('暂无终端', 'No terminals') }}</p>
                </div>
            </div>
        </div>
    </section>
</template>
