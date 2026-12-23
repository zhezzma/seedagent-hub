import { ref, type Ref } from "vue";
import { useExtensionStore, type ExtensionHostContext } from "@seedagent/sdk/ui";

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
