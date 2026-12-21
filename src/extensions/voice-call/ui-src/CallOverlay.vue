<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from "vue";
import {
    ArrowsPointingOutIcon,
    ChevronDownIcon,
    CodeBracketIcon,
    MicrophoneIcon,
    PhoneXMarkIcon,
} from "@heroicons/vue/24/outline";
import { pickLocaleText, useHostContext } from "@seedagent/sdk/ui";
import { getVoiceCallStore } from "./call-store";

const ctx = useHostContext();
const store = getVoiceCallStore(ctx);
const tr = (zh: string, en: string) => pickLocaleText(ctx.locale, { zh, en });

const currentSessionKey = ref(ctx.state.get().sessionKey ?? "");
const offState = ctx.state.onChange((next) => {
    currentSessionKey.value = next.sessionKey ?? "";
});

// 静音按钮长按手势（>220ms 视为按住临时说话，松手发 ForceEndTurn；短按切换静音）
let pressTimer: ReturnType<typeof setTimeout> | null = null;
let activePointerId: number | null = null;
let didLongPress = false;
let lastPointerUpAt = 0;

function clearPressTimer() {
    if (pressTimer) {
        clearTimeout(pressTimer);
        pressTimer = null;
    }
}

function onMutePointerDown(ev: PointerEvent) {
    if (ev.button !== 0 && ev.pointerType === "mouse") return;
    activePointerId = ev.pointerId;
    didLongPress = false;
    try {
        (ev.currentTarget as HTMLElement | null)?.setPointerCapture?.(ev.pointerId);
    } catch {
        // ignore
    }
    if (!store.muted.value) return;
    clearPressTimer();
    pressTimer = setTimeout(() => {
        didLongPress = true;
        store.beginPushToTalk();
    }, 220);
}

function onMutePointerUp(ev: PointerEvent) {
    if (activePointerId !== ev.pointerId) return;
    activePointerId = null;
    clearPressTimer();
    try {
        (ev.currentTarget as HTMLElement | null)?.releasePointerCapture?.(ev.pointerId);
    } catch {
        // ignore
    }
    // 移动端 WebView 合成 click 可能滞后 50~300ms，用时间戳窗去重，避免双击反转静音
    lastPointerUpAt = performance.now();
    if (didLongPress) {
        didLongPress = false;
        store.endPushToTalk();
        return;
    }
    store.toggleMute();
}

function onMutePointerCancel(ev: PointerEvent) {
    if (activePointerId !== ev.pointerId) return;
    activePointerId = null;
    clearPressTimer();
    if (didLongPress) {
        didLongPress = false;
        store.endPushToTalk();
    }
}

/** 键盘焦点触发 click（Enter / Space）仍可正常切换静音，同时过滤 pointerup 后的合成 click。 */
function onMuteClick() {
    if (performance.now() - lastPointerUpAt < 400) return;
    store.toggleMute();
}

// PC 端静音时按住空格临时插话，松手提交（仅当焦点不在输入框内时生效）
function isEditableTarget(target: EventTarget | null): boolean {
    if (!(target instanceof HTMLElement)) return false;
    const tag = target.tagName;
    return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || target.isContentEditable;
}

function onKeyDown(ev: KeyboardEvent) {
    if (!store.isActive.value || ev.defaultPrevented || ev.isComposing) return;
    if (ev.code === "Space" && !isEditableTarget(ev.target)) {
        if (store.pttActive.value) {
            ev.preventDefault();
            return;
        }
        if (!ev.repeat && store.muted.value) {
            ev.preventDefault();
            store.beginPushToTalk();
        }
    } else if (ev.key === "Escape" && store.fullscreen.value && !ctx.ui.hasOpenDialog()) {
        ev.preventDefault();
        store.setFullscreen(false);
    }
}

function onKeyUp(ev: KeyboardEvent) {
    if (ev.code === "Space" && store.pttActive.value) {
        ev.preventDefault();
        store.endPushToTalk();
    }
}

function onWindowBlur() {
    if (store.pttActive.value) {
        store.endPushToTalk();
    }
}

onMounted(() => {
    store.setOverlayMounted(true);
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("keyup", onKeyUp);
    window.addEventListener("blur", onWindowBlur);
});

onUnmounted(() => {
    store.setOverlayMounted(false);
    offState();
    window.removeEventListener("keydown", onKeyDown);
    window.removeEventListener("keyup", onKeyUp);
    window.removeEventListener("blur", onWindowBlur);
    clearPressTimer();
    if (store.pttActive.value) {
        store.endPushToTalk();
    }
});

