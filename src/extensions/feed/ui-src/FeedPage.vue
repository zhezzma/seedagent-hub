<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { ArrowPathIcon, AdjustmentsHorizontalIcon, HeartIcon, ChatBubbleOvalLeftIcon, InformationCircleIcon as InformationCircleOutlineIcon, XMarkIcon, ChevronDownIcon, EllipsisHorizontalIcon } from "@heroicons/vue/24/outline";
import { InformationCircleIcon as InformationCircleSolidIcon, HeartIcon as HeartSolidIcon } from "@heroicons/vue/24/solid";
import { useHostContext } from "@seedagent/sdk/ui";
import FeedImage from "./FeedImage.vue";
import { presentPosts } from "./presentation";
import { appendPosts, reloadPostRange, partitionRefresh } from "./paging";
import { EVENT, get, put, post, del, publicationDate, relativeTime, safeHttps, runSummary, type FeedChanged, type FeedStatus, type FeedPost, type PostPage } from "./api";
const props=defineProps<{routeActive?:boolean;headerTarget?:string}>();
const ctx=useHostContext(),gateway=ctx.api.getBaseUrl();
const status=ref<FeedStatus>(),posts=ref<FeedPost[]>([]),nextCursor=ref<string|null>(null),onlySaved=ref(false);
const loadingPosts=ref(true),loadingMore=ref(false),refreshing=ref(false),busy=ref(false),fail=ref(""),postsFail=ref(""),pendingNew=ref<FeedPost[]>([]);
const favoriteBusy=ref(new Set<string>());
let restored=false;
const scroller=ref<HTMLElement>(),readingDialog=ref<HTMLDialogElement>();
const now=ref(Date.now());
const active=computed(()=>props.routeActive!==false);
const canManage=computed(()=>status.value?.canManage===true);
const currentRun=computed(()=>status.value?.activeRun??null);
const headerReady=computed(()=>Boolean(props.headerTarget&&ctx.ui.hasHeaderSlot()));
const theme=ref(ctx.env.get().theme);
const expanded=ref(new Set<string>()),infoOpen=ref(new Set<string>()),menuFor=ref<string|null>(null);
const entries=computed(()=>presentPosts(posts.value,expanded.value));
function toggleSummary(id:string){
    if(expanded.value.has(id))expanded.value.delete(id);
    else expanded.value.add(id);
}
function toggleInfo(id:string){
    if(infoOpen.value.has(id))infoOpen.value.delete(id);
    else infoOpen.value.add(id);
}
function toggleMenu(id:string){menuFor.value=menuFor.value===id?null:id;}
function closeMenu(){menuFor.value=null;}
let disposed=false,seq=0,postSeq=0;let interval:ReturnType<typeof setInterval>|undefined;
let offEvent:(()=>void)|undefined,offEnv:(()=>void)|undefined;
const current=()=>!disposed&&active.value&&ctx.api.getBaseUrl()===gateway;
const scrollKey="feed.scroll-top";
function rememberScroll(){if(reading.value.retainPosition&&scroller.value)ctx.shared.set(scrollKey,scroller.value.scrollTop);else ctx.shared.delete(scrollKey);}
const readingKey="seedcode.feed.reading.v1";
interface Reading {fontSize:"small"|"normal"|"large";spacing:"normal"|"tight";pictures:boolean;retainPosition:boolean}
const defaults:Reading={fontSize:"normal",spacing:"normal",pictures:true,retainPosition:true};
function readReading():Reading{
    try{const r=JSON.parse(localStorage.getItem(readingKey)??"null");return {fontSize:["small","normal","large"].includes(r?.fontSize)?r.fontSize:defaults.fontSize,spacing:r?.spacing==="tight"?"tight":"normal",pictures:typeof r?.pictures==="boolean"?r.pictures:true,retainPosition:typeof r?.retainPosition==="boolean"?r.retainPosition:true};}catch{return {...defaults};}
}
const reading=ref(readReading()),readingDraft=ref<Reading>({...reading.value});
function openReading(){readingDraft.value={...reading.value};readingDialog.value?.showModal();}
function saveReading(){reading.value={...readingDraft.value};try{localStorage.setItem(readingKey,JSON.stringify(reading.value));}catch{}readingDialog.value?.close();}
async function refreshStatus(){
    const ticket=++seq;
    try{const result=await get<FeedStatus>(ctx,"/status");if(!current()||ticket!==seq)return;status.value=result;fail.value="";return result;}
    catch{if(current()&&ticket===seq)fail.value="无法读取动态状态，请刷新重试。";}
}
function query(after?:string|null){const q=new URLSearchParams({limit:"20"});if(onlySaved.value)q.set("favorite","true");if(after)q.set("before",after);return "/posts?"+q.toString();}
async function loadPosts(mode:"replace"|"refresh"|"more"="replace"){
    if(mode==="more"&&(!nextCursor.value||loadingMore.value))return;
    const ticket=++postSeq,filter=onlySaved.value;
    const alive=()=>current()&&ticket===postSeq&&filter===onlySaved.value;
    if(mode==="more"||(mode==="refresh"&&posts.value.length))loadingMore.value=true;
    else if(mode==="replace")loadingPosts.value=true;
    try{
        const fetchPage=(cursor:string|null)=>get<PostPage>(ctx,query(cursor));
        const previous=posts.value;
        // Re-read the entire already loaded range, not just the first page; otherwise a
        // deleted or un-favorited old post can remain visible indefinitely.
        const data=mode==="refresh"&&previous.length
            ? await reloadPostRange(previous,pendingNew.value,fetchPage,alive)
            : await fetchPage(mode==="more"?nextCursor.value:null);
        if(!data||!alive())return;
        postsFail.value="";
        if(mode==="more")posts.value=appendPosts(posts.value,data.posts);
        else if(mode==="refresh"&&previous.length){
            const container=scroller.value;
            const hold=(container?.scrollTop??0)>40||pendingNew.value.length>0;
            const next=partitionRefresh(data.posts,posts.value,hold);
            const anchor=container&&hold?readingAnchor(container,new Set(next.posts.map(p=>p.id))):undefined;
            posts.value=next.posts;
            pendingNew.value=next.pending;
            nextCursor.value=data.nextCursor;
            await nextTick();
            if(anchor&&container&&alive())restoreAnchor(container,anchor);
        }else{
            posts.value=data.posts;pendingNew.value=[];
            if(!restored){restored=true;await nextTick();const y=ctx.shared.get(scrollKey);if(alive()&&reading.value.retainPosition&&typeof y==="number"&&y>=0)scroller.value?.scrollTo({top:y});}
        }
        if(alive())nextCursor.value=data.nextCursor;
    }catch{if(alive())postsFail.value="动态暂时无法读取，请重试。";}
    finally{if(alive()){loadingPosts.value=false;loadingMore.value=false;}}
}
// Anchor the current reading position to a surviving visible post, even when
// inserts/deletions or the pending-new banner shift the preceding rows.
function readingAnchor(container:HTMLElement,ids:ReadonlySet<string>){
    const top=container.getBoundingClientRect().top;
    for(const el of container.querySelectorAll<HTMLElement>("[data-post-id]")){
        const rect=el.getBoundingClientRect(),id=el.dataset.postId;
        if(id&&rect.bottom>top&&ids.has(id))return {id,offset:rect.top-top};
    }
}
function restoreAnchor(container:HTMLElement,anchor:{id:string;offset:number}){
    const el=Array.from(container.querySelectorAll<HTMLElement>("[data-post-id]")).find(e=>e.dataset.postId===anchor.id);
    if(el)container.scrollTop+=el.getBoundingClientRect().top-container.getBoundingClientRect().top-anchor.offset;
}
function showNew(){
    if(!pendingNew.value.length)return;
    posts.value=appendPosts(pendingNew.value,posts.value);pendingNew.value=[];
    scroller.value?.scrollTo({top:0,behavior:"smooth"});
}
function toggleSaved(){onlySaved.value=!onlySaved.value;pendingNew.value=[];nextCursor.value=null;posts.value=[];scroller.value?.scrollTo({top:0});void loadPosts();}
async function invalidate(postsChanged=false){
    if(!current())return;
    if(postsChanged)void loadPosts("refresh");
    const before=status.value;
    const previous=before?.lastRun;
    const latest=(await refreshStatus())?.lastRun;
    // A polling or status event may observe a finished run after the publish event
    // was missed. Do not re-read pages for an ordinary settings/running update.
    if(!postsChanged&&before&&latest&&latest.publishedCount>0&&(latest.id!==previous?.id||latest.status!==previous?.status))void loadPosts("refresh");
}
function startTimer(){if(interval)return;interval=setInterval(()=>{now.value=Date.now();if(currentRun.value&&current())void invalidate();},2500);}
function stopTimer(){clearInterval(interval);interval=undefined;}
async function refreshPage(){
    if(refreshing.value)return;
    refreshing.value=true;
    try{await Promise.all([refreshStatus(),loadPosts("refresh")]);}
    finally{refreshing.value=false;}
}
async function cancelRun(){
    if(!currentRun.value||busy.value||!canManage.value)return;busy.value=true;
    try{const result=await post<FeedStatus>(ctx,"/cancel");if(current())status.value=result;}
    catch{if(current()){ctx.ui.toast.error("取消未确认，请刷新查看状态。");await refreshStatus();}}
    finally{busy.value=false;}
}
async function favorite(item:FeedPost){
    if(!canManage.value||favoriteBusy.value.has(item.id))return;
    favoriteBusy.value=new Set([...favoriteBusy.value,item.id]);
    try{const result=await put<{post:FeedPost}>(ctx,"/posts/"+encodeURIComponent(item.id)+"/favorite",{favorite:!item.favorite});if(!current())return;
        posts.value=posts.value.map(p=>p.id===item.id?result.post:p).filter(p=>!onlySaved.value||p.favorite);
        pendingNew.value=pendingNew.value.map(p=>p.id===item.id?result.post:p).filter(p=>!onlySaved.value||p.favorite);
    }catch{if(current())ctx.ui.toast.error("收藏未保存，请重试。");}
    finally{const copy=new Set(favoriteBusy.value);copy.delete(item.id);favoriteBusy.value=copy;}
}
function openSource(item:FeedPost){const url=safeHttps(item.url);if(url)ctx.ui.openExternalLink(url);else ctx.ui.toast.warning("原文地址暂不可用。");}
async function removePost(item:FeedPost){
    if(!canManage.value)return;
    if(!await ctx.ui.confirm({title:"删除这条动态？",message:"删除后将从动态列表移除。",confirmText:"删除",danger:true}))return;
    try{await del<{deleted:boolean}>(ctx,"/posts/"+encodeURIComponent(item.id));if(!current())return;
        posts.value=posts.value.filter(p=>p.id!==item.id);
        pendingNew.value=pendingNew.value.filter(p=>p.id!==item.id);
    }catch{if(current())ctx.ui.toast.error("删除未确认，请重试。");}
}
function discuss(item:FeedPost){
    const text=["动态标题："+item.title,"正文："+item.summary,"推荐理由："+item.reason,"出处："+item.source,"原文链接："+item.url,"原文时间："+publicationDate(item,status.value?.settings.timeZone),"","我的问题："].join("\n");
    ctx.ui.navigate("/new");ctx.input.fillInput(text);
}
function initial(){void refreshStatus();void loadPosts("refresh");startTimer();}
watch(active,async value=>{if(value){initial();if(!reading.value.retainPosition){await nextTick();scroller.value?.scrollTo({top:0});}}else{rememberScroll();stopTimer();seq++;postSeq++;readingDialog.value?.close();}});
onMounted(()=>{
    offEvent=ctx.events.on<FeedChanged>(EVENT,event=>{if(current())void invalidate(event.postsChanged);},{replay:false});
    offEnv=ctx.env.onChange(env=>{theme.value=env.theme;});
    document.addEventListener("click",closeMenu);
    if(active.value)initial();
});
onBeforeUnmount(()=>{rememberScroll();disposed=true;stopTimer();offEvent?.();offEnv?.();document.removeEventListener("click",closeMenu);readingDialog.value?.close();});
</script>
<template>
    <div ref="scroller" class="feed-surface flex-1 min-h-0 overflow-y-auto" :class="{'feed-dark':theme==='dark'}" data-testid="feed-page">
        <Teleport v-if="active" :to="headerReady?headerTarget!:'body'" :disabled="!headerReady">
            <div class="feed-tools" :class="{'tools-inline':!headerReady}" data-testid="feed-tools">
                <button type="button" class="btn btn-ghost btn-circle btn-xs text-base-content" :aria-pressed="onlySaved" aria-label="收藏" :title="onlySaved?'返回全部动态':'收藏'" @click="toggleSaved"><HeartSolidIcon v-if="onlySaved" class="w-5 h-5 is-selected"/><HeartIcon v-else class="w-5 h-5"/></button>
                <button type="button" class="btn btn-ghost btn-circle btn-xs text-base-content" aria-label="刷新" title="刷新" :disabled="refreshing" @click="refreshPage"><ArrowPathIcon class="w-5 h-5" :class="{'animate-spin':refreshing}"/></button>
                <button type="button" class="btn btn-ghost btn-circle btn-xs text-base-content" aria-label="阅读设置" title="阅读设置" @click="openReading"><AdjustmentsHorizontalIcon class="w-5 h-5"/></button>
            </div>
        </Teleport>
        <div class="feed-column" :class="['font-'+reading.fontSize,{'tight':reading.spacing==='tight'}]">
            <p v-if="fail" role="alert" class="text-sm text-error mt-3">{{fail}} <button class="link" @click="refreshStatus">重试</button></p>
            <div v-if="!onlySaved&&(currentRun||status?.lastRun)" class="statusline" :class="{'is-running':!!currentRun}" data-testid="feed-status-summary" aria-live="polite">
                <template v-if="currentRun">
                    <span class="loading loading-spinner loading-xs"/>
                    <span>正在更新动态…</span>
                    <button v-if="canManage" type="button" class="status-cancel" :disabled="busy" aria-label="取消更新" title="取消更新" @click="cancelRun"><XMarkIcon class="w-4 h-4"/></button>
                </template>
                <span v-else>{{runSummary(status?.lastRun)}}</span>
            </div>
            <button v-if="pendingNew.length" class="btn btn-sm btn-outline my-3 w-full" @click="showNew">有新动态 · 点击查看</button>
            <div v-if="loadingPosts" class="text-center py-14"><span class="loading loading-spinner"/></div>
            <p v-else-if="postsFail" role="alert" class="py-8 text-center text-base-content/70">{{postsFail}} <button class="link" @click="loadPosts('refresh')">重试</button></p>
            <div v-else-if="!posts.length" class="empty">
                <p class="font-medium">{{onlySaved?"暂无收藏":"暂无动态"}}</p>
                <p class="text-sm mt-2 opacity-70">{{onlySaved?"收藏后可在这里查看。":status?.settings.interests?"点刷新可查看最新动态；更新动态请在扩展设置页操作。":canManage?"请在 Feed 扩展设置中填写兴趣。":"等待所有者配置兴趣。"}}</p>
                <button v-if="!onlySaved&&canManage&&status?.settings.interests" class="btn btn-sm mt-4" @click="refreshPage">刷新</button>
            </div>
            <div v-if="posts.length" data-testid="feed-post-list">
                <article v-for="{item,url,icon,color,shortened,copy} in entries" :key="item.id" class="feed-post" :data-post-id="item.id">
                    <span class="source-mark" :style="{backgroundColor:color}" aria-hidden="true"><component :is="icon" class="w-6 h-6"/></span>
                    <div class="min-w-0">
                        <h2 class="post-title">{{item.title}}</h2>
                        <p class="post-copy">{{copy}}<button v-if="shortened" type="button" class="expand-link" :aria-expanded="expanded.has(item.id)" @click="toggleSummary(item.id)">{{expanded.has(item.id)?'收起':'展开'}}</button></p>
                        <FeedImage v-if="active&&reading.pictures&&item.images?.length" :id="item.id" :images="item.images" />
                        <section v-if="infoOpen.has(item.id)" class="post-reason" data-testid="feed-post-reason">
                            <div class="reason-head">
                                <h3 class="reason-title">为何我创建这篇帖子</h3>
                                <div class="more-menu">
                                    <button type="button" class="more-button" aria-label="更多" title="更多" :aria-expanded="menuFor===item.id" @click.stop="toggleMenu(item.id)"><EllipsisHorizontalIcon class="w-5 h-5"/></button>
                                    <div v-if="menuFor===item.id" class="more-pop">
                                        <button type="button" :disabled="!url" @click="openSource(item)">原文</button>
                                        <button v-if="canManage" type="button" class="danger" @click="removePost(item)">删除</button>
                                    </div>
                                </div>
                            </div>
                            <p class="reason-text">{{item.reason||"没有提供额外推荐理由。"}}</p>
                            <p class="reason-date">{{publicationDate(item,status?.settings.timeZone)}}</p>
                        </section>
                        <div class="post-actions">
                            <button type="button" class="post-action" aria-label="收藏这条动态" :aria-pressed="item.favorite" :disabled="!canManage||favoriteBusy.has(item.id)" @click="favorite(item)"><HeartSolidIcon v-if="item.favorite" class="w-5 h-5 is-selected"/><HeartIcon v-else class="w-5 h-5"/></button>
                            <button type="button" class="post-action discuss-action" @click="discuss(item)"><ChatBubbleOvalLeftIcon class="w-5 h-5"/>讨论</button>
                            <time class="post-time">{{relativeTime(item.collectedAt,now)}}</time>
                            <button type="button" class="post-action" aria-label="推荐理由" :aria-expanded="infoOpen.has(item.id)" @click="toggleInfo(item.id)"><component :is="infoOpen.has(item.id)?InformationCircleSolidIcon:InformationCircleOutlineIcon" class="w-5 h-5"/></button>
                        </div>
                    </div>
                </article>
                <button v-if="nextCursor" class="btn btn-ghost btn-sm w-full mt-4" :disabled="loadingMore" @click="loadPosts('more')"><span v-if="loadingMore" class="loading loading-spinner loading-xs"/><ChevronDownIcon v-else class="w-4 h-4"/>加载更多</button>
            </div>
        </div>
        <dialog ref="readingDialog" class="feed-dialog bg-base-100 text-base-content shadow-xl" @cancel.prevent="readingDialog?.close()">
            <div class="flex items-center justify-between"><h2 class="font-semibold text-lg">阅读设置</h2><button class="btn btn-ghost btn-sm btn-circle" aria-label="关闭" @click="readingDialog?.close()"><XMarkIcon class="w-5 h-5"/></button></div>
            <p class="text-sm opacity-60 py-2">只影响当前设备的阅读体验。</p>
            <label class="setting-row"><span class="shrink-0 whitespace-nowrap">字号</span><select v-model="readingDraft.fontSize" aria-label="字号" class="select select-sm select-bordered w-32 shrink-0"><option value="small">小</option><option value="normal">标准</option><option value="large">大</option></select></label>
            <label class="setting-row"><span class="shrink-0 whitespace-nowrap">间距</span><select v-model="readingDraft.spacing" aria-label="间距" class="select select-sm select-bordered w-32 shrink-0"><option value="normal">舒适</option><option value="tight">紧凑</option></select></label>
            <label class="setting-row"><span class="shrink-0 whitespace-nowrap">显示配图</span><input v-model="readingDraft.pictures" type="checkbox" class="toggle toggle-sm shrink-0"/></label>
            <label class="setting-row"><span class="shrink-0 whitespace-nowrap">返回保留阅读位置</span><input v-model="readingDraft.retainPosition" type="checkbox" class="toggle toggle-sm shrink-0"/></label>
            <div class="flex justify-end mt-4"><button class="btn btn-sm btn-primary" @click="saveReading">完成</button></div>
        </dialog>
    </div>
