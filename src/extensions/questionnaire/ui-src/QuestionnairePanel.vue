<script setup lang="ts">
import { computed, watch } from "vue";
import { useHostContext } from "@seedagent/sdk/ui";
import type { QuestionnaireData, QuestionnairePanel } from "../types";
import { useInteractivePanel } from "../../../shared/ui/interactive-panel";
const props = defineProps<{ data?: QuestionnairePanel }>();
type Answers = Record<string, string | string[]>;
type Snapshot = { state: string; answers?: Answers; grade?: QuestionnaireData };
const ctx = useHostContext();
const panel = useInteractivePanel<Snapshot, Answers>({
    ctx,
    target: () => props.data,
    eventName: "ext.questionnaire_state",
    createDraft: () => Object.create(null) as Answers,
    closeConfirm: {
        title: "关闭此问卷？",
        message: "关闭后该问卷标记为已关闭，不会向助手发送任何消息；之后如需回答，可直接在对话中输入。",
        confirmText: "关闭问卷",
        cancelText: "不关闭",
    },
});
const { phase, snapshot, draft: answers, error, interactive, ownSession } = panel;
const selected = (id: string, value: string) => { const current = answers.value[id]; return Array.isArray(current) && current.includes(value); };
function select(id: string, value: string, multiple: boolean) {
    if (!interactive.value) return;
    const current = answers.value[id];
    const chosen = Array.isArray(current) ? current : [];
    answers.value[id] = multiple ? chosen.includes(value) ? chosen.filter(v => v !== value) : [...chosen, value] : [value];
}
// 已提交/已判分后以服务器回显的 answers 为准（多端同时提交亦然），回填到只读控件展示。
watch(snapshot, next => {
    if (next && (next.state === "submitted" || next.state === "graded") && next.answers && typeof next.answers === "object") Object.assign(answers.value, next.answers);
});
const grade = computed<QuestionnaireData | undefined>(() => {
    const value = snapshot.value?.grade;
    return value && typeof value === "object" && Array.isArray(value.questions) ? value : undefined;
});
const resultOf = (id: string) => grade.value?.questions.find(x => x.id === id)?.result;
function submit() { if (interactive.value) void panel.submit({ answers: { ...answers.value } }); }
</script>
<template>
  <section v-if="data" class="space-y-3 p-3 border rounded-lg border-base-300 my-1" data-testid="questionnaire-panel">
    <h3 class="font-medium break-words">{{ data.title }}</h3>
    <div v-for="(q,i) in data.questions" :key="q.id" class="space-y-2 border-t border-base-300 pt-2">
      <p class="font-medium break-words">{{i+1}}. {{q.text}}</p>
      <div v-if="q.type==='single'||q.type==='multi'||q.type==='judge'" class="flex flex-wrap gap-2">
        <button v-for="(o,n) in q.options || []" :key="n" class="btn btn-sm whitespace-normal h-auto min-h-8" :class="selected(q.id,o.value)?'btn-primary':'btn-outline'" :aria-pressed="selected(q.id,o.value)" :disabled="!interactive" @click="select(q.id,o.value,q.type==='multi')">{{o.label}}</button>
      </div>
      <textarea v-else-if="q.type==='essay'" class="textarea textarea-bordered w-full" maxlength="4000" v-model="answers[q.id]" :disabled="!interactive" :aria-label="q.text"></textarea>
      <input v-else class="input input-bordered input-sm w-full" maxlength="4000" v-model="answers[q.id]" :disabled="!interactive" :aria-label="q.text"/>
      <p v-if="resultOf(q.id)" class="text-sm opacity-80 break-words">{{resultOf(q.id)}}</p>
    </div>
    <div class="flex flex-wrap items-center gap-x-2 gap-y-1 min-w-0">
      <button v-if="phase==='pending'||phase==='submitting'" class="btn btn-primary btn-sm" :disabled="!interactive" @click="submit">提交问卷</button>
      <button v-if="phase==='pending' && ownSession" type="button" class="btn btn-ghost btn-sm" :disabled="!interactive" @click="panel.close()">关闭问卷</button>
      <p v-if="phase==='submitting'" class="text-xs opacity-70"><span class="loading loading-dots loading-xs mr-1"></span>提交中…</p>
      <p v-else-if="phase==='queued'" class="text-xs opacity-70">已提交，等待助手接收；若停止回合会回到待回答</p>
      <p v-else-if="phase==='closing'" class="text-xs opacity-70"><span class="loading loading-dots loading-xs mr-1"></span>关闭中…</p>
      <p v-else-if="phase==='submitted'" class="text-sm opacity-70">已提交</p>
      <p v-else-if="phase==='graded'" class="text-sm opacity-70">已判分</p>
      <p v-else-if="phase==='closed'" class="text-xs opacity-60">问卷已关闭</p>
      <p v-else-if="phase==='revoked'" class="text-xs opacity-60">问卷已撤销，如需继续请直接在对话中回复</p>
      <p v-else-if="phase==='unavailable'" class="text-xs opacity-60">当前环境无法填写此问卷，请直接在对话中回复</p>
      <p v-else-if="phase==='failed'" class="text-xs opacity-70">无法获取状态，请检查网络后<button type="button" class="btn btn-ghost btn-xs px-1" @click="panel.refresh()">重试</button></p>
      <p v-else-if="phase==='pending' && !ownSession" class="text-xs opacity-60">属于其他会话，请回到原会话填写</p>
    </div>
    <p v-if="grade?.summaryText" class="font-medium break-words">{{grade.summaryText}}</p>
    <p v-if="error" class="text-error text-sm" role="alert">{{error}}</p>
  </section>
</template>