const formattedTime = computed(() => {
    const total = store.elapsedSec.value;
    const m = String(Math.floor(total / 60)).padStart(2, "0");
    const s = String(total % 60).padStart(2, "0");
    return `${m}:${s}`;
});

const statusText = computed(() => {
    if (store.pttActive.value) return tr("临时发言中（松手发送）", "Push-to-talk (release to send)");
    switch (store.state.value) {
        case "connecting":
            return tr("正在接通…", "Connecting…");
        case "listening":
            return store.muted.value
                ? tr("已静音 · 长按麦克风可临时说话", "Muted · hold mic to speak")
                : tr("正在倾听…", "Listening…");
        case "user_speaking":
            return tr("正在听你说…", "Hearing you…");
        case "thinking":
            return tr("思考中…", "Thinking…");
        case "tool_running":
            return store.toolName.value
                ? tr(`正在执行 ${store.toolName.value}…`, `Running ${store.toolName.value}…`)
                : tr("正在执行工具…", "Running tool…");
        case "speaking":
            return tr("正在说话 · 开口或轻点打断", "Speaking · talk or tap to interrupt");
        default:
            return "";
    }
});

const canInterrupt = computed(
    () =>
        store.aiPlaying.value
        || store.state.value === "speaking"
        || store.state.value === "thinking"
        || store.state.value === "tool_running",
);

const isOtherSession = computed(
    () => Boolean(store.activeSessionId.value) && currentSessionKey.value !== store.activeSessionId.value,
);

const orbScale = computed(() => {
    const level = store.state.value === "speaking" ? store.aiLevel.value : store.micLevel.value;
    return 1 + Math.min(0.28, level * 0.28);
});

const orbRingScale = computed(() => {
    const level = store.state.value === "speaking" ? store.aiLevel.value : store.micLevel.value;
    return 1.12 + Math.min(0.42, level * 0.48);
});

const orbToneClass = computed(() => {
    switch (store.state.value) {
        case "speaking":
            return "vc-orb-speaking";
        case "thinking":
        case "tool_running":
            return "vc-orb-thinking";
        case "user_speaking":
            return "vc-orb-user";
        case "connecting":
            return "vc-orb-connecting";
        default:
            return store.muted.value && !store.pttActive.value ? "vc-orb-muted" : "vc-orb-listening";
    }
});

function onOrbClick() {
    if (canInterrupt.value) {
        store.interrupt();
    }
}

function viewChatCode() {
    store.setFullscreen(false);
    if (isOtherSession.value) store.jumpToCallSession();
}
</script>

