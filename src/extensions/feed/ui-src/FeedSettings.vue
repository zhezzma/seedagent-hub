<script setup lang="ts">
import { computed,onBeforeUnmount,onMounted,ref,watch } from "vue";
import { TrashIcon } from "@heroicons/vue/24/outline";
import { useHostContext } from "@seedagent/sdk/ui";
import { EVENT,get,put,post,datetime,runLabels,runSummary,researchConfirm,canResearch,settingsFailure,type FeedSettings,type FeedStatus,type FeedRun,type CleanupPreview,type CleanupResult,type FeedSource } from "./api";
import SessionModelOverrideField from "../../../shared/ui/SessionModelOverrideField.vue";
import FeedSources from "./FeedSources.vue";
import type { HostModelGroup } from "@seedagent/sdk/ui";
import { MAX_RESEARCH_TIMEOUT_MINUTES } from "../types";
import { plannedTimes } from "./schedule";
const ctx=useHostContext(),gateway=ctx.api.getBaseUrl();
interface Draft { interests:string; autoFocus:boolean; researchPrompt:string; enabled:boolean; count:number; timeZone:string; maxPosts:number; researchTimeoutMinutes:number; agentId:string|null; model:string; sources:FeedSource[]; focusExcludedAgents:string[] }
const tab=ref<"daily"|"research"|"sources"|"history">("daily"),status=ref<FeedStatus>(),draft=ref<Draft>(),runs=ref<FeedRun[]>([]);
const loading=ref(true),loadingRuns=ref(false),runsLoaded=ref(false),runsError=ref(""),error=ref(""),note=ref(""),noteKind=ref<"info"|"success"|"error"|"warning">("info"),busy=ref(false),saveError=ref(""),cleanupResult=ref<CleanupResult>();
const dirtyFields=ref(new Set<keyof Draft>());const dirty=computed(()=>dirtyFields.value.size>0);let disposed=false,sequence=0,historySeq=0,off:(()=>void)|undefined;
const modelGroups=ref<HostModelGroup[]>([]),storedTimes=ref<string[]>([]);
const current=()=>!disposed&&ctx.api.getBaseUrl()===gateway;
const canManage=computed(()=>status.value?.canManage===true);
const canRecommend=computed(()=>!!status.value?.settings.interests.trim()&&status.value.searchAvailable&&!!status.value.settings.agentId&&!["interests","agentId","model"].some(key=>dirtyFields.value.has(key as keyof Draft)));
const timeZones=computed(()=>[...new Set(["Asia/Shanghai",Intl.DateTimeFormat().resolvedOptions().timeZone,draft.value?.timeZone??"Asia/Shanghai"])]);
const localTimeName=(zone:string)=>zone==="Asia/Shanghai"?"北京时间 (Asia/Shanghai)":zone;
const countError=computed(()=>{
    const count=draft.value?.count;
    return typeof count==="number"&&Number.isInteger(count)&&count>=1&&count<=24?'':'请输入 1–24 之间的整数。';
});
const computedTimes=computed(()=>plannedTimes(draft.value?.count??1,storedTimes.value));
const canSave=computed(()=>!!draft.value&&canManage.value&&dirty.value&&!busy.value&&!countError.value&&Number.isInteger(draft.value.maxPosts)&&draft.value.maxPosts>=1&&draft.value.maxPosts<=16&&Number.isInteger(draft.value.researchTimeoutMinutes)&&draft.value.researchTimeoutMinutes>=1&&draft.value.researchTimeoutMinutes<=MAX_RESEARCH_TIMEOUT_MINUTES&&(!(draft.value.enabled||draft.value.autoFocus)||!!status.value?.agents.some(a=>a.id===draft.value?.agentId)||!!status.value?.settings.autoFocus&&!draft.value.autoFocus));
function apply(value:FeedStatus){
    status.value=value;
    const stored=value.settings.times;
    storedTimes.value=[...stored];
    const latest:Draft={interests:value.settings.interests,autoFocus:value.settings.autoFocus,researchPrompt:value.settings.researchPrompt,enabled:value.settings.enabled,count:Math.min(24,Math.max(1,stored.length)),timeZone:value.settings.timeZone,maxPosts:value.settings.maxPosts,researchTimeoutMinutes:value.settings.researchTimeoutMinutes,agentId:value.settings.agentId,model:value.settings.model??"",sources:value.settings.sources.map(source=>({...source})),focusExcludedAgents:[...value.settings.focusExcludedAgents]};
    const previous=draft.value;
    if(previous){
        // Untouched fields follow live settings from other devices.
        const keep=<K extends keyof Draft>(key:K)=>{if(dirtyFields.value.has(key))latest[key]=previous[key];};
        for(const key of Object.keys(latest) as (keyof Draft)[])keep(key);
    }
    draft.value=latest;
}
async function refresh(){
    const ticket=++sequence;
    try{const value=await get<FeedStatus>(ctx,"/status");if(!current()||ticket!==sequence)return;apply(value);error.value="";}
    catch{if(current()&&ticket===sequence)error.value="读取设置失败。";}
    finally{if(current()&&ticket===sequence)loading.value=false;}
    if(canManage.value){
        try{const result=await get<{groups:HostModelGroup[]}>(ctx,"/models");if(current()&&ticket===sequence)modelGroups.value=result.groups;}
        catch{/* Model list is optional; the default follows the Agent. */}
    }
}
async function history(){
    if(!canManage.value)return;
    const ticket=++historySeq;if(!runsLoaded.value)loadingRuns.value=true;
    runsError.value="";
    try{const r=await get<{runs:FeedRun[]}>(ctx,"/runs");if(current()&&ticket===historySeq)runs.value=r.runs;}
    catch{if(current()&&ticket===historySeq)runsError.value="读取运行记录失败。";}
    finally{if(current()&&ticket===historySeq){loadingRuns.value=false;runsLoaded.value=true;}}
}
watch(tab,value=>{
    if(value==="history")void history();
    else{historySeq++;loadingRuns.value=false;void refresh();}
});
watch(canManage,value=>{if(!value){tab.value="daily";runs.value=[];runsLoaded.value=false;runsError.value="";}});
/** Every control on this page, including the automatic focus switch and its Agent checkboxes, only edits the draft; the Save button sends all dirty fields. */
function changed(field:keyof Draft){dirtyFields.value.add(field);note.value="";saveError.value="";}
function toggleFocusAgent(id:string){
    const d=draft.value;if(!d)return;
    d.focusExcludedAgents=d.focusExcludedAgents.includes(id)?d.focusExcludedAgents.filter(a=>a!==id):[...d.focusExcludedAgents,id];
    changed("focusExcludedAgents");
}
/** Another device may have saved since this form loaded: re-read /status once and retry instead of asking the owner to click again. */
async function writeSettings(patch:Partial<FeedSettings>&{version?:number}){
    try{return await put<FeedStatus>(ctx,"/settings",patch);}
    catch(error){
        if(!(error instanceof Error)||!error.message.includes("Feed settings changed")||patch.version===undefined||!current())throw error;
        await refresh();
        const latest=status.value;
        if(!current()||!latest||latest.settingsVersion===patch.version)throw error;
        return put<FeedStatus>(ctx,"/settings",{...patch,version:latest.settingsVersion});
    }
}
async function save(){
    const d=draft.value,s=status.value;if(!d||!s||!canSave.value)return;
    // Never send an unchanged Agent when stopping a plan.
    const next:Partial<FeedSettings>&{version?:number}={};
    const fields=dirtyFields.value;
    if(fields.has("interests")&&d.interests.trim()!==s.settings.interests)next.interests=d.interests.trim();
    if(fields.has("autoFocus")&&d.autoFocus!==s.settings.autoFocus)next.autoFocus=d.autoFocus;
    if(fields.has("researchPrompt")&&d.researchPrompt.trim()!==s.settings.researchPrompt)next.researchPrompt=d.researchPrompt.trim();
    if(fields.has("enabled")&&d.enabled!==s.settings.enabled)next.enabled=d.enabled;
    if(fields.has("count")&&d.count!==storedTimes.value.length)next.times=computedTimes.value;
    if(fields.has("timeZone")&&d.timeZone!==s.settings.timeZone)next.timeZone=d.timeZone;
    if(fields.has("maxPosts")&&d.maxPosts!==s.settings.maxPosts)next.maxPosts=d.maxPosts;
    if(fields.has("researchTimeoutMinutes")&&d.researchTimeoutMinutes!==s.settings.researchTimeoutMinutes)next.researchTimeoutMinutes=d.researchTimeoutMinutes;
    if(fields.has("agentId")&&d.agentId!==s.settings.agentId)next.agentId=d.agentId;
    if(fields.has("model")&&(d.model||null)!==s.settings.model)next.model=d.model||null;
    if(fields.has("focusExcludedAgents")&&!(d.focusExcludedAgents.length===s.settings.focusExcludedAgents.length&&d.focusExcludedAgents.every(id=>s.settings.focusExcludedAgents.includes(id))))next.focusExcludedAgents=[...d.focusExcludedAgents];
    if(!Object.keys(next).length){dirtyFields.value.clear();apply(s);return;}
    if("autoFocus" in next||"focusExcludedAgents" in next)next.version=s.settingsVersion;
    const resulting={...s.settings,...next};
    if(!current())return;busy.value=true;note.value="";noteKind.value="info";saveError.value="";
    try{
        if(resulting.enabled&&(!s.settings.enabled||resulting.agentId!==s.settings.agentId)&&!await researchConfirm(ctx,s,resulting.agentId,true,resulting.model))return;
        if(!current())return;
        const value=await writeSettings(next);if(current()){++sequence;dirtyFields.value.clear();apply(value);void refresh();noteKind.value="success";note.value=!canResearch(value)?"设置已保存；配置可用的兴趣搜索或订阅来源后即可更新。":value.settings.enabled?"设置已保存；每日计划到点执行。":"设置已保存；每日自动更新已暂停，仍可手动更新。";}}
    catch(error){if(current())saveError.value=settingsFailure(error,"保存未确认，请重试。");}
    finally{busy.value=false;}
}
async function clearFocus(){
    const s=status.value;
    if(!s?.canManage||!s.settings.autoFocus||busy.value||!current())return;
    busy.value=true;note.value="";
    try{
        if(!await ctx.ui.confirm({title:"清空自动关注？",message:"删除近期关注点和待总结文本，取消正在进行的更新。保留手填兴趣，清空后当天内新发言会在下一次更新时重新总结。",confirmText:"清空",danger:true})||!current())return;
        const value=await put<FeedStatus>(ctx,"/settings",{clearFocus:true,version:s.settingsVersion});
        if(current()){++sequence;apply(value);noteKind.value="success";note.value="已清空自动关注。";}
    }catch{if(current()){noteKind.value="error";note.value="清空未确认，请刷新后重试。";void refresh();}}
    finally{busy.value=false;}
}
async function saveSources(sources:FeedSource[]){
    const s=status.value;
    if(!s||!canManage.value||busy.value||!Number.isSafeInteger(s.settingsVersion)||!current())return false;
    busy.value=true;note.value="";
    try{
        const value=await put<FeedStatus>(ctx,"/settings",{sources,version:s.settingsVersion});
        if(current()){++sequence;apply(value);noteKind.value="success";note.value="来源已保存。";return true;}
    }catch{if(current()){noteKind.value="error";note.value="来源保存失败，请刷新后重试。";void refresh();}}
    finally{busy.value=false;}
    return false;
}
async function runNow(){
    const s=status.value;
    if(!s||!canManage.value||busy.value||s.activeRun||!Number.isSafeInteger(s.settingsVersion))return;
    if(!canResearch(s)){noteKind.value="error";note.value="请先选择执行 Agent，并配置可用的兴趣搜索或订阅来源。";return;}
    if(!current())return;busy.value=true;note.value="";noteKind.value="info";
    try{
        if(!await researchConfirm(ctx,s,s.settings.agentId,false,s.settings.model)||!current())return;
        const result=await post<{run:FeedRun;status:FeedStatus}>(ctx,"/refresh",{version:s.settingsVersion});if(!current())return;++sequence;apply(result.status);noteKind.value="success";note.value="已开始更新动态。";}
    catch(error){if(current()){noteKind.value="error";note.value=error instanceof Error&&error.message.includes("Feed settings changed")?"设置已变化，请重新确认。":"更新未确认，请查看运行状态后重试。";await refresh();}}
    finally{busy.value=false;}
}
async function cleanup(){
    if(!canManage.value||busy.value||status.value?.activeRun)return;
    busy.value=true;note.value="";cleanupResult.value=undefined;
    try{
        const preview=await get<CleanupPreview>(ctx,"/cleanup/preview");
        if(!current())return;
        const skipped=preview.skipped?.map(x=>x.reason).filter(Boolean)??[];
        if(!preview.count){noteKind.value="info";note.value="没有可清理的旧动态会话。"+(skipped.length?" 跳过："+[...new Set(skipped)].join("；"):"");return;}
        const agents=preview.agents.map(a=>a.name+"（"+a.count+"）").join("、");
        const ok=await ctx.ui.confirm({title:"清理所有动态会话",message:"将 "+preview.count+" 个动态会话移入回收站。涉及 Agent："+(agents||"未知")+"。"+(skipped.length?"跳过 "+skipped.length+" 个："+[...new Set(skipped)].join("；")+"。":"")+"已发布的动态、收藏、兴趣和每日计划不变。下次更新将使用新会话。",confirmText:"移入回收站",danger:true});
        if(!ok||!current())return;
        const result=await post<CleanupResult>(ctx,"/cleanup",{confirmation:preview.confirmation});
        if(!current())return;cleanupResult.value=result;apply(result.status);await ctx.ui.refreshSessions();
    }catch{if(current()){noteKind.value="error";note.value="清理未确认，可能有任务正在结算或会话状态已变化，请重试。";}}
    finally{busy.value=false;}
}
async function cancel(){
    if(!canManage.value||busy.value||!status.value?.activeRun)return;
    busy.value=true;
    try{const result=await post<FeedStatus>(ctx,"/cancel");if(current()){apply(result);noteKind.value="info";note.value="已请求取消更新。";}}
    catch{if(current()){noteKind.value="error";note.value="取消未确认，请重试。";}}
    finally{busy.value=false;}
}
onMounted(()=>{
    void refresh();
    off=ctx.events.on(EVENT,()=>{if(current()&&tab.value!=="history")void refresh();},{replay:false});
});
onBeforeUnmount(()=>{disposed=true;off?.();});
</script>
<template>
    <div class="flex min-w-0 flex-col gap-4 text-sm" data-testid="feed-settings">
        <div role="tablist" class="flex gap-1">
            <button type="button" role="tab" class="btn btn-ghost btn-sm min-w-0 flex-1 whitespace-nowrap px-1 text-xs sm:flex-none sm:px-3 sm:text-sm" :class="tab==='daily'?'bg-base-300':'text-base-content/70'" :aria-selected="tab==='daily'" @click="tab='daily'">运行设置</button>
            <button v-if="canManage" type="button" role="tab" class="btn btn-ghost btn-sm min-w-0 flex-1 whitespace-nowrap px-1 text-xs sm:flex-none sm:px-3 sm:text-sm" :class="tab==='research'?'bg-base-300':'text-base-content/70'" :aria-selected="tab==='research'" @click="tab='research'">研究设置</button>
            <button v-if="canManage" type="button" role="tab" class="btn btn-ghost btn-sm min-w-0 flex-1 whitespace-nowrap px-1 text-xs sm:flex-none sm:px-3 sm:text-sm" :class="tab==='sources'?'bg-base-300':'text-base-content/70'" :aria-selected="tab==='sources'" @click="tab='sources'">订阅来源</button>
            <button v-if="canManage" type="button" role="tab" class="btn btn-ghost btn-sm min-w-0 flex-1 whitespace-nowrap px-1 text-xs sm:flex-none sm:px-3 sm:text-sm" :class="tab==='history'?'bg-base-300':'text-base-content/70'" :aria-selected="tab==='history'" @click="tab='history'">运行记录</button>
        </div>
        <div v-if="tab!=='history'" class="flex flex-col gap-5">
            <p v-if="error" role="alert" class="text-error">{{error}} <button type="button" class="link" @click="refresh">重试</button></p>
            <p v-if="note" :role="noteKind==='error'?'alert':'status'" :class="noteKind==='error'?'text-error':'text-base-content/70'">{{note}}</p>
            <div v-if="loading" class="py-10 text-center"><span class="loading loading-spinner loading-sm"/></div>
            <template v-else-if="status&&draft">
                <p v-if="!canManage" class="alert text-sm">只有所有者可以修改计划、运行任务或清理会话。</p>
                <p v-if="tab==='daily'&&!draft.autoFocus&&!draft.interests.trim()&&!draft.sources.some((s:FeedSource)=>s.enabled)" class="text-xs text-warning">请配置兴趣或启用订阅来源。设置仍可保存。</p>
                <section v-if="tab==='research'" class="flex flex-col gap-3" data-testid="feed-research">
                    <label class="flex flex-col gap-1.5"><span class="font-medium">我的兴趣</span><textarea v-model="draft.interests" maxlength="8000" class="textarea textarea-bordered w-full min-h-28 resize-y leading-relaxed" placeholder="例如：正在 Unity 6 URP 制作工笔特效，关注渲染性能、能直接试用的开源工具与教程；排除营销和转载。" aria-label="我的兴趣" :disabled="!canManage||busy" @input="changed('interests')"/></label>
                    <div class="flex flex-col gap-2" data-testid="feed-focus">
                        <label class="flex items-center justify-between gap-3"><span class="font-medium">自动关注</span><input v-model="draft.autoFocus" type="checkbox" role="switch" class="toggle toggle-sm shrink-0" aria-label="自动关注" :disabled="!canManage||busy||!draft.agentId" @change="changed('autoFocus')"/></label>
                        <p class="text-xs leading-relaxed text-base-content/70">只记录下方勾选 Agent 的普通会话新增真人发言；更新动态时发给所选模型总结，可能计费。</p>
                        <p class="text-xs leading-relaxed text-base-content/70">关闭会清空关注点和暂存文本，暂停每日更新不影响记录。</p>
                        <p v-if="!draft.agentId" class="text-xs text-warning">请先在运行设置中选择执行 Agent。</p>
                        <template v-if="status.settings.autoFocus">
                            <div class="flex items-center justify-between gap-2"><span>近期关注点</span><button type="button" class="btn btn-ghost btn-sm text-error" :disabled="busy" @click="clearFocus">清空自动关注</button></div>
                            <p class="break-words text-xs">{{status.focusTopics?.join('、')||'暂无公开主题。没有兴趣或可用订阅时将跳过搜索。'}}</p>
                        </template>
                        <div v-if="draft.autoFocus&&status.agents.length" class="flex flex-col gap-1" data-testid="feed-focus-agents">
                            <span class="text-xs text-base-content/70">记录范围：默认全部 Agent；保存后不再记录取消勾选的 Agent，并删除其待总结文本（已总结主题不回滚）。</span>
                            <label v-for="a in status.agents" :key="a.id" class="flex items-center gap-2 text-xs"><input type="checkbox" class="checkbox checkbox-xs" :checked="!draft.focusExcludedAgents.includes(a.id)" :disabled="!canManage||busy" @change="toggleFocusAgent(a.id)"/>{{a.name}}</label>
                        </div>
                    </div>
                    <label class="flex flex-col gap-1.5"><span class="font-medium">研究搜索提示词</span><textarea v-model="draft.researchPrompt" maxlength="6000" class="textarea textarea-bordered w-full min-h-48 resize-y leading-relaxed" aria-label="研究搜索提示词" :disabled="!canManage||busy" @input="changed('researchPrompt')"/></label>
                    <div class="flex flex-wrap items-center justify-between gap-2"><p class="text-xs text-base-content/60">自定义搜索方向和筛选策略；清空后使用默认提示词。搜索依据已保存的兴趣和研究提示词。</p><button v-if="status.defaultResearchPrompt!==undefined" type="button" class="btn btn-ghost btn-sm" :disabled="busy||draft.researchPrompt===status.defaultResearchPrompt" @click="draft.researchPrompt=status.defaultResearchPrompt;changed('researchPrompt')">恢复默认</button></div>
                </section>
                <FeedSources v-else-if="tab==='sources'" :sources="draft.sources" :disabled="!canManage||busy" :can-recommend="canRecommend" :time-zone="draft.timeZone" :version="status.settingsVersion" :active-run="status.activeRun" :recommendation="status.recommendation" @refresh="refresh" @cancel="cancel" :save-sources="saveSources"/>
                <section v-else class="flex flex-col gap-3" data-testid="feed-plan">
                    <label class="flex flex-col gap-1.5">执行 Agent<select v-model="draft.agentId" class="select select-sm select-bordered w-full" :disabled="!canManage||busy" @change="changed('agentId')"><option :value="null">选择已有 Agent</option><option v-for="a in status.agents" :key="a.id" :value="a.id">{{a.name}}</option></select></label>
                    <SessionModelOverrideField v-model="draft.model" :models="modelGroups" :allow-empty="true" empty-label="跟随 Agent 默认模型" label="会话模型" hint="不选则使用 Agent 默认模型。" :disabled="!canManage||busy" @update:model-value="changed('model')"/>
                    <label class="flex items-center justify-between gap-3"><span class="font-semibold">每日更新</span><input v-model="draft.enabled" type="checkbox" role="switch" class="toggle toggle-sm shrink-0" aria-label="每日更新" :disabled="!canManage||busy" @change="changed('enabled')"/></label>
                    <div class="grid grid-cols-2 gap-3">
                        <label class="flex flex-col gap-1.5">每天更新次数<input v-model.number="draft.count" type="number" min="1" max="24" step="1" inputmode="numeric" class="input input-sm input-bordered w-full" :disabled="!canManage||busy" @input="changed('count')"/></label>
                        <label class="flex flex-col gap-1.5">每轮最多条数<input v-model.number="draft.maxPosts" type="number" min="1" max="16" class="input input-sm input-bordered w-full" :disabled="!canManage||busy" @input="changed('maxPosts')"/></label>
                    </div>
                    <label class="flex flex-col gap-1.5">研究超时时间（分钟）<input v-model.number="draft.researchTimeoutMinutes" type="number" min="1" :max="MAX_RESEARCH_TIMEOUT_MINUTES" step="1" inputmode="numeric" class="input input-sm input-bordered w-full" :disabled="!canManage||busy" @input="changed('researchTimeoutMinutes')"/></label>
                    <label class="flex flex-col gap-1.5">时区<select v-model="draft.timeZone" class="select select-sm select-bordered w-full" :disabled="!canManage||busy" @change="changed('timeZone')"><option v-for="zone in timeZones" :key="zone" :value="zone">{{localTimeName(zone)}}</option></select></label>
                    <p v-if="countError" role="alert" class="text-xs text-error">{{countError}}</p>
                    <p v-else class="text-xs leading-relaxed text-base-content/60">{{draft.count===storedTimes.length?'执行时间：':'从每天 0 点起平均分配：'}}{{computedTimes.join('、')}}（{{draft.count}} 次，{{localTimeName(draft.timeZone)}}）。</p>
                    <p class="text-xs leading-relaxed text-base-content/60">研究沿用所选 Agent 的授权工具，会消耗模型和搜索额度。</p>
                    <p v-if="status.nextRunAt" class="text-xs text-base-content/60">下一次执行：{{datetime(status.nextRunAt,status.settings.timeZone)}}</p>
                    <p v-if="status.blockedReason&&status.blockedReason!=='Choose interests before the plan can run.'" class="text-xs text-warning">{{status.blockedReason}}</p>
                </section>
                <div v-if="canManage&&tab!=='sources'" class="flex flex-wrap items-center justify-end gap-2" data-testid="feed-save"><p class="text-xs text-base-content/60">输入框、开关与复选框的改动都在点「保存设置」后生效。</p><button type="button" class="btn btn-primary btn-sm" :disabled="!canSave" @click="save">保存设置</button><p v-if="saveError" role="alert" class="w-full text-right text-xs text-error">{{saveError}}</p></div>
                <section v-if="tab==='daily'" class="flex flex-col gap-2" data-testid="feed-run-state">
                    <h3 class="font-semibold">运行状态</h3>
                    <p>{{status.activeRun?.trigger==="recommend"?'正在推荐来源…':status.activeRun?"正在更新动态…":runSummary(status.lastRun)}}</p>
                    <p v-if="status.lastRun?.message" class="text-xs text-base-content/70 break-words">{{status.lastRun.message}}</p>
                    <p v-if="status.lastSuccessAt" class="text-xs text-base-content/60">上次成功：{{datetime(status.lastSuccessAt,status.settings.timeZone)}}</p>
                    <div v-if="canManage" class="flex flex-wrap gap-2">
                        <button type="button" class="btn btn-sm btn-primary" :disabled="busy||!!status.activeRun||!Number.isSafeInteger(status.settingsVersion)||!canResearch(status)" @click="runNow">更新动态</button>
                        <button v-if="status.activeRun" type="button" class="btn btn-sm btn-ghost" :disabled="busy" @click="cancel">取消本次更新</button>
                    </div>
                </section>
                <section v-if="tab==='daily'" class="flex flex-col gap-3" data-testid="feed-cleanup">
                    <h3 class="flex items-center gap-2 font-semibold"><TrashIcon class="w-4 h-4"/>会话管理</h3>
                    <p class="text-xs leading-relaxed text-base-content/70">清理动态自己创建的旧会话，移入回收站，不会清空已发布动态、收藏、兴趣和每日计划。不会清理普通聊天或其他扩展会话。</p>
                    <p v-if="status.activeRun" class="text-xs text-warning">正在更新，请等本轮结束后再清理。</p>
                    <p v-if="cleanupResult" class="text-xs" role="status">已移入回收站 {{cleanupResult.removed}} 个，跳过 {{cleanupResult.skipped}} 个，失败 {{cleanupResult.failed}} 个。{{cleanupResult.status.settings.enabled?"每日计划已保留。":"每日更新仍为暂停。"}}</p>
                    <div><button type="button" class="btn btn-sm btn-outline btn-error" :disabled="!canManage||busy||!!status.activeRun" @click="cleanup">清理所有动态会话</button></div>
                </section>
            </template>
        </div>
        <div v-else class="flex flex-col gap-4" data-testid="feed-history">
            <div v-if="loadingRuns&&!runsLoaded" class="py-10 text-center"><span class="loading loading-spinner loading-sm"/></div>
            <p v-else-if="runsError" role="alert" class="text-error">{{runsError}} <button type="button" class="link" @click="history">重试</button></p>
            <p v-else-if="!runs.length" class="py-12 text-center text-base-content/60">暂无运行记录</p>
            <article v-for="r in runs" :key="r.id" class="flex flex-col gap-1" data-testid="feed-run-row">
                <div class="flex flex-wrap items-center justify-between gap-2"><strong>{{r.trigger==="recommend"?'来源推荐':r.trigger==="scheduled"?"每日更新":"手动更新"}} · {{runLabels[r.status]??"状态未确认"}}</strong><span class="text-xs text-base-content/60">{{datetime(r.startedAt,status?.settings.timeZone)}}</span></div>
                <p class="text-xs text-base-content/80">{{runSummary(r)}}</p>
                <p v-if="r.message" class="text-xs text-base-content/70 break-words">{{r.message}}</p>
                <p v-if="r.finishedAt" class="text-xs text-base-content/50">结束 {{datetime(r.finishedAt,status?.settings.timeZone)}}</p>
            </article>
        </div>
    </div>
</template>