</template>
<style scoped>
.feed-surface{--feed-bg:var(--color-base-100);--feed-ink:var(--color-base-content);--feed-muted:color-mix(in srgb,var(--feed-ink) 62%,var(--feed-bg));--feed-pill:color-mix(in srgb,var(--feed-ink) 8%,var(--feed-bg));--feed-link:#075dbc;background:var(--feed-bg);color:var(--feed-ink);}
.feed-dark{--feed-bg:#080808;--feed-ink:#f5f5f5;--feed-pill:#202020;--feed-link:#50a5ff;}
.feed-column{--feed-gutter:24px;width:100%;max-width:740px;margin:0 auto;padding:12px var(--feed-gutter) 34px;overflow-wrap:anywhere;}
.feed-tools{display:contents;}
.tools-inline{display:flex;align-items:center;justify-content:flex-end;gap:2px;padding:8px 16px 0;}
.post-action:disabled{opacity:.46;cursor:default;}
.post-action:focus{outline:none;}
.statusline{display:flex;align-items:center;gap:8px;min-height:18px;margin:8px 0 0;color:var(--feed-muted);font-size:12px;line-height:1.35;}
.statusline.is-running{justify-content:center;}
.status-cancel{display:inline-grid;place-items:center;width:22px;height:22px;border-radius:999px;color:inherit;opacity:.75;}
.status-cancel:hover{opacity:1;background:color-mix(in srgb,var(--feed-ink) 10%,transparent);}
.status-cancel:disabled{opacity:.4;}
.feed-post{display:grid;grid-template-columns:42px minmax(0,1fr);gap:14px;padding:20px 0 12px;border-bottom:1px solid color-mix(in srgb,var(--feed-ink) 13%,transparent);}
.source-mark{display:grid;place-items:center;width:38px;height:38px;margin-top:2px;border-radius:12px;color:#f5f5f5;}
.post-title{margin:0 0 4px;font-size:19px;font-weight:720;line-height:1.27;}
.post-copy{font-size:17px;line-height:1.42;white-space:pre-wrap;}
.expand-link{margin-inline-start:.4em;white-space:nowrap;color:var(--feed-link);text-decoration:underline;text-underline-offset:2px;}
.post-reason{margin-top:10px;padding-top:10px;border-top:1px solid color-mix(in srgb,var(--feed-ink) 13%,transparent);display:flex;flex-direction:column;gap:6px;}
.reason-head{display:flex;align-items:center;justify-content:space-between;gap:8px;}
.reason-title{margin:0;font-size:15px;font-weight:700;line-height:1.35;}
.reason-text{margin:0;font-size:15px;line-height:1.55;color:var(--feed-muted);}
.reason-date{margin:0;font-size:13px;color:var(--feed-muted);opacity:.85;}
.more-menu{position:relative;flex:none;}
.more-button{display:grid;place-items:center;width:32px;height:32px;border-radius:999px;cursor:pointer;color:var(--feed-muted);}
.more-button:focus{outline:none;}
.more-button:hover{background:color-mix(in srgb,var(--feed-ink) 10%,transparent);}
.more-pop{position:absolute;right:0;top:34px;z-index:5;min-width:104px;padding:4px;display:flex;flex-direction:column;gap:2px;border-radius:10px;border:1px solid color-mix(in srgb,var(--feed-ink) 16%,transparent);background:var(--feed-bg);box-shadow:0 6px 18px #0003;}
.more-pop button{padding:7px 10px;border-radius:6px;text-align:left;font-size:13px;color:var(--feed-ink);}
.more-pop button:hover{background:var(--feed-pill);}
.more-pop button:disabled{opacity:.45;}
.more-pop button.danger{color:#d33a3a;}
.post-actions{display:flex;align-items:center;gap:4px;margin-top:7px;}
.post-action{display:flex;flex:none;align-items:center;justify-content:center;gap:6px;min-width:34px;min-height:40px;border-radius:10px;}
.post-action:first-child{justify-content:flex-start;}
.post-action:last-child{justify-content:flex-end;}
.discuss-action{padding-inline:5px;font-size:14px;font-weight:650;white-space:nowrap;}
.post-time{margin-inline-start:auto;font-size:12px;line-height:1.2;text-align:end;color:var(--feed-muted);}
.is-selected{color:#e5484d !important;}
.empty{text-align:center;padding:64px 4px;color:var(--feed-muted);}
.font-small .post-copy{font-size:15px}.font-small .post-title{font-size:17px}
.font-large .post-copy{font-size:19px}.font-large .post-title{font-size:22px}
.tight .feed-post{padding-block:14px 7px}.tight .post-copy{line-height:1.34}
.feed-dialog{box-sizing:border-box;width:min(460px,calc(100vw - 32px));max-height:90dvh;overflow:auto;border-radius:18px;padding:20px;margin:auto;border:1px solid var(--color-base-300);}
.feed-dialog::backdrop{background:#0009;}
.setting-row{display:flex;align-items:center;justify-content:space-between;gap:16px;padding:12px 0;border-top:1px solid var(--color-base-300);font-size:14px;}
@media(max-width:600px){
    .feed-column{--feed-gutter:16px;padding-top:10px;}
    .feed-post{grid-template-columns:40px minmax(0,1fr);gap:14px;margin-inline:calc(-1 * var(--feed-gutter));padding-inline:var(--feed-gutter);}
    .post-title{font-size:18px;}
    .feed-dialog{padding:16px;}
}
</style>