<template>
    <div v-if="store.isActive.value">
        <!-- 紧凑底部通话条（PC 默认 / 移动端最小化后展示） -->
        <div
            v-if="!store.fullscreen.value"
            class="vc-dock flex items-center gap-2.5 rounded-2xl border border-base-300/80 bg-base-200/90 px-3 py-2 shadow-sm backdrop-blur"
        >
            <button
                type="button"
                class="vc-mini-orb shrink-0"
                :class="orbToneClass"
                :style="{ transform: `scale(${Math.min(1.18, orbScale)})` }"
                :title="canInterrupt ? tr('点击打断', 'Tap to interrupt') : tr('展开全屏通话', 'Expand voice call')"
                @click="canInterrupt ? store.interrupt() : store.setFullscreen(true)"
            />

            <div class="min-w-0 flex-1">
                <div class="flex items-center gap-2 text-xs">
                    <span class="font-medium truncate">{{ store.activeAgentName.value }}</span>
                    <span class="text-base-content/50 tabular-nums">{{ formattedTime }}</span>
                    <span class="text-base-content/60 truncate">{{ statusText }}</span>
                    <button
                        v-if="isOtherSession"
                        type="button"
                        class="link link-primary text-[11px] shrink-0"
                        @click="store.jumpToCallSession()"
                    >
                        {{ tr("回到通话会话", "Return to call") }}
                    </button>
                </div>
                <p
                    v-if="store.subtitle.value.text"
                    class="mt-0.5 truncate text-xs text-base-content/75"
                >
                    <span class="opacity-55 mr-1">
                        {{ store.subtitle.value.role === "user" ? tr("我：", "Me: ") : "" }}
                    </span>
                    {{ store.subtitle.value.text }}
                </p>
            </div>

            <div class="flex items-center gap-1 shrink-0">
                <button
                    type="button"
                    class="btn btn-circle btn-xs select-none"
                    :class="store.pttActive.value ? 'btn-success' : store.muted.value ? 'btn-warning' : 'btn-ghost'"
                    :title="store.muted.value ? tr('取消静音（长按或按住空格临时说话）', 'Unmute (hold or Space to PTT)') : tr('静音', 'Mute')"
                    @pointerdown="onMutePointerDown"
                    @pointerup="onMutePointerUp"
                    @pointercancel="onMutePointerCancel"
                    @contextmenu.prevent
                    @click="onMuteClick"
                >
                    <MicrophoneIcon class="h-4 w-4" />
                </button>

                <button
                    type="button"
                    class="btn btn-ghost btn-circle btn-xs"
                    :title="tr('展开沉浸通话界面', 'Expand fullscreen')"
                    @click="store.setFullscreen(true)"
                >
                    <ArrowsPointingOutIcon class="h-4 w-4" />
                </button>

                <button
                    type="button"
                    class="btn btn-error btn-circle btn-xs text-error-content"
                    :title="tr('挂断通话', 'Hang up')"
                    @click="store.hangup()"
                >
                    <PhoneXMarkIcon class="h-4 w-4" />
                </button>
            </div>
        </div>

        <!-- 沉浸全屏通话层（移动端默认 / PC 点击展开；外层挂 data-seed-ext-scope 以匹配后代作用域 CSS） -->
        <Teleport to="body">
            <div
                v-if="store.isActive.value && store.fullscreen.value"
                data-seed-ext-scope="voice-call"
            >
                <div class="vc-fullscreen fixed inset-0 z-[70] flex flex-col justify-between bg-base-100/95 text-base-content backdrop-blur-xl">
                <!-- 顶栏：收起查看聊天 + Agent 名称与时长（顶部内边距由 vc-safe-top 统一控制，避免 Tailwind utilities 覆盖 safe-area） -->
                <header class="vc-safe-top flex items-center justify-between px-4 pb-2">
                    <button
                        type="button"
                        class="btn btn-ghost btn-sm gap-1 rounded-full"
                        @click="store.setFullscreen(false)"
                    >
                        <ChevronDownIcon class="h-4 w-4" />
                        <span>{{ tr("收起看聊天", "Minimize") }}</span>
                    </button>

                    <div class="flex flex-col items-center">
                        <span class="text-sm font-semibold">{{ store.activeAgentName.value }}</span>
                        <span class="text-xs text-base-content/55 tabular-nums">{{ formattedTime }}</span>
                    </div>

                    <div class="w-20 flex justify-end">
                        <button
                            v-if="store.hasCodeHint.value"
                            type="button"
                            class="btn btn-ghost btn-xs gap-1 text-primary"
                            @click="viewChatCode"
                        >
                            <CodeBracketIcon class="h-3.5 w-3.5" />
                            <span>{{ tr("看代码", "Code") }}</span>
                        </button>
                    </div>
                </header>

                <!-- 中央呼吸声波球 + 实时字幕 -->
                <main class="flex flex-1 flex-col items-center justify-center px-6 text-center">
                    <div class="relative flex items-center justify-center">
                        <div
                            class="vc-orb-ring"
                            :class="orbToneClass"
                            :style="{ transform: `scale(${orbRingScale})` }"
                        />
                        <button
                            type="button"
                            class="vc-orb"
                            :class="orbToneClass"
                            :style="{ transform: `scale(${orbScale})` }"
                            :aria-label="statusText"
                            @click="onOrbClick"
                        >
                            <img
                                v-if="store.activeAgentAvatar.value"
                                :src="store.activeAgentAvatar.value"
                                alt=""
                                class="h-20 w-20 rounded-full object-cover opacity-90 shadow-inner pointer-events-none"
                            />
                            <span
                                v-else-if="store.activeAgentEmoji.value"
                                class="text-4xl select-none pointer-events-none"
                            >{{ store.activeAgentEmoji.value }}</span>
                        </button>
                    </div>

                    <p class="mt-8 text-sm font-medium text-base-content/75">
                        {{ statusText }}
                    </p>

                    <div class="mt-5 min-h-[4.5rem] max-w-md px-2">
                        <p
                            v-if="store.subtitle.value.text"
                            class="line-clamp-3 text-base leading-relaxed text-base-content/90"
                        >
                            <span
                                v-if="store.subtitle.value.role === 'user'"
                                class="text-xs text-base-content/50 mr-1.5"
                            >{{ tr("我", "You") }}</span>
                            {{ store.subtitle.value.text }}
                        </p>
                    </div>
                </main>

                <!-- 底部操作区：大圆按钮（静音/长按插话 + 红色挂断），底部内边距由 vc-safe-bottom 统一控制 -->
                <footer class="vc-safe-bottom flex flex-col items-center gap-3 px-6 pt-2">
                    <div class="flex items-center justify-center gap-12">
                        <div class="flex flex-col items-center gap-1.5">
                            <button
                                type="button"
                                class="vc-ctrl-btn select-none"
                                :class="store.pttActive.value
                                    ? 'bg-success text-success-content scale-105'
                                    : store.muted.value
                                        ? 'bg-warning/20 text-warning border border-warning/50'
                                        : 'bg-base-200 text-base-content hover:bg-base-300'"
                                @pointerdown="onMutePointerDown"
                                @pointerup="onMutePointerUp"
                                @pointercancel="onMutePointerCancel"
                                @contextmenu.prevent
                                @click="onMuteClick"
                            >
                                <MicrophoneIcon class="h-7 w-7" />
                            </button>
                            <span class="text-xs text-base-content/60">
                                {{ store.pttActive.value ? tr("松开发送", "Release") : store.muted.value ? tr("已静音", "Muted") : tr("静音", "Mute") }}
                            </span>
                        </div>

                        <div class="flex flex-col items-center gap-1.5">
                            <button
                                type="button"
                                class="vc-ctrl-btn bg-error text-error-content hover:brightness-110"
                                @click="store.hangup()"
                            >
                                <PhoneXMarkIcon class="h-7 w-7" />
                            </button>
                            <span class="text-xs text-base-content/60">
                                {{ tr("挂断", "End") }}
                            </span>
                        </div>
                    </div>
                </footer>
                </div>
            </div>
        </Teleport>
    </div>
