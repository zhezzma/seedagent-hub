import { createDismissibleTaskBarStore, pickLocaleText, type ExtensionHostContext } from "@seedagent/sdk/ui";
import { sortAgentRows } from "./trace-helpers";

export interface BackgroundAgentEntry {
    name: string;
    subagentId: string;
    conversationId: string;
    status: "working" | "idle" | "completed" | "error" | "aborted";
    task?: string;
    lastActivityAt?: number;
}

let storageNamespace = "";

export function setBgStorageNamespace(namespace: string | undefined): void {
    storageNamespace = (namespace ?? "").trim();
}

const store = createDismissibleTaskBarStore<BackgroundAgentEntry>({
    storagePrefix: "seedcode_bgagents_",
    getStorageNamespace: () =>
        storageNamespace || (typeof globalThis.location?.origin === "string" ? globalThis.location.origin : ""),
    getId: (a) => a.name,
    getActivityAt: (a) => a.lastActivityAt ?? 0,
    isWorking: (a) => a.status === "working",
    sort: (items) => sortAgentRows(items),
});

export const panelOpen = store.panelOpen;
export const currentAgents = store.currentItems;
export const sortedAgents = store.sortedItems;
export const workingCount = store.workingCount;
export const barVisible = store.barVisible;
export const syncBgSession = store.syncSession;
export const applyBgAgentsState = store.applyState;
export const resetBgStore = store.reset;
export const toggleBgPanel = store.togglePanel;
export const dismissBgBar = store.dismissBar;

export async function stopBgAgent(ctx: ExtensionHostContext, name: string): Promise<void> {
    const key = store.activeSessionKey.value;
    if (!key) return;
    try {
        const res = await ctx.api.ext<{ agents?: BackgroundAgentEntry[] }>(
            `/sessions/${encodeURIComponent(key)}/background/${encodeURIComponent(name)}/stop`,
            { method: "POST", silent: true },
        );
        if (Array.isArray(res?.agents)) {
            applyBgAgentsState(key, res.agents);
        }
    } catch (e: any) {
        ctx.ui.toast.error(
            e?.message || pickLocaleText(ctx.locale, { zh: "停止后台子代理失败", en: "Failed to stop background subagent" }),
        );
    }
}
