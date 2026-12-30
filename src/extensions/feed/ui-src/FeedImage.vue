<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from "vue";
import { loadFeedImages } from "./images";
import { useHostContext } from "@seedagent/sdk/ui";

const props=defineProps<{id:string;images:{credit?:string}[]}>();
const ctx=useHostContext();
const figure=ref<HTMLElement>(),srcs=ref<string[]>([]),done=ref(false);
const controller=new AbortController();
const credit=computed(()=>props.images[srcs.value.findIndex(Boolean)]?.credit);
let observer:IntersectionObserver|undefined,started=false;
function release(){
    srcs.value.forEach(u=>u&&URL.revokeObjectURL(u));
    srcs.value=[];
}
async function load(){
    if(started)return;
    started=true;
    observer?.disconnect();
    const gateway=ctx.api.getBaseUrl();
    const active=()=>!controller.signal.aborted&&ctx.api.getBaseUrl()===gateway;
    await loadFeedImages(props.images.length,i=>ctx.api.fetch("/api/extensions/feed/posts/"+encodeURIComponent(props.id)+"/images/"+i,{signal:controller.signal}),active,(i,url)=>{srcs.value[i]=url;});
    if(!active())release();
    done.value=true;
}
function hide(i:number){
    const src=srcs.value[i];
    if(src)URL.revokeObjectURL(src);
    srcs.value[i]="";
}
function open(i:number){const src=srcs.value[i];if(src)ctx.ui.openLightbox(src);}
onMounted(()=>{
    if(!figure.value||typeof IntersectionObserver==="undefined"){void load();return;}
    observer=new IntersectionObserver(entries=>{if(entries.some(entry=>entry.isIntersecting))void load();},{rootMargin:"300px"});
    observer.observe(figure.value);
});
onBeforeUnmount(()=>{observer?.disconnect();controller.abort();release();});
</script>

<template>
    <figure v-if="!done||srcs.some(Boolean)" ref="figure" class="feed-image">
        <div class="image-row" data-testid="feed-image-row">
            <template v-for="(img,i) in images" :key="i">
                <button v-if="srcs[i]" type="button" class="image-item" :aria-label="images.length>1?'放大配图 '+(i+1):'放大配图'" @click="open(i)"><img :src="srcs[i]" alt="原文配图" @error="hide(i)"/></button>
            </template>
        </div>
        <figcaption v-if="credit" class="image-credit">原文配图 · {{credit}}</figcaption>
    </figure>
</template>

<style scoped>
.feed-image:has(img){margin-top:11px;}
/* The row bleeds to the column edges: pictures start aligned with the text (leading inset) and scroll until the last one keeps the gutter. */
.image-row{display:flex;gap:10px;overflow-x:auto;scrollbar-width:none;-webkit-overflow-scrolling:touch;margin-inline:calc(-1 * var(--feed-inset,0px)) calc(-1 * var(--feed-gutter,0px));padding:0 var(--feed-gutter,0px) 2px var(--feed-inset,0px);}
.image-row::-webkit-scrollbar{display:none;}
.image-item{flex:0 0 auto;width:clamp(120px,37vw,190px);aspect-ratio:1/1;overflow:hidden;border-radius:12px;background:var(--color-base-200);}
@media(max-width:600px){.image-item{width:clamp(150px,47vw,240px);}}
.image-item img{display:block;width:100%;height:100%;object-fit:cover;}
.image-item:focus-visible{outline:2px solid currentColor;outline-offset:2px;}
.image-credit{margin:4px 1px 0;font-size:11px;line-height:1.3;opacity:.7;}
</style>
