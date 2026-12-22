/**
 * call-header-button.ts — 顶栏通话按钮入口 + 全局唯一 CallOverlay 宿主挂载。
 *
 * 在 activate() 阶段将 CallOverlay 挂载到 document.body 下带 `[data-seed-ext-scope="voice-call"]`
 * 的持久容器，使贴边悬浮竖胶囊与全屏声波球在切换会话、/new、/settings 等任意路由时都保持连续且样式完整；
 * 扩展停用或切到禁用本扩展的 Agent 时，清理函数自动挂断通话、卸载悬浮层并清空共享 store。
 */
import { defineVueExtensionView } from "@seedagent/sdk/ui";
import CallHeaderButton from "./CallHeaderButton.vue";
import CallOverlay from "./CallOverlay.vue";
import { getVoiceCallStore } from "./call-store";

export default defineVueExtensionView(CallHeaderButton, {
    activate(ctx) {
        const store = getVoiceCallStore(ctx);
        let overlayHost: HTMLDivElement | null = null;
        let unmountOverlay: (() => void) | null = null;

        if (typeof document !== "undefined" && document.body) {
            overlayHost = document.createElement("div");
            overlayHost.setAttribute("data-seed-ext-scope", ctx.extensionId);
            document.body.appendChild(overlayHost);
            try {
                const handle = ctx.mountVue(CallOverlay, overlayHost, {});
                unmountOverlay = () => handle.unmount();
            } catch (err) {
                overlayHost.remove();
                overlayHost = null;
                throw err;
            }
        }

        return () => {
            store.dispose();
            ctx.shared.delete("voice-call-store");
            try { unmountOverlay?.(); } catch { /* ignore */ }
            unmountOverlay = null;
            if (overlayHost) {
                overlayHost.remove();
                overlayHost = null;
            }
        };
    },
});
