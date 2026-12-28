<script setup lang="ts">
import { computed } from "vue";
import { useHostContext } from "@seedagent/sdk/ui";
import BrowserFrame from "./BrowserFrame.vue";
import { alive, cleanupPending, controlLabel, stateLabel, taskLabel, useTask } from "./api";
import { openViewer } from "./viewer";
const props=defineProps<{customType?:string;data?:{taskId?:string}|null}>();
const ctx=useHostContext();const {task,error}=useTask(ctx,()=>props.data?.taskId);
const available=computed(()=>Boolean(!error.value&&task.value&&task.value.canView&&alive(task.value)));
</script>
<template><div class="border border-base-300 rounded-lg px-3 py-2 my-1 flex gap-3 items-center min-w-0" data-testid="browser-task-card">
  <div class="w-28 h-16 rounded overflow-hidden shrink-0"><BrowserFrame :task="task" :interval="4000" /></div>
  <div class="min-w-0 flex-1"><div class="text-sm font-medium truncate">{{task?taskLabel(task):'浏览器任务'}}</div><div class="text-xs text-base-content/60">{{task&&cleanupPending(task)?stateLabel[task.state]+" · 进程清理尚未确认":task?alive(task)?controlLabel(task):stateLabel[task.state]:error||'任务状态未连接'}}</div></div>
  <button class="btn btn-sm btn-ghost shrink-0" :disabled="!available" @click="task&&openViewer(ctx,task.id)">打开浏览器</button>
</div></template>
