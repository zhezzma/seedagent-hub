<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, useId, watch } from "vue";
import { ArrowPathIcon, AdjustmentsHorizontalIcon, HeartIcon, ChatBubbleOvalLeftIcon, InformationCircleIcon as InformationCircleOutlineIcon, XMarkIcon, ChevronDownIcon, EllipsisHorizontalIcon, ArrowTopRightOnSquareIcon } from "@heroicons/vue/24/outline";
import { InformationCircleIcon as InformationCircleSolidIcon, HeartIcon as HeartSolidIcon } from "@heroicons/vue/24/solid";
import { pickLocaleText, useHostContext } from "@seedagent/sdk/ui";
import { tagBarEdges, useFeedTags, wheelToTagScroll } from "./tags";
import FeedImage from "./FeedImage.vue";
import { presentPosts } from "./presentation";
import { appendPosts, approachingFeedEnd, reloadPostRange, partitionRefresh } from "./paging";
import { EVENT, get, put, post, del, publicationDate, relativeTime, safeHttps, researchConfirm, canResearch, type FeedChanged, type FeedStatus, type FeedPost, type PostPage } from "./api";
const props=defineProps<{routeActive?:boolean;headerTarget?:string}>();
const ctx=useHostContext(),gateway=ctx.api.getBaseUrl();
const status=ref<FeedStatus>(),posts=ref<FeedPost[]>([]),nextCursor=ref<string|null>(null),onlySaved=ref(false);
const loadingPosts=ref(true),loadingMore=ref(false),busy=ref(false),fail=ref(""),postsFail=ref(""),pendingNew=ref<FeedPost[]>([]);
const favoriteBusy=ref(new Set<string>());
let restored=false;
const scroller=ref<HTMLElement>(),readingDialog=ref<HTMLDialogElement>();
const now=ref(Date.now());
const active=computed(()=>props.routeActive!==false);
const canManage=computed(()=>status.value?.canManage===true);
const currentRun=computed(()=>status.value?.activeRun??null);
const canUpdate=computed(()=>canManage.value&&!busy.value&&!currentRun.value&&Number.isSafeInteger(status.value?.settingsVersion)&&canResearch(status.value));
const headerReady=computed(()=>Boolean(props.headerTarget&&ctx.ui.hasHeaderSlot()));
const env=ref(ctx.env.get());
const t=(zh:string,en:string)=>pickLocaleText(env.value.locale,{zh,en});
const expanded=ref(new Set<string>()),infoOpen=ref(new Set<string>()),menuFor=ref<string|null>(null);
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
interface Reading {fontSize:"small"|"normal"|"large";spacing:"normal"|"tight";pictures:boolean;showTags:boolean;retainPosition:boolean}
const defaults:Reading={fontSize:"normal",spacing:"normal",pictures:true,showTags:true,retainPosition:true};
function readReading():Reading{
    try{
        const r=JSON.parse(localStorage.getItem(readingKey)??"null");
        return {
            fontSize:["small","normal","large"].includes(r?.fontSize)?r.fontSize:defaults.fontSize,
            spacing:r?.spacing==="tight"?"tight":"normal",
            pictures:typeof r?.pictures==="boolean"?r.pictures:defaults.pictures,
            showTags:typeof r?.showTags==="boolean"?r.showTags:defaults.showTags,
            retainPosition:typeof r?.retainPosition==="boolean"?r.retainPosition:defaults.retainPosition,
        };
    }catch{return {...defaults};}
}
const reading=ref(readReading()),readingDraft=ref<Reading>({...reading.value});
const {tags,selectedTag,visiblePosts,today,newestDay}=useFeedTags(posts,()=>reading.value.showTags,now,()=>status.value?.settings.timeZone);
const moreFailed=ref(false);
let previousTop=0,pageView=0;
// Tag and date changes invalidate only pending appends, not an authoritative list refresh.
watch([selectedTag,today,newestDay],()=>{pageView++;});
const entries=computed(()=>presentPosts(visiblePosts.value,expanded.value));
const panelId=useId(),tagBar=ref<HTMLElement>();
const tagTabs=computed<[string,string][]>(()=>tags.value.size?[["",t("全部","All")],...tags.value]:[]);
// "left" | "right" | "both": ends of the single-row bar that still hide tabs behind an edge fade.
const tagMore=ref("");
let tagObserver:ResizeObserver|undefined;
function updateTagEdges(){
    const el=tagBar.value;
    if(!el)return;
    const {left,right}=tagBarEdges(el.scrollLeft,el.scrollWidth,el.clientWidth);
    tagMore.value=left?(right?"both":"left"):right?"right":"";
}
// A mouse wheel over the bar travels sideways while it can; otherwise the browser keeps scrolling the page.
function onTagWheel(event:WheelEvent){
    const el=tagBar.value;
    if(!el)return;
    const next=wheelToTagScroll(event.deltaY,event.deltaX,el.scrollLeft,el.scrollWidth,el.clientWidth);
    if(!next.preventDefault)return;
    event.preventDefault();
    el.scrollLeft=next.scrollLeft;
}
// The bar's own width follows the window; its content can outgrow it without changing that width.
watch(tagTabs,updateTagEdges,{flush:"post"});
watch(tagBar,(el,previous)=>{
    if(previous)tagObserver?.unobserve(previous);
    if(el)tagObserver?.observe(el);
    updateTagEdges();
},{flush:"post"});
watch(selectedTag,()=>{
    scroller.value?.scrollTo({top:0});
    tagBar.value?.querySelector('[aria-selected="true"]')?.scrollIntoView({block:"nearest",inline:"nearest"});
},{flush:"post"});
function navigateTags(event:KeyboardEvent){
    const tabs=tagTabs.value,count=tabs.length;
    const index=tabs.findIndex(([key])=>key===selectedTag.value);
    let next:number;
    switch(event.key){
        case "Home":next=0;break;
        case "End":next=count-1;break;
        case "ArrowLeft":next=(index+count-1)%count;break;
        case "ArrowRight":next=(index+1)%count;break;
        default:return;
    }
    event.preventDefault();
    selectedTag.value=tabs[next]![0];
    tagBar.value?.querySelectorAll("button")[next]?.focus();
}
function openReading(){readingDraft.value={...reading.value};readingDialog.value?.showModal();}
function saveReading(){
    reading.value={...readingDraft.value};
    try{localStorage.setItem(readingKey,JSON.stringify(reading.value));}
    catch{ctx.ui.toast.warning(t("阅读设置仅本次生效，无法保存到此设备。","Reading settings applied for now but could not be saved on this device."));}
    readingDialog.value?.close();
}
async function refreshStatus(){
    const ticket=++seq;
    try{const result=await get<FeedStatus>(ctx,"/status");if(!current()||ticket!==seq)return;status.value=result;fail.value="";return result;}
    catch{if(current()&&ticket===seq)fail.value="无法读取动态状态，请重试。";}
}
function query(after?:string|null){const q=new URLSearchParams({limit:"20"});if(onlySaved.value)q.set("favorite","true");if(after)q.set("before",after);return "/posts?"+q.toString();}
function onScroll(){
    const el=scroller.value;
    if(!el)return;
    const from=previousTop;
    previousTop=el.scrollTop;
    if(nextCursor.value&&!moreFailed.value&&!postsFail.value&&approachingFeedEnd(el,from))void loadPosts("more");
}
async function loadPosts(mode:"replace"|"refresh"|"more"="replace"){
    if(mode==="more"&&(!nextCursor.value||loadingPosts.value||loadingMore.value||!current()))return;
    const ticket=++postSeq,filter=onlySaved.value,view=pageView;
    const alive=()=>current()&&ticket===postSeq&&filter===onlySaved.value&&(mode!=="more"||view===pageView);
    if(mode==="more"||(mode==="refresh"&&posts.value.length))loadingMore.value=true;
    else if(mode==="replace"){loadingPosts.value=true;moreFailed.value=false;}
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
        if(mode==="more"){
            if(data.nextCursor&&(data.nextCursor===nextCursor.value||!data.posts.length))throw new Error("Invalid page continuation");
            posts.value=appendPosts(posts.value,data.posts);
            moreFailed.value=false;
        }else if(mode==="refresh"&&previous.length){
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
    }catch{
        if(!alive())return;
        if(mode==="more")moreFailed.value=true;
        else postsFail.value="动态暂时无法读取，请重试。";
    }finally{
        // Even a discarded append must release its lock unless a newer request owns it.
        if(current()&&ticket===postSeq){loadingPosts.value=false;loadingMore.value=false;}
    }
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
function toggleSaved(){onlySaved.value=!onlySaved.value;selectedTag.value="";pendingNew.value=[];nextCursor.value=null;posts.value=[];scroller.value?.scrollTo({top:0});void loadPosts();}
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
function startTimer(){if(interval)return;now.value=Date.now();interval=setInterval(()=>{now.value=Date.now();if(currentRun.value&&current())void invalidate();},2500);}
function stopTimer(){clearInterval(interval);interval=undefined;}
async function runNow(){
    const s=status.value;
    if(!s||!canUpdate.value||!current())return;
    busy.value=true;
    try{
        if(!await researchConfirm(ctx,s,s.settings.agentId,false,s.settings.model)||!current())return;
        const result=await post<{status:FeedStatus}>(ctx,"/refresh",{version:s.settingsVersion});if(current()){++seq;status.value=result.status;}
    }catch(error){if(current()){ctx.ui.toast.error(error instanceof Error&&error.message.includes("Feed settings changed")?"设置已变化，请重新确认。":"更新未确认，请查看运行状态后重试。");await refreshStatus();}}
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
    const text=["动态标题："+item.title,"正文："+item.summary,"推荐理由："+item.reason,"出处："+item.source,"原文链接："+item.url,item.kind==="resource"?"新发现的实用资源，非近期发布事件":item.publishedAt===null?"网页观察，非原文发布事件":"原文时间："+publicationDate(item,status.value?.settings.timeZone),"","我的问题："].join("\n");
    ctx.ui.navigate("/new");ctx.input.fillInput(text);
}
function initial(){void refreshStatus();void loadPosts("refresh");startTimer();}
watch(active,async value=>{if(value){initial();if(!reading.value.retainPosition){await nextTick();scroller.value?.scrollTo({top:0});}}else{rememberScroll();stopTimer();seq++;postSeq++;readingDialog.value?.close();}});
onMounted(()=>{
    offEvent=ctx.events.on<FeedChanged>(EVENT,event=>{if(current())void invalidate(event.postsChanged);},{replay:false});
    offEnv=ctx.env.onChange(value=>{env.value=value;});
    document.addEventListener("click",closeMenu);
    if(typeof ResizeObserver!=="undefined"){tagObserver=new ResizeObserver(updateTagEdges);if(tagBar.value)tagObserver.observe(tagBar.value);}
    if(active.value)initial();
});
onBeforeUnmount(()=>{rememberScroll();disposed=true;stopTimer();offEvent?.();offEnv?.();tagObserver?.disconnect();document.removeEventListener("click",closeMenu);readingDialog.value?.close();});
</script>
<template>
    <div ref="scroller" @scroll.passive="onScroll" class="feed-surface flex-1 min-h-0 overflow-y-auto" :class="{'feed-dark':env.theme==='dark'}" data-testid="feed-page">
        <Teleport v-if="active" :to="headerReady?headerTarget!:'body'" :disabled="!headerReady">
            <div class="feed-tools" :class="{'tools-inline':!headerReady}" data-testid="feed-tools">
                <button type="button" class="btn btn-ghost btn-circle btn-xs text-base-content" :aria-pressed="onlySaved" aria-label="收藏" :title="onlySaved?'返回全部动态':'收藏'" @click="toggleSaved"><HeartSolidIcon v-if="onlySaved" class="w-5 h-5 is-selected"/><HeartIcon v-else class="w-5 h-5"/></button>
                <button type="button" class="btn btn-ghost btn-circle btn-xs text-base-content" aria-label="更新动态" :title="status?.blockedReason??(currentRun?'正在更新动态':'更新动态')" :disabled="!canUpdate" :aria-busy="busy||!!currentRun" @click="runNow"><ArrowPathIcon class="w-5 h-5" :class="{'animate-spin':busy||!!currentRun}"/></button>
                <button type="button" class="btn btn-ghost btn-circle btn-xs text-base-content" aria-label="阅读设置" title="阅读设置" @click="openReading"><AdjustmentsHorizontalIcon class="w-5 h-5"/></button>
            </div>
        </Teleport>
        <div class="feed-column" :class="['font-'+reading.fontSize,{'tight':reading.spacing==='tight'}]">
            <div v-if="tagTabs.length" ref="tagBar" class="feed-tags" role="tablist" :data-more="tagMore||undefined" :aria-label="t('动态标签','Feed tags')" @keydown="navigateTags" @wheel="onTagWheel" @scroll.passive="updateTagEdges">
                <button v-for="[key,label] in tagTabs" :key="key" type="button" role="tab" :title="label" :aria-controls="panelId"
                    :aria-selected="selectedTag===key" :tabindex="selectedTag===key?0:-1" @click="selectedTag=key">{{label}}</button>
            </div>
            <p v-if="fail" role="alert" class="text-sm text-error mt-3">{{fail}} <button class="link" @click="refreshStatus">重试</button></p>
            <button v-if="pendingNew.length" class="btn btn-sm btn-outline my-3 w-full" @click="showNew">新动态</button>
            <div v-if="loadingPosts" class="text-center py-14"><span class="loading loading-spinner"/></div>
            <p v-else-if="postsFail" role="alert" class="py-8 text-center text-base-content/70">{{postsFail}} <button class="link" @click="loadPosts('refresh')">重试</button></p>
            <div v-else-if="!posts.length" class="empty">
                <p class="font-medium">{{onlySaved?"暂无收藏":"暂无动态"}}</p>
                <p class="text-sm mt-2 opacity-70">{{onlySaved?"收藏后可在这里查看。":canResearch(status)?"点击更新动态获取最新内容。":canManage?"请在 Feed 扩展设置中配置兴趣或订阅来源。":"等待所有者更新动态。"}}</p>
                <button v-if="!onlySaved&&canManage&&canResearch(status)" class="btn btn-sm mt-4" :disabled="!canUpdate" @click="runNow">更新动态</button>
            </div>
            <div v-if="posts.length" :id="panelId" :role="tagTabs.length?'tabpanel':undefined" :aria-label="tagTabs.length?(tags.get(selectedTag)??t('全部','All')):undefined" data-testid="feed-post-list">
                <article v-for="{item,url,icon,color,shortened,copy} in entries" :key="item.id" class="feed-post" :data-post-id="item.id">
                    <span class="source-mark" :style="{backgroundColor:color}" aria-hidden="true"><component :is="icon" class="w-6 h-6"/></span>
                    <div class="min-w-0">
                        <h2 class="post-title">{{item.title}}</h2>
                        <p class="post-copy">{{copy}}<button v-if="shortened" type="button" class="expand-link" :aria-expanded="expanded.has(item.id)" @click="toggleSummary(item.id)">{{expanded.has(item.id)?'收起':'展开'}}</button></p>
                        <FeedImage v-if="active&&reading.pictures&&item.images?.length" :id="item.id" :images="item.images" />
                        <section v-if="infoOpen.has(item.id)" class="post-reason" data-testid="feed-post-reason">
                            <div class="reason-head">
                                <h3 class="reason-title">为何我创建这篇帖子</h3>
                                <div v-if="canManage" class="more-menu">
                                    <button type="button" class="more-button" aria-label="更多" title="更多" :aria-expanded="menuFor===item.id" @click.stop="toggleMenu(item.id)"><EllipsisHorizontalIcon class="w-5 h-5"/></button>
                                    <div v-if="menuFor===item.id" class="more-pop">
                                        <button v-if="canManage" type="button" class="danger" @click="removePost(item)">删除</button>
                                    </div>
                                </div>
                            </div>
                            <p class="reason-text">{{item.reason||"没有提供额外推荐理由。"}}</p>
                            <p class="reason-date">{{item.kind==='resource'?'实用资源 · 发现于 '+relativeTime(item.collectedAt):item.publishedAt===null?'网页观察 · 无发布日期':publicationDate(item,status?.settings.timeZone)}}</p>
                        </section>
                        <div class="post-actions">
                            <button type="button" class="post-action" aria-label="收藏这条动态" :aria-pressed="item.favorite" :disabled="!canManage||favoriteBusy.has(item.id)" @click="favorite(item)"><HeartSolidIcon v-if="item.favorite" class="w-5 h-5 is-selected"/><HeartIcon v-else class="w-5 h-5"/></button>
                            <button type="button" class="post-action" @click="discuss(item)"><ChatBubbleOvalLeftIcon class="w-5 h-5"/>讨论</button>
                            <button type="button" class="post-action" :disabled="!url" @click="openSource(item)"><ArrowTopRightOnSquareIcon class="w-5 h-5"/>原文</button>
                            <time class="post-time">{{relativeTime(item.collectedAt,now)}}</time>
                            <button type="button" class="post-action" aria-label="推荐理由" :aria-expanded="infoOpen.has(item.id)" @click="toggleInfo(item.id)"><component :is="infoOpen.has(item.id)?InformationCircleSolidIcon:InformationCircleOutlineIcon" class="w-5 h-5"/></button>
                        </div>
                    </div>
                </article>
                <button v-if="nextCursor" class="btn btn-ghost btn-sm w-full mt-4" :disabled="loadingMore" aria-live="polite" @click="loadPosts('more')">
                    <span v-if="loadingMore" class="loading loading-spinner loading-xs"/><ChevronDownIcon v-else class="w-4 h-4"/>
                    {{moreFailed&&!loadingMore?t('加载失败，点击重试','Could not load more. Retry'):t('加载更多','Load more')}}
                </button>
            </div>
        </div>
        <dialog ref="readingDialog" class="feed-dialog bg-base-100 text-base-content shadow-xl" @cancel.prevent="readingDialog?.close()">
            <div class="flex items-center justify-between"><h2 class="font-semibold text-lg">阅读设置</h2><button class="btn btn-ghost btn-sm btn-circle" aria-label="关闭" @click="readingDialog?.close()"><XMarkIcon class="w-5 h-5"/></button></div>
            <p class="text-sm opacity-60 py-2">只影响当前设备的阅读体验。</p>
            <label class="setting-row"><span class="shrink-0 whitespace-nowrap">字号</span><select v-model="readingDraft.fontSize" aria-label="字号" class="select select-sm select-bordered w-32 shrink-0"><option value="small">小</option><option value="normal">标准</option><option value="large">大</option></select></label>
            <label class="setting-row"><span class="shrink-0 whitespace-nowrap">间距</span><select v-model="readingDraft.spacing" aria-label="间距" class="select select-sm select-bordered w-32 shrink-0"><option value="normal">舒适</option><option value="tight">紧凑</option></select></label>
            <label class="setting-row"><span>{{t('显示标签','Show tags')}}</span><input v-model="readingDraft.showTags" type="checkbox" role="switch" class="toggle toggle-sm shrink-0"/></label>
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
.feed-tags{display:flex;gap:8px;overflow-x:auto;overscroll-behavior-x:contain;scrollbar-width:none;-webkit-overflow-scrolling:touch;padding:4px 0;}
.feed-tags::-webkit-scrollbar{display:none;}
/* Edge fades hint at tabs beyond the visible strip; the mask stays put while the pills travel under it. */
.feed-tags[data-more=right]{-webkit-mask-image:linear-gradient(90deg,#000 calc(100% - 40px),transparent);mask-image:linear-gradient(90deg,#000 calc(100% - 40px),transparent);}
.feed-tags[data-more=left]{-webkit-mask-image:linear-gradient(90deg,transparent,#000 40px);mask-image:linear-gradient(90deg,transparent,#000 40px);}
.feed-tags[data-more=both]{-webkit-mask-image:linear-gradient(90deg,transparent,#000 40px,#000 calc(100% - 40px),transparent);mask-image:linear-gradient(90deg,transparent,#000 40px,#000 calc(100% - 40px),transparent);}
.feed-tags button{flex:none;white-space:nowrap;max-width:90%;overflow:hidden;text-overflow:ellipsis;padding:8px 16px;border-radius:999px;background:var(--feed-pill);color:var(--feed-ink);font-size:14px;font-weight:600;cursor:pointer;}
.feed-tags button[aria-selected=true]{background:var(--feed-ink);color:var(--feed-bg);}
.feed-tags button:focus-visible{outline:2px solid var(--feed-link);outline-offset:-2px;}
.tools-inline{display:flex;align-items:center;justify-content:flex-end;gap:2px;padding:8px 16px 0;}
.post-action:disabled{opacity:.46;cursor:default;}
.post-action:focus{outline:none;}
.feed-post{--feed-icon:42px;--feed-gap:14px;--feed-inset:calc(var(--feed-gutter) + var(--feed-icon) + var(--feed-gap));display:grid;grid-template-columns:var(--feed-icon) minmax(0,1fr);gap:var(--feed-gap);padding:20px 0 12px;border-bottom:1px solid color-mix(in srgb,var(--feed-ink) 13%,transparent);}
.source-mark{display:grid;place-items:center;width:38px;height:38px;margin-top:2px;border-radius:12px;color:#f5f5f5;}
.post-title{margin:0 0 4px;font-size:17px;font-weight:720;line-height:1.27;display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:2;line-clamp:2;overflow:hidden;}
.post-copy{font-size:15px;line-height:1.42;white-space:pre-wrap;}
.expand-link{margin-inline-start:.4em;white-space:nowrap;color:var(--feed-link);text-decoration:underline;text-underline-offset:2px;}
.post-reason{margin-top:10px;padding-top:10px;border-top:1px solid color-mix(in srgb,var(--feed-ink) 13%,transparent);display:flex;flex-direction:column;gap:6px;}
.reason-head{display:flex;align-items:center;justify-content:space-between;gap:8px;}
.reason-title{margin:0;font-size:14px;font-weight:700;line-height:1.35;}
.reason-text{margin:0;font-size:14px;line-height:1.55;color:var(--feed-muted);}
.reason-date{margin:0;font-size:12px;color:var(--feed-muted);opacity:.85;}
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
.post-action{display:flex;flex:none;align-items:center;justify-content:center;gap:4px;padding-inline:4px;min-height:40px;border-radius:10px;font-size:13px;font-weight:650;white-space:nowrap;cursor:pointer;}
.post-time{min-width:0;margin-inline-start:auto;font-size:12px;line-height:1.2;text-align:end;color:var(--feed-muted);}
.is-selected{color:#e5484d !important;}
.empty{text-align:center;padding:64px 4px;color:var(--feed-muted);}
.font-small .post-copy{font-size:13px}.font-small .post-title{font-size:15px}
.font-large .post-copy{font-size:17px}.font-large .post-title{font-size:20px}
.tight .feed-post{padding-block:14px 7px}.tight .post-copy{line-height:1.34}
.feed-dialog{box-sizing:border-box;width:min(460px,calc(100vw - 32px));max-height:90dvh;overflow:auto;border-radius:18px;padding:20px;margin:auto;border:1px solid var(--color-base-300);}
.feed-dialog::backdrop{background:#0009;}
.setting-row{display:flex;align-items:center;justify-content:space-between;gap:16px;padding:12px 0;border-top:1px solid var(--color-base-300);font-size:14px;}
@media(max-width:600px){
    .feed-column{--feed-gutter:16px;padding-top:10px;}
    .feed-post{--feed-icon:40px;margin-inline:calc(-1 * var(--feed-gutter));padding-inline:var(--feed-gutter);}
    .post-actions{gap:2px;}
    .feed-dialog{padding:16px;}
}
</style>
