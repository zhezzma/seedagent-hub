<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from "vue";
import {
    ArrowsPointingInIcon,
    ArrowsPointingOutIcon,
    MicrophoneIcon,
    PhoneXMarkIcon,
} from "@heroicons/vue/24/outline";
import { pickLocaleText, useHostContext } from "@seedagent/sdk/ui";
import { getVoiceCallStore } from "./call-store";
import {
    clampX,
    clampY,
    DRAG_THRESHOLD_PX,
    loadSavedDockPosition,
    resolveDockedPosition,
    saveDockPosition,
    snapToNearestEdge,
    type DockSide,
} from "./dock-drag";

const ctx = useHostContext();
const store = getVoiceCallStore(ctx);
const tr = (zh: string, en: string) => pickLocaleText(ctx.locale, { zh, en });

// ─── 可拖动自动贴边竖胶囊状态（PC 与移动端统一） ────────────────────────────
const capsuleRef = ref<HTMLElement | null>(null);
const dockSide = ref<DockSide>("right");
const dockX = ref(0);
const dockY = ref(160);
const isDragging = ref(false);
const isSnapping = ref(false);

let dragPointerId: number | null = null;
let dragStartX = 0;
let dragStartY = 0;
let dragOriginX = 0;
let dragOriginY = 0;
let dockYRatio = 0.24;
let didDragMove = false;
let lastDragEndAt = 0;

// 宿主用通用 content-area 标记实际内容列；全局浮层不依赖侧栏的 DOM 类名或固定宽度。
let dockArea: Element | null = null;
let dockAreaResizeObserver: ResizeObserver | null = null;
let routeObserver: MutationObserver | null = null;

function getDockArea(): Element | null {
    if (typeof window === "undefined" || !window.matchMedia("(min-width: 1024px)").matches) return null;
    return document.querySelector('[data-seed-content-area="chat"]')
        ?? document.querySelector('[data-seed-content-area="main"]');
}

function observeDockArea() {
    const area = getDockArea();
    if (area === dockArea) return;
    dockAreaResizeObserver?.disconnect();
    dockArea = area;
    if (area) dockAreaResizeObserver?.observe(area);
}

function readCssPx(style: CSSStyleDeclaration | null, varName: string): number {
    if (!style) return 0;
    const n = Number.parseFloat(style.getPropertyValue(varName));
    return Number.isFinite(n) && n > 0 ? n : 0;
}

function measureDockRect() {
    const vw = typeof window !== "undefined" ? window.innerWidth : 390;
    const vh = typeof window !== "undefined" ? window.innerHeight : 844;
    const el = capsuleRef.value;
    const rect = el?.getBoundingClientRect();
    const style = el && typeof window !== "undefined" ? window.getComputedStyle(el) : null;
    const sal = readCssPx(style, "--vc-sal");
    const sar = readCssPx(style, "--vc-sar");
    const sat = readCssPx(style, "--vc-sat");
    const sab = readCssPx(style, "--vc-sab");
    const area = getDockArea()?.getBoundingClientRect();
    return {
        viewportWidth: vw,
        viewportHeight: vh,
        boxWidth: rect && rect.width > 0 ? rect.width : 50,
        boxHeight: rect && rect.height > 0 ? rect.height : 196,
        // PC 左右栏占用空间由内容列实际边界给出；手机仍按视口与安全区。
        leftInset: Math.max(10 + sal, 10 + (area?.left ?? 0)),
        rightInset: Math.max(10 + sar, 10 + (area ? vw - area.right : 0)),
        topInset: Math.max(72, 12 + sat),
        bottomInset: Math.max(96, 16 + sab),
    };
}

function syncDockedPosition(saved: { side: DockSide; yRatio: number } | null) {
    const rect = measureDockRect();
    const pos = resolveDockedPosition(saved, rect);
    dockSide.value = pos.side;
    dockX.value = pos.x;
    dockY.value = pos.y;
    if (saved) {
        dockYRatio = saved.yRatio;
    } else if (rect.viewportHeight > 0) {
        dockYRatio = pos.y / rect.viewportHeight;
    }
}

