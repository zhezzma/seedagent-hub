import { defineVueExtensionView, pickLocaleText } from "@seedagent/sdk/ui";
import BgAgentsBar from "./BgAgentsBar.vue";
import { applyBgAgentsState, resetBgStore, setBgStorageNamespace, syncBgSession, toggleBgPanel, type BackgroundAgentEntry } from "./bg-store";

export default defineVueExtensionView(BgAgentsBar, {
    activate(ctx) {
        setBgStorageNamespace(ctx.api.getBaseUrl?.());
        syncBgSession(ctx.session.key);
        const offSession = ctx.events.onSessionChange((key) => {
            syncBgSession(key);
        });
        const offState = ctx.events.on("ext.subagent_state", (payload: unknown, sessionId?: string) => {
            const data = payload as { agents?: BackgroundAgentEntry[] } | undefined;
            if (Array.isArray(data?.agents)) {
                applyBgAgentsState(sessionId, data.agents);
            }
        });
        const offCmd = ctx.commands.register({
            name: "bgagents",
            description: { zh: "后台子代理面板", en: "Background Subagents Panel" },
            dropdownLabel: { zh: "/bgagents (后台子代理面板)", en: "/bgagents (Background Subagents)" },
            intercept: "prefix",
            handler() {
                if (!toggleBgPanel()) {
                    ctx.ui.toast.info(pickLocaleText(ctx.locale, {
                        zh: "当前会话暂无后台子代理",
                        en: "No background subagents in this session",
                    }));
                }
            },
        });
        return () => {
            offSession();
            offState();
            offCmd();
            setBgStorageNamespace(undefined);
            resetBgStore();
        };
    },
});
