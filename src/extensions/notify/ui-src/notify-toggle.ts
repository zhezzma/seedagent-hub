import { ref, type Ref } from "vue";
import { defineVueExtensionView, useExtensionStore, type ExtensionHostContext } from "@seedagent/sdk/ui";
import NotifyToggle from "./NotifyToggle.vue";

export interface NotifyStore {
    enabledBySession: Ref<Record<string, boolean>>;
    setEnabled(sessionKey: string, enabled: boolean): void;
}

export function getNotifyStore(ctx: ExtensionHostContext): NotifyStore {
    return useExtensionStore<NotifyStore>(ctx, "notify-store", () => {
        const enabledBySession = ref<Record<string, boolean>>({});
        return {
            enabledBySession,
            setEnabled(sessionKey: string, enabled: boolean) {
                enabledBySession.value = {
                    ...enabledBySession.value,
                    [sessionKey]: enabled,
                };
            },
        };
    });
}

export default defineVueExtensionView(NotifyToggle, {
    activate(ctx) {
        const store = getNotifyStore(ctx);
        const off = ctx.events.on("ext.notify_state", (data, key) => {
            const targetKey = key || ctx.session.key;
            if (!targetKey || !data || typeof data !== "object") return;
            const d = data as { enabled?: unknown };
            if (typeof d.enabled === "boolean") {
                store.setEnabled(targetKey, d.enabled);
            }
        });
        return () => {
            off();
            store.enabledBySession.value = {};
        };
    },
});
