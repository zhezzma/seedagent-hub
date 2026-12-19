import { describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import {
    createReaSettingsRoutes,
    type ReaCombinedStatus,
    type ReaSettingsDeps,
} from "@/extensions/rea/settings-routes.js";

const INSTALLED: ReaCombinedStatus = {
    runtime: { installed: true, version: "6.4.0", entryPath: "/vendor/rea/rea.mjs" },
    skill: { installed: true, commit: "1a2b3c4d5e6f7890a1b2c3d4e5f6a7b8c9d0e1f2" },
};

function baseDeps(overrides: Partial<ReaSettingsDeps> = {}) {
    const savedConfigs: Array<{ agents?: unknown; nodePath?: string; maxResponseBytes?: number }> = [];
    const counters = { upsert: 0, runtime: 0, skills: 0 };
    const deps: ReaSettingsDeps & {
        savedConfigs: typeof savedConfigs;
        counters: typeof counters;
    } = {
        savedConfigs,
        counters,
        listAgents: () => ["a", "b"],
        warn: vi.fn(),
        installRuntime: async () => {
            counters.runtime += 1;
            return { version: "6.5.0" };
        },
        installSkills: async () => {
            counters.skills += 1;
            return { commit: "2b3c4d5e6f7890a1b2c3d4e5f6a7b8c9d0e1f2a3" };
        },
        readStatus: () => INSTALLED,
        fetchLatest: async () => "6.5.0|2b3c4d5e6f7890a1b2c3d4e5f6a7b8c9d0e1f2a3",
        checkNode: async () => ({ ok: true, message: "node ok" }),
        saveConfigImpl: (next) => {
            savedConfigs.push(next);
            return next;
        },
        upsertEntry: () => {
            counters.upsert += 1;
            return { registered: true };
        },
        entryState: () => ({ registered: true, foreign: false }),
        invalidate: vi.fn(),
        ...overrides,
    };
    return deps;
}

function createApp(deps: ReaSettingsDeps, ctx?: Parameters<typeof createReaSettingsRoutes>[1]) {
    const app = new Hono();
    app.route("/", createReaSettingsRoutes(deps, ctx));
    return app;
}

async function putSettings(app: Hono, body: unknown) {
    return app.request("/settings", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
    });
}

describe("rea settings REST routes", () => {
    it("GET /settings returns node probe, agentIds, and MCP entry status", async () => {
        const deps = baseDeps();
        const res = await createApp(deps).request("/settings");
        expect(res.status).toBe(200);
        const json = await res.json();
        expect(json.ok).toBe(true);
        expect(json.payload).toMatchObject({
            serverId: "rea",
            agentIds: ["a", "b"],
            node: { ok: true, message: "node ok" },
            entryState: { registered: true, foreign: false },
        });
        expect(json.payload.entryText).toContain("MCP 托管条目已注册");
    });

    it("GET /settings reports foreign MCP entry conflict and node probe failure", async () => {
        const deps = baseDeps({
            entryState: () => ({ registered: false, foreign: true }),
            checkNode: async () => ({ ok: false, message: "node v23.0.0 不在支持区间" }),
        });
        const json = await (await createApp(deps).request("/settings")).json();
        expect(json.payload.entryText).toContain("非本扩展管理");
        expect(json.payload.node).toEqual({ ok: false, message: "node v23.0.0 不在支持区间" });
    });

    it("PUT /settings persists *, trimmed nodePath, integer maxResponseBytes, and calls upsertEntry", async () => {
        const deps = baseDeps();
        const res = await putSettings(createApp(deps), {
            agents: "*",
            nodePath: " /n ",
            maxResponseBytes: "2048",
        });
        expect(res.status).toBe(200);
        expect(deps.savedConfigs).toEqual([{ agents: "*", nodePath: "/n", maxResponseBytes: 2048 }]);
        expect(deps.counters.upsert).toBe(1);
    });

    it("PUT /settings accepts array agents (partial and empty)", async () => {
        const deps = baseDeps();
        const app = createApp(deps);
        expect((await putSettings(app, { agents: ["a"] })).status).toBe(200);
        expect(deps.savedConfigs.at(-1)?.agents).toEqual(["a"]);
        expect((await putSettings(app, { agents: [] })).status).toBe(200);
        expect(deps.savedConfigs.at(-1)?.agents).toEqual([]);
    });

    it("PUT /settings rejects invalid maxResponseBytes and invalid agents without writing", async () => {
        const deps = baseDeps();
        const app = createApp(deps);
        const badBytes = await putSettings(app, { agents: "*", maxResponseBytes: "-3" });
        expect(badBytes.status).toBe(400);
        expect((await badBytes.json()).error).toContain("正整数");

        for (const nonInt of [123.5, "123.5", 0, "0"]) {
            const floatRes = await putSettings(app, { agents: "*", maxResponseBytes: nonInt });
            expect(floatRes.status).toBe(400);
            expect((await floatRes.json()).error).toContain("正整数");
        }

        const badAgents = await putSettings(app, { agents: "a, b" });
        expect(badAgents.status).toBe(400);
        expect(deps.savedConfigs).toHaveLength(0);
        expect(deps.counters.upsert).toBe(0);
    });

    it("PUT /settings tolerates upsertEntry errors after persisting config", async () => {
        const deps = baseDeps({
            upsertEntry: () => {
                throw new Error("store broken");
            },
        });
        const res = await putSettings(createApp(deps), { agents: "*" });
        expect(res.status).toBe(200);
        expect(deps.savedConfigs).toHaveLength(1);
    });
});

