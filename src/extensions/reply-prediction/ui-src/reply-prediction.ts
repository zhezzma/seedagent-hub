import type { ExtensionHostContext, ExtensionViewModule } from "@seedagent/sdk/ui";

const replyPredictionView: ExtensionViewModule = {
    activate(ctx: ExtensionHostContext) {
        const initialSnap = ctx.state.get();
        let lastSessionKey: string | undefined = initialSnap.sessionKey;
        let lastIsBusy = initialSnap.isBusy;

        const offEvent = ctx.events.on("ext.reply_suggestion", (data, key) => {
            if (!key || !data || typeof data !== "object") return;
            const text = (data as { text?: unknown }).text;
            if (typeof text !== "string") return;
            const snap = ctx.state.get();
            if (key !== snap.sessionKey) return;
            if (!text.trim()) {
                ctx.input.setGhostSuggestion(key, null);
                return;
            }
            ctx.input.setGhostSuggestion(key, text);
        });

        const offState = ctx.state.onChange((snap) => {
            if (snap.sessionKey !== lastSessionKey) {
                if (lastSessionKey) ctx.input.setGhostSuggestion(lastSessionKey, null);
                lastSessionKey = snap.sessionKey;
            }
            if (snap.isBusy && !lastIsBusy && snap.sessionKey) {
                ctx.input.setGhostSuggestion(snap.sessionKey, null);
            }
            lastIsBusy = snap.isBusy;
        });

        return () => {
            offEvent();
            offState();
        };
    },
};

export default replyPredictionView;
