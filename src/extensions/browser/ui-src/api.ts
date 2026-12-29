import type { ExtensionHostContext } from "@seedagent/sdk/ui";
import type { LoginFields } from "../types";
import { onBeforeUnmount, onMounted, ref, watch, type Ref } from "vue";

export type NetworkDenial = { host:string; reason:string; at:number };
export type Task = {
    id: string; profileId: string; agentId: string; sessionId?: string;
    name?: string; profileName?: string; hasControlLease?: boolean; holdsControl?: boolean; state: "starting"|"running"|"idle"|"stopping"|"stopped"|"lost";
    control: "agent"|"human"; generation: string; revision: number;
    tabId?: string; tabs: {id:string;url?:string;title?:string;epoch:number;startPage?:true}[];
    viewport: {width:number;height:number;epoch:number}; rssMb: number|null; lastActivity:number;
    canView:boolean; canControl:boolean; canLoginOnce:boolean; credentialFocus?:boolean;editTarget?:string|null; cleanupUncertain?:boolean; dismissed?:boolean; needsObservation?:boolean; lastDenial?:NetworkDenial;
};
export type PendingLogin = {
    id:string;taskId:string;sessionId?:string;state:string;origin?:string;revision:number;
    expiresAt:number;canClaim:boolean;claimId?:string;accountSaved?:boolean;warning?:string;mode?:"manual"|"login";purpose?:"human_verification";fields?:LoginFields;control?:"agent"|"human";canFillOnce?:boolean;canSave?:boolean;canUseSaved?:boolean;canResumePassword?:boolean; savedAccounts?:{id:string;label:string;usernameMasked:string}[];
};
export type Status = {
    vendor:{installed:boolean;version?:string;chromiumRevision?:string;installing:boolean;checking:boolean;statusText:string;installButtonLabel:string;latest?:string};
    settings:{driver:"managed"|"system";executablePath:string;headless?:boolean|"auto"|"headless"|"headed";profileDir?:string;workerUid?:number;workerGid?:number;maxTasks:number;maxTabs:number;idleMinutes:number;loginMinutes:number;memoryMb:number;trust:"manual-only"|"trusted-host";modelEnabled:boolean;modelCredentials:boolean};
    capabilities:{owner:boolean;workerRequired?:boolean;encrypted:boolean;canInstall:boolean;canView:boolean;canControl:boolean;canLoginOnce:boolean};
    running:number;rssMb:number|null;lastDenial?:NetworkDenial;
};
export type Account = {id:string;profileId:string;origin:string;label:string;usernameMasked:string;auto:boolean};
export type Profile = {id:string;name:string;path?:string;driver?:string};
export type ProfileList = {profiles:Profile[];defaultProfileId?:string;profileError?:string};
export type Grant = { id:string;deviceId:string;scope:{taskId?:string;agentId?:string;profileId?:string;all?:boolean};permissions:("viewer"|"control"|"login-once")[];expiresAt:number;revision:number };
export const apiPrefix = "/api/extensions/browser";
export const idPath = (id:string) => encodeURIComponent(id);
export function requestId(): string {
    // getRandomValues remains available on explicitly authorized HTTP origins;
    // randomUUID is restricted to secure browser contexts. Keep cryptographic IDs.
    const bytes=crypto.getRandomValues(new Uint8Array(16));
    bytes[6]=(bytes[6]!&15)|64;bytes[8]=(bytes[8]!&63)|128;
    const hex=Array.from(bytes,v=>v.toString(16).padStart(2,"0")).join("");
    return hex.slice(0,8)+"-"+hex.slice(8,12)+"-"+hex.slice(12,16)+"-"+hex.slice(16,20)+"-"+hex.slice(20);
}
export function get<T>(ctx:ExtensionHostContext,path:string) { return ctx.api.ext<T>(path,{silent:true}); }
export function post<T>(ctx:ExtensionHostContext,path:string,body?:unknown) { return ctx.api.ext<T>(path,{method:"POST",body,silent:true}); }
export function put<T>(ctx:ExtensionHostContext,path:string,body?:unknown) { return ctx.api.ext<T>(path,{method:"PUT",body,silent:true}); }
export function del<T>(ctx:ExtensionHostContext,path:string) { return ctx.api.ext<T>(path,{method:"DELETE",silent:true}); }
export function taskPath(id:string,sub="") { return "/tasks/"+idPath(id)+sub; }
export function alive(task:Task) { return task.state==="running"||task.state==="idle"||task.state==="starting"; }
export function cleanupPending(task:Task) {return (task.state==="stopped"||task.state==="lost")&&task.cleanupUncertain!==false;}
export function taskLabel(t:Task) { if(t.name)return t.name;const tab=t.canView?t.tabs.find(tab=>tab.id===t.tabId):undefined;if(tab?.title)return tab.title;try{if(tab?.url)return "浏览器 · "+new URL(tab.url).hostname}catch{}return "浏览器"; }
export const stateLabel: Record<Task["state"],string>={starting:"启动中",running:"运行中",idle:"空闲",stopping:"停止中",stopped:"已停止",lost:"连接丢失"};
export function controlLabel(t:Task) { return t.control==="human"&&t.hasControlLease===true?"人工接管":stateLabel[t.state]; }
export function sameFrame(t:Task,headers:Headers): boolean {
    return headers.get("X-Browser-Generation")===String(t.generation)
        && headers.get("X-Browser-Viewport-Epoch")===String(t.viewport.epoch)
        && headers.get("X-Browser-Tab-Id")===(t.tabId??"")
        && headers.get("X-Browser-Viewport-Width")===String(t.viewport.width)
        && headers.get("X-Browser-Viewport-Height")===String(t.viewport.height);
}
// Server snapshots, not event payloads, are authoritative. No browser content in shared state.
export function useRefresh(ctx:ExtensionHostContext,refresh:()=>Promise<void>,delay=2500) {
    let timer:ReturnType<typeof setInterval>|undefined; let stopped=false; let active=false;
    const run=async()=>{if(stopped||active||document.hidden)return;active=true;try{await refresh();}finally{active=false;}};
    const visible=()=>{if(!document.hidden)void run();};
    const off=ctx.events.on("ext.browser_state",()=>void run(),{replay:false});
    onMounted(()=>{void run();timer=setInterval(()=>void run(),delay);document.addEventListener("visibilitychange",visible);window.addEventListener("online",visible);});
    onBeforeUnmount(()=>{stopped=true;clearInterval(timer);off();document.removeEventListener("visibilitychange",visible);window.removeEventListener("online",visible);});
    return run;
}
export function useTask(ctx:ExtensionHostContext,id:()=>string|undefined): {task:Ref<Task|undefined>;error:Ref<string>;refresh:()=>Promise<void>} {
    const task=ref<Task>(); const error=ref(""); let scope=0;
    const gateway=ctx.api.getBaseUrl();
    const refresh=async()=>{ const key=id(); const seq=++scope;
        if(!key||ctx.api.getBaseUrl()!==gateway){task.value=undefined;return;}
        try { const res=await get<{tasks:Task[]}>(ctx,"/tasks"); if(seq!==scope||id()!==key||ctx.api.getBaseUrl()!==gateway)return;const next=res.tasks.find(t=>t.id===key);if(!next?.canView||!task.value||next.generation!==task.value.generation||next.revision>=task.value.revision){task.value=next;error.value="";} }
        catch (err) {
            if(seq!==scope||id()!==key||ctx.api.getBaseUrl()!==gateway)return;
            const code=typeof err==="object"&&err&&"code" in err?Number(err.code):undefined;
            const temporary=err instanceof TypeError||(err instanceof Error&&err.name==="AbortError")||code===0||code!==undefined&&code>=500;
            if(!temporary||!task.value?.canView)task.value=undefined;
            error.value="浏览器状态更新失败，正在等待恢复";
        }
    };
    useRefresh(ctx,refresh,1500);
    watch([id,()=>ctx.api.getBaseUrl()],()=>{task.value=undefined;error.value="";void refresh();},{flush:"sync"});
    onBeforeUnmount(()=>{++scope;task.value=undefined;});
    return {task,error,refresh};
}
