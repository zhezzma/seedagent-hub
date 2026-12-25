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

const entry = { provider: 'p', model: 'x/y', alias: 'Dev', enabled: true, tags: ['coding'] };
const groups = [{ provider: 'p', models: ['x/y', 'b'] }];
let stored: Record<string, unknown>;
let authorized: typeof groups;
let offline: boolean;
let writes: number;
const put = (body: object) => buildApp().request('/api/extensions/subagents/settings', { method: 'PUT', body: JSON.stringify(body) });

function buildApp(): Hono {
    const app = new Hono();
    app.route("/api/extensions/subagents", createSubagentSettingsRoutes());
    return app;
}

describe("subagents settings routes", () => {
    beforeEach(() => {
        stored = {};
        authorized = groups;
        offline = false;
        writes = 0;
        state.disabledExtensions = [];
        state.storedDefaultExtensions = [];
        state.storedDeliveryMode = undefined;
        state.storedStallTimeoutMinutes = undefined;

        setSubagentContext({
            id: "subagents",
            log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
            paths: { logsDir: "/tmp/seedagent-settings-routes-logs" },
            models: {
                listCatalog: async () => [...groups, { provider: 'other', models: ['x/y'] }],
                listAuthorizedCatalog: async ({ type }: { type: string }) => {
                    if (offline) throw new Error('offline');
                    return type === 'chat' ? authorized : [];
                },
            },
            config: {
                get: () => ({
                    ...stored,
                    defaultExtensions: state.storedDefaultExtensions,
                    backgroundDeliveryMode: state.storedDeliveryMode,
                    stallTimeoutMinutes: state.storedStallTimeoutMinutes,
                }),
                update: (updater: (cur: Record<string, unknown>) => Record<string, unknown>) => {
                    writes++;
                    const next = stored = updater({
                        ...stored,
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

    it('preserves omitted fields and exposes only enabled authorized models to mentions', async () => {
        const read = async (path: string) => (await (await buildApp().request(`/api/extensions/subagents/${path}`)).json()).payload;
        expect(await read('settings')).toMatchObject({ autoSelectModel: true, modelPool: [], customTags: [], tagDescriptionOverrides: {},
            modelGroups: [{ provider: 'p' }], unavailableGroups: [{ provider: 'other' }] });
        const rows = [entry, { ...entry, model: 'b', alias: 'off', enabled: false }];
        expect((await put({ modelPool: rows, defaultExtensions: ['Tasklist'], autoSelectModel: false })).status).toBe(200);
        expect(writes).toBe(1);
        await put({ stallTimeoutMinutes: 5 });
        expect(await read('settings')).toMatchObject({ autoSelectModel: false, modelPool: rows, defaultExtensions: ['tasklist'] });
        expect(await read('model-pool')).toEqual({ models: [{ provider: 'p', model: 'x/y', alias: 'Dev' }] });
        authorized = [];
        expect(await read('model-pool')).toEqual({ models: [] });
        expect((await put({ modelPool: rows })).status).toBe(200);
        offline = true;
        expect((await put({ modelPool: [{ ...entry, enabled: false }] })).status).toBe(200);
        expect((await put({ modelPool: [entry] })).status).toBe(400);
        expect((await put({ modelPool: [] })).status).toBe(200);
    });

    it('rejects invalid rows and dangling custom tags before writing unrelated fields', async () => {
        const customTags = [{ id: 'doc', name: '文档' }];
        expect((await put({ customTags, modelPool: [{ ...entry, tags: ['doc'] }] })).status).toBe(200);
        for (const patch of [
            { customTags: [] }, { customTags: [{ id: 'doc', name: '编程开发' }] }, { tagDescriptionOverrides: { doc: 'x' } },
            { modelPool: [entry, { ...entry, alias: 'other' }] }, { autoSelectModel: 'false' },
            { modelPool: [entry, { ...entry, model: 'b', alias: '  dev ' }] },
            ...[{ provider: 'other' }, { model: '' }, { alias: 'p/b' }, { tags: ['missing'] }, { enabled: 1 }]
                .map(change => ({ modelPool: [{ ...entry, ...change }] })),
        ]) expect((await put({ ...patch, backgroundDeliveryMode: 'followUp' })).status, JSON.stringify(patch)).toBe(400);
        expect(writes).toBe(1);
        expect(state.storedDeliveryMode).toBeUndefined();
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
