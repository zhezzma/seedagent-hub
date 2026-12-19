import type { ExtensionHostContext, ExtensionViewModule } from "@seedagent/sdk/ui";

function extractLines(data: unknown): string[] | null {
    if (!data || typeof data !== "object") return null;
    const raw = (data as { lines?: unknown }).lines;
    if (!Array.isArray(raw)) return null;
    return raw.filter((item): item is string => typeof item === "string");
}

const statusHeadlessView: ExtensionViewModule = {
    activate(ctx: ExtensionHostContext) {
        const activeSessionKeys = new Set<string>();
        const off = ctx.events.on("ext.status_state", (data, sessionKey) => {
            if (!sessionKey) return;
            const lines = extractLines(data);
            if (!lines) return;
            if (lines.length > 0) {
                activeSessionKeys.add(sessionKey);
            } else {
                activeSessionKeys.delete(sessionKey);
            }
            ctx.ui.setConnectionTooltipLines(sessionKey, lines);
        });
        return () => {
            off();
            for (const key of activeSessionKeys) {
                ctx.ui.setConnectionTooltipLines(key, []);
            }
            activeSessionKeys.clear();
        };
    },
};

export default statusHeadlessView;