function snapAndPersistCurrentPosition() {
    const rect = measureDockRect();
    const snapped = snapToNearestEdge(dockX.value, dockY.value, rect);
    isSnapping.value = true;
    dockSide.value = snapped.side;
    dockX.value = snapped.x;
    dockY.value = snapped.y;
    if (rect.viewportHeight > 0) {
        dockYRatio = snapped.y / rect.viewportHeight;
    }
    saveDockPosition(snapped.side, snapped.y, rect.viewportHeight);
}

function onCapsulePointerDown(ev: PointerEvent) {
    if (ev.button !== 0 && ev.pointerType === "mouse") return;
    // 多指触控保护：已有活跃拖拽指针时忽略第二根手指，避免覆盖状态导致胶囊悬停屏中
    if (dragPointerId !== null) return;
    dragPointerId = ev.pointerId;
    dragStartX = ev.clientX;
    dragStartY = ev.clientY;
    dragOriginX = dockX.value;
    dragOriginY = dockY.value;
    didDragMove = false;
    isSnapping.value = false;
}

function onWindowPointerMove(ev: PointerEvent) {
    if (dragPointerId !== ev.pointerId) return;
    // 静音长按临时说话已激活时锁定手势，防止手指轻微抖动误触发拖拽并切断发言
    if (didLongPress) {
        dragPointerId = null;
        return;
    }
    const dx = ev.clientX - dragStartX;
    const dy = ev.clientY - dragStartY;
    if (!didDragMove) {
        if (Math.hypot(dx, dy) < DRAG_THRESHOLD_PX) return;
        didDragMove = true;
        isDragging.value = true;
        // 拖动一旦生效立刻取消静音长按定时器，避免拖动误触发临时说话
        cancelMuteGesture();
        try {
            capsuleRef.value?.setPointerCapture?.(ev.pointerId);
        } catch {
            // ignore
        }
    }
    const rect = measureDockRect();
    dockX.value = clampX(dragOriginX + dx, rect);
    dockY.value = clampY(dragOriginY + dy, rect);
}

function finishCapsuleDrag(ev: PointerEvent) {
    // 胶囊态未抢 capture 时，手指若滑出静音键外才抬起，由 window 兜底结束长按 PTT 或取消短按计时
    if (mutePointerId === ev.pointerId) {
        if (didLongPress) {
            cancelMuteGesture();
        } else {
            mutePointerId = null;
            clearPressTimer();
        }
    }
    if (dragPointerId !== ev.pointerId) return;
    dragPointerId = null;
    try {
        capsuleRef.value?.releasePointerCapture?.(ev.pointerId);
    } catch {
        // ignore
    }
    if (!didDragMove) return;
    didDragMove = false;
    isDragging.value = false;
    lastDragEndAt = performance.now();
    snapAndPersistCurrentPosition();
}

function justFinishedDragging(): boolean {
    // 对齐移动端 WebView 合成 click 滞后窗（最高 ~300ms），避免拖完误触挂断/静音
    return performance.now() - lastDragEndAt < 400;
}

function onViewportResize() {
    observeDockArea();
    if (!store.isActive.value || store.fullscreen.value || isDragging.value) return;
    isSnapping.value = false;
    syncDockedPosition({ side: dockSide.value, yRatio: dockYRatio });
}

// ─── 静音按钮长按手势（>220ms 临时说话 PTT，松手发 ForceEndTurn；短按切换静音） ──
let pressTimer: ReturnType<typeof setTimeout> | null = null;
let mutePointerId: number | null = null;
let didLongPress = false;
let lastPointerUpAt = 0;

function clearPressTimer() {
    if (pressTimer) {
        clearTimeout(pressTimer);
        pressTimer = null;
    }
}

