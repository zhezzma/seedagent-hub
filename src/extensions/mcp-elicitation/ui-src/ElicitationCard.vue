<script setup lang="ts">
import { onBeforeUnmount, ref, watch } from "vue";
import { useHostContext } from "@seedagent/sdk/ui";

type Field = {
    title:string; description?:string; required:boolean; type:"string"|"boolean"|"number"|"integer";
    options?:{label:string;value:string}[]; minimum?:number; maximum?:number;
    minLength?:number; maxLength?:number; format?:string; value:string|number|boolean|string[];
};
type Panel = { requestId:string; sessionId:string; serverId:string; toolName?:string; message:string; fields:Field[] };
type State = {pending:boolean;result:string};
const props=defineProps<{data?:Panel|null}>();
const ctx=useHostContext();
const values=ref<Record<string,unknown>>({}), state=ref<State|null>(null), error=ref(""), busy=ref(false);
let timer:ReturnType<typeof setTimeout>|undefined;
let current=0;
const path=(data:Panel)=>"/api/mcp/elicitation/"+encodeURIComponent(data.requestId)+"?sessionId="+encodeURIComponent(data.sessionId);
function clearTimer(){if(timer){clearTimeout(timer);timer=undefined;}}
function schedule(version:number){
    if(version!==current)return;
    clearTimer();
    if(!state.value||state.value.pending)timer=setTimeout(()=>void refresh(),1000);
}
async function refresh(){
    const data=props.data,version=current;
    if(!data||busy.value)return;
    try {
        const next=await ctx.api.get<State>(path(data),{silent:true});
        if(version!==current)return;
        state.value=next.pending&&state.value?.pending&&state.value.result?{...next,result:state.value.result}:next;
        error.value="";
    } catch {
        if(version===current)error.value="请求状态暂不可用，请稍后重试。";
    }
    schedule(version);
}
watch(()=>props.data?.requestId,()=>{
    clearTimer();current++;
    const data=props.data;
    state.value=null;error.value="";busy.value=false;
    values.value=Object.fromEntries((data?.fields??[]).map((field,i)=>["f"+i,Array.isArray(field.value)?field.value[0]??"":field.value]));
    if(!data)return;
    void refresh();
},{immediate:true});
onBeforeUnmount(()=>{current++;clearTimer();});
async function decide(decision:"accept"|"decline"|"cancel"){
    const data=props.data;
    if(!data||busy.value||!state.value?.pending)return;
    const version=++current;
    clearTimer();
    busy.value=true;error.value="";
    try {
        const next=await ctx.api.post<State>(path(data),{decision,values:decision==="accept"?values.value:undefined},{silent:true});
        if(version!==current)return;
        state.value=next;
    }catch{if(version===current)error.value="提交失败，请检查连接后重试。";}
    finally{if(version===current){busy.value=false;schedule(version);}}
}
function inputType(field:Field){
    if(field.type==="number"||field.type==="integer")return "number";
    return "text";
}
</script>

<template>
    <section v-if="data" class="border border-base-300 rounded-xl p-3 my-2 space-y-3" data-testid="mcp-elicitation-card">
        <div class="text-xs text-base-content/60">MCP · {{data.serverId}}<span v-if="data.toolName"> · {{data.toolName}}</span></div>
        <p class="whitespace-pre-wrap break-words">{{data.message}}</p>
        <form class="space-y-3" @submit.prevent="decide('accept')">
            <fieldset :disabled="busy||!state?.pending" class="space-y-3">
                <label v-for="(field,i) in data.fields" :key="i" class="form-control gap-1">
                    <span class="text-sm">{{field.title}}<span v-if="field.required" class="text-error"> *</span></span>
                    <span v-if="field.description" class="text-xs text-base-content/60 whitespace-pre-wrap">{{field.description}}</span>
                    <select v-if="field.options" v-model="values['f'+i]" class="select select-bordered w-full" :required="field.required">
                        <option value="">请选择</option>
                        <option v-for="option in field.options" :key="option.value" :value="option.value">{{option.label}}</option>
                    </select>
                    <input v-else-if="field.type==='boolean'" v-model="values['f'+i]" type="checkbox" class="checkbox" />
                    <input v-else v-model="values['f'+i]" :type="inputType(field)" :required="field.required"
                        :min="field.minimum" :max="field.maximum" :step="field.type==='integer'?1:field.type==='number'?'any':undefined"
                        :minlength="field.minLength" :maxlength="field.maxLength" class="input input-bordered w-full" />
                </label>
            </fieldset>
            <p v-if="state?.result" class="text-sm whitespace-pre-wrap" role="status">{{state.result}}</p>
            <p v-if="error" class="text-sm text-error" role="alert">{{error}}</p>
            <div v-if="state?.pending" class="flex flex-wrap justify-end gap-2">
                <button type="button" class="btn btn-sm btn-ghost" :disabled="busy" @click="decide('cancel')">取消</button>
                <button type="button" class="btn btn-sm btn-outline" :disabled="busy" @click="decide('decline')">拒绝</button>
                <button type="submit" class="btn btn-sm btn-primary" :disabled="busy">提交</button>
            </div>
        </form>
    </section>
</template>
