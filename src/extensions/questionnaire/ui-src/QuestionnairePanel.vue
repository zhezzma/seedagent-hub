<script setup lang="ts">
import { computed, ref, watch, onBeforeUnmount } from "vue";
import { useHostContext } from "@seedagent/sdk/ui";
import type { QuestionnairePanel, QuestionnaireData } from "../types";
const props = defineProps<{ data?: QuestionnairePanel; isLastMessage?: boolean }>();
const ctx = useHostContext(), state = ref("closed"), error = ref("");
const answers = ref<Record<string, string | string[]>>(Object.create(null));
const grade = ref<QuestionnaireData>();
let generation = 0;
const path = () => `/panels/${encodeURIComponent(props.data!.id)}?sessionId=${encodeURIComponent(props.data!.sessionId)}`;
const live = computed(() => Boolean(props.isLastMessage && props.data && state.value === "pending"));
const selected = (id:string,value:string) => Array.isArray(answers.value[id]) && (answers.value[id] as string[]).includes(value);
function select(id:string,value:string,multiple:boolean) {
    if (!live.value) return;
    const current = Array.isArray(answers.value[id]) ? answers.value[id] as string[] : [];
    answers.value[id] = multiple ? current.includes(value) ? current.filter(v=>v!==value) : [...current,value] : [value];
}
type PanelState = { state:string; answers?: Record<string, string|string[]>; grade?: QuestionnaireData };
function apply(next: PanelState) {
    state.value=next.state; if(next.answers)answers.value=Object.assign(Object.create(null),next.answers);grade.value=next.grade;
}
async function refresh() {
    const token = ++generation;
    if (!props.data) return;
    try { const next=await ctx.api.ext<PanelState>(path(),{silent:true}); if(generation===token)apply(next); }
    catch { if(generation===token)state.value="closed"; }
}
async function submit() {
    if (!live.value) return;
    const token=++generation, sessionId=props.data!.sessionId;
    state.value="submitting"; error.value="";
    try { const next=await ctx.api.ext<PanelState>(path(),{method:"POST",body:{answers:answers.value},silent:true});ctx.ui.attachToSession(sessionId);if(generation===token)apply(next); }
    catch { if(generation===token){error.value="提交失败，请重试";await refresh();} }
}
const off=ctx.events.on<{id:string}>("ext.questionnaire_state",data=>{if(data.id===props.data?.id)void refresh();});
watch(()=>props.data?.id,()=>{answers.value=Object.create(null);grade.value=undefined;void refresh();},{immediate:true});
watch(()=>props.isLastMessage,()=>{void refresh();});
onBeforeUnmount(()=>{generation++;off();});
</script>
<template>
  <section v-if="data" class="space-y-3 p-3 border rounded-lg border-base-300 my-1" data-testid="questionnaire-panel">
    <h3 class="font-medium">{{ data.title }}</h3>
    <div v-for="(q,i) in data.questions" :key="q.id" class="space-y-2 border-t border-base-300 pt-2">
      <p class="font-medium break-words">{{i+1}}. {{q.text}}</p>
      <div v-if="q.type==='single'||q.type==='multi'||q.type==='judge'" class="flex flex-wrap gap-2">
        <button v-for="(o,n) in q.options || []" :key="n" class="btn btn-sm whitespace-normal h-auto min-h-8" :class="selected(q.id,o.value)?'btn-primary':'btn-outline'" :aria-pressed="selected(q.id,o.value)" :disabled="!live" @click="select(q.id,o.value,q.type==='multi')">{{o.label}}</button>
      </div>
      <textarea v-else-if="q.type==='essay'" class="textarea textarea-bordered w-full" maxlength="4000" v-model="answers[q.id]" :disabled="!live" :aria-label="q.text"></textarea>
      <input v-else class="input input-bordered input-sm w-full" maxlength="4000" v-model="answers[q.id]" :disabled="!live" :aria-label="q.text"/>
      <p v-if="grade?.questions.find(x=>x.id===q.id)?.result" class="text-sm opacity-80 break-words">{{grade.questions.find(x=>x.id===q.id)?.result}}</p>
    </div>
    <button v-if="state==='pending'||state==='submitting'" class="btn btn-primary btn-sm" :disabled="!live" @click="submit">提交问卷</button>
    <p v-else-if="state==='submitted'" class="text-sm opacity-70">已提交</p>
    <p v-else-if="state==='closed'" class="text-xs opacity-60">问卷已结束</p>
    <p v-if="grade?.summaryText" class="font-medium break-words">{{grade.summaryText}}</p>
    <p v-if="error" class="text-error text-sm" role="alert">{{error}}</p>
  </section>
</template>