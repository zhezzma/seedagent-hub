<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref } from "vue";
import { useHostContext } from "@seedagent/sdk/ui";
import { datetime, post, safeHttps, sourceUrlIdentity, type FeedSource, type SourceItem, type FeedRun, type RecommendationStatus } from "./api";
import type { SourcePage } from "../types";

const props=defineProps<{sources:FeedSource[];disabled:boolean;canRecommend:boolean;timeZone:string;version?:number;activeRun:FeedRun|null;recommendation?:RecommendationStatus;saveSources:(sources:FeedSource[])=>Promise<boolean>}>();
const emit=defineEmits<{refresh:[];cancel:[]}>();
const ctx=useHostContext(),gateway=ctx.api.getBaseUrl();
const kinds={rss:"RSS / Atom",ai:"AI 网页"} as const;
const MAX_SOURCES=12;
type Preview = {page:SourcePage;items?:never} | {items:Pick<SourceItem,"id"|"url"|"title"|"publishedAt"|"text">[];page?:never};
const editor=ref<FeedSource|null>(null),preview=ref<Preview & {name:string}>();
const dialog=ref<HTMLDialogElement|null>(null),previewSection=ref<HTMLElement|null>(null);
const dialogTitle=computed(()=>editor.value?(props.sources.some(s=>s.id===editor.value?.id)?"编辑来源":"新增来源"):"来源预览");
const recommendations=computed(()=>props.recommendation?.sources??[]);
const loading=ref<"preview"|"recommend"|null>(null),error=ref("");
let disposed=false;
const alive=()=>!disposed&&ctx.api.getBaseUrl()===gateway;
const locked=computed(()=>props.disabled||!!loading.value);
const valid=computed(()=>{
    const item=editor.value;
    return !!item?.name.trim()&&!!safeHttps(item.target.trim())&&(item.kind==="rss"||!!item.instruction.trim());
});
const same=(a:FeedSource,b:FeedSource)=>a.kind===b.kind&&sourceUrlIdentity(a.target)===sourceUrlIdentity(b.target);
const exists=(item:FeedSource)=>props.sources.some(s=>same(s,item));
function openDialog(){if(dialog.value&&!dialog.value.open)dialog.value.showModal();}
function closeDialog(){dialog.value?.close();editor.value=null;preview.value=undefined;error.value="";}
function start(item?:FeedSource){
    if(locked.value)return;
    // getRandomValues also works on ordinary HTTP/LAN clients.
    const id=()=>Array.from(crypto.getRandomValues(new Uint8Array(16)),n=>n.toString(16).padStart(2,"0")).join("");
    editor.value=item?{...item}:{id:id(),name:"",kind:"rss",target:"",enabled:true,lastSuccessAt:null};
    error.value="";preview.value=undefined;openDialog();
}
function changeKind(event:Event){
    const item=editor.value,select=event.target;
    if(!item||!(select instanceof HTMLSelectElement))return;
    const base={id:item.id,name:item.name,target:"",enabled:item.enabled,lastSuccessAt:null};
    if(select.value==="ai")editor.value={...base,kind:"ai",instruction:""};
    if(select.value==="rss")editor.value={...base,kind:"rss"};
    preview.value=undefined;error.value="";
}
function prepared(item:FeedSource):FeedSource{
    const fields={name:item.name.trim(),target:item.target.trim()};
    return item.kind==="ai"?{...item,...fields,instruction:item.instruction.trim()}:{...item,...fields};
}
async function finish(){
    const item=editor.value;
    if(!item||!valid.value||locked.value)return;
    const next=prepared(item);
    if(props.sources.some(s=>s.id!==next.id&&same(s,next))){error.value="该来源已存在。";return;}
    const previous=props.sources.find(s=>s.id===next.id);
    if(previous&&(previous.kind!==next.kind||previous.target!==next.target||previous.instruction!==next.instruction))next.lastSuccessAt=null;
    if(!previous&&props.sources.length>=MAX_SOURCES)return;
    if(!await props.saveSources(previous?props.sources.map(s=>s.id===next.id?next:s):[...props.sources,next])){error.value="来源保存失败，请刷新后重试。";return;}
    closeDialog();
}
function toggle(item:FeedSource){void props.saveSources(props.sources.map(s=>s.id===item.id?{...s,enabled:!s.enabled}:s));}
function remove(item:FeedSource){
    void props.saveSources(props.sources.filter(s=>s.id!==item.id)).then(saved=>{if(saved&&editor.value?.id===item.id)closeDialog();});
}
async function previewSource(item:FeedSource){
    if(locked.value)return;
    const source=prepared(item);
    loading.value="preview";error.value="";preview.value={name:source.name,items:[]};openDialog();
    try{
        const result=await post<Preview>(ctx,"/sources/preview",{source});
        if(alive()){preview.value={name:source.name,...result};await nextTick();previewSection.value?.scrollIntoView({block:"nearest"});}
    }catch(cause){if(alive())error.value=cause instanceof Error?cause.message:"来源预览失败，请检查网址和类型。";}
    finally{loading.value=null;}
}
async function recommend(){
    if(locked.value||!props.canRecommend||props.activeRun||!Number.isSafeInteger(props.version))return;
    loading.value="recommend";error.value="";
    try{
        await post(ctx,"/sources/recommend",{version:props.version});
        if(alive())emit("refresh");
    }catch(cause){if(alive())error.value=cause instanceof Error?cause.message:"推荐失败，请稍后重试。";}
    finally{loading.value=null;}
}
function addRecommendation(item:FeedSource){
    if(locked.value||props.recommendation?.stale||props.sources.length>=MAX_SOURCES||exists(item))return;
    void props.saveSources([...props.sources,{...item,enabled:true,lastSuccessAt:null}]);
}
function open(item:{url:string}){const url=safeHttps(item.url);if(url)ctx.ui.openExternalLink(url);}
onBeforeUnmount(()=>{disposed=true;});
</script>

