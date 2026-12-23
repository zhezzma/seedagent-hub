import { describe, expect, it, vi } from "vitest";

vi.mock("@/extensions/notify/ui-src/NotifyToggle.vue", () => ({ default: {} }));
vi.mock("@seedagent/ext-ui-sdk", () => ({
    defineVueExtensionView: (_comp: unknown, mod: Record<string, unknown>) => mod,
    useExtensionStore: (ctx: { shared: Map<string, unknown> }, key: string, factory: () => unknown) => {
        if (!ctx.shared.has(key)) ctx.shared.set(key, factory());
        return ctx.shared.get(key);
    },
}));

import notifyToggleView from "@/extensions/notify/ui-src/notify-toggle.js";
import { getNotifyStore } from "@/extensions/notify/ui-src/notify-store.js";

describe("notify-toggle view", () => {
    it("preserves per-session enabled state when switching sessions", () => {
        let onNotifyState: ((data: unknown, key?: string) => void) | undefined;
        let onSessionChange: ((nextKey: string | undefined) => void) | undefined;
        const offEvent = vi.fn();

        const ctx = {
            shared: new Map<string, unknown>(),
            session: { key: "s1", agentId: "a1" },
            events: {
                on: (name: string, fn: (data: unknown, key?: string) => void) => {
                    if (name === "ext.notify_state") onNotifyState = fn;
                    return offEvent;
                },
                onSessionChange: (fn: (nextKey: string | undefined) => void) => {
                    onSessionChange = fn;
                    return () => {};
                },
            },
        } as any;

        const dispose = notifyToggleView.activate?.(ctx);
        const store = getNotifyStore(ctx);

        onNotifyState?.({ enabled: true }, "s1");
        expect(store.enabledBySession.value["s1"]).toBe(true);

        // Switching sessions must not clear s1's cached state
        onSessionChange?.("s2");
        expect(store.enabledBySession.value["s1"]).toBe(true);

        onNotifyState?.({ enabled: false }, "s2");
        expect(store.enabledBySession.value).toEqual({ s1: true, s2: false });

        dispose?.();
        expect(offEvent).toHaveBeenCalledTimes(1);
        expect(store.enabledBySession.value).toEqual({});
    });
});
