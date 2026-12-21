<script setup lang="ts">
import { computed, onUnmounted, ref } from "vue";
import { PhoneIcon } from "@heroicons/vue/24/outline";
import { pickLocaleText, useHostContext } from "@seedagent/sdk/ui";
import { getVoiceCallStore } from "./call-store";

const props = defineProps<{
    sessionKey?: string;
    agentId?: string;
}>();

const ctx = useHostContext();
const store = getVoiceCallStore(ctx);
const tr = (zh: string, en: string) => pickLocaleText(ctx.locale, { zh, en });

// 响应宿主状态切换，跳过群聊/托管类扩展自有会话（仅普通 Agent 会话展示入口）
const snap = ref(ctx.state.get());
const offState = ctx.state.onChange((next) => {
    snap.value = next;
});
onUnmounted(() => offState());

const isSupportedSession = computed(() => {
    // 已有活跃通话时无论停留在哪个会话都保留按钮，方便切回通话或展开全屏
    if (store.isActive.value) return true;
    const key = props.sessionKey;
    if (!key) return false;
    const sess = snap.value.session;
    if (sess && sess.id === key && sess.ownerExtensionId) return false;
    return true;
});

const isCurrentCall = computed(
    () => store.isActive.value && store.activeSessionId.value === props.sessionKey,
);

const isOtherCallActive = computed(
    () => store.isActive.value && store.activeSessionId.value !== props.sessionKey,
);

const title = computed(() => {
    if (isCurrentCall.value) {
        return tr("实时语音通话中（点击展开/收起）", "Voice call active (click to toggle view)");
    }
    if (isOtherCallActive.value) {
        return tr("其他会话正在语音通话中（点击回到通话会话）", "Voice call active in another session (click to return)");
    }
    return tr("开始实时语音通话", "Start voice call");
});

function onClick() {
    if (isOtherCallActive.value) {
        store.jumpToCallSession();
        return;
    }
    const sessionId = props.sessionKey;
    if (!sessionId) return;
    void store.startCall(sessionId);
}
</script>

<template>
    <button
        v-if="isSupportedSession"
        type="button"
        class="btn btn-ghost btn-circle btn-xs relative"
        :class="store.isActive.value ? 'text-success' : ''"
        :title="title"
        @click="onClick"
    >
        <PhoneIcon class="h-5 w-5" />
        <span
            v-if="store.isActive.value"
            class="absolute top-0.5 right-0.5 h-2 w-2 rounded-full bg-success animate-pulse"
        />
    </button>
</template>
