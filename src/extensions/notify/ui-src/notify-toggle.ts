import { defineVueExtensionView } from "@seedagent/sdk/ui";
import NotifyToggle from "./NotifyToggle.vue";
import { getNotifyStore } from "./notify-store";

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
