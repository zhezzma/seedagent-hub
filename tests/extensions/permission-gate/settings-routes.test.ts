import { beforeEach, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import { createPermissionModeRoutes } from "@/extensions/permission-gate/server-routes.js";
import { createPermissionGateSettingsRoutes } from "@/extensions/permission-gate/settings-routes.js";

const state = {
    agents: ["main", "coder"],
    policies: {} as Record<string, unknown>,
    snapshots: {} as Record<string, unknown>,
    snapshotErrors: new Set<string>(),
    commitError: false,
};

function createRoutes() {
    return createPermissionGateSettingsRoutes({
        agents: { list: () => [...state.agents] },
        sessions: {
            withAgentDocs: vi.fn(async (agentId: string, job: (h: unknown) => Promise<unknown>) => {
                if (state.snapshotErrors.has(agentId)) throw new Error("agent gone");
                return job({
                    snapshot: async () => state.snapshots[agentId],
                    commit: async (fn: (tx: unknown) => Promise<void>) => {
                        if (state.commitError) throw new Error("disk full");
                        await fn({
                            doc: async () => {
                                const existing = (state.policies[agentId] as unknown) ?? { version: 1, surfaces: {} };
                                const doc = structuredClone(existing);
                                state.policies[agentId] = doc;
                                return doc;
                            },
                        });
                    },
                });
            }) as never,
        },
        log: { warn: vi.fn() },
    });
}

function createApp(routes = createRoutes()) {
    const app = new Hono();
    app.route("/", routes);
    app.route("/", createPermissionModeRoutes());
    return app;
}

function validPolicies(): Record<string, unknown> {
    return {
        main: {
            read: { default: "allow", rules: "" },
            write: { default: "allow", rules: "*.env => ask" },
            delete: { default: "allow", rules: "rm -rf * => ask\nrm -r * => ask\nsudo * => ask" },
            execute: { default: "allow", rules: "" },
        },
        coder: {
            read: { default: "allow", rules: "" },
            write: { default: "ask", rules: "" },
            delete: { default: "deny", rules: "" },
            execute: { default: "ask", rules: "npm * => allow" },
        },
    };
}

async function putPolicies(app: Hono, policies: unknown) {
    return app.request("/settings", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ policies }),
    });
}

beforeEach(() => {
    state.agents = ["main", "coder"];
    state.policies = {};
    state.snapshots = {};
    state.snapshotErrors.clear();
    state.commitError = false;
});

describe("GET /settings", () => {
    it("filters unsafe agent ids and returns DEFAULT_POLICY when no doc exists", async () => {
        state.agents = ["main", "coder", "a/b", "x~y"];
        const app = createApp();
        const res = await app.request("/settings");
        expect(res.status).toBe(200);
        const json = await res.json();
        expect(json.ok).toBe(true);
        const entries = json.payload.agents as Array<{ agentId: string; policy: Record<string, { default: string; rules: string }> | null }>;
        expect(entries.map((e) => e.agentId)).toEqual(["main", "coder"]);
        expect(entries[0]!.policy!.read).toEqual({ default: "allow", rules: "" });
        expect(entries[0]!.policy!.delete.rules).toContain("sudo * => ask");
        expect(entries[0]!.policy!.delete.default).toBe("allow");
    });

    it("loads existing policy and locks errored agents read-only without DEFAULT_POLICY fallback", async () => {
        state.snapshots.main = {
            version: 1,
            surfaces: {
                read: { default: "deny", rules: [{ pattern: "*.pem", action: "allow" }] },
                write: { default: "ask", rules: [] },
                delete: { default: "allow", rules: [] },
                execute: { default: "allow", rules: [] },
            },
        };
        state.snapshotErrors.add("coder");

        const res = await createApp().request("/settings");
        const json = await res.json();
        const entries = json.payload.agents as Array<{ agentId: string; policy: any; error?: string }>;
        const main = entries.find((e) => e.agentId === "main")!;
        const coder = entries.find((e) => e.agentId === "coder")!;

        expect(main.policy.read.default).toBe("deny");
        expect(main.policy.read.rules).toBe("*.pem => allow");
        expect(coder.policy).toBeNull();
        expect(coder.error).toContain("读取 coder 的权限策略失败");
    });

    it("returns empty agents list when no agents exist", async () => {
        state.agents = [];
        const res = await createApp().request("/settings");
        const json = await res.json();
        expect(json.payload.agents).toEqual([]);
    });
});

