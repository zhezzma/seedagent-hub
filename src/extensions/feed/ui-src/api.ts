import type { ExtensionHostContext } from "@seedagent/sdk/ui";
import { canonicalSourceUrl, type FeedSettings, type FeedSource, type SourceItem, type FeedPost } from "../types";
export type { FeedSettings, FeedSource, SourceItem, FeedPost };
export type RunState="claimed"|"running"|"success"|"no-results"|"partial"|"failed"|"cancelled";
export interface ModelGroup { provider:string; models:{id:string;name:string}[]; }
export interface FeedRun { id:string; status:RunState; trigger:"manual"|"scheduled"|"recommend"; startedAt:number; finishedAt:number|null; publishedCount:number; message?:string; }
export interface FeedAgent { id:string; name:string; searchAvailable?:boolean; }
export interface RecommendationStatus { run:FeedRun|null; sources:FeedSource[]; stale:boolean; }
export interface FeedStatus { focusTopics?:string[]; recommendation?:RecommendationStatus; settings:FeedSettings; defaultResearchPrompt?:string; settingsVersion?:number; activeRun:FeedRun|null; lastRun:FeedRun|null; nextRunAt:number|null; lastSuccessAt:number|null; agents:FeedAgent[]; blockedReason?:string; canManage:boolean; searchAvailable:boolean; }
export interface PostPage { posts:FeedPost[]; nextCursor:string|null; }
export interface CleanupPreview { count:number; agents:{id:string;name:string;count:number}[]; skipped:{sessionId:string;reason:string}[]; confirmation:string; }
export interface CleanupResult { removed:number; skipped:number; failed:number; status:FeedStatus; }
export const EVENT="ext.feed_changed" as const;
export type FeedChanged={changed:true;postsChanged:boolean};
export function canResearch(status:FeedStatus|undefined):boolean{
    return !!status&&status.agents.some(a=>a.id===status.settings.agentId)&&
        (status.settings.sources.some(source=>source.enabled)||(status.searchAvailable&&(status.settings.autoFocus||!!status.settings.interests.trim())));
}
export const runLabels:Record<RunState,string>={claimed:"等待唤醒",running:"正在更新",success:"更新完成","no-results":"没有新动态",partial:"部分完成",failed:"更新失败",cancelled:"已取消"};
export function get<T>(ctx:ExtensionHostContext,path:string){return ctx.api.ext<T>(path,{silent:true});}
export function put<T>(ctx:ExtensionHostContext,path:string,body:unknown){return ctx.api.ext<T>(path,{method:"PUT",body,silent:true});}
export function post<T>(ctx:ExtensionHostContext,path:string,body:unknown={}){return ctx.api.ext<T>(path,{method:"POST",body,silent:true});}
export function del<T>(ctx:ExtensionHostContext,path:string){return ctx.api.ext<T>(path,{method:"DELETE",silent:true});}
export function datetime(value:number|null|undefined,timeZone?:string):string{
    if(typeof value!=="number"||!Number.isFinite(value))return "未知";
    try{return new Intl.DateTimeFormat("zh-CN",{year:"numeric",month:"2-digit",day:"2-digit",hour:"2-digit",minute:"2-digit",hour12:false,...(timeZone?{timeZone}:{})}).format(new Date(value));}catch{return "未知";}
}
export function publicationDate(item:Pick<FeedPost,"publishedAt"|"dateOnly">,timeZone?:string):string {
    if(item.dateOnly&&item.publishedAt!==null)return new Date(item.publishedAt).toISOString().slice(0,10);
    return datetime(item.publishedAt,timeZone);
}
export function relativeTime(value:number,now=Date.now()):string{
    const delta=now-value;
    if(!Number.isFinite(delta)||delta<0)return datetime(value);
    const minutes=Math.floor(delta/60000);
    if(minutes<1)return "刚刚";if(minutes<60)return minutes+" 分钟前";
    const hours=Math.floor(minutes/60);if(hours<24)return hours+" 小时前";
    const days=Math.floor(hours/24);if(days<7)return days+" 天前";return datetime(value);
}
export function safeHttps(raw:string|undefined):string|undefined{
    if(!raw)return;
    try{const u=new URL(raw);if(u.protocol==="https:"&&!u.username&&!u.password)return u.href;}catch{}
}
export function sourceUrlIdentity(raw:string):string|undefined{
    const url=safeHttps(raw);
    if(url)return canonicalSourceUrl(new URL(url));
}
export function runSummary(run:FeedRun|null|undefined):string{
    if(run?.trigger==="recommend"){return run.status==="success"?"来源推荐完成":run.status==="no-results"?"没有可验证的推荐来源":runLabels[run.status];}
    if(!run)return "尚未更新";
    if(run.status==="no-results")return "本次没有符合条件的新动态";
    if(run.status==="success")return "新增 "+run.publishedCount+" 条动态";
    if(run.status==="partial")return "新增 "+run.publishedCount+" 条，部分方向未完成";
    return runLabels[run.status]??"状态未确认";
}
export function modelDescription(model:string|null|undefined):string{
    return model ? "指定模型「"+model+"」" : "默认模型";
}
/** Server settings reasons are stable English strings; show them in Chinese and keep unknown reasons verbatim. */
const SETTINGS_FAILURES:Record<string,string>={
    "Choose an Agent before enabling.":"请先选择研究 Agent。","Agent unavailable":"所选研究 Agent 不可用。","Feed settings changed; refresh before saving.":"设置已在其他设备上变更，已刷新，请重试。",
    "Search is unavailable; enable a source.":"搜索不可用，请先启用订阅来源。","Feed Agent default model unavailable":"研究 Agent 的默认模型不可用。","Owner required":"只有所有者可以修改设置。","Failed to fetch":"网络错误，请检查连接后重试。",
};
export function settingsFailure(error:unknown,fallback:string):string{
    const message=error instanceof Error?error.message:"";
    return SETTINGS_FAILURES[message]??(message||fallback);
}
export function researchConfirm(ctx:ExtensionHostContext,status:FeedStatus,agentId:string|null,scheduled=false,model=status.settings.model){
    const name=status.agents.find(a=>a.id===agentId)?.name;
    if(!name)return Promise.resolve(false);
    const execution="由「"+name+"」使用"+modelDescription(model)+"和已授权搜索工具";
    return ctx.ui.confirm({title:scheduled?"启用每日更新？":"立即更新动态？",message:scheduled?(execution+"按计划联网研究，会消耗模型和搜索额度。保存计划不会立即联网。"):("本轮"+execution+"联网研究，会消耗模型和搜索额度。"),confirmText:scheduled?"启用计划":"开始更新"});
}
