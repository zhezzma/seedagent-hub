<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref } from "vue";
import { ArrowPathIcon, ArrowTopRightOnSquareIcon, GlobeAltIcon, ArrowRightIcon } from "@heroicons/vue/24/outline";
import { pickLocaleText, useHostContext, useExtensionStore } from "@seedagent/sdk/ui";
import { portAccessUrl, previewAddress } from "./port-link";

interface PortRow { terminalId: string; sessionId?: string; port: number; addresses: string[]; localUrl: string | null; lanUrls: string[] }
interface PortList { available: boolean; reason?: "unsupported_platform" | "inspection_unavailable"; ports: PortRow[] }
const props = defineProps<{ agentId: string }>();
const ctx = useHostContext();
const tr = (zh: string, en: string) => pickLocaleText(ctx.locale, { zh, en });
const data = ref<PortList | null>(null);
const names = ref<Record<string, string>>({});
const loading = ref(false);
const error = ref("");
const gateway = ctx.api.getBaseUrl();
// In-memory only, independently scoped to gateway and Agent. The active wrapper
// unmounts the iframe when leaving this tab, but retains its last address.
const { address, currentUrl } = useExtensionStore(ctx,
    JSON.stringify(["project-runtime:preview", gateway, props.agentId]),
    () => ({ address: ref(""), currentUrl: ref("") }));
if(currentUrl.value){
    const previous=previewAddress(currentUrl.value,gateway,ctx.env.get().isMobile);
    // A private lease was explicitly released on unmount. Keep the address
    // for convenience, but do not mint a capability automatically under a
    // possibly changed credential or gateway profile.
    if("error" in previous||previous.relay)currentUrl.value="";
}
const addressError = ref("");
const frameKey = ref(0);
const frameUrl = ref("");
const relayed = ref(false);
const opening = ref(false);
const previewId = ref("");
let previewRevision = 0;
let renewTimer: ReturnType<typeof setTimeout> | undefined;
const previewPath = () => `/agents/${encodeURIComponent(props.agentId)}/previews`;
function release(id:string) {
    if(!id)return;
    // The SDK binds credentials to the originating gateway. If it has already
    // switched, the short-lived capability expires server-side.
    void ctx.api.ext(`${previewPath()}/${encodeURIComponent(id)}`,{method:"DELETE",silent:true}).catch(()=>{});
}
function stopPreview() {
    previewRevision++;
    clearTimeout(renewTimer);renewTimer=undefined;
    const id=previewId.value;previewId.value="";
    frameUrl.value="";relayed.value=false;opening.value=false;
    release(id);
}
function stillCurrent(rev:number) {
    return !disposed&&previewRevision===rev&&ctx.state.get().agentId===props.agentId&&ctx.api.getBaseUrl()===gateway;
}
function startRenew(id:string,rev:number) {
    renewTimer=setTimeout(async()=>{
        if(!stillCurrent(rev)||previewId.value!==id)return;
        try{
            await ctx.api.ext(`${previewPath()}/${encodeURIComponent(id)}/renew`,{method:"POST",silent:true});
            if(stillCurrent(rev)&&previewId.value===id)startRenew(id,rev);
        }
        catch{if(stillCurrent(rev)&&previewId.value===id){
            stopPreview();relayed.value=true;addressError.value=tr("预览连接已失效，请刷新重试。","Private preview expired. Refresh to reconnect.");
        }}
    },45_000);
}
let seq = 0;
let disposed = false;
let offChanges: (() => void) | undefined;

