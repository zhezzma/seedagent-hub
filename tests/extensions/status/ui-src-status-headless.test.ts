import { describe, expect, it, vi } from "vitest";
import statusHeadlessView from "@/extensions/status/ui-src/status-headless.js";

describe("status-headless view", () => {
    it("preserves per-session tooltip lines across session switches and clears on deactivate", () => {
        const setConnectionTooltipLines = vi.fn();
        let onStatusState: ((data: unknown, sessionKey?: string) => void) | undefined;
        let onSessionChange: ((nextKey: string | undefined) => void) | undefined;
        const offEvent = vi.fn();

        const dispose = statusHeadlessView.activate?.({
            session: { key: "s1", agentId: "a1" },
            events: {
                on: (name: string, fn: (data: unknown, sessionKey?: string) => void) => {
                    if (name === "ext.status_state") onStatusState = fn;
                    return offEvent;
                },
                onSessionChange: (fn: (nextKey: string | undefined) => void) => {
                    onSessionChange = fn;
                    return () => {};
                },
            },
            ui: { setConnectionTooltipLines },
        } as any);

        onStatusState?.({ lines: ["ctx: 42%"] }, "s1");
        expect(setConnectionTooltipLines).toHaveBeenCalledWith("s1", ["ctx: 42%"]);

        // Switching sessions must NOT wipe s1's tooltip lines
        setConnectionTooltipLines.mockClear();
        onSessionChange?.("s2");
        expect(setConnectionTooltipLines).not.toHaveBeenCalled();

        onStatusState?.({ lines: ["ctx: 10%"] }, "s2");
        expect(setConnectionTooltipLines).toHaveBeenCalledWith("s2", ["ctx: 10%"]);

        // Deactivate clears all written session tooltips and unsubscribes
        setConnectionTooltipLines.mockClear();
        dispose?.();
        expect(offEvent).toHaveBeenCalledTimes(1);
        expect(setConnectionTooltipLines).toHaveBeenCalledWith("s1", []);
        expect(setConnectionTooltipLines).toHaveBeenCalledWith("s2", []);
    });
});
