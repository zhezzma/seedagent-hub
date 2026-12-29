<script setup lang="ts">
import { computed, ref, watch, onBeforeUnmount } from "vue";
import { useHostContext } from "@seedagent/sdk/ui";
import { PlusIcon, ArrowPathIcon, StopIcon, TrashIcon, PencilIcon } from "@heroicons/vue/24/outline";
import BrowserFrame from "./BrowserFrame.vue";
import { openViewer } from "./viewer";
import { alive, cleanupPending, controlLabel, stateLabel, taskLabel, get, post, put, del, requestId, taskPath, useRefresh,type Task,type Status,type Profile,type ProfileList,type Account,type Grant } from "./api";
const ctx=useHostContext(), tab=ref<"tasks"|"accounts"|"settings">("tasks");
const status=ref<Status>();const tasks=ref<Task[]>([]);const accounts=ref<Account[]>([]);const grants=ref<Grant[]>([]);
const profileList=ref<ProfileList>();const profiles=computed(()=>profileList.value?.profiles??[]);
type OriginGrant={id:string;origin:string;addresses:string[];scope:Grant["scope"];expiresAt:number;revision:number};
const originGrants=ref<OriginGrant[]>([]);const originDraft=ref("");const originPreview=ref<{origin:string;addresses:string[]}>();const originScope=ref<"task"|"agent"|"profile">("profile");const originTarget=ref("");const originHours=ref(24);const addOriginOpen=ref(false);
const devices=ref<{id:string;label:string;revokedAt?:number}[]>([]);
type Settings=Status["settings"];
const draft=ref<Settings>();const dirty=ref(new Set<keyof Settings>());const changed=computed(()=>dirty.value.size>0);const busy=ref(false);const message=ref("");const loading=ref(true);
const newTask=ref(false),newProfile=ref(false),newGrant=ref(false);
const selectedProfile=ref(""),url=ref(""),profileName=ref(""),profilePath=ref("");
const launching=ref(false),launchError=ref("");
const grantDevice=ref(""),grantAll=ref(false),grantTask=ref(""),grantAgent=ref(""),grantProfile=ref(""),permissions=ref<Grant["permissions"]>(["viewer"]),grantHours=ref(24),editingGrant=ref<Grant>();
const editing=ref<string>(),label=ref("");
const visibleTasks=computed(()=>tasks.value.filter(t=>!t.dismissed||cleanupPending(t)||alive(t)));
function canDismiss(t:Task){return !t.dismissed&&(t.state==="stopped"||t.state==="lost")&&t.cleanupUncertain===false;}
const clearableTasks=computed(()=>tasks.value.filter(canDismiss));
const capable=computed(()=>status.value?.capabilities);
const owner=computed(()=>capable.value?.owner===true);
const workerRequired=computed(()=>owner.value&&capable.value?.workerRequired===true);
const needsProfile=computed(()=>owner.value&&profileList.value?.profiles.length===0);
const driverHint="请先在设置中安装浏览器引擎。";
const workerHint="请在设置中填写服务端非 root 专用账号的 UID 和 GID，并保存设置。";
const initializeHint=computed(()=>{
    const saved=status.value;
    if(saved?.vendor.installing)return "正在安装浏览器引擎，请稍候。";
    if(!saved?.vendor.installed)return driverHint;
    if(workerRequired.value){
        const u=!!saved.settings.workerUid,g=!!saved.settings.workerGid;
        if(u!==g)return "请补全 Linux worker UID 和 GID，或两者都留空以自动创建专用用户。";
    }
    return changed.value?"请先保存设置，再初始化资料。":"";
});
const accountAllowed=computed(()=>owner.value&&capable.value?.encrypted&&status.value?.settings.trust==="trusted-host");
const gateway=ctx.api.getBaseUrl();let disposed=false,refreshSeq=0;
function current(){return !disposed&&ctx.api.getBaseUrl()===gateway;}
function applySettings(next:Settings){draft.value={...next,headless:next.headless===undefined?"auto":next.headless?"headless":"headed",...Object.fromEntries([...dirty.value].map(key=>[key,draft.value?.[key]]))};}
async function refresh(){
    // A poll started before initialization must not restore the old empty list.
    const seq=++refreshSeq,latest=()=>current()&&seq===refreshSeq;
    try{
        const [s,t,p]=await Promise.all([get<Status>(ctx,"/status"),get<{tasks:Task[]}>(ctx,"/tasks"),get<ProfileList>(ctx,"/profiles").catch(()=>undefined)]);
        if(!latest())return;status.value=s;tasks.value=t.tasks;
        applySettings(s.settings);
        profileList.value=Array.isArray(p?.profiles)?p:undefined;
        if(profileList.value&&!profiles.value.some(row=>row.id===selectedProfile.value))selectedProfile.value=profileList.value.defaultProfileId??profiles.value[0]?.id??"";
        if(tab.value==="accounts"&&s.capabilities.owner){const a=await get<{accounts:Account[]}>(ctx,"/accounts").catch(()=>({accounts:[]}));if(latest())accounts.value=a.accounts;}else accounts.value=[];
        if(tab.value==="settings"&&s.capabilities.owner){
            const [g,d,o]=await Promise.all([get<{grants:Grant[]}>(ctx,"/device-grants").catch(()=>({grants:[]})),ctx.api.get<{id:string;label:string;revokedAt?:number}[]>("/api/devices",{silent:true}).catch(()=>[]),get<{origins:OriginGrant[]}>(ctx,"/internal-origin-grants").catch(()=>({origins:[]}))]);
            if(latest()){grants.value=g.grants;devices.value=d.filter(x=>!x.revokedAt);originGrants.value=o.origins;}
        }else{grants.value=[];devices.value=[];}
    }catch{if(latest()){message.value="浏览器服务暂不可用";tasks.value=[];status.value=undefined;accounts.value=[];grants.value=[];}}
    finally{if(latest())loading.value=false;}
}
const run=useRefresh(ctx,refresh,2200);watch(tab,()=>{message.value="";void refresh();});
onBeforeUnmount(()=>{disposed=true;tasks.value=[];accounts.value=[];grants.value=[];});
function setupFailure(error:unknown):string|undefined{
    if(!error||typeof error!=="object"||!("errorCode" in error))return;
    switch(error.errorCode){
        case "browser_worker_required":return workerHint;
        case "browser_worker_unavailable":return "浏览器专用账号不可用，请核对服务端的 UID 和 GID。";
        case "browser_worker_create_failed":return "创建专用浏览器用户失败，可取消后在设置中手动指定已有用户的 UID/GID。";
        case "browser_runtime_unreachable":return "浏览器运行账号无法访问引擎，请检查服务端的引擎安装位置。";
        case "browser_profile_unreachable":return "浏览器运行账号无法访问资料目录，请在设置中指定该账号可写的独立 Profile 目录。";
        case "browser_profile_unavailable":return "已保存的浏览器资料不可用，请检查原有的专用资料目录。";
        case "browser_driver_required":return driverHint;
        case "browser_display_required":return "Linux 当前没有可用的图形显示环境。有头模式需要宿主进程有可用的 DISPLAY（例如由管理员先启动 Xvfb，并在服务环境中设置 DISPLAY），或切换无头模式。扩展不会自行启动显示服务或安装系统组件。";
        case "browser_display_unreachable":return "浏览器运行账号无法连接已配置的图形会话。宿主以 root 运行时会降权到独立 worker 账号，该账号默认读不到登录用户的 X 授权；请为 worker 账号授权 X 访问（如 xhost +SI:localuser:<worker>），或提供该账号可读的 XAUTHORITY。扩展不会修改系统权限或代为安装组件。";
        case "browser_profile_invalid_path":return "资料目录无效，请使用独立的本地绝对路径，勿使用日常浏览器的资料目录。";
        case "browser_profile_setup_failed":return "浏览器资料准备失败，请检查专用资料目录后重试。";
    }
}
async function mutate(fn:()=>Promise<unknown>,ok="操作已完成",conflictMessage="状态已变更或任务正忙，请刷新后重试。"){
    if(busy.value||!current())return;
    busy.value=true;message.value="";
    try{await fn();if(current()){message.value=ok;await refresh();}}
    catch(e){if(current()){
        const code=typeof e==="object"&&e&&"code" in e?e.code:0;
        message.value=setupFailure(e)??(code===503?"浏览器暂不可用，请在设置页检查引擎和自检。":code===403?"权限或安全连接不满足。":code===409?conflictMessage:"操作失败或结果未确认，请查看当前状态");
        await refresh();
    }}finally{busy.value=false;}
}
function launchFailure(error:unknown):string{
    const setup=setupFailure(error);if(setup)return setup;
    const code=typeof error==="object"&&error&&"code" in error?error.code:0;
    const reason=typeof error==="object"&&error&&"message" in error&&typeof error.message==="string"?error.message:undefined;
    if(typeof error==="object"&&error&&"errorCode" in error&&error.errorCode==="browser_launch_failed")return reason?"浏览器启动失败："+reason:"浏览器进程启动失败，请检查已安装的引擎、专用资料和启动自检。";
    // Display only known safe host failures; never surface raw paths, URLs or
    // arbitrary transport exception strings in the task creation interface.
    switch(reason){
        case "Profile not found":return "所选浏览器资料不存在，请重新选择。";
        case "Profile already running":
        case "Profile in use":
        case "Profile may already be running":
            return "所选浏览器资料已被占用，请先停止使用该资料的任务。";
        case "Browser resource limit":
        case "Browser already running or capacity reached":
            return "已达到浏览器任务或内存上限，请先停止其他任务。";
        case "Install browser driver in Settings":return driverHint;
        case "Invalid URL":
        case "Invalid network port":return "网页地址不正确，请输入有效的网址。";
        case "Only HTTP(S) sites without URL credentials are allowed":return "仅支持不含账号密码的 HTTP(S) 网页地址。";
        case "Private destination blocked":
        case "Destination blocked":
        case "Host control port blocked":
        case "Authorized origin DNS changed":
            return "该网页地址未获访问授权或被安全策略阻止。";
        case "Browser startup failed; check installed driver, profile and sandbox":
        case "Browser worker failed to launch":
        case "Browser worker identity unavailable":
            return "浏览器进程启动失败，请检查已安装的引擎、专用资料和启动自检。";
        case "Browser unavailable":return "浏览器暂不可用，可能正在安装引擎或服务正在关闭。";
    }
    if(code===403)return "当前设备没有创建任务的权限，或安全连接不满足。";
    if(code===409)return "浏览器任务状态发生变化，请先刷新任务列表再重试。";
    if(code===429)return "浏览器资源或任务数量已达上限。";
    if(code===503)return "浏览器启动服务暂不可用，请在设置中检查引擎和资料。";
    return "未能确认浏览器已启动，请查看任务列表后重试。";
}
function toggleNewTask(){if(launching.value)return;newTask.value=!newTask.value;launchError.value="";}
async function launch(){
    if(busy.value||!current()||!owner.value||!profiles.value.length||!selectedProfile.value)return;
    busy.value=true;launching.value=true;launchError.value="";message.value="";
    try{
        // Settings creates a standalone manual browser, even when a chat is
        // currently selected. Model-created tasks use the tool's bound scope.
        const {task}=await post<{task:Task}>(ctx,"/tasks",{profileId:selectedProfile.value,url:url.value.trim()||undefined,requestId:requestId()});
        if(!current())return;
        tasks.value=[task,...tasks.value.filter(row=>row.id!==task.id)];
        newTask.value=false;url.value="";message.value="任务已创建";
        await refresh();
    }catch(error){
        if(current()){launchError.value=launchFailure(error);await refresh();}
    }finally{launching.value=false;busy.value=false;}
}
async function stopTask(t:Task){if(!await ctx.ui.confirm({message:"停止此浏览器任务？",danger:true}))return;await mutate(()=>post(ctx,taskPath(t.id,"/stop"),{generation:t.generation,revision:t.revision,requestId:requestId()}),"任务已停止");}
async function dismissTask(t:Task){if(!owner.value||!canDismiss(t))return;await mutate(()=>post(ctx,taskPath(t.id,"/dismiss")),"记录已清除");}
async function retryCleanup(t:Task){if(!owner.value||!cleanupPending(t))return;await mutate(()=>post(ctx,taskPath(t.id,"/retry-cleanup")),"浏览器清理已确认","仍无法确认浏览器进程已清理，记录已保留，请检查后重试。");}
async function stopAll(){if(!await ctx.ui.confirm({message:"停止所有浏览器任务？",danger:true}))return;await mutate(()=>post(ctx,"/tasks/stop-all",{requestId:requestId()}));}
async function clearAll(){if(!owner.value||busy.value||!clearableTasks.value.length)return;await mutate(async()=>{const results=await Promise.allSettled(clearableTasks.value.map(t=>post(ctx,taskPath(t.id,"/dismiss"))));if(results.some(r=>r.status==="rejected"))throw new Error("Some records could not be cleared");},"已清除停止的浏览器记录");}
function isDefaultProfile(p:Profile){return p.name==="默认"||p.id===profileList.value?.defaultProfileId;}
async function initializeProfile(){
    if(!needsProfile.value||initializeHint.value)return;
    const saved=status.value?.settings;
    if(workerRequired.value&&!saved?.workerUid&&!saved?.workerGid){
        const ok=await ctx.ui.confirm({
            title:"创建专用浏览器用户",
            message:"当前以 root 运行，浏览器需要非 root 账户。将创建专用账户 seedagent-browser（仅浏览器使用，不能登录、不建家目录）。继续吗？取消可在设置中手动填已有用户的 UID/GID。",
            confirmText:"创建并初始化"
        });
        if(!ok)return;
        await mutate(async()=>{
            const {profile}=await post<{profile:Profile}>(ctx,"/profiles/initialize",{createWorker:true});
            if(current())selectedProfile.value=profile.id;
        },"浏览器资料已初始化，点 ＋ 新建浏览器");
        return;
    }
    await mutate(async()=>{
        const {profile}=await post<{profile:Profile}>(ctx,"/profiles/initialize",{});
        if(current())selectedProfile.value=profile.id;
    },"浏览器资料已初始化，点 ＋ 新建浏览器");
}
function createProfile(){void mutate(async()=>{await post(ctx,"/profiles",{name:profileName.value,path:profilePath.value.trim()||undefined});newProfile.value=false;profileName.value="";profilePath.value="";});}
async function deleteProfile(p:Profile){if(isDefaultProfile(p)||!owner.value)return;if(!await ctx.ui.confirm({message:`删除专用 Profile「${p.name}」及其本地浏览器数据？历史任务记录将保留。`,danger:true}))return;await mutate(()=>del(ctx,"/profiles/"+encodeURIComponent(p.id)),"Profile 已删除","Profile 删除失败，记录已保留；请检查目录状态或停止相关任务后重试。");}
async function saveSettings(){if(!draft.value||!status.value)return;for(const key of dirty.value)if(draft.value[key]===status.value.settings[key])dirty.value.delete(key);if(!dirty.value.size)return;const v:Partial<Settings>=Object.fromEntries([...dirty.value].map(key=>[key,draft.value![key]]));const enable=v.trust==="trusted-host"&&status.value.settings.trust!=="trusted-host";
    if(enable&&!await ctx.ui.confirm({title:"启用可信主机模式？",message:"此模式仅保护正常应用协议，不隔离能以同一系统账户或 root 运行的程序。只在信任主机、启用凭据保护并使用安全连接时开启。保存密码不会允许自动提交或支付。",confirmText:"了解并启用",danger:true}))return;
    await mutate(async()=>{const r=await put<{settings:Status["settings"]}>(ctx,"/settings",{...v,...(enable?{acknowledgeRisk:true}:{})});for(const key of dirty.value)if(key in v&&draft.value?.[key]===v[key])dirty.value.delete(key);if(status.value)status.value.settings=r.settings;applySettings(r.settings);},"设置已保存");
}
function editAccount(a:Account){editing.value=a.id;label.value=a.label;}
function renameAccount(a:Account){void mutate(async()=>{await put(ctx,"/accounts/"+encodeURIComponent(a.id),{label:label.value.trim()});editing.value=undefined;});}
async function removeAccount(a:Account){if(!await ctx.ui.confirm({message:"删除保存的账号？网站当前登录状态不会自动注销。",danger:true}))return;await mutate(()=>del(ctx,"/accounts/"+encodeURIComponent(a.id)));}
async function setAuto(a:Account,value:boolean){if(value&&!await ctx.ui.confirm({message:"允许此账号在当前资料的精确网站中自动填写？分步登录中核对到同一账号后，密码页不会再次询问。网页脚本可能在填写时处理输入，浏览器不会点击提交。"}))return;await mutate(()=>put(ctx,"/accounts/"+encodeURIComponent(a.id),{auto:value}));}
function setPermission(p:Grant["permissions"][number],v:boolean){permissions.value=v?Array.from(new Set([...permissions.value,p])):permissions.value.filter(x=>x!==p);}
function startGrant(g?:Grant){
    editingGrant.value=g;newGrant.value=true;grantDevice.value=g?.deviceId??"";grantAll.value=!!g?.scope.all;
    grantTask.value=g?.scope.taskId??"";grantAgent.value=g?.scope.agentId??"";grantProfile.value=g?.scope.profileId??"";
    permissions.value=g?[...g.permissions]:["viewer"];grantHours.value=g?Math.max(1,Math.ceil((g.expiresAt-Date.now())/3600000)):24;
}
async function addGrant(){if(!grantDevice.value||!permissions.value.length||!grantAll.value&&!grantTask.value&&!grantAgent.value&&!grantProfile.value)return;
    const scope=grantAll.value?{all:true}:{...(grantTask.value?{taskId:grantTask.value}:{}),...(grantAgent.value?{agentId:grantAgent.value}:{}),...(grantProfile.value?{profileId:grantProfile.value}:{})};
    if(grantAll.value&&!await ctx.ui.confirm({message:"允许此设备访问本机全部浏览器任务？",danger:true}))return;
    const editing=editingGrant.value;const data={scope,permissions:permissions.value,expiresAt:Date.now()+grantHours.value*3600000};
    await mutate(async()=>{if(editing)await put(ctx,"/device-grants/"+encodeURIComponent(editing.id),{...data,expectedRevision:editing.revision});else await post(ctx,"/device-grants",{deviceId:grantDevice.value,...data});newGrant.value=false;editingGrant.value=undefined;});
}
async function previewOrigin(){originPreview.value=undefined;await mutate(async()=>{originPreview.value=await post<{origin:string;addresses:string[]}>(ctx,"/internal-origin-grants/preview",{origin:originDraft.value.trim()});},"解析完成，请检查具体 IP。");}
async function addOrigin(){const p=originPreview.value;if(!p||!originTarget.value)return;const scope=originScope.value==="task"?{taskId:originTarget.value}:originScope.value==="agent"?{agentId:originTarget.value}:{profileId:originTarget.value};
 if(!await ctx.ui.confirm({title:"授权精确开发网站？",message:p.origin+" → "+p.addresses.join(", ")+"。仅此 origin、指定范围和有效期，不允许跨域、管理服务或内网通配。",danger:true}))return;
 await mutate(async()=>{await post(ctx,"/internal-origin-grants",{origin:p.origin,expectedAddresses:p.addresses,scope,expiresAt:Date.now()+originHours.value*3600000});originPreview.value=undefined;originDraft.value="";addOriginOpen.value=false;});
}
async function revokeOrigin(g:OriginGrant){if(await ctx.ui.confirm({message:"撤销此内部开发网站授权？",danger:true}))await mutate(()=>ctx.api.ext("/internal-origin-grants/"+encodeURIComponent(g.id),{method:"DELETE",body:{expectedRevision:g.revision},silent:true}));}
async function revoke(g:Grant){if(!await ctx.ui.confirm({message:"撤销设备的此项浏览器授权？接管和待办将立即失效。",danger:true}))return;await mutate(()=>ctx.api.ext("/device-grants/"+encodeURIComponent(g.id),{method:"DELETE",body:{expectedRevision:g.revision},silent:true}));}
</script>
<template>
<div class="flex flex-col h-full min-h-0 text-sm" data-testid="browser-settings">
    <div class="tabs tabs-border px-3 shrink-0" role="tablist">
        <button class="tab" :class="{'tab-active':tab==='tasks'}" @click="tab='tasks'">浏览器</button>
        <button class="tab" :class="{'tab-active':tab==='accounts'}" @click="tab='accounts'">网站账号</button>
        <button class="tab" :class="{'tab-active':tab==='settings'}" @click="tab='settings'">设置</button>
    </div>
    <div class="overflow-auto min-h-0 flex-1 p-4 flex flex-col gap-4">
        <div v-if="loading" class="flex items-center justify-center p-8"><span class="loading loading-spinner" /></div>
        <div v-if="message" role="status" class="text-xs text-base-content/70 flex gap-2 items-center">{{ message }}<button class="btn btn-xs btn-ghost" @click="run"><ArrowPathIcon class="w-4 h-4"/></button></div>
        <div v-if="owner&&!profileList" role="alert" class="flex items-center gap-2 text-warning text-xs">浏览器资料列表读取失败。<button class="btn btn-xs btn-ghost" @click="run">重试</button></div>
        <div v-else-if="owner&&profileList?.profileError" role="alert" class="bg-warning/10 text-warning p-3 rounded text-xs">浏览器资料不可用，请检查设置中的专用资料目录。</div>
        <template v-if="tab==='tasks'">
            <div class="flex flex-wrap justify-between gap-2 items-center">
                <div><div class="font-medium">{{ status?.running??0 }} 个运行任务</div><div class="text-xs text-base-content/50">内存估算：{{tasks.some(t=>alive(t)&&t.rssMb==null)?'采样中':status?.rssMb==null?'未知':status.rssMb+' MB'}}</div><div v-if="status&&!owner" class="text-xs text-base-content/60">配对设备 · 仅显示获授权任务</div></div>
                <div class="flex items-center gap-1"><button class="btn btn-sm btn-ghost" :disabled="busy||!owner||!status?.running" @click="stopAll">全部停止</button><button class="btn btn-sm btn-ghost" :disabled="busy||!owner||!clearableTasks.length" @click="clearAll">全部清除</button><button class="btn btn-sm btn-circle" aria-label="新建浏览器" title="新建浏览器" :disabled="busy||!owner||!profiles.length" @click="toggleNewTask"><PlusIcon class="w-5 h-5"/></button></div>
            </div>
            <div v-if="needsProfile" class="flex flex-col items-center gap-3 py-6 text-center">
                <p class="text-base-content/70">{{initializeHint||'初始化浏览器资料后即可新建任务。'}}</p>
                <button v-if="initializeHint" class="btn btn-sm" @click="tab='settings'">去设置</button>
                <button v-else class="btn btn-sm btn-primary" :disabled="busy" @click="initializeProfile">初始化资料</button>
            </div>
            <form v-if="newTask&&profiles.length" data-testid="browser-new-task-form" class="border border-base-300 rounded-lg p-3 flex flex-col gap-2" @submit.prevent="launch">
                <label>浏览器配置</label>
                <select v-model="selectedProfile" :disabled="launching" class="select select-sm w-full"><option v-for="p in profiles" :key="p.id" :value="p.id">{{p.name}}</option></select>
                <input v-model="url" :disabled="launching" class="input input-sm w-full" placeholder="网页地址（可选）" autocomplete="off"/>
                <div v-if="launchError" role="alert" class="text-error text-xs break-words">{{launchError}}</div>
                <div class="flex items-center justify-end gap-2">
                    <button type="button" class="btn btn-sm btn-ghost" :disabled="launching" @click="toggleNewTask">取消</button>
                    <button type="submit" class="btn btn-sm btn-primary" :disabled="busy||!owner||!selectedProfile"><span v-if="launching" class="loading loading-spinner loading-xs" aria-hidden="true"/>{{launching?"启动中…":"新建"}}</button>
                </div>
            </form>
            <p v-if="!loading&&!needsProfile&&!visibleTasks.length" class="text-center text-base-content/50 p-8">暂无浏览器任务</p>
            <div v-for="t in visibleTasks" :key="t.id" class="border border-base-300 rounded-lg p-2 flex items-center gap-3" :data-testid="'browser-task-row-'+t.id">
                <div class="w-24 sm:w-32 h-16 sm:h-20 shrink-0 rounded overflow-hidden"><BrowserFrame :task="t" :interval="4000"/></div>
                <div class="min-w-0 flex-1"><div class="font-medium truncate">{{taskLabel(t)}}</div><div class="text-xs text-base-content/60"><span :class="alive(t)?'text-success':t.state==='lost'?'text-error':'text-base-content/60'">{{alive(t)?controlLabel(t):stateLabel[t.state]}}</span><template v-if="alive(t)"> · {{t.rssMb==null?'内存采样中':t.rssMb+' MB'}}</template></div><div v-if="t.lastDenial" class="text-xs text-warning break-all">网络策略拦截：{{t.lastDenial.host}}（{{t.lastDenial.reason}}）</div><div v-if="cleanupPending(t)" class="text-xs text-error">进程清理尚未确认，请重试清理。此前无法清除该记录。</div><div v-if="!owner" class="text-xs text-base-content/60">{{t.canView?'查看 ':''}}{{t.canControl?'控制 ':''}}{{t.canLoginOnce?'一次登录':''}}</div></div>
                <div class="flex flex-col gap-1 shrink-0"><button class="btn btn-xs btn-ghost" :disabled="!t.canView||!alive(t)" @click="openViewer(ctx,t.id)">打开浏览器</button><button v-if="alive(t)||t.state==='stopping'" class="btn btn-xs btn-ghost" :disabled="busy||!alive(t)||!t.canControl" @click="stopTask(t)"><StopIcon class="w-4 h-4"/>停止</button><button v-else-if="owner&&cleanupPending(t)" class="btn btn-xs btn-ghost" :disabled="busy" @click="retryCleanup(t)">重试清理</button><button v-else-if="owner&&canDismiss(t)" class="btn btn-xs btn-ghost" :disabled="busy" @click="dismissTask(t)"><TrashIcon class="w-4 h-4"/>清除</button></div>
            </div>
        </template>
        <template v-if="tab==='accounts'">
            <p class="text-xs text-base-content/60">只列出账号名称和用户名掩码。密码不能查看；删除账号不会注销网站。</p>
            <p v-if="!accountAllowed" class="text-warning text-xs">仅可信主机模式、已启用凭据保护、由获授权 owner 操作时可添加或更改密码。</p>
            <button class="btn btn-sm self-end" :disabled="!accountAllowed" @click="ctx.ui.openSensitiveForm({id:'account:new'})"><PlusIcon class="w-4 h-4"/>添加账号</button>
            <div v-for="a in accounts" :key="a.id" class="border border-base-300 rounded-lg p-3 flex flex-col gap-2">
                <div class="flex items-center justify-between gap-2"><span class="font-medium truncate">{{a.label}}</span><button class="btn btn-xs btn-ghost" title="改名" :disabled="!owner" @click="editAccount(a)"><PencilIcon class="w-4 h-4"/></button></div>
                <div class="text-xs break-all text-base-content/60">{{a.origin}} · {{a.usernameMasked}} · {{profiles.find(p=>p.id===a.profileId)?.name||a.profileId}}</div>
                <form v-if="editing===a.id" class="flex gap-2" @submit.prevent="renameAccount(a)"><input v-model="label" class="input input-sm flex-1 min-w-0"/><button class="btn btn-sm">保存</button><button type="button" class="btn btn-sm btn-ghost" @click="editing=undefined">取消</button></form>
                <div class="flex flex-wrap items-center gap-2"><select class="select select-sm" :value="a.auto?'auto':'ask'" :disabled="!accountAllowed||busy" @change="setAuto(a,($event.target as HTMLSelectElement).value==='auto')"><option value="ask">每次询问</option><option value="auto">自动使用</option></select><button class="btn btn-sm btn-ghost" :disabled="!accountAllowed" @click="ctx.ui.openSensitiveForm({id:'account:'+a.id})">更换密码</button><button class="btn btn-sm btn-ghost" :disabled="!owner||busy" @click="removeAccount(a)"><TrashIcon class="w-4 h-4"/>删除</button></div>
            </div>
        </template>
        <template v-if="tab==='settings'&&status">
            <div v-if="!owner" class="alert text-xs">此页由主设备 owner 管理。请在主设备授权此配对设备的查看、控制或一次登录。</div>
            <template v-if="owner&&draft">
                <section class="flex flex-col gap-2 border-b border-base-300 pb-3"><h3 class="font-semibold">安装与引擎</h3><p class="text-xs">{{status.vendor.statusText}} {{status.vendor.version||''}} {{status.vendor.chromiumRevision||''}}</p>
                    <div class="flex gap-2 flex-wrap"><button class="btn btn-sm" :disabled="!status.capabilities.canInstall||busy||status.vendor.installing" @click="mutate(()=>post(ctx,'/vendor/install'))">{{status.vendor.installButtonLabel||'安装 Chromium'}}</button><button class="btn btn-sm btn-ghost" :disabled="busy||!status.capabilities.canInstall||status.vendor.checking" @click="mutate(()=>post(ctx,'/vendor/check-update'))">检查更新</button><button class="btn btn-sm btn-ghost" :disabled="busy||!owner||!profiles.length" :title="profiles.length?'':'初始化资料后可用'" @click="mutate(()=>post(ctx,'/settings/launch-test'))">自检启动</button></div>
                    <label>浏览器引擎<select v-model="draft.driver" class="select select-sm w-full" @change="dirty.add('driver')"><option value="managed">托管 Chromium</option><option value="system">系统 Chrome / Edge</option></select></label>
                    <label v-if="draft.driver==='system'">程序路径<input v-model="draft.executablePath" class="input input-sm w-full" @input="dirty.add('executablePath')" /></label>
                    <label>浏览器显示模式<select v-model="draft.headless" class="select select-sm w-full" @change="dirty.add('headless')"><option value="auto">自动（AI 按任务判断）</option><option value="headless">无头模式</option><option value="headed">有头模式</option></select></label><p class="text-xs text-base-content/60">无头/有头：所有任务强制使用该模式。自动：手动浏览器默认无头，AI 任务可按需传 headed:true 开有头窗口（如人工验证）。Linux 有头需要宿主进程有可用的 DISPLAY（扩展不会自行启动 Xvfb）；宿主以 root 运行时还需为 worker 账号授权 X 访问。</p>
                    <label>独立 Profile 目录<input v-model="draft.profileDir" class="input input-sm w-full" @input="dirty.add('profileDir')"/></label>
                    <div class="grid grid-cols-2 gap-2"><label>最大任务数<input v-model.number="draft.maxTasks" type="number" min="1" class="input input-sm w-full" @input="dirty.add('maxTasks')"/></label><label>每任务标签页<input v-model.number="draft.maxTabs" type="number" min="1" class="input input-sm w-full" @input="dirty.add('maxTabs')"/></label><label>空闲清理（分钟）<input v-model.number="draft.idleMinutes" type="number" min="1" class="input input-sm w-full" @input="dirty.add('idleMinutes')"/></label><label>登录等待（分钟）<input v-model.number="draft.loginMinutes" type="number" min="1" class="input input-sm w-full" @input="dirty.add('loginMinutes')"/></label><label>内存限制 MB<input v-model.number="draft.memoryMb" type="number" min="1" class="input input-sm w-full" @input="dirty.add('memoryMb')"/></label></div>
                    <div v-if="workerRequired" class="grid grid-cols-2 gap-2"><label>Linux worker UID<input v-model.number="draft.workerUid" type="number" min="1" class="input input-sm w-full" @input="dirty.add('workerUid')"/></label><label>Linux worker GID<input v-model.number="draft.workerGid" type="number" min="1" class="input input-sm w-full" @input="dirty.add('workerGid')"/></label></div>
                    <p v-if="workerRequired" class="text-xs text-base-content/60">留空则初始化资料时自动创建专用用户 seedagent-browser；也可填写已有非 root 用户的 UID/GID。</p>
                </section>
                <section class="flex flex-col gap-2 border-b border-base-300 pb-3"><h3 class="font-semibold">可信主机与模型权限</h3><p class="text-xs text-base-content/70">浏览器运行在服务器。普通人工登录不会将密码交给模型。可信主机不抵抗同系统用户或 root 的恶意程序；保存凭据必须启用加密和安全连接。远程使用须配置可信 HTTPS；本地回环转发无法区分真实本地连接。未经明确授权，模型不得将页面内容保存到共享文件。</p><label class="flex gap-2 items-center"><input v-model="draft.modelEnabled" type="checkbox" class="toggle toggle-sm" @change="dirty.add('modelEnabled')"/>允许模型浏览网页（观察内容可能进入会话历史）</label><label class="flex gap-2 items-center"><input :checked="draft.modelCredentials" :disabled="!draft.modelEnabled" type="checkbox" class="toggle toggle-sm" @change="draft.modelCredentials=($event.target as HTMLInputElement).checked;dirty.add('modelCredentials')"/>允许模型直接填写账号和密码（直接填写的凭据会出现在对话、工具参数和会话历史中）。可信主机填好后，模型可继续操作登录页面。</label><select v-model="draft.trust" class="select select-sm w-full" @change="dirty.add('trust')"><option value="manual-only">仅手动登录</option><option value="trusted-host" :disabled="!capable?.encrypted||!owner">可信主机（保存及自动填写）</option></select></section>
                <section class="flex flex-col gap-2 border-b border-base-300 pb-3"><div class="flex justify-between"><h3 class="font-semibold">专用 Profile</h3><button class="btn btn-xs" :disabled="!owner" @click="newProfile=!newProfile">＋</button></div>
                  <template v-if="needsProfile">
                    <p v-if="initializeHint" class="text-xs text-base-content/70">{{initializeHint}}</p>
                    <button class="btn btn-sm btn-primary self-start" :disabled="busy||!!initializeHint" @click="initializeProfile">初始化资料</button>
                  </template>
                  <form v-if="newProfile" class="flex flex-col gap-2" @submit.prevent="createProfile"><input v-model="profileName" class="input input-sm w-full" placeholder="名称" required/><input v-model="profilePath" class="input input-sm w-full" placeholder="独立目录（可选）"/><button class="btn btn-sm self-end" :disabled="busy">创建</button></form>
                  <div v-for="p in profiles" :key="p.id" class="text-xs p-2 rounded bg-base-200 flex items-center gap-2" :data-testid="'browser-profile-row-'+p.id"><div class="min-w-0 flex-1"><div><b>{{p.name}}</b><span v-if="isDefaultProfile(p)" class="ml-1 text-base-content/60">（默认，不可删除）</span></div><div class="break-all">{{p.path||p.id}}</div></div><button class="btn btn-xs btn-ghost shrink-0" :disabled="busy||!owner||isDefaultProfile(p)" :title="isDefaultProfile(p)?'默认 Profile 不可删除':'删除 Profile'" @click="deleteProfile(p)"><TrashIcon class="w-4 h-4"/>删除</button></div>
                </section>
                <section class="flex flex-col gap-2"><div class="flex justify-between"><h3 class="font-semibold">配对设备授权</h3><button class="btn btn-xs" :disabled="!owner||!devices.length" @click="newGrant=false; startGrant()">＋</button></div>
                    <form v-if="newGrant" class="border border-base-300 rounded p-2 flex flex-col gap-2" @submit.prevent="addGrant">
                        <select v-model="grantDevice" class="select select-sm w-full" :disabled="!!editingGrant" required><option value="" disabled>选择已配对设备</option><option v-for="d in devices" :key="d.id" :value="d.id">{{d.label}}</option></select>
                        <label class="flex items-center gap-1"><input v-model="grantAll" type="checkbox" class="checkbox checkbox-sm"/>全部任务（明确授予）</label>
                        <template v-if="!grantAll">
                            <p class="text-xs text-base-content/60">选择一项或多项；多项需同时匹配，不扩大权限。</p>
                            <select v-model="grantTask" class="select select-sm w-full"><option value="">不限任务</option><option v-for="t in tasks" :key="t.id" :value="t.id">{{taskLabel(t)}}</option></select>
                            <select v-model="grantProfile" class="select select-sm w-full"><option value="">不限 Profile</option><option v-for="p in profiles" :key="p.id" :value="p.id">{{p.name}}</option></select>
                            <select v-model="grantAgent" class="select select-sm w-full"><option value="">不限 Agent</option><option v-for="a in ctx.state.get().agents" :key="a.id" :value="a.id">{{a.name}}</option></select>
                        </template>
                        <div class="flex flex-wrap gap-3"><label v-for="p in (['viewer','control','login-once'] as const)" :key="p" class="flex items-center gap-1"><input type="checkbox" class="checkbox checkbox-sm" :checked="permissions.includes(p)" @change="setPermission(p,($event.target as HTMLInputElement).checked)"/>{{p==='viewer'?'查看':p==='control'?'控制':'一次登录'}}</label></div>
                        <label>有效小时<input v-model.number="grantHours" type="number" min="1" max="720" class="input input-sm w-full"/></label><div class="flex justify-end gap-1"><button type="button" class="btn btn-sm btn-ghost" @click="newGrant=false;editingGrant=undefined">取消</button><button class="btn btn-sm" :disabled="busy">{{editingGrant?"保存":"授权"}}</button></div>
                    </form>
                    <div v-for="g in grants" :key="g.id" class="flex gap-2 items-center p-2 bg-base-200 rounded"><div class="flex-1 min-w-0 text-xs"><div>{{devices.find(d=>d.id===g.deviceId)?.label||g.deviceId}}</div><div class="break-all">{{g.scope.all?'全部':[g.scope.taskId,g.scope.agentId,g.scope.profileId].filter(Boolean).join(' / ')}} · {{g.permissions.join(', ')}} · {{new Date(g.expiresAt).toLocaleString()}}</div></div><button class="btn btn-xs btn-ghost" :disabled="busy||!owner" @click="startGrant(g)">编辑</button><button class="btn btn-xs btn-ghost" :disabled="busy||!owner" @click="revoke(g)">撤销</button></div>
                </section>
                <section class="flex flex-col gap-2 border-t border-base-300 pt-3"><div class="flex justify-between"><h3 class="font-semibold">内部开发 Origin</h3><button class="btn btn-xs" :disabled="!owner" @click="addOriginOpen=!addOriginOpen">＋</button></div>
                    <p class="text-xs text-base-content/60">仅允许明确授权的开发网站，不放通任意内网、服务器管理接口或通配网段。域名解析到 TUN fake-IP（198.18.0.0/15）时允许访问；裸 IP、内网、元数据与宿主控制端口仍被阻断。</p>
                    <form v-if="addOriginOpen" class="flex flex-col gap-2 border border-base-300 rounded p-2" @submit.prevent="originPreview?addOrigin():previewOrigin()">
                        <input v-model="originDraft" class="input input-sm w-full" placeholder="http://dev.example:8080" required @input="originPreview=undefined"/>
                        <select v-model="originScope" class="select select-sm w-full" @change="originTarget=''"><option value="profile">指定 Profile</option><option value="task">指定任务</option><option value="agent">指定 Agent</option></select>
                        <select v-if="originScope==='profile'" v-model="originTarget" class="select select-sm w-full" required><option v-for="p in profiles" :key="p.id" :value="p.id">{{p.name}}</option></select>
                        <select v-else-if="originScope==='task'" v-model="originTarget" class="select select-sm w-full" required><option v-for="t in tasks" :key="t.id" :value="t.id">{{taskLabel(t)}}</option></select>
                        <select v-else v-model="originTarget" class="select select-sm w-full" required><option v-for="a in ctx.state.get().agents" :key="a.id" :value="a.id">{{a.name}}</option></select>
                        <label>有效小时<input v-model.number="originHours" type="number" min="1" class="input input-sm w-full"/></label>
                        <p v-if="originPreview" class="text-xs break-all">{{originPreview.origin}} → {{originPreview.addresses.join(', ')}}</p>
                        <button class="btn btn-sm self-end" :disabled="busy">{{originPreview?'确认范围并授权':'解析网站地址'}}</button>
                    </form>
                    <div v-for="g in originGrants" :key="g.id" class="flex gap-2 items-center bg-base-200 rounded p-2"><div class="flex-1 min-w-0 text-xs break-all">{{g.origin}}<div>{{g.addresses.join(', ')}} · {{g.scope.all?'全部':g.scope.taskId||g.scope.agentId||g.scope.profileId}} · {{new Date(g.expiresAt).toLocaleString()}}</div></div><button class="btn btn-xs btn-ghost" :disabled="busy||!owner" @click="revokeOrigin(g)">撤销</button></div>
                </section>
                <div v-if="changed" class="sticky bottom-0 -mx-4 px-4 py-2 bg-base-100 border-t border-base-300 flex items-center justify-between gap-2">
                    <span class="text-xs text-warning">有未保存的更改</span>
                    <button class="btn btn-sm btn-primary" :disabled="busy||!owner" @click="saveSettings">保存设置</button>
                </div>
            </template>
        </template>
    </div>
</div>
</template>
