<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
const props=defineProps<{profileName?:string}>();
const now=ref(new Date());let timer:ReturnType<typeof setInterval>|undefined;
const timeFormat=new Intl.DateTimeFormat('zh-CN',{hour:'2-digit',minute:'2-digit',hourCycle:'h23'});
const dateFormat=new Intl.DateTimeFormat('zh-CN',{month:'long',day:'numeric',weekday:'long'});
const time=computed(()=>timeFormat.format(now.value));
const date=computed(()=>dateFormat.format(now.value));
onMounted(()=>{timer=setInterval(()=>{now.value=new Date()},1000)});
onBeforeUnmount(()=>clearInterval(timer));
</script>
<template>
  <section class="start-page" data-testid="browser-start-page" aria-label="浏览器起始页">
    <svg class="sprinkles" viewBox="0 0 400 560" preserveAspectRatio="none" fill="none" aria-hidden="true" stroke="currentColor" stroke-width="1.4" vector-effect="non-scaling-stroke">
      <path d="M32 58c-10-4-15 9 0 20 15-11 10-24 0-20zm305 13c0 8-13 8-13 0 0-5 6-11 6-11s7 6 7 11zM103 124v15m0-5c-11 0-16-7-15-13 8 0 15 6 15 13zm0-2c0-9 8-14 15-13 0 8-7 13-15 13zM49 291l13 13m0-13-13 13m13-7H45M350 243l11 11m0-11-11 11m13-6h-15M67 419c0 8-13 8-13 0 0-5 7-11 7-11s6 6 6 11zM330 368v15m0-5c-11 0-16-7-15-13 8 0 15 6 15 13zm0-2c0-9 8-14 15-13 0 8-7 13-15 13zM301 481c-10-4-15 9 0 20 15-11 10-24 0-20zM122 503l13 13m0-13-13 13m15-7h-17" />
    </svg>
    <div class="welcome">
      <p>这是我的浏览器。你可以观看我的操作，也可以在需要时接管。</p>
      <svg class="mascot" viewBox="0 0 96 96" fill="none" aria-hidden="true">
        <path d="M49 9c15 0 27 8 28 21 10 5 14 15 11 27-2 10-10 15-19 17-5 8-11 13-23 13-9 0-16-4-21-11C12 74 6 65 7 53c1-11 7-17 14-20 1-14 13-24 28-24z" fill="#d5e8d2" stroke="#6e8a75" stroke-width="2" />
        <path d="M45 22c1-9 7-15 16-17-1 8-8 15-16 17z" fill="#a8bd8f" stroke="#6e8a75" stroke-width="2" stroke-linejoin="round" />
        <ellipse cx="36" cy="49" rx="3.8" ry="5.8" fill="#283b35"/><ellipse cx="60" cy="49" rx="3.8" ry="5.8" fill="#283b35"/>
        <path d="M43 61q5 5 10 0" stroke="#283b35" stroke-width="2" stroke-linecap="round" />
      </svg>
      <time class="clock" :datetime="time">{{time}}</time>
      <p class="date">{{date}}</p>
      <span v-if="props.profileName" class="profile" :title="props.profileName">资料 · {{props.profileName}}</span>
    </div>
  </section>
</template>
<style scoped>
.start-page{position:absolute;inset:0;overflow:auto;display:grid;place-items:center;container-type:size;background:#f8f9f2;color:#28384a;text-align:center;overscroll-behavior:contain}
.sprinkles{position:absolute;inset:0;width:100%;height:100%;color:#8a9c95;opacity:.35;pointer-events:none}
.welcome{position:relative;display:grid;justify-items:center;gap:clamp(.25rem,1.7cqh,.75rem);width:min(100%,22rem);min-width:0;padding:1rem}
.welcome>p:first-child{position:relative;width:fit-content;max-width:17rem;margin:0;padding:.65rem .85rem;border:1px solid #dbe1d8;border-radius:1.1rem;background:#fff;text-align:left;color:#25332c;font-size:.9rem;line-height:1.55}
.welcome>p:first-child::after{content:'';position:absolute;bottom:-.35rem;right:20%;height:.6rem;width:.6rem;transform:rotate(45deg);border-right:1px solid #dbe1d8;border-bottom:1px solid #dbe1d8;background:#fff}
.mascot{width:clamp(2.3rem,17cqh,5.6rem);height:auto}
.clock{font-variant-numeric:tabular-nums;font-size:clamp(1.65rem,12cqh,3.8rem);line-height:1;letter-spacing:-.045em}
.date{margin:0;font-size:.82rem;letter-spacing:.09em;color:#546477}
.profile{max-width:100%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;padding:.16rem .58rem;border:1px solid #d7dfd5;border-radius:999px;color:#435b53;font-size:.73rem}
@container (max-height:230px){.welcome{gap:.2rem;padding:.45rem}.welcome>p:first-child{font-size:.75rem;padding:.26rem .55rem}.mascot{width:2.25rem}.clock{font-size:1.65rem}.date,.profile{font-size:.68rem}}
</style>