async function refresh() {
    const version = ++seq;
    loading.value = true; error.value = "";
    try {
        const base = `/agents/${encodeURIComponent(props.agentId)}`;
        const [result, terminals] = await Promise.all([
            ctx.api.ext<PortList>(`${base}/ports`, { silent: true }),
            ctx.api.ext<{terminals: Array<{id: string; name: string}>}>(`${base}/terminals`, { silent: true }).catch(() => null),
        ]);
        if (disposed || version !== seq) return;
        data.value = result;
        names.value = Object.fromEntries((terminals?.terminals ?? []).map(row => [row.id, row.name]));
    } catch (err) { if (!disposed && version === seq) { data.value = null; error.value = err instanceof Error ? err.message : String(err); } }
    finally { if (!disposed && version === seq) loading.value = false; }
}
function accessibleUrl(row: PortRow) { return portAccessUrl(row, ctx.api.getBaseUrl(), ctx.env.get().isMobile); }
async function navigate(value = address.value) {
    if (ctx.state.get().agentId !== props.agentId) return;
    const parsed = previewAddress(value, ctx.api.getBaseUrl(), ctx.env.get().isMobile);
    if ("error" in parsed) {
        addressError.value = parsed.error === "gateway"
            ? tr("该地址是 SeedAgent 服务，不能作为网页预览。", "The SeedAgent gateway cannot be opened as a web preview.")
            : tr("请输入有效的 HTTP(S) 地址，不要包含登录凭据。", "Enter a valid HTTP(S) address without credentials.");
        return;
    }
    stopPreview();
    const rev=previewRevision;
    addressError.value = "";
    address.value = parsed.url;
    currentUrl.value = parsed.url;
    if (!parsed.relay) {
        frameUrl.value=parsed.url;frameKey.value++;return;
    }
    relayed.value=true;opening.value=true;
    try{
        const origin=new URL(gateway).origin;
        const result=await ctx.api.ext<{id:string;path:string;expiresAt:number}>(previewPath(),{
            method:"POST",body:{url:parsed.url,gatewayOrigin:origin},silent:true,
        });
        if(!stillCurrent(rev)){if(result?.id&&ctx.api.getBaseUrl()===gateway)release(result.id);return;}
        if(!result||!/^[A-Za-z0-9_-]{43}$/.test(result.id)||typeof result.path!=="string"||!result.path.startsWith(`/extension-private/project-runtime/${result.id}/`))
            throw new Error("Invalid preview response");
        const resolved=new URL(result.path,origin);
        if(resolved.origin!==origin||!resolved.pathname.startsWith(`/extension-private/project-runtime/${result.id}/`))throw new Error("Invalid preview path");
        previewId.value=result.id;
        frameUrl.value=resolved.href;frameKey.value++;
        startRenew(result.id,rev);
    }catch{
        if(stillCurrent(rev)){addressError.value=tr("无法建立私有预览。请确认电脑上的服务已启动，并使用非系统回环端口。","Private preview unavailable. Start the development server on a non-system loopback port.");}
    }finally{if(stillCurrent(rev))opening.value=false;}
}
function reload() {
    if (address.value.trim()) navigate();
    void refresh();
}
function clearPreview() { stopPreview();currentUrl.value = ""; address.value = ""; addressError.value = ""; }
function openExternal() {
    if (relayed.value || !currentUrl.value || address.value !== currentUrl.value || ctx.state.get().agentId !== props.agentId) return;
    const parsed = previewAddress(currentUrl.value, ctx.api.getBaseUrl(), ctx.env.get().isMobile);
    if ("url" in parsed && !parsed.relay) ctx.ui.openExternalLink(parsed.url);
}
onMounted(() => { offChanges = ctx.events.on<{agentId?: string}>("ext.project_runtime_changed", payload => { if (payload.agentId === props.agentId) void refresh(); }, { replay: false }); void refresh(); if(currentUrl.value)void navigate(currentUrl.value); });
onBeforeUnmount(() => { disposed = true; stopPreview(); offChanges?.(); ++seq; });
</script>