function cancelMuteGesture() {
    mutePointerId = null;
    clearPressTimer();
    if (didLongPress) {
        didLongPress = false;
        store.endPushToTalk();
    }
}

watch(
    () => store.isActive.value && !store.fullscreen.value,
    async (visible) => {
        if (!visible) {
            // 胶囊隐藏/卸载（远端挂断或切全屏）时彻底复位拖拽与静音手势，防残留脏指针锁死下次操作
            dragPointerId = null;
            didDragMove = false;
            isDragging.value = false;
            isSnapping.value = false;
            cancelMuteGesture();
            return;
        }
        isSnapping.value = false;
        await nextTick();
        observeDockArea();
        syncDockedPosition(loadSavedDockPosition());
    },
    { immediate: true },
);

function onMutePointerDown(ev: PointerEvent) {
    if (ev.button !== 0 && ev.pointerType === "mouse") return;
    if (mutePointerId !== null) return;
    mutePointerId = ev.pointerId;
    didLongPress = false;
    // 全屏态大按钮需要 pointerCapture；贴边胶囊态留给外层拖拽接管，不抢 capture
    if (store.fullscreen.value) {
        try {
            (ev.currentTarget as HTMLElement | null)?.setPointerCapture?.(ev.pointerId);
        } catch {
            // ignore
        }
    }
    if (!store.muted.value) return;
    clearPressTimer();
    pressTimer = setTimeout(() => {
        if (isDragging.value) return;
        didLongPress = true;
        dragPointerId = null;
        store.beginPushToTalk();
    }, 220);
}

function onMutePointerUp(ev: PointerEvent) {
    if (mutePointerId !== ev.pointerId) return;
    mutePointerId = null;
    clearPressTimer();
    if (store.fullscreen.value) {
        try {
            (ev.currentTarget as HTMLElement | null)?.releasePointerCapture?.(ev.pointerId);
        } catch {
            // ignore
        }
    }
    if (isDragging.value || justFinishedDragging()) return;
    // 移动端 WebView 合成 click 可能滞后 50~300ms，用时间戳窗去重避免双击反转静音
    lastPointerUpAt = performance.now();
    if (didLongPress) {
        didLongPress = false;
        store.endPushToTalk();
        return;
    }
    store.toggleMute();
}

function onMutePointerCancel(ev: PointerEvent) {
    if (mutePointerId !== ev.pointerId) return;
    cancelMuteGesture();
}

/** 键盘焦点触发 click（Enter / Space）仍可正常切换静音，同时过滤 pointerup / 拖拽后的合成 click。 */
function onMuteClick() {
    if (justFinishedDragging() || performance.now() - lastPointerUpAt < 400) return;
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
    if (dragPointerId !== null) {
        dragPointerId = null;
        if (didDragMove) {
            didDragMove = false;
            isDragging.value = false;
            snapAndPersistCurrentPosition();
        }
    }
    cancelMuteGesture();
    if (store.pttActive.value) {
        store.endPushToTalk();
    }
}

onMounted(() => {
    // 侧栏开合、拖动分隔条不一定触发 window.resize，观察内容列尺寸变化。
    dockAreaResizeObserver = new ResizeObserver(onViewportResize);
    dockArea = null;
    observeDockArea();
    const main = document.querySelector('[data-seed-content-area="main"]');
    if (main) {
        // 路由切换时替换中心列，只观察路由容器的直接子节点。
        routeObserver = new MutationObserver(onViewportResize);
        routeObserver.observe(main, { childList: true });
    }
    window.addEventListener("pointermove", onWindowPointerMove);
    window.addEventListener("pointerup", finishCapsuleDrag);
    window.addEventListener("pointercancel", finishCapsuleDrag);
    window.addEventListener("resize", onViewportResize);
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("keyup", onKeyUp);
    window.addEventListener("blur", onWindowBlur);
});

