<script setup lang="ts">
import { computed, onUnmounted, ref } from "vue";
import {
    VideoCameraIcon,
    ChevronDownIcon,
    ChevronRightIcon,
} from "@heroicons/vue/24/outline";
import { useHostContext, pickLocaleText, MarkdownRenderer } from "@seedagent/sdk/ui";

interface VideoReportData {
    status?: "completed" | "error";
    model?: string;
    caption?: string;
    url?: string;
    reason?: string;
    taskId?: string;
}

const props = defineProps<{
    customType?: string;
    data?: VideoReportData | null;
}>();

const ctx = useHostContext();
const tr = (zh: string, en: string) => pickLocaleText(ctx.locale, { zh, en });

const open = ref(false);
let videoEl: HTMLVideoElement | null = null;
let unbindMedia: (() => void) | null = null;

const status = computed(() => props.data?.status ?? "completed");
const videoSrc = computed(() => (props.data?.url ? ctx.api.resolveMediaUrl(props.data.url) : ""));
const bodyText = computed(() => {
    if (status.value === "error") {
        return props.data?.reason || "";
    }
    const model = props.data?.model || "";
    const cap = props.data?.caption || "";
    return model && cap ? `${model} · ${cap}` : cap || model;
});

function assignVideo(el: unknown) {
    const next = el instanceof HTMLVideoElement ? el : null;
    if (next === videoEl) return;
    if (unbindMedia) {
        unbindMedia();
        unbindMedia = null;
    }
    videoEl = next;
    if (videoEl) {
        unbindMedia = ctx.ui.bindExclusiveMedia(videoEl);
    }
}

onUnmounted(() => {
    unbindMedia?.();
    unbindMedia = null;
});
</script>

<template>
    <div class="card bg-base-200 overflow-hidden my-1">
        <div class="flex items-center gap-2 px-3 py-2 select-none text-sm"
            :class="{ 'cursor-pointer': Boolean(bodyText || (status === 'error' && data?.taskId)) }"
            @click="(bodyText || (status === 'error' && data?.taskId)) && (open = !open)">
            <div class="flex-none">
                <VideoCameraIcon class="w-5 h-5" :class="status === 'error' ? 'text-error' : 'text-success'" />
            </div>
            <div class="flex-1 min-w-0 break-words font-medium text-base-content/80 flex items-center gap-2 flex-wrap">
                <span>{{ tr("视频生成回执", "Video Report") }}</span>
                <span v-if="status === 'error'" class="badge badge-sm badge-error badge-outline">{{ tr("失败", "Failed") }}</span>
                <span v-else class="badge badge-sm badge-success badge-outline">{{ tr("已完成", "Completed") }}</span>
            </div>
            <div v-if="bodyText || (status === 'error' && data?.taskId)" class="flex-none text-base-content/50">
                <ChevronDownIcon v-if="open" class="w-4 h-4" />
                <ChevronRightIcon v-else class="w-4 h-4" />
            </div>
        </div>
        <!-- 常驻 <video>，避免折叠下方文案时卸载视频中断播放及离屏保活 -->
        <div v-if="videoSrc" class="px-3 pb-2">
            <video :ref="assignVideo" :src="videoSrc" controls playsinline preload="metadata"
                class="w-full max-h-96 rounded-lg bg-black/80" />
        </div>
        <div v-if="open && (bodyText || (status === 'error' && data?.taskId))" class="px-3 py-2 pt-0 space-y-2">
            <div v-if="bodyText" class="text-sm opacity-90">
                <MarkdownRenderer :content="bodyText" />
            </div>
            <div v-if="status === 'error' && data?.taskId" class="font-mono text-xs opacity-50">
                taskId: {{ data.taskId }}
            </div>
        </div>
    </div>
</template>