</template>

<style scoped>
.vc-safe-top {
    padding-top: max(0.75rem, env(safe-area-inset-top));
}
.vc-safe-bottom {
    padding-bottom: max(2rem, env(safe-area-inset-bottom));
}

.vc-mini-orb {
    width: 1.75rem;
    height: 1.75rem;
    border-radius: 9999px;
    transition: transform 90ms ease-out, background 250ms ease, box-shadow 250ms ease;
}

.vc-orb {
    position: relative;
    z-index: 2;
    width: 9.5rem;
    height: 9.5rem;
    border-radius: 9999px;
    display: flex;
    align-items: center;
    justify-content: center;
    cursor: pointer;
    border: none;
    transition: transform 95ms ease-out, background 300ms ease, box-shadow 300ms ease;
}

.vc-orb-ring {
    position: absolute;
    z-index: 1;
    width: 9.5rem;
    height: 9.5rem;
    border-radius: 9999px;
    opacity: 0.22;
    filter: blur(10px);
    pointer-events: none;
    transition: transform 110ms ease-out, background 300ms ease;
}

.vc-orb-listening {
    background: radial-gradient(circle at 35% 30%, #60a5fa, #2563eb);
    box-shadow: 0 0 36px rgba(59, 130, 246, 0.35);
}

.vc-orb-user {
    background: radial-gradient(circle at 35% 30%, #34d399, #059669);
    box-shadow: 0 0 42px rgba(16, 185, 129, 0.45);
}

.vc-orb-thinking {
    background: radial-gradient(circle at 35% 30%, #c084fc, #7c3aed);
    box-shadow: 0 0 40px rgba(139, 92, 246, 0.4);
    animation: vc-breathe 1.6s ease-in-out infinite;
}

.vc-orb-speaking {
    background: radial-gradient(circle at 35% 30%, #38bdf8, #6366f1);
    box-shadow: 0 0 48px rgba(99, 102, 241, 0.48);
}

.vc-orb-connecting {
    background: radial-gradient(circle at 35% 30%, #94a3b8, #475569);
    animation: vc-breathe 1.2s ease-in-out infinite;
}

.vc-orb-muted {
    background: radial-gradient(circle at 35% 30%, #9ca3af, #4b5563);
    box-shadow: none;
}

.vc-ctrl-btn {
    width: 4.25rem;
    height: 4.25rem;
    border-radius: 9999px;
    display: flex;
    align-items: center;
    justify-content: center;
    transition: transform 120ms ease, background-color 180ms ease;
    touch-action: manipulation;
}

@keyframes vc-breathe {
    0%, 100% {
        opacity: 0.88;
    }
    50% {
        opacity: 1;
    }
}
</style>
