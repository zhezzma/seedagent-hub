import { beforeEach, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import type { ExtensionContext } from "@seedagent/sdk";
import { setSubagentContext } from "@/extensions/subagents/ctx.js";
import { createSubagentSettingsRoutes } from "@/extensions/subagents/settings-routes.js";

const { state } = vi.hoisted(() => ({
    state: {
        disabledExtensions: [] as string[],
        storedDefaultExtensions: [] as unknown[],
        storedDeliveryMode: undefined as unknown,
        storedStallTimeoutMinutes: undefined as unknown,
    },
}));

function buildApp(): Hono {
    const app = new Hono();
    app.route("/api/extensions/subagents", createSubagentSettingsRoutes());
    return app;
}

describe("subagents settings routes", () => {
    beforeEach(() => {
        state.disabledExtensions = [];
        state.storedDefaultExtensions = [];
        state.storedDeliveryMode = undefined;
        state.storedStallTimeoutMinutes = undefined;

        setSubagentContext({
            id: "subagents",
            log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
            paths: { logsDir: "/tmp/seedagent-settings-routes-logs" },
            config: {
                get: () => ({
                    defaultExtensions: state.storedDefaultExtensions,
                    backgroundDeliveryMode: state.storedDeliveryMode,
                    stallTimeoutMinutes: state.storedStallTimeoutMinutes,
                }),
                update: (updater: (cur: Record<string, unknown>) => Record<string, unknown>) => {
                    const next = updater({
                        defaultExtensions: state.storedDefaultExtensions,
                        backgroundDeliveryMode: state.storedDeliveryMode,
                        stallTimeoutMinutes: state.storedStallTimeoutMinutes,
                    });
                    state.storedDefaultExtensions = next.defaultExtensions as unknown[];
                    state.storedDeliveryMode = next.backgroundDeliveryMode;
                    state.storedStallTimeoutMinutes = next.stallTimeoutMinutes;
                },
                host: () => ({ disabledExtensions: state.disabledExtensions }),
            },
            agents: {
                getExtensionCatalogGlobal: () => [
                    { id: "tasklist", dirPath: "/ext/global/tasklist", name: "Tasklist", description: "", hasUsage: false, views: [], sourceInfo: { source: "global" } },
                    { id: "subagents", dirPath: "/ext/project/subagents", name: "Subagents", description: "", hasUsage: false, views: [], tags: ["no-subsession"], sourceInfo: { source: "project" } },
                    { id: "team-chat", dirPath: "/ext/project/team-chat", name: "Team Chat", description: "", hasUsage: false, views: [], tags: ["no-subsession"], sourceInfo: { source: "project" } },
                    { id: "code-review", dirPath: "/ext/project/code-review", name: "Code Review", description: "", hasUsage: false, views: [], sourceInfo: { source: "project" } },
                    { id: "gone", dirPath: "/ext/project/gone", name: "Gone", description: "", hasUsage: false, views: [], sourceInfo: { source: "project" } },
                ],
            },
            host: {
                contracts: {
                    getNoSubsessionExtensionIds: () => ["subagents", "team-chat"],
                },
            },
        } as unknown as ExtensionContext);
    });

    it("GET /settings returns mountable extensions excluding disabled and no-subsession entries", async () => {
        state.storedDefaultExtensions = ["tasklist"];
        state.disabledExtensions = ["gone"];

        const res = await buildApp().request("/api/extensions/subagents/settings");
        expect(res.status).toBe(200);
        const body = await res.json() as { ok: boolean; payload: Record<string, any> };
        expect(body.ok).toBe(true);
        expect(body.payload.defaultExtensions).toEqual(["tasklist"]);
        expect(body.payload.backgroundDeliveryMode).toBe("steer");
        expect(body.payload.stallTimeoutMinutes).toBeNull();
        expect(body.payload.defaultStallTimeoutMinutes).toBe(10);
        const ids = body.payload.availableExtensions.map((e: { id: string }) => e.id);
        expect(ids).toEqual(["code-review", "tasklist"]);
    });

    it("PUT /settings normalizes defaultExtensions and validates backgroundDeliveryMode", async () => {
        const app = buildApp();
        const res1 = await app.request("/api/extensions/subagents/settings", {
            method: "PUT",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ defaultExtensions: ["TASKLIST", "tasklist"], backgroundDeliveryMode: "followUp" }),
        });
        expect(res1.status).toBe(200);
        expect(state.storedDefaultExtensions).toEqual(["tasklist"]);
        expect(state.storedDeliveryMode).toBe("followUp");

        // Omitting backgroundDeliveryMode preserves existing mode; omitting defaultExtensions/stallTimeoutMinutes preserves them
        state.storedStallTimeoutMinutes = 5;
        const res2 = await app.request("/api/extensions/subagents/settings", {
            method: "PUT",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ backgroundDeliveryMode: "steer" }),
        });
        expect(res2.status).toBe(200);
        expect(state.storedDefaultExtensions).toEqual(["tasklist"]);
        expect(state.storedDeliveryMode).toBe("steer");
        expect(state.storedStallTimeoutMinutes).toBe(5);

        // Invalid values rejected (including non-string items in defaultExtensions)
        for (const badBody of [
            { defaultExtensions: "tasklist" },
            { defaultExtensions: ["tasklist", 1] },
            { defaultExtensions: ["tasklist"], backgroundDeliveryMode: "invalid" },
            { defaultExtensions: ["tasklist"], backgroundDeliveryMode: ["followUp"] },
        ]) {
            const bad = await app.request("/api/extensions/subagents/settings", {
                method: "PUT",
                headers: { "content-type": "application/json" },
                body: JSON.stringify(badBody),
            });
            expect(bad.status).toBe(400);
        }
    });

    it("PUT /settings handles stallTimeoutMinutes atomically (number / 0 / null / empty / invalid)", async () => {
        const app = buildApp();

        const res1 = await app.request("/api/extensions/subagents/settings", {
            method: "PUT",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ defaultExtensions: [], stallTimeoutMinutes: 3.5 }),
        });
        expect(res1.status).toBe(200);
        expect(state.storedStallTimeoutMinutes).toBe(3.5);

        const res2 = await app.request("/api/extensions/subagents/settings", {
            method: "PUT",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ defaultExtensions: [], stallTimeoutMinutes: 0 }),
        });
        expect(res2.status).toBe(200);
        expect(state.storedStallTimeoutMinutes).toBe(0);

        const res3 = await app.request("/api/extensions/subagents/settings", {
            method: "PUT",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ defaultExtensions: [], stallTimeoutMinutes: null }),
        });
        expect(res3.status).toBe(200);
        expect(state.storedStallTimeoutMinutes).toBeUndefined();

        // Invalid stallTimeoutMinutes must not partially mutate defaultExtensions or deliveryMode
        state.storedDefaultExtensions = ["tasklist"];
        state.storedDeliveryMode = "followUp";
        for (const badStall of [-1, 2000, "abc", false, []]) {
            const bad = await app.request("/api/extensions/subagents/settings", {
                method: "PUT",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({ defaultExtensions: [], backgroundDeliveryMode: "steer", stallTimeoutMinutes: badStall }),
            });
            expect(bad.status).toBe(400);
        }
        expect(state.storedDefaultExtensions).toEqual(["tasklist"]);
        expect(state.storedDeliveryMode).toBe("followUp");
        expect(state.storedStallTimeoutMinutes).toBeUndefined();
    });
});