onUnmounted(() => {
    dockAreaResizeObserver?.disconnect();
    routeObserver?.disconnect();
    dockArea = null;
    window.removeEventListener("pointermove", onWindowPointerMove);
    window.removeEventListener("pointerup", finishCapsuleDrag);
    window.removeEventListener("pointercancel", finishCapsuleDrag);
    window.removeEventListener("resize", onViewportResize);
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

function onCapsuleOrbClick() {
    if (justFinishedDragging()) return;
    if (canInterrupt.value) {
        store.interrupt();
        return;
    }
    store.jumpToCallSession();
}

function onCapsuleHangupClick() {
    if (justFinishedDragging()) return;
    store.hangup();
}

function onCapsuleExpandClick() {
    if (justFinishedDragging()) return;
    store.setFullscreen(true);
}

function onOrbClick() {
    if (canInterrupt.value) {
        store.interrupt();
    }
}
</script>

<template>
    <div v-if="store.isActive.value">
        <!-- 最小化态：全局可拖动、松手自动吸贴左右边的竖向悬浮胶囊（PC 与移动端统一） -->
        <div
            v-if="!store.fullscreen.value"
            ref="capsuleRef"
            class="vc-capsule"
            :class="{
                'vc-capsule-snapping': isSnapping,
                'vc-capsule-dragging': isDragging,
            }"
            :style="{
                transform: `translate3d(${dockX}px, ${dockY}px, 0)`,
            }"
            @pointerdown="onCapsulePointerDown"
        >
            <!-- 迷你声波头像/状态球：AI 说话中轻点打断，空闲轻点回到通话会话 -->
            <button
                type="button"
                class="vc-capsule-orb"
                :class="orbToneClass"
                :style="{ transform: `scale(${Math.min(1.14, orbScale)})` }"
                :title="`${store.activeAgentName.value} · ${formattedTime} · ${statusText}`"
                :aria-label="canInterrupt ? tr('打断 AI', 'Interrupt AI') : tr('回到通话会话', 'Return to call session')"
                @click="onCapsuleOrbClick"
            >
                <img
                    v-if="store.activeAgentAvatar.value"
                    :src="store.activeAgentAvatar.value"
                    alt=""
                    class="h-7 w-7 rounded-full object-cover pointer-events-none"
                />
                <span
                    v-else-if="store.activeAgentEmoji.value"
                    class="text-sm leading-none select-none pointer-events-none"
                >{{ store.activeAgentEmoji.value }}</span>
            </button>

            <!-- 挂断电话 -->
            <button
                type="button"
                class="vc-capsule-btn vc-capsule-hangup"
                :title="tr('挂断通话', 'Hang up')"
                :aria-label="tr('挂断通话', 'Hang up')"
                @click="onCapsuleHangupClick"
            >
                <PhoneXMarkIcon class="h-5 w-5" />
            </button>

            <!-- 静音 / 长按临时插话 -->
            <button
                type="button"
                class="vc-capsule-btn"
                :class="store.pttActive.value ? 'vc-capsule-ptt' : store.muted.value ? 'vc-capsule-muted' : ''"
                :title="store.muted.value ? tr('取消静音（长按或按住空格临时说话）', 'Unmute (hold or Space to PTT)') : tr('静音', 'Mute')"
                :aria-label="store.muted.value ? tr('取消静音', 'Unmute') : tr('静音', 'Mute')"
                @pointerdown="onMutePointerDown"
                @pointerup="onMutePointerUp"
                @pointercancel="onMutePointerCancel"
                @contextmenu.prevent
                @click="onMuteClick"
            >
                <MicrophoneIcon class="h-5 w-5" />
            </button>

            <!-- 展开全屏沉浸声波球 -->
            <button
                type="button"
                class="vc-capsule-btn"
                :title="tr('展开沉浸通话界面', 'Expand fullscreen')"
                :aria-label="tr('展开沉浸通话界面', 'Expand fullscreen')"
                @click="onCapsuleExpandClick"
            >
                <ArrowsPointingOutIcon class="h-5 w-5" />
            </button>
        </div>

        <!-- 沉浸全屏通话层（移动端默认 / 点击胶囊展开） -->
        <div
            v-else
            class="vc-fullscreen fixed inset-0 z-[70] flex flex-col justify-between bg-base-100/95 text-base-content backdrop-blur-xl"
        >
            <!-- 顶栏：居中 Agent 名称与时长，右上角极简收起图标 -->
            <header class="vc-safe-top flex items-center justify-between px-4 pb-2">
                <div class="w-9 shrink-0" />

                <div class="flex min-w-0 flex-1 flex-col items-center px-2">
                    <span class="max-w-full truncate text-sm font-semibold">{{ store.activeAgentName.value }}</span>
                    <span class="text-xs text-base-content/55 tabular-nums">{{ formattedTime }}</span>
                </div>

                <button
                    type="button"
                    class="btn btn-ghost btn-circle btn-sm w-9 h-9 shrink-0"
                    :title="tr('收起为悬浮胶囊', 'Minimize to floating capsule')"
                    :aria-label="tr('收起为悬浮胶囊', 'Minimize to floating capsule')"
                    @click="store.setFullscreen(false)"
                >
                    <ArrowsPointingInIcon class="h-5 w-5" />
                </button>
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

            <!-- 底部操作区：大圆按钮（静音/长按插话 + 红色挂断），单手拇指友好 -->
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
</template>

