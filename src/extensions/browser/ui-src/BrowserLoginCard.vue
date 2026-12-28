<script setup lang="ts">
import { computed, ref, watch, onBeforeUnmount } from "vue";
import { useHostContext } from "@seedagent/sdk/ui";
import { get, useRefresh, type PendingLogin } from "./api";
import {openViewer} from "./viewer";
const props=defineProps<{customType?:string;data?:{requestId?:string}|null}>();
const ctx=useHostContext();const pending=ref<PendingLogin>();const error=ref(""),loading=ref(true);let disposed=false;
const gateway=ctx.api.getBaseUrl();
function current(id:string|undefined){return !disposed&&ctx.api.getBaseUrl()===gateway&&props.data?.requestId===id;}
async function refresh(){const id=props.data?.requestId;try{const reply=await get<{requests:PendingLogin[]}>(ctx,"/login-requests");if(!current(id))return;pending.value=reply.requests.find(r=>r.id===id);error.value="";}catch{if(current(id)){pending.value=undefined;error.value="登录请求暂不可用";}}finally{if(current(id))loading.value=false;}}
useRefresh(ctx,refresh,1800);watch(()=>props.data?.requestId,()=>{pending.value=undefined;error.value="";loading.value=true;void refresh();});onBeforeUnmount(()=>{disposed=true;pending.value=undefined;});
async function proceed(manual=false){const p=pending.value;if(!p?.canClaim||!p.id||!current(p.id))return;try{const r=(await get<{request:PendingLogin}>(ctx,"/login-requests/"+encodeURIComponent(p.id))).request;if(!current(p.id)||r.id!==p.id||!r.canClaim)return;if(manual||r.mode==="manual")openViewer(ctx,r.taskId,r.id);else if(r.canFillOnce||r.canUseSaved)ctx.ui.openSensitiveForm({id:'login:'+r.id});else error.value="请先启用凭据保护，或使用已保存的匹配网站账号。";}catch{if(current(p.id))error.value="登录请求已失效";}}
const fieldsLabel=computed(()=>pending.value?.fields==="username"?"账号":pending.value?.fields==="password"?"密码":"账号和密码");
const title=computed(()=>{
    const p=pending.value;
    if(!p)return loading.value?"正在加载登录请求":error.value?"登录请求暂不可用":"登录请求已结束";
    if(p.state==="completed")return p.mode==="manual"?"已手动完成登录":p.fields?"已填入"+fieldsLabel.value:"已填写登录表单";
    if(p.state==="cancelled")return "登录已取消";
    if(p.state==="expired")return "登录已过期";
    if(p.state==="stale")return "登录请求已失效";
    if(p.state==="uncertain")return "登录结果未确认";
    return p.mode==="manual"?"等待手动登录":p.canResumePassword?"确认填写密码":p.canFillOnce||p.canUseSaved?"填写"+fieldsLabel.value:"等待安全登录";
});
const note=computed(()=>{
    const p=pending.value;if(!p)return "";
    if(p.state==="completed")return p.mode==="manual"?"已确认完成网站登录并交还控制权。":p.control==="agent"?"已填入当前字段并交还 AI，浏览器未点击提交。":"表单已填入，当前由用户控制，请在查看器内提交。";
    if(p.state==="uncertain")return "请检查实际页面，不会自动重试。";
    if(p.state==="cancelled"||p.state==="expired"||p.state==="stale")return "";
    if(p.canClaim&&p.canResumePassword)return "确认使用本次已输入的密码，无需重输。";
    return p.canClaim&&!p.canFillOnce&&!p.canUseSaved&&p.mode!=="manual"?"此请求暂无可用的可信表单。":"";
});
</script>
<template><div class="border border-base-300 rounded-lg px-3 py-3 my-1 flex items-center gap-3" data-testid="browser-login-card">
<div class="min-w-0 flex-1"><div class="font-medium text-sm">{{title}}</div><div class="text-xs break-all">{{pending?.origin||error||(loading?'正在加载':'登录请求已结束或未获授权')}}<div v-if="note" class="text-xs" :class="pending?.state==='completed'?'text-base-content/70':'text-warning'">{{note}}</div></div></div><template v-if="pending?.canClaim"><button v-if="pending.mode!=='manual'" class="btn btn-sm btn-primary shrink-0" :disabled="!pending.canFillOnce&&!pending.canUseSaved" @click="proceed()">继续</button><button class="btn btn-sm shrink-0" :class="pending.mode==='manual'?'btn-primary':'btn-ghost'" @click="proceed(true)">手动登录</button></template>
</div></template>
