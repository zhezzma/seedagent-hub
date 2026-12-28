import { describe, expect, it, vi } from "vitest";

import { createSSRApp, nextTick } from "vue";
import { renderToString } from "@vue/server-renderer";

let mountedCtx: unknown;

vi.mock("@seedagent/sdk/ui", () => ({
    defineVueExtensionView: (_comp: unknown, mod: Record<string, unknown>) => mod,
    useHostContext: () => mountedCtx,
    pickLocaleText: (_locale: unknown, labels: { zh: string }) => labels.zh,
    useExtensionStore: (ctx: { shared: Map<string, unknown> }, key: string, factory: () => unknown) => {
        if (!ctx.shared.has(key)) ctx.shared.set(key, factory());
        return ctx.shared.get(key);
    },
}));

import notifyToggleView from "@/extensions/notify/ui-src/notify-toggle.js";
import { getNotifyStore } from "@/extensions/notify/ui-src/notify-store.js";
import NotifyToggle from "@/extensions/notify/ui-src/NotifyToggle.vue";

function deferredState() {
    let resolve!: (state: { enabled: boolean }) => void;
    const promise = new Promise<{ enabled: boolean }>(done => { resolve = done; });
    return { resolve, promise };
}
async function settle() { await Promise.resolve(); await nextTick(); }

describe("notify-toggle view", () => {
    it("applies its GET despite unrelated events but ignores an older same-session GET", async () => {
        const first = deferredState(), second = deferredState();
        const ext = vi.fn().mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
        let emit!: (data: unknown, key?: string) => void;
        const ctx = {
            shared: new Map(), session: { key: "s1", agentId: "a1" }, locale: "zh",
            events: { on: (_name: string, fn: typeof emit) => { emit = fn; return () => {}; } },
            api: { ext },
        } as any;
        mountedCtx = ctx;
        const dispose = notifyToggleView.activate?.(ctx);
        const store = getNotifyStore(ctx);
        emit({ enabled: false }, "s1");
        await renderToString(createSSRApp(NotifyToggle, { sessionKey: "s1", agentId: "a1" }));
        emit({ enabled: true }, "s2");
        first.resolve({ enabled: true });
        await settle();
        expect(store.enabledBySession.value.s1?.enabled).toBe(true);

        await renderToString(createSSRApp(NotifyToggle, { sessionKey: "s1", agentId: "a1" }));
        emit({ enabled: false }, "s1");
        emit({ enabled: true }, "s1");
        second.resolve({ enabled: false });
        await settle();
        expect(store.enabledBySession.value.s1?.enabled).toBe(true);
        dispose?.();
    });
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

        const initialState = store.enabledBySession.value["s1"];
        onNotifyState?.({ enabled: true }, "s1");
        const firstEnabledState = store.enabledBySession.value["s1"];
        onNotifyState?.({ enabled: false }, "s1");
        onNotifyState?.({ enabled: true }, "s1");
        // A boolean returning to its earlier value is still a newer server event.
        expect(store.enabledBySession.value["s1"]).not.toBe(firstEnabledState);
        expect(store.enabledBySession.value["s1"]).not.toBe(initialState);
        expect(store.enabledBySession.value["s1"]?.enabled).toBe(true);

        // Switching sessions must not clear s1's cached state
        onSessionChange?.("s2");
        expect(store.enabledBySession.value["s1"]?.enabled).toBe(true);

        const s1BeforeOtherEvent = store.enabledBySession.value["s1"];
        onNotifyState?.({ enabled: false }, "s2");
        expect(store.enabledBySession.value["s1"]).toBe(s1BeforeOtherEvent);
        expect(store.enabledBySession.value).toEqual({ s1: { enabled: true }, s2: { enabled: false } });

        dispose?.();
        expect(offEvent).toHaveBeenCalledTimes(1);
        expect(store.enabledBySession.value).toEqual({});
    });
});