<style scoped>
.vc-safe-top {
    padding-top: max(0.75rem, env(safe-area-inset-top));
}
.vc-safe-bottom {
    padding-bottom: max(2rem, env(safe-area-inset-bottom));
}

.vc-capsule {
    --vc-sal: env(safe-area-inset-left, 0px);
    --vc-sar: env(safe-area-inset-right, 0px);
    --vc-sat: env(safe-area-inset-top, 0px);
    --vc-sab: env(safe-area-inset-bottom, 0px);
    position: fixed;
    top: 0;
    left: 0;
    z-index: 75;
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 0.5rem;
    padding: 0.45rem 0.35rem;
    border-radius: 9999px;
    background: rgba(32, 34, 42, 0.84);
    color: #f8fafc;
    border: 1px solid rgba(255, 255, 255, 0.14);
    box-shadow: 0 10px 28px rgba(0, 0, 0, 0.34);
    backdrop-filter: blur(16px);
    -webkit-backdrop-filter: blur(16px);
    touch-action: none;
    user-select: none;
    cursor: grab;
    will-change: transform;
}

.vc-capsule-dragging {
    cursor: grabbing;
    box-shadow: 0 14px 36px rgba(0, 0, 0, 0.45);
}

.vc-capsule-snapping {
    transition: transform 240ms cubic-bezier(0.22, 1, 0.36, 1);
}

.vc-capsule-orb {
    width: 2.25rem;
    height: 2.25rem;
    border-radius: 9999px;
    border: none;
    padding: 0;
    display: flex;
    align-items: center;
    justify-content: center;
    cursor: pointer;
    transition: transform 90ms ease-out, background 250ms ease, box-shadow 250ms ease;
}

.vc-capsule-btn {
    width: 2.35rem;
    height: 2.35rem;
    border-radius: 9999px;
    border: none;
    padding: 0;
    background: transparent;
    color: rgba(248, 250, 252, 0.92);
    display: flex;
    align-items: center;
    justify-content: center;
    cursor: pointer;
    touch-action: none;
    transition: background-color 150ms ease, color 150ms ease, transform 120ms ease;
}

.vc-capsule-btn:hover {
    background: rgba(255, 255, 255, 0.12);
}

.vc-capsule-btn:active {
    transform: scale(0.92);
}

.vc-capsule-hangup {
    color: #f87171;
}

.vc-capsule-hangup:hover {
    background: rgba(239, 68, 68, 0.2);
}

.vc-capsule-muted {
    background: rgba(245, 158, 11, 0.22);
    color: #fbbf24;
}

.vc-capsule-ptt {
    background: #22c55e;
    color: #052e16;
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
