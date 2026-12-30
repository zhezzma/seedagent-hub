<script setup lang="ts">
import { computed, ref, watch, onBeforeUnmount, onMounted } from "vue";
import { useHostContext } from "@seedagent/sdk/ui";
import { type Task, sameFrame, taskPath, apiPrefix, alive } from "./api";
type FrameMeta={generation:string;epoch:number;tabId:string;width:number;height:number};
// Worker screenshot allows 8000ms and the driver IPC call caps at 12000ms, so the backend always answers within ~12s; the same window must also cover blob transfer and decode (the timer is cleared only after decode).
const FRAME_TIMEOUT=12500;
const props=withDefaults(defineProps<{task?:Task;interval?:number;alt?:string;resetKey?:string;dark?:boolean}>(),{interval:2000,alt:"浏览器实时预览"});
const emit=defineEmits<{frame:[meta:FrameMeta];invalid:[];stale:[]}>();
const ctx=useHostContext(),gateway=ctx.api.getBaseUrl();
const url=ref(""),interrupted=ref(false),unreachable=ref(false);
let meta:FrameMeta|undefined,timer:ReturnType<typeof setTimeout>|undefined,expiry:ReturnType<typeof setInterval>|undefined;
let ctrl:AbortController|undefined,stopped=false,polling=false,seq=0,lastFrameAt=0,lastStaleAt=0;
function clear(){
    if(url.value)URL.revokeObjectURL(url.value);
    // Switching/stopping the task ends the old connectivity verdict with the old pixels: both the poll not-viewable path and invalidate() funnel through here.
    url.value="";meta=undefined;interrupted.value=false;unreachable.value=false;emit("invalid");
}
function invalidate(){++seq;ctrl?.abort();clear();}
function viewable(t:Task|undefined):t is Task & {tabId:string}{
    return !!t?.canView&&!!t.tabId&&alive(t)&&ctx.api.getBaseUrl()===gateway
        &&!(props.interval>1000&&ctx.shared.get("browser.activeViewerTask")===t.id);
}
function visible(t:Task|undefined):t is Task & {tabId:string}{
    return viewable(t)&&!document.hidden;
}
function stale(){
    // Keep the pixels until their replacement decodes, but never target an old document.
    meta=undefined;emit("invalid");
    if(Date.now()-lastStaleAt>400){lastStaleAt=Date.now();emit("stale");}
}
async function poll(){
    if(stopped||polling)return;
    const task=props.task,serial=++seq,started=performance.now();
    if(!visible(task)){
        // Network loss or a hidden tab keeps the last decoded page instead of blacking out.
        if(!viewable(task))clear();
        timer=setTimeout(poll,props.interval);return;
    }
    polling=true;let timedOut=false;const request=ctrl=new AbortController(),timeout=setTimeout(()=>{timedOut=true;request.abort();},FRAME_TIMEOUT);
    let next="",rateLimitDelay=0,responded=false;
    try{
        const r=await ctx.api.fetch(apiPrefix+taskPath(task.id,"/frame"),{method:"GET",cache:"no-store",signal:request.signal});
        responded=true;
        if(stopped||serial!==seq)return;
        // navigator.onLine misreports offline on some mobile WebViews while traffic flows; any HTTP response (429/5xx included) is the real connectivity signal.
        unreachable.value=false;
        if(!visible(props.task)){if(!viewable(props.task))clear();return;}
        // Several viewers can poll in phase and repeatedly lose the shared
        // capture budget. Spread only rejected requests, never raise capture rate.
        if(r.status===429){rateLimitDelay=100+Math.floor(Math.random()*381);return;}
        if(r.status===409||r.status>=500)return;
        if(r.status===401||r.status===403||r.status===404||r.status===410){clear();emit("stale");return;}
        if(!r.ok){interrupted.value=true;return;}
        if(!sameFrame(props.task,r.headers)){stale();return;}
        const blob=await r.blob();
        if(serial!==seq||blob.type!=="image/jpeg")return;
        next=URL.createObjectURL(blob);
        const decoded=new Image();decoded.src=next;
        // Fetch cancellation cannot interrupt Image.decode() once the blob has arrived.
        // Release a stalled decode on either the frame deadline or task invalidation.
        let cancelDecode!:()=>void;
        const cancelled=new Promise<never>((_,reject)=>{
            cancelDecode=()=>{decoded.removeAttribute("src");reject(new Error("Frame decode aborted"));};
            if(request.signal.aborted)cancelDecode();
            else request.signal.addEventListener("abort",cancelDecode,{once:true});
        });
        try{await Promise.race([decoded.decode(),cancelled]);}
        finally{request.signal.removeEventListener("abort",cancelDecode);}
        if(stopped||serial!==seq||!visible(props.task)||props.task.id!==task.id||!sameFrame(props.task,r.headers))return;
        const previous=url.value;
        meta={generation:props.task.generation,epoch:props.task.viewport.epoch,tabId:props.task.tabId,width:props.task.viewport.width,height:props.task.viewport.height};
        url.value=next;next="";lastFrameAt=Date.now();interrupted.value=false;
        if(previous)URL.revokeObjectURL(previous);
    }catch{
        // Our own FRAME_TIMEOUT abort means capture or decode is merely slow: only mark the update as interrupted. A rejection before any response that we did not cause is a transport failure (network down); invalidate()'s abort stays excluded via serial!==seq and post-response decode failures keep the last page.
        if(serial===seq&&timedOut)interrupted.value=true;
        if(serial===seq&&!timedOut&&!responded)unreachable.value=true;
    }
    finally{
        if(next)URL.revokeObjectURL(next);
        clearTimeout(timeout);polling=false;
        // Start-to-start pacing, one in flight. Do not add a full interval after network + decode.
        if(!stopped){timer=setTimeout(poll,Math.max(12,props.interval+rateLimitDelay-(performance.now()-started)));}
    }
}
function loaded(event:Event){
    const img=event.target as HTMLImageElement,t=props.task;
    if(meta&&img.src===url.value&&img.naturalWidth>0&&visible(t)&&t.generation===meta.generation&&t.viewport.epoch===meta.epoch&&t.tabId===meta.tabId)emit("frame",meta);
}
// Losing access, switching tasks/tabs or changing the controller clears pixels immediately.
watch([()=>props.task?.id,()=>props.task?.generation,()=>props.task?.tabId,()=>props.task?.canView,()=>!!props.task&&alive(props.task)],invalidate);
watch(()=>props.resetKey,(_,old)=>{if(old)invalidate();});
watch(()=>props.task?.viewport.epoch,()=>{if(meta){meta=undefined;emit("invalid");}});
const onVisibility=()=>{if(document.hidden)invalidate();};
const notice=computed(()=>{
    if(unreachable.value)return "网络已断开，正在重连…";
    const t=props.task;
    if(!t?.canView||!alive(t))return "浏览器连接已中断";
    if(interrupted.value)return "画面更新中断，正在重试…";
    if(!url.value)return "正在获取画面…";
    return "";
});
onMounted(()=>{
    document.addEventListener("visibilitychange",onVisibility);
    expiry=setInterval(()=>{
        if(!url.value)return;
        if(!viewable(props.task)){invalidate();return;}
        const age=Date.now()-lastFrameAt;
        if(meta&&age>Math.max(2500,props.interval*2+500)){meta=undefined;emit("invalid");}
        if(age>Math.max(FRAME_TIMEOUT,props.interval*2+500))interrupted.value=true;
    },250);
    void poll();
});
onBeforeUnmount(()=>{stopped=true;clearTimeout(timer);clearInterval(expiry);invalidate();document.removeEventListener("visibilitychange",onVisibility);});
</script>
<template>
  <div class="relative w-full h-full flex items-center justify-center overflow-hidden" :class="props.dark?'frame-dark':'bg-base-200'">
    <img v-if="url" :src="url" @load="loaded" :alt="alt" draggable="false" class="w-full h-full object-contain select-none pointer-events-none" />
    <div v-if="notice" class="frame-notice" role="status">{{notice}}</div>
  </div>
</template>
<style scoped>
.frame-dark{background:#101114}
.frame-notice{position:absolute;top:0;left:0;right:0;z-index:2;padding:.3rem .6rem;font-size:.75rem;line-height:1.25;text-align:center;background:#6b5412e6;color:#fff3c4;pointer-events:none}
</style>