describe("PUT /settings", () => {
    it("validates and commits policies per agent", async () => {
        const res = await putPolicies(createApp(), validPolicies());
        expect(res.status).toBe(200);
        const json = await res.json();
        expect(json.ok).toBe(true);
        const main = state.policies.main as any;
        expect(main.version).toBe(1);
        expect(main.surfaces.write.rules).toEqual([{ pattern: "*.env", action: "ask" }]);
        expect(main.surfaces.delete.rules).toEqual([
            { pattern: "rm -rf *", action: "ask" },
            { pattern: "rm -r *", action: "ask" },
            { pattern: "sudo *", action: "ask" },
        ]);
        const coder = state.policies.coder as any;
        expect(coder.surfaces.write.default).toBe("ask");
        expect(coder.surfaces.delete.default).toBe("deny");
        expect(coder.surfaces.execute.rules).toEqual([{ pattern: "npm *", action: "allow" }]);
    });

    it("rejects invalid default action with zero writes", async () => {
        const bad = validPolicies();
        (bad.main as any).read.default = "yolo";
        const res = await putPolicies(createApp(), bad);
        expect(res.status).toBe(400);
        expect((await res.json()).error).toContain("读");
        expect(state.policies).toEqual({});
    });

    it("rejects malformed rule lines and empty patterns", async () => {
        const app = createApp();
        const bad1 = validPolicies();
        (bad1.main as any).write.rules = "*.env 允许";
        expect((await putPolicies(app, bad1)).status).toBe(400);

        const bad2 = validPolicies();
        (bad2.main as any).write.rules = "   => ask";
        const r2 = await putPolicies(app, bad2);
        expect(r2.status).toBe(400);
        expect((await r2.json()).error).toContain("pattern");
        expect(state.policies).toEqual({});
    });

    it("splits rules on the last =>", async () => {
        const policies = validPolicies();
        (policies.main as any).write.rules = "a => b => allow";
        const res = await putPolicies(createApp(), policies);
        expect(res.status).toBe(200);
        expect((state.policies.main as any).surfaces.write.rules).toEqual([{ pattern: "a => b", action: "allow" }]);
    });

    it("skips unknown agentIds", async () => {
        const policies = validPolicies();
        policies.ghost = { read: { default: "nope", rules: "" } };
        const res = await putPolicies(createApp(), policies);
        expect(res.status).toBe(200);
        expect(state.policies.ghost).toBeUndefined();
    });

    it("rejects >100 rules on a surface", async () => {
        const policies = validPolicies();
        (policies.main as any).execute.rules = Array.from({ length: 101 }, (_, i) => `p${i} => allow`).join("\n");
        const res = await putPolicies(createApp(), policies);
        expect(res.status).toBe(400);
        expect((await res.json()).error).toContain("100");
    });

    it("returns 500 when commit fails", async () => {
        state.commitError = true;
        const res = await putPolicies(createApp(), validPolicies());
        expect(res.status).toBe(500);
        expect((await res.json()).error).toContain("保存失败");
    });

    it("refuses overwriting errored agent while allowing healthy agent updates", async () => {
        const app = createApp();
        const coderExistingPolicy = {
            version: 1,
            surfaces: {
                read: { default: "deny", rules: [{ pattern: "*.secret", action: "deny" }] },
                write: { default: "deny", rules: [] },
                delete: { default: "deny", rules: [] },
                execute: { default: "deny", rules: [] },
            },
        };
        state.policies.coder = structuredClone(coderExistingPolicy);
        state.snapshotErrors.add("coder");

        const getRes = await app.request("/settings");
        const getJson = await getRes.json();
        const mainPolicy = getJson.payload.agents.find((e: any) => e.agentId === "main").policy;
        mainPolicy.write.default = "ask";

        const okRes = await putPolicies(app, { main: mainPolicy });
        expect(okRes.status).toBe(200);
        expect((state.policies.main as any).surfaces.write.default).toBe("ask");
        expect(state.policies.coder).toEqual(coderExistingPolicy);

        const forgedRes = await putPolicies(app, {
            main: mainPolicy,
            coder: validPolicies().coder,
        });
        expect(forgedRes.status).toBe(409);
        expect((await forgedRes.json()).error).toContain("coder");
        expect(state.policies.coder).toEqual(coderExistingPolicy);
    });

    it("stateless concurrent GET/PUT does not bypass lock or skip recovery writes", async () => {
        const app = createApp();
        const initialCoder = {
            version: 1,
            surfaces: {
                read: { default: "deny", rules: [{ pattern: "*.key", action: "deny" }] },
                write: { default: "ask", rules: [] },
                delete: { default: "deny", rules: [] },
                execute: { default: "ask", rules: [] },
            },
        };
        state.snapshots.coder = structuredClone(initialCoder);
        state.policies.coder = structuredClone(initialCoder);

        const tab1Json = await (await app.request("/settings")).json();
        state.snapshotErrors.add("coder");
        await app.request("/settings"); // tab2 sees error

        const tab1Policies = Object.fromEntries(
            tab1Json.payload.agents.map((e: any) => [e.agentId, structuredClone(e.policy)]),
        );
        tab1Policies.coder.read.default = "allow";
        const blocked = await putPolicies(app, tab1Policies);
        expect(blocked.status).toBe(409);
        expect((await blocked.json()).error).toContain("coder");
        expect(state.policies.coder).toEqual(initialCoder);

        // Recovery succeeds even after a failed GET
        state.snapshotErrors.delete("coder");
        const tabBJson = await (await app.request("/settings")).json();
        const tabBPolicies = Object.fromEntries(
            tabBJson.payload.agents.map((e: any) => [e.agentId, structuredClone(e.policy)]),
        );
        tabBPolicies.coder.write.default = "allow";
        const okSave = await putPolicies(app, tabBPolicies);
        expect(okSave.status).toBe(200);
        expect((state.policies.coder as any).surfaces.write.default).toBe("allow");
        expect(state.policies.main).toBeUndefined();

        // Identical snapshot skips write
        state.snapshots.coder = structuredClone(state.policies.coder);
        delete state.policies.coder;
        const noop = await putPolicies(app, tabBPolicies);
        expect(noop.status).toBe(200);
        expect(state.policies.coder).toBeUndefined();
        expect(state.policies.main).toBeUndefined();
    });

    it("rejects partial surfaces (missing delete/execute) and skips unchanged agents", async () => {
        const app = createApp();
        const getJson = await (await app.request("/settings")).json();
        const policies = Object.fromEntries(
            getJson.payload.agents.map((e: any) => [e.agentId, structuredClone(e.policy)]),
        );
        policies.main.execute.default = "ask";
        expect((await putPolicies(app, policies)).status).toBe(200);
        expect(state.policies.main).toBeDefined();
        expect(state.policies.coder).toBeUndefined();

        const partial = await putPolicies(app, {
            main: {
                read: { default: "allow", rules: "" },
                write: { default: "allow", rules: "" },
            },
        });
        expect(partial.status).toBe(400);
        expect((await partial.json()).error).toContain("删");
    });

    it("rejects non-plain-object agent entry, non-string rules, and returns refreshed payload with updated", async () => {
        const app = createApp();
        expect((await putPolicies(app, { main: null })).status).toBe(400);
        expect((await putPolicies(app, { main: [] })).status).toBe(400);
        expect((await putPolicies(app, { main: "bad" })).status).toBe(400);

        const nonStringRules = validPolicies();
        (nonStringRules.main as any).write.rules = ["*.env => ask"];
        expect((await putPolicies(app, nonStringRules)).status).toBe(400);

        const res = await putPolicies(app, validPolicies());
        expect(res.status).toBe(200);
        const json = await res.json();
        expect(json.payload.updated).toEqual(["main", "coder"]);
        expect(json.payload.agents.map((a: { agentId: string }) => a.agentId)).toEqual(["main", "coder"]);
        expect(typeof json.payload.maxRulesPerSurface).toBe("number");
    });
});
