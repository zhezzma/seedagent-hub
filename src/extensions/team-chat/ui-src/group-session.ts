import { defineVueExtensionView, pickLocaleText, type TriggerCompletionItem } from "@seedagent/sdk/ui";
import GroupTurnBar from "./GroupTurnBar.vue";
import {
    applyTeamState,
    getGroupDetail,
    loadGroupDetail,
    resetGroupStore,
    syncGroupSession,
    type GroupTurnState,
} from "./group-store";

export default defineVueExtensionView(GroupTurnBar, {
    activate(ctx) {
        let syncedKey: string | undefined;
        const triggerSync = (key: string | undefined) => {
            if (!key) {
                syncedKey = undefined;
                syncGroupSession(ctx, undefined);
                return;
            }
            const snap = ctx.state.get();
            if (snap.session?.ownerExtensionId === "team-chat") {
                if (syncedKey === key) return;
                syncedKey = key;
            }
            syncGroupSession(ctx, key);
        };
        triggerSync(ctx.session.key);
        const offSession = ctx.events.onSessionChange((key) => {
            syncedKey = undefined;
            triggerSync(key);
        });
        // 冷启动直达群聊 URL 时 sessionKey 可能早于 session 元数据就绪，监听 state.onChange 补拉群详情（同会话只补拉一次）
        const offState = ctx.state.onChange((snap) => {
            if (snap.sessionKey && snap.session?.ownerExtensionId === "team-chat" && syncedKey !== snap.sessionKey && !getGroupDetail(ctx, snap.sessionKey)) {
                syncedKey = snap.sessionKey;
                syncGroupSession(ctx, snap.sessionKey);
            }
        });
        const offTeamState = ctx.events.on("ext.team_state", (payload: unknown, sessionId?: string) => {
            if (payload && typeof payload === "object") {
                applyTeamState(ctx, sessionId, payload as GroupTurnState);
            }
        });
        const offTrigger = ctx.input.registerTriggerProvider({
            trigger: "@",
            title: { zh: "提及群成员", en: "Mention member" },
            priority: 10,
            async query(query, state) {
                if (state.session?.ownerExtensionId !== "team-chat" || !state.sessionKey) {
                    return null;
                }
                let detail = getGroupDetail(ctx, state.sessionKey);
                if (!detail) {
                    detail = (await loadGroupDetail(ctx, state.sessionKey)) ?? undefined;
                }
                if (!detail) return [];
                const q = query.trim().toLowerCase();
                const items: TriggerCompletionItem[] = [
                    {
                        id: "everyone",
                        label: "everyone",
                        description: pickLocaleText(ctx.locale, { zh: "通知全部成员", en: "Notify all members" }),
                        insertText: "@everyone ",
                        badge: "ALL",
                    },
                    ...detail.members.map((m) => ({
                        id: m.key,
                        label: m.name,
                        description: m.description || (m.source.type === "agent" ? `agent: ${m.source.agentId}` : "inline"),
                        insertText: `@${m.name} `,
                        badge: m.source.type === "agent" ? "Agent" : undefined,
                    })),
                ];
                if (!q) return items;
                return items.filter(
                    (it) => it.label.toLowerCase().includes(q) || (it.description ?? "").toLowerCase().includes(q),
                );
            },
        });
        return () => {
            offSession();
            offState();
            offTeamState();
            offTrigger();
            resetGroupStore(ctx);
        };
    },
});
