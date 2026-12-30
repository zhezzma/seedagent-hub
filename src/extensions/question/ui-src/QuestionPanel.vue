<script setup lang="ts">
import { computed } from "vue";
import { useHostContext } from "@seedagent/sdk/ui";
import type { QuestionPanel } from "../types";
import { useInteractivePanel } from "../../../shared/ui/interactive-panel";
const props = defineProps<{ data?: QuestionPanel }>();
type Snapshot = { state: string; answer?: string };
const ctx = useHostContext();
const panel = useInteractivePanel<Snapshot, string>({
    ctx,
    target: () => props.data,
    eventName: "ext.question_state",
    createDraft: () => "",
    closeConfirm: {
        title: "关闭此问题？",
        message: "关闭后该问题标记为已关闭，不会向助手发送任何消息；之后如需回答，可直接在对话中输入。",
        confirmText: "关闭问题",
        cancelText: "不关闭",
    },
});
const { phase, snapshot, draft: custom, error, interactive, ownSession } = panel;
// 已提交/已判分后显示服务器回显（多端同时提交以服务器为准）。
const result = computed(() => {
    const next = snapshot.value;
    return next && (next.state === "submitted" || next.state === "graded") && typeof next.answer === "string" ? next.answer : "";
});
function choose(value: string) { void panel.submit({ value }); }
function submitCustom() { if (custom.value.trim()) void panel.submit({ customAnswer: custom.value }); }
</script>
<template>
  <section v-if="data" class="space-y-2 my-1 p-3 border rounded-lg border-base-300" data-testid="question-panel">
    <div class="font-medium break-words">{{ data.question }}</div>
    <button v-for="(option,i) in data.options || []" :key="i" class="btn btn-outline w-full justify-start h-auto min-h-10 text-left whitespace-normal py-2" :disabled="!interactive" @click="choose(option.value)">
      <span><span>{{ option.label }}</span><span v-if="option.description" class="block text-xs opacity-60">{{ option.description }}</span></span>
    </button>
    <form v-if="data.allowCustom !== false" class="flex gap-2 items-end" @submit.prevent="submitCustom">
      <label class="flex-1 min-w-0"><span class="text-xs opacity-70">{{ data.customLabel || '自定义回答' }}</span>
        <input v-model="custom" class="input input-bordered input-sm w-full" maxlength="4000" :disabled="!interactive" /></label>
      <button type="submit" class="btn btn-primary btn-sm" :disabled="!interactive || !custom.trim()">提交</button>
    </form>
    <div class="flex flex-wrap items-center gap-x-2 gap-y-1 min-w-0">
      <p v-if="result" class="text-sm opacity-70 min-w-0 break-words">已回答：{{ result }}</p>
      <p v-else-if="phase==='submitting'" class="text-xs opacity-70"><span class="loading loading-dots loading-xs mr-1"></span>提交中…</p>
      <p v-else-if="phase==='queued'" class="text-xs opacity-70">已提交，等待助手接收；若停止回合会回到待回答</p>
      <p v-else-if="phase==='closing'" class="text-xs opacity-70"><span class="loading loading-dots loading-xs mr-1"></span>关闭中…</p>
      <p v-else-if="phase==='closed'" class="text-xs opacity-60">问题已关闭</p>
      <p v-else-if="phase==='revoked'" class="text-xs opacity-60">问题已撤销，如需继续请直接在对话中回复</p>
      <p v-else-if="phase==='unavailable'" class="text-xs opacity-60">当前环境无法回答此问题，请直接在对话中回复</p>
      <p v-else-if="phase==='failed'" class="text-xs opacity-70">无法获取状态，请检查网络后<button type="button" class="btn btn-ghost btn-xs px-1" @click="panel.refresh()">重试</button></p>
      <p v-else-if="phase==='pending' && !ownSession" class="text-xs opacity-60">属于其他会话，请回到原会话回答</p>
      <button v-if="phase==='pending' && ownSession" type="button" class="btn btn-ghost btn-sm ml-auto" @click="panel.close()">关闭问题</button>
    </div>
    <p v-if="error" class="text-error text-sm" role="alert">{{ error }}</p>
  </section>
</template>
