import { defineVueExtensionView } from "@seedagent/sdk/ui";
import PermissionToggle from "./PermissionToggle.vue";
import { consumePendingPermissionMode, resetPermissionStore } from "./permission-store";

export default defineVueExtensionView(PermissionToggle, {
    activate(ctx) {
        const off = ctx.input.registerPromptOptionsProvider(() => {
            const next = consumePendingPermissionMode();
            return next ? { permissionMode: next } : undefined;
        });
        return () => {
            off();
            resetPermissionStore();
        };
    },
});