<template>
    <section class="flex flex-col gap-4 min-w-0" data-testid="feed-sources">
        <div class="flex flex-col gap-2">
            <div class="flex items-center flex-wrap justify-between gap-2"><h3 class="font-medium">推荐来源</h3><button type="button" class="btn btn-outline btn-sm" :disabled="locked||!canRecommend||!!activeRun||sources.length>=MAX_SOURCES" @click="recommend">按兴趣推荐</button></div>
            <p class="text-xs text-base-content/60">使用已保存的兴趣、Agent 和模型搜索来源。推荐不会自动添加，点击添加后立即保存。</p>
            <p v-if="!canRecommend" class="text-xs text-base-content/60">请先保存兴趣和可搜索的 Agent 设置。</p>
            <p v-if="recommendation?.run?.status==='no-results'&&!recommendations.length" role="status" class="text-xs text-base-content/60">没有找到可验证的推荐来源。</p>
            <div v-if="activeRun?.trigger==='recommend'" class="flex items-center justify-between gap-2 text-xs"><span role="status">正在后台搜索推荐来源…</span><button type="button" class="btn btn-ghost btn-xs" :disabled="locked" @click="emit('cancel')">取消</button></div>
            <p v-else-if="activeRun" role="status" class="text-xs text-base-content/60">动态正在更新，请等待完成。</p>
            <p v-if="recommendation?.run?.status==='failed'||recommendation?.run?.status==='cancelled'" role="status" class="text-xs text-warning">{{recommendation.run.status==='failed'?'推荐失败':'推荐已取消'}}{{recommendations.length?'，保留上次结果':''}}。</p>
            <p v-if="recommendation?.stale&&recommendations.length" role="status" class="text-xs text-warning">这是之前兴趣或Agent/模型的推荐，请重新推荐。</p>
            <article v-for="item in recommendations" :key="item.id" class="flex items-center justify-between gap-2 border-b border-base-300 pb-2 min-w-0" data-testid="feed-source-recommendation">
                <div class="min-w-0"><p class="font-medium break-words">{{item.name}}</p><p class="text-xs text-base-content/60 break-all">{{kinds[item.kind]}} · {{item.target}}</p><p v-if="item.kind==='ai'" class="mt-1 text-xs whitespace-pre-wrap break-words">{{item.instruction}}</p></div>
                <button type="button" class="btn btn-ghost btn-sm shrink-0" :disabled="locked||recommendation?.stale||exists(item)||sources.length>=MAX_SOURCES" @click="addRecommendation(item)">{{exists(item)?"已添加":"添加"}}</button>
            </article>
        </div>
        <div class="flex flex-wrap justify-between items-center gap-2">
            <p class="text-xs text-base-content/60">已添加 {{sources.length}} / {{MAX_SOURCES}} 个来源。每次更新都会读取已启用的来源。</p>
            <button type="button" class="btn btn-sm btn-outline" :disabled="locked||sources.length>=MAX_SOURCES" @click="start()">添加来源</button>
        </div>
        <p v-if="!sources.length&&!editor" class="py-3 text-center text-base-content/60">暂无订阅来源。仍可通过兴趣进行英文搜索。</p>
        <article v-for="item in sources" :key="item.id" class="flex flex-col gap-2 border-b border-base-300 pb-3 min-w-0" data-testid="feed-source-row">
            <div class="flex items-start gap-3 justify-between">
                <div class="min-w-0">
                    <p class="font-medium break-words">{{item.name}}</p>
                    <p class="text-xs text-base-content/60 break-all">{{kinds[item.kind]}} · {{item.target}}</p>
                    <p v-if="item.kind==='ai'" class="mt-1 text-xs text-base-content/80 break-words line-clamp-3">{{item.instruction}}</p>
                </div>
                <input type="checkbox" role="switch" :aria-label="'启用 '+item.name" class="toggle toggle-sm shrink-0" :checked="item.enabled" :disabled="locked" @change="toggle(item)"/>
            </div>
            <div class="flex flex-wrap justify-between items-center gap-1">
                <span class="text-xs text-base-content/60">{{item.lastSuccessAt===null?"尚未成功采集":"最近成功："+datetime(item.lastSuccessAt,timeZone)}}</span>
                <div class="flex gap-1"><button type="button" class="btn btn-ghost btn-xs" :disabled="locked" @click="previewSource(item)">预览</button><button type="button" class="btn btn-ghost btn-xs" :disabled="locked" @click="start(item)">编辑</button><button type="button" class="btn btn-ghost btn-xs text-error" :disabled="locked" @click="remove(item)">删除</button></div>
            </div>
        </article>
        <p v-if="loading==='recommend'" role="status" class="text-xs text-base-content/70"><span class="loading loading-spinner loading-xs mr-1"/>正在查找推荐来源</p>
        <p v-if="error&&!editor&&!preview" role="alert" class="text-xs text-error break-words">{{error}}</p>
        <dialog ref="dialog" class="source-dialog bg-base-100 text-base-content shadow-xl" :aria-label="dialogTitle" @cancel.prevent="!locked&&closeDialog()">
            <div class="flex flex-col gap-3 min-w-0">
                <div class="flex items-center justify-between gap-2"><h2 class="font-semibold text-lg">{{dialogTitle}}</h2><button type="button" class="btn btn-ghost btn-sm btn-circle" aria-label="关闭来源弹窗" :disabled="locked" @click="closeDialog">✕</button></div>
                <div v-if="editor" class="flex flex-col gap-3 min-w-0" data-testid="feed-source-editor" @input="preview=undefined; error=''">
                    <label class="flex flex-col gap-1.5">名称<input v-model="editor.name" aria-label="来源名称" class="input input-sm input-bordered w-full" maxlength="120" :disabled="locked"/></label>
                    <label class="flex flex-col gap-1.5">类型<select :value="editor.kind" aria-label="来源类型" class="select select-sm select-bordered w-full" :disabled="locked" @change="changeKind">
                        <option v-for="(label,kind) in kinds" :key="kind" :value="kind">{{label}}</option>
                    </select></label>
                    <label class="flex flex-col gap-1.5">{{editor.kind==='rss'?"订阅地址":"网页地址"}}<input v-model="editor.target" type="url" aria-label="来源地址" class="input input-sm input-bordered w-full" :placeholder="editor.kind==='rss'?'https://example.com/feed.xml':'https://github.com/trending'" :disabled="locked" maxlength="4096"/></label>
                    <p v-if="editor.target.trim()&&!safeHttps(editor.target.trim())" role="alert" class="text-xs text-error">请输入公开的 HTTPS 网址。</p>
                    <template v-if="editor.kind==='ai'">
                        <label class="flex flex-col gap-1.5">抓取说明<textarea v-model="editor.instruction" aria-label="抓取说明" class="textarea textarea-bordered w-full leading-relaxed" rows="3" maxlength="2000" :disabled="locked" placeholder="例如：从今日热门榜提取游戏开发和 AI 仓库，列出项目用途、链接和今日新增 Star。"></textarea></label>
                        <p class="text-xs text-base-content/70">每次更新都会重新读取公开网页，由 AI 按说明提取。仅支持无需登录、无需运行 JavaScript 的内容。</p>
                    </template>
                    <div class="flex flex-wrap justify-end gap-2"><button type="button" class="btn btn-ghost btn-sm" :disabled="locked" @click="closeDialog">取消</button><button type="button" class="btn btn-outline btn-sm" :disabled="locked||!valid" @click="previewSource(editor)">预览</button><button type="button" class="btn btn-primary btn-sm" :disabled="locked||!valid" @click="finish">确认来源</button></div>
                </div>
                <p v-if="loading==='preview'" role="status" class="text-xs text-base-content/70"><span class="loading loading-spinner loading-xs mr-1"/>正在读取来源…</p>
                <p v-if="error" role="alert" class="text-xs text-error break-words">{{error}}</p>
                <section v-if="preview" ref="previewSection" class="flex flex-col gap-2 rounded-lg border border-base-300 p-3 min-w-0" data-testid="feed-source-preview">
                    <div class="flex justify-between gap-2 items-center"><h3 class="font-medium break-words">预览：{{preview.name}}</h3><button type="button" v-if="editor" class="btn btn-ghost btn-xs shrink-0" :disabled="locked" @click="preview=undefined">关闭</button></div>
                    <template v-if="preview.page">
                        <p class="text-xs text-base-content/70">网页原文预览，未调用 AI。{{preview.page.truncated?'页面较长，仅显示部分内容。':''}}</p>
                        <div class="max-h-52 overflow-y-auto flex flex-col gap-2 text-sm break-words" data-testid="feed-page-preview">
                            <p v-for="(section,i) in preview.page.sections" :key="i">{{section.text}}</p>
                        </div>
                    </template>
                    <p v-else-if="!loading&&!error&&!preview.items.length" class="text-xs text-base-content/60">没有符合近期时间窗口的内容。</p>
                    <div v-for="item in preview.items" :key="item.id" class="flex flex-col gap-1 text-xs min-w-0 border-b border-base-300 pb-2">
                        <button type="button" class="text-left link break-words font-medium" @click="open(item)">{{item.title}}</button>
                        <time class="text-base-content/60">{{datetime(item.publishedAt,timeZone)}}</time>
                        <p class="line-clamp-3 break-words text-base-content/80">{{item.text}}</p>
                    </div>
                </section>
            </div>
        </dialog>
    </section>
</template>

<style scoped>
.source-dialog{box-sizing:border-box;width:min(460px,calc(100vw - 32px));max-height:90dvh;overflow:auto;border-radius:18px;padding:16px;margin:auto;border:1px solid var(--color-base-300);}
.source-dialog::backdrop{background:#0009;}
</style>
