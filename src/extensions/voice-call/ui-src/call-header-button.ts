/**
 * call-header-button.ts — 顶栏通话按钮入口 + 跨路由悬浮通话胶囊兜底。
 *
 * 当用户通话中切换到 /new、/settings、/extensions 等非聊天路由导致 ChatDockArea / CallOverlay 卸载时，
 * 由 activate() 挂载一个极简全局悬浮胶囊（回到通话 / 静音 / 挂断），确保麦克风在线时永不丢失控制权；
 * 扩展停用或切到禁用本扩展的 Agent 时，清理函数同时挂断通话、卸载悬浮胶囊并移除共享 store 避免持有旧 ctx。
 */
import { computed, defineComponent, h } from "vue";
import { defineVueExtensionView, pickLocaleText, type ExtensionHostContext } from "@seedagent/sdk/ui";
import CallHeaderButton from "./CallHeaderButton.vue";
import { getVoiceCallStore } from "./call-store";

const FloatingCallPill = defineComponent({
    name: "VoiceCallFloatingPill",
    props: {
        ctx: { type: Object as () => ExtensionHostContext, required: true },
    },
    setup(props) {
        const store = getVoiceCallStore(props.ctx);
        const tr = (zh: string, en: string) => pickLocaleText(props.ctx.locale, { zh, en });

        const visible = computed(() => store.isActive.value && !store.overlayMounted.value);
        const formatted = computed(() => {
            const total = store.elapsedSec.value;
            const m = String(Math.floor(total / 60)).padStart(2, "0");
            const s = String(total % 60).padStart(2, "0");
            return `${m}:${s}`;
        });

        return () => {
            if (!visible.value) return null;
            return h(
                "div",
                {
                    style: {
                        position: "fixed",
                        right: "16px",
                        bottom: "max(16px, env(safe-area-inset-bottom))",
                        zIndex: 75,
                        display: "flex",
                        alignItems: "center",
                        gap: "8px",
                        padding: "6px 10px 6px 12px",
                        borderRadius: "9999px",
                        background: "var(--color-base-200, #1f2937)",
                        color: "var(--color-base-content, #f9fafb)",
                        border: "1px solid color-mix(in srgb, currentColor 18%, transparent)",
                        boxShadow: "0 8px 24px rgba(0, 0, 0, 0.25)",
                        fontSize: "12px",
                    },
                },
                [
                    h("span", {
                        style: {
                            width: "8px",
                            height: "8px",
                            borderRadius: "9999px",
                            background: store.muted.value ? "#f59e0b" : "#22c55e",
                            flexShrink: 0,
                        },
                    }),
                    h(
                        "button",
                        {
                            type: "button",
                            style: {
                                background: "none",
                                border: "none",
                                color: "inherit",
                                cursor: "pointer",
                                fontWeight: 500,
                                padding: 0,
                                display: "flex",
                                alignItems: "center",
                                gap: "6px",
                            },
                            onClick: () => store.jumpToCallSession(),
                        },
                        [
                            h("span", store.activeAgentName.value || tr("语音通话中", "In Call")),
                            h("span", { style: { opacity: 0.65, fontVariantNumeric: "tabular-nums" } }, formatted.value),
                        ],
                    ),
                    h(
                        "button",
                        {
                            type: "button",
                            style: {
                                border: "none",
                                borderRadius: "9999px",
                                padding: "4px 8px",
                                cursor: "pointer",
                                fontSize: "11px",
                                background: store.muted.value ? "#f59e0b" : "color-mix(in srgb, currentColor 12%, transparent)",
                                color: store.muted.value ? "#111827" : "inherit",
                            },
                            onClick: () => store.toggleMute(),
                        },
                        store.muted.value ? tr("已静音", "Muted") : tr("静音", "Mute"),
                    ),
                    h(
                        "button",
                        {
                            type: "button",
                            style: {
                                border: "none",
                                borderRadius: "9999px",
                                padding: "4px 9px",
                                cursor: "pointer",
                                fontSize: "11px",
                                background: "#ef4444",
                                color: "#ffffff",
                                fontWeight: 500,
                            },
                            onClick: () => store.hangup(),
                        },
                        tr("挂断", "End"),
                    ),
                ],
            );
        };
    },
});

export default defineVueExtensionView(CallHeaderButton, {
    activate(ctx) {
        const store = getVoiceCallStore(ctx);
        let pillHost: HTMLDivElement | null = null;
        let unmountPill: (() => void) | null = null;
        if (typeof document !== "undefined" && document.body) {
            pillHost = document.createElement("div");
            pillHost.setAttribute("data-seed-voice-call-pill", "1");
            document.body.appendChild(pillHost);
            const handle = ctx.mountVue(FloatingCallPill, pillHost, { ctx });
            unmountPill = () => handle.unmount();
        }
        return () => {
            store.dispose();
            ctx.shared.delete("voice-call-store");
            try { unmountPill?.(); } catch { /* ignore */ }
            unmountPill = null;
            if (pillHost) {
                pillHost.remove();
                pillHost = null;
            }
        };
    },
});
