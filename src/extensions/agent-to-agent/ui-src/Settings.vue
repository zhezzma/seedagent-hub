<script setup lang="ts">
import { onMounted, ref } from "vue";
import { pickLocaleText,useHostContext } from "@seedagent/sdk/ui";
import ExtensionSettingsShell from "../../../shared/ui/ExtensionSettingsShell.vue";
const ctx=useHostContext();
const tr=(zh:string,en:string)=>pickLocaleText(ctx.locale,{zh,en});
type Agent={agentId:string;name:string;disabled:boolean;inboxEnabled:boolean;historyEnabled:boolean};
const agents=ref<Agent[]>([]),loading=ref(true),error=ref(""),mutationError=ref(""),busy=ref<string>();
async function load(){loading.value=true;error.value="";mutationError.value="";try{agents.value=(await ctx.api.ext<{agents:Agent[]}>("/settings")).agents;}catch(e){error.value=String(e);}finally{loading.value=false;}}
async function toggle(agent:Agent,kind:"inbox"|"history",checkbox:HTMLInputElement){
    const previous=kind==="inbox"?agent.inboxEnabled:agent.historyEnabled;
    if(busy.value){checkbox.checked=previous;return;}
    const enabled=checkbox.checked;
    busy.value=agent.agentId;mutationError.value="";
    try{const data=await ctx.api.ext<{enabled:boolean}>(`/agents/${encodeURIComponent(agent.agentId)}/${kind}`,{method:"PUT",body:{enabled}});if(kind==="inbox")agent.inboxEnabled=data.enabled;else agent.historyEnabled=data.enabled;}
    catch(e){
        checkbox.checked=previous;
        const failure=String(e);
        await load();
        if(error.value)error.value=tr("权限状态无法确认，请刷新后重试。","Permission state could not be confirmed. Refresh and retry.")+" "+failure+" "+error.value;
        else mutationError.value=tr("修改请求出错，已重新读取实际权限。","The change request failed; current permissions were refreshed.")+" "+failure;
    }
    finally{busy.value=undefined;}
}
onMounted(load);
</script>
<template>
    <ExtensionSettingsShell :loading="loading" :error="error" hide-save @retry="load">
        <p v-if="mutationError" class="text-error text-xs break-words" role="alert">{{ mutationError }}</p>
        <p class="text-base-content/70 text-sm">{{ tr('分别允许其他智能体向普通会话发送消息、或搜索阅读普通会话历史（含归档）。两项默认关闭，权限互相独立。','Independently allow other Agents to send messages or search and read ordinary session history (including archives). Both permissions are off by default.') }}</p>
        <div v-if="!agents.length" class="text-base-content/60 py-6 text-center">{{ tr('暂无智能体','No Agents') }}</div>
        <div class="divide-y divide-base-300">
            <div v-for="agent in agents" :key="agent.agentId" class="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 py-3">
                <div class="min-w-0 flex flex-col gap-1"><span class="font-medium truncate">{{ agent.name }}</span><span class="text-xs text-base-content/60 truncate">{{ agent.agentId }}<template v-if="agent.disabled"> · {{ tr('扩展未启用','Extension disabled') }}</template></span></div>
                <div class="flex items-center gap-3 shrink-0">
                    <label v-for="kind in (['inbox','history'] as const)" :key="kind" class="flex items-center gap-1.5 text-xs">
                        {{ kind==='inbox'?tr('接收消息','Messages'):tr('共享历史','History') }}
                        <input type="checkbox" class="toggle toggle-sm" :aria-label="`${agent.name}: ${kind==='inbox'?tr('接收消息','Receive messages'):tr('共享历史','Share history')}`" :checked="kind==='inbox'?agent.inboxEnabled:agent.historyEnabled" :disabled="!!busy || (agent.disabled && !(kind==='inbox'?agent.inboxEnabled:agent.historyEnabled))" @change="toggle(agent,kind,$event.target as HTMLInputElement)" />
                    </label>
                </div>
            </div>
        </div>
    </ExtensionSettingsShell>
</template>
