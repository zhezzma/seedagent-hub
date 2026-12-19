import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/extensions/goal/ui-src/GoalBar.vue", () => ({ default: {} }));
vi.mock("@seedagent/sdk/ui", () => ({
    defineVueExtensionView: (_comp: unknown, mod: Record<string, unknown>) => mod,
    pickLocaleText: (locale: string, dict: { zh: string; en: string }) =>
        String(locale ?? "").toLowerCase().startsWith("zh") ? dict.zh : dict.en,
}));

import goalBarView from "@/extensions/goal/ui-src/goal-bar.js";
import { goalBarStore } from "@/extensions/goal/ui-src/goal-store.js";

function installStorageStub() {
    const map = new Map<string, string>();
    Object.defineProperty(globalThis, "localStorage", {
        configurable: true,
        value: {
            getItem: (k: string) => map.get(k) ?? null,
            setItem: (k: string, v: string) => void map.set(k, v),
            removeItem: (k: string) => void map.delete(k),
        },
    });
}

describe("goal-bar payload validation", () => {
    beforeEach(() => {
        installStorageStub();
        goalBarStore.reset();
    });

    afterEach(() => {
        Reflect.deleteProperty(globalThis, "localStorage");
    });

    it("rejects malformed startMessage, turnMessage, and judgeEnabled while accepting valid payloads", () => {
        let onGoalState: ((data: unknown, key?: string) => void) | undefined;
        const dispose = goalBarView.activate?.({
            session: { key: "s1" },
            env: { get: () => ({ locale: "en" }) },
            events: {
                onSessionChange: () => () => {},
                on: (name: string, fn: (data: unknown, key?: string) => void) => {
                    if (name === "ext.goal_state") onGoalState = fn;
                    return () => {};
                },
            },
            commands: { register: () => () => {} },
            ui: { toast: { info: vi.fn() } },
        } as any);

        const base = {
            enabled: true,
            resumable: true,
            turnCount: 1,
            maxTurns: 5,
            startedAt: 1000,
            startMessage: "go",
            turnMessage: "continue",
            judgeEnabled: true,
        };

        onGoalState?.({ ...base, startMessage: 123 }, "s1");
        expect(goalBarStore.state.value).toBeNull();

        onGoalState?.({ ...base, turnMessage: null }, "s1");
        expect(goalBarStore.state.value).toBeNull();

        onGoalState?.({ ...base, judgeEnabled: "yes" }, "s1");
        expect(goalBarStore.state.value).toBeNull();

        onGoalState?.(base, "s1");
        expect(goalBarStore.state.value).toMatchObject({ enabled: true, startedAt: 1000, judgeEnabled: true });

        dispose?.();
    });
});
