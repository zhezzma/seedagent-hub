<script setup lang="ts">
import { computed, ref, watch, onBeforeUnmount } from "vue";
import { useHostContext } from "@seedagent/sdk/ui";
import type { QuestionPanel } from "../types";
const props = defineProps<{ data?: QuestionPanel; isLastMessage?: boolean }>();
const ctx = useHostContext();
const state = ref("closed"), result = ref(""), custom = ref(""), error = ref("");
let generation = 0;
const path = () => `/panels/${encodeURIComponent(props.data!.id)}?sessionId=${encodeURIComponent(props.data!.sessionId)}`;
const live = computed(() => Boolean(props.isLastMessage && props.data && state.value === "pending"));
async function refresh() {
    const token = ++generation;
    if (!props.data) return;
    try {
        const next = await ctx.api.ext<{state:string;answer?:string}>(path(), {silent:true});
        if (generation !== token) return;
        state.value = next.state; result.value = next.answer ?? "";
    } catch { if (generation === token) state.value = "closed"; }
}
async function submit(value?: string) {
    if (!live.value || (value === undefined && !custom.value.trim())) return;
    const token = ++generation, sessionId = props.data!.sessionId;
    state.value = "submitting"; error.value = "";
    try {
        const next = await ctx.api.ext<{state:string;answer?:string}>(path(), {method:"POST",body:value === undefined ? {customAnswer:custom.value} : {value},silent:true});
        ctx.ui.attachToSession(sessionId);
        if (generation === token) { state.value = next.state; result.value = next.answer ?? ""; }
    } catch { if (generation === token) { error.value = "提交失败，请重试"; await refresh(); } }
}
const off = ctx.events.on<{id:string}>("ext.question_state", data => { if (data.id === props.data?.id) void refresh(); });
watch(() => [props.data?.id, props.isLastMessage], () => { void refresh(); }, { immediate:true });
onBeforeUnmount(() => { generation++; off(); });
</script>
<template>
  <section v-if="data" class="space-y-2 my-1 p-3 border rounded-lg border-base-300" data-testid="question-panel">
    <div class="font-medium break-words">{{ data.question }}</div>
    <button v-for="(option,i) in data.options || []" :key="i" class="btn btn-outline w-full justify-start h-auto min-h-10 text-left whitespace-normal py-2" :disabled="!live" @click="submit(option.value)">
      <span><span>{{ option.label }}</span><span v-if="option.description" class="block text-xs opacity-60">{{ option.description }}</span></span>
    </button>
    <form v-if="data.allowCustom !== false" class="flex gap-2 items-end" @submit.prevent="submit()">
      <label class="flex-1 min-w-0"><span class="text-xs opacity-70">{{ data.customLabel || '自定义回答' }}</span>
        <input v-model="custom" class="input input-bordered input-sm w-full" maxlength="4000" :disabled="!live" /></label>
      <button type="submit" class="btn btn-primary btn-sm" :disabled="!live || !custom.trim()">提交</button>
    </form>
    <p v-if="result" class="text-sm opacity-70">已回答：{{ result }}</p>
    <p v-else-if="state==='closed'" class="text-xs opacity-60">问题已结束</p>
    <p v-if="error" class="text-error text-sm" role="alert">{{ error }}</p>
  </section>
</template>