describe("rea vendor routes", () => {
    it("GET /vendor/status reports combined runtime, skill, and MCP entry status", async () => {
        const deps = baseDeps();
        const res = await createApp(deps).request("/vendor/status");
        expect(res.status).toBe(200);
        const json = await res.json();
        expect(json.ok).toBe(true);
        expect(json.payload.installed).toBe(true);
        expect(json.payload.statusText).toContain("rea 运行时 已安装（v6.4.0）");
        expect(json.payload.statusText).toContain("技能包已安装（commit 1a2b3c4）");
        expect(json.payload.statusText).toContain("MCP 托管条目已注册");
    });

    it("GET /vendor/status reports uninstalled state when runtime or skill is missing", async () => {
        const deps = baseDeps({ readStatus: () => ({ runtime: { installed: false }, skill: { installed: false } }) });
        const json = await (await createApp(deps).request("/vendor/status")).json();
        expect(json.payload.installed).toBe(false);
        expect(json.payload.statusText).toContain("rea 运行时未安装");
        expect(json.payload.statusText).toContain("workflow 技能包未安装");
    });

    it("POST /vendor/install runs runtime -> skills -> invalidate -> upsert in order", async () => {
        const order: string[] = [];
        const deps = baseDeps({
            installRuntime: async () => {
                order.push("runtime");
                return { version: "6.5.0" };
            },
            installSkills: async () => {
                order.push("skills");
                return { commit: "2b3c4d5e6f7890a1b2c3d4e5f6a7b8c9d0e1f2a3" };
            },
            invalidate: () => order.push("invalidate"),
            upsertEntry: () => {
                order.push("upsert");
                throw new Error("store busy");
            },
        });
        const res = await createApp(deps).request("/vendor/install", { method: "POST" });
        expect(res.status).toBe(200);
        expect(order).toEqual(["runtime", "skills", "invalidate", "upsert"]);
    });

    it("POST /vendor/install does not invalidate when runtime or skills install fails", async () => {
        let invalidated = 0;
        const skillFail = createApp(
            baseDeps({
                invalidate: () => {
                    invalidated += 1;
                },
                installSkills: async () => {
                    throw new Error("codeload 503");
                },
            }),
        );
        const r1 = await skillFail.request("/vendor/install", { method: "POST" });
        expect(r1.status).toBe(500);
        expect((await r1.json()).error).toContain("codeload 503");
        expect(invalidated).toBe(0);

        const rtFail = createApp(
            baseDeps({
                invalidate: () => {
                    invalidated += 1;
                },
                installRuntime: async () => {
                    throw new Error("npm registry 超时");
                },
            }),
        );
        const r2 = await rtFail.request("/vendor/install", { method: "POST" });
        expect(r2.status).toBe(500);
        expect(invalidated).toBe(0);
    });

    it("POST /vendor/install defaults invalidate to ctx.agents.invalidateResources", async () => {
        const invalidateResources = vi.fn();
        const deps = baseDeps();
        delete (deps as Partial<ReaSettingsDeps>).invalidate;
        const app = createApp(deps, {
            agents: { list: () => ["a", "b"], invalidateResources } as never,
            log: { warn: vi.fn() } as never,
        });
        const res = await app.request("/vendor/install", { method: "POST" });
        expect(res.status).toBe(200);
        expect(invalidateResources).toHaveBeenCalledTimes(1);
    });

    it("POST /vendor/check-update returns 409 while install is running", async () => {
        let release!: (v: { version: string }) => void;
        const gate = new Promise<{ version: string }>((resolve) => {
            release = resolve;
        });
        const app = createApp(baseDeps({ installRuntime: () => gate }));
        const pending = app.request("/vendor/install", { method: "POST" });
        // wait one microtask so installPromise is set inside controller
        await Promise.resolve();
        const blocked = await app.request("/vendor/check-update", { method: "POST" });
        expect(blocked.status).toBe(409);
        expect((await blocked.json()).error).toContain("安装正在进行中");
        release({ version: "6.5.0" });
        await pending;
    });
});