<template>
    <section class="flex flex-col flex-1 min-h-0 min-w-0">
        <form class="flex items-center gap-1 p-2 shrink-0 border-b border-base-300/60" @submit.prevent="navigate()">
            <button type="button" class="btn btn-ghost btn-sm btn-square shrink-0" :aria-label="tr('刷新', 'Refresh')" :title="tr('刷新网页与端口列表', 'Refresh preview and ports')" @click="reload"><ArrowPathIcon class="size-4" /></button>
            <input v-model="address" class="input input-sm flex-1 min-w-0 w-0" type="text" inputmode="url" autocomplete="off" autocapitalize="off" :spellcheck="false" :aria-label="tr('网页地址', 'Web address')" placeholder="http://localhost:8080" @input="addressError = ''" />
            <button type="submit" class="btn btn-ghost btn-sm btn-square shrink-0" :disabled="!address.trim() || opening" :aria-label="tr('前往', 'Go')" :title="tr('前往', 'Go')"><ArrowRightIcon class="size-4" /></button>
            <button type="button" class="btn btn-ghost btn-sm btn-square shrink-0" :disabled="!currentUrl || relayed || address !== currentUrl" :aria-label="tr('在浏览器打开', 'Open in browser')" :title="relayed ? tr('私有预览仅在客户端内打开', 'Private preview stays inside the app') : tr('在浏览器打开', 'Open in browser')" @click="openExternal"><ArrowTopRightOnSquareIcon class="size-4" /></button>
        </form>
        <p v-if="addressError" class="text-xs text-error px-3 py-2 break-words shrink-0" role="alert">{{ addressError }}</p>
        <template v-if="currentUrl">
            <div class="flex-1 min-h-0 relative">
                <div v-if="opening" class="flex items-center justify-center h-full text-xs text-base-content/60 gap-2"><span class="loading loading-spinner loading-sm" />{{ tr("正在建立私有预览…","Connecting private preview…") }}</div>
                <iframe v-else-if="frameUrl" :key="frameKey" :src="frameUrl" :title="tr('网页预览', 'Web preview')" sandbox="allow-scripts allow-forms" referrerpolicy="no-referrer" class="block w-full h-full border-0 bg-white" />
            </div>
            <div class="shrink-0 flex items-center gap-2 px-3 py-2 border-t border-base-300/60 text-xs text-base-content/65">
                <span class="flex-1 min-w-0">{{ relayed ? tr('私有预览 · 通过当前连接', 'Private preview · through current gateway') : tr('无法显示时请在浏览器打开。', 'If the page cannot display, open it in your browser.') }}</span>
                <button type="button" class="link shrink-0" @click="clearPreview">{{ tr('端口列表', 'Ports') }}</button>
            </div>
        </template>
        <div v-else class="flex-1 min-h-0 overflow-y-auto">
            <div class="flex flex-col items-center text-center gap-2 px-4 py-9">
                <GlobeAltIcon class="size-9 text-base-content/40" />
                <h3 class="font-medium">{{ tr('网页预览', 'Web preview') }}</h3>
                <p class="text-sm text-base-content/65 max-w-xs">{{ tr('在终端启动本地开发服务器，然后输入网页地址，或选择下方已检测到的端口。', 'Start a local development server in a terminal, then enter its address or choose a detected port below.') }}</p>
                <p class="text-xs text-base-content/50 break-all">{{ tr('例如：', 'Example: ') }}http://localhost:8080</p>
            </div>
            <div class="flex items-center justify-between gap-2 px-3 pb-2">
                <span class="text-xs font-medium text-base-content/65">{{ tr('已检测到的端口', 'Detected ports') }}</span>
                <button type="button" class="btn btn-ghost btn-xs btn-square" :disabled="loading" :aria-label="tr('刷新端口', 'Refresh ports')" @click="refresh"><ArrowPathIcon class="size-3.5" :class="loading && 'animate-spin'" /></button>
            </div>
            <p v-if="error" class="text-xs text-error px-3 pb-3 break-words" role="alert">{{ error }}</p>
            <p v-else-if="loading && !data" class="text-xs text-base-content/55 px-3 py-2">{{ tr('正在检测…', 'Detecting…') }}</p>
            <p v-else-if="data && !data.available" class="text-xs text-base-content/60 px-3 pb-3 break-words">{{ data.reason === 'unsupported_platform' ? tr('当前服务平台不支持自动检测。仍可手动输入地址。', 'This server cannot detect ports automatically. Enter an address manually.') : tr('暂时无法检测，请刷新重试。', 'Port inspection unavailable. Refresh to retry.') }}</p>
            <p v-else-if="data && !data.ports.length" class="text-xs text-base-content/55 px-3 pb-3">{{ tr('暂无正在监听的托管终端。', 'No listeners found for managed terminals.') }}</p>
            <ul v-else-if="data" class="px-2 pb-2 space-y-1">
                <li v-for="row in data.ports" :key="`${row.terminalId}:${row.port}`">
                    <button type="button" class="btn btn-ghost w-full h-auto min-h-10 justify-start text-left px-2 py-2 gap-2" :disabled="!accessibleUrl(row)" :aria-label="tr('预览端口', 'Preview port') + ' ' + row.port" @click="navigate(accessibleUrl(row))">
                        <span class="flex-1 min-w-0 text-left">
                            <span class="flex gap-2 items-baseline min-w-0"><span class="font-mono text-sm font-semibold">:{{ row.port }}</span><span class="text-xs font-normal truncate">{{ names[row.terminalId] || row.terminalId }}</span></span>
                            <span class="block text-xs font-normal break-all text-base-content/65">{{ accessibleUrl(row) || tr('无可用回环或直连地址。', 'No reachable loopback or LAN address.') }}</span>
                        </span>
                        <ArrowRightIcon class="size-4 shrink-0" />
                    </button>
                </li>
            </ul>
        </div>
    </section>
</template>
