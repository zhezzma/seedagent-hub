import { reactive } from "vue";
import { useExtensionStore, type ExtensionHostContext } from "@seedagent/sdk/ui";

export interface PanelState {
    selectedId: string;
    expanded: boolean;
    closeExpanded?: () => void;
}
export function terminalPanelState(ctx: ExtensionHostContext, agentId: string): PanelState {
    const agents = useExtensionStore(ctx, "project-runtime:terminal-panels", () => reactive(new Map<string, PanelState>()));
    if (!agents.has(agentId)) agents.set(agentId, { selectedId: "", expanded: false });
    return agents.get(agentId)!;
}
