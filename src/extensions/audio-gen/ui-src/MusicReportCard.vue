<script setup lang="ts">
import { computed, onUnmounted, ref } from "vue";
import {
    MusicalNoteIcon,
    PlayIcon,
    PauseIcon,
    ChevronDownIcon,
    ChevronRightIcon,
} from "@heroicons/vue/24/outline";
import { useHostContext, pickLocaleText, MarkdownRenderer } from "@seedagent/sdk/ui";

interface MusicReportData {
    status?: "completed" | "error";
    provider?: string;
    providerLabel?: string;
    caption?: string;
    url?: string;
    reason?: string;
    taskId?: string;
}

const props = defineProps<{
    customType?: string;
    data?: MusicReportData | null;
}>();

const ctx = useHostContext();
const tr = (zh: string, en: string) => pickLocaleText(ctx.locale, { zh, en });

const open = ref(false);
const playing = ref(false);
let audioEl: HTMLAudioElement | null = null;
let unbindMedia: (() => void) | null = null;

const status = computed(() => props.data?.status ?? "completed");
const audioSrc = computed(() => (props.data?.url ? ctx.api.resolveMediaUrl(props.data.url) : ""));
const bodyText = computed(() => {
    if (status.value === "error") {
        return props.data?.reason || "";
    }
    const label = props.data?.providerLabel || props.data?.provider || "";
    const cap = props.data?.caption || "";
    return label && cap ? `${label} · ${cap}` : cap || label;
});

function assignAudio(el: unknown) {
    const next = el instanceof HTMLAudioElement ? el : null;
    if (next === audioEl) return;
    if (unbindMedia) {
        unbindMedia();
        unbindMedia = null;
    }
    audioEl = next;
    if (audioEl) {
        unbindMedia = ctx.ui.bindExclusiveMedia(audioEl);
    }
}

onUnmounted(() => {
    unbindMedia?.();
    unbindMedia = null;
});

function togglePlay() {
    if (!audioEl) return;
    if (audioEl.paused) {
        audioEl.play().catch(() => {});
    } else {
        audioEl.pause();
    }
}
</script>

<template>
    <div class="card bg-base-200 overflow-hidden my-1">
        <div class="flex items-center gap-2 px-3 py-2 select-none text-sm"
            :class="{ 'cursor-pointer': Boolean(bodyText || (status === 'error' && data?.taskId)) }"
            @click="(bodyText || (status === 'error' && data?.taskId)) && (open = !open)">
            <div class="flex-none">
                <MusicalNoteIcon class="w-5 h-5" :class="status === 'error' ? 'text-error' : 'text-success'" />
            </div>
            <div class="flex-1 min-w-0 break-words font-medium text-base-content/80 flex items-center gap-2 flex-wrap">
                <span>{{ tr("音乐生成回执", "Music Report") }}</span>
                <span v-if="status === 'error'" class="badge badge-sm badge-error badge-outline">{{ tr("失败", "Failed") }}</span>
                <span v-else class="badge badge-sm badge-success badge-outline">{{ tr("已完成", "Completed") }}</span>
            </div>
            <audio v-if="audioSrc" :ref="assignAudio" :src="audioSrc" preload="metadata"
                @play="playing = true" @pause="playing = false" @ended="playing = false" />
            <button v-if="audioSrc" type="button" @click.stop="togglePlay"
                class="btn btn-ghost btn-xs btn-circle shrink-0 text-base-content/50 hover:text-base-content"
                :title="playing ? tr('暂停', 'Pause') : tr('播放', 'Play')">
                <PauseIcon v-if="playing" class="h-3.5 w-3.5" />
                <PlayIcon v-else class="h-3.5 w-3.5" />
            </button>
            <div v-if="bodyText || (status === 'error' && data?.taskId)" class="flex-none text-base-content/50">
                <ChevronDownIcon v-if="open" class="w-4 h-4" />
                <ChevronRightIcon v-else class="w-4 h-4" />
            </div>
        </div>
        <div v-if="open" class="px-3 py-2 pt-0">
            <div v-if="bodyText" class="text-sm opacity-90">
                <MarkdownRenderer :content="bodyText" />
            </div>
            <div v-if="status === 'error' && data?.taskId" class="mt-1 font-mono text-xs opacity-50">
                taskId: {{ data.taskId }}
            </div>
        </div>
    </div>
</template>
