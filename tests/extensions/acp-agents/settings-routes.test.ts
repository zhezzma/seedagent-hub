import { describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setAcpContext } from "@/extensions/acp-agents/ctx.js";

setAcpContext({
    config: { get: () => ({}), update: vi.fn(async () => {}) },
    paths: { vendorDir: (s = "") => join(tmpdir(), "acp-settings-test-vendor", s), dataDir: tmpdir(), logsDir: tmpdir() },
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
} as any);

import {
    createAcpAgentsSettingsRoutes,
    agentsStatusText,
    agentStatusText,
    agentButtonText,
    type AcpAgentsSettingsPayload,
    type AcpSettingsRoutesDeps,
} from "@/extensions/acp-agents/settings-routes.js";
import { AGENT_PRESETS, type AcpAgentPreset } from "@/extensions/acp-agents/presets.js";
import type { AdapterStatus } from "@/extensions/acp-agents/installers/adapter-installer.js";
import type { AcpAgentsConfig, ResolvedAgents } from "@/extensions/acp-agents/config.js";
import type { CachedAgentOptions } from "@/extensions/acp-agents/options-cache.js";
import type { AcpSlotInfo } from "@/extensions/acp-agents/session-pool.js";

const notInstalled: AdapterStatus = { installed: false, managed: false };
const managedClaude: AdapterStatus = {
    installed: true,
    managed: true,
    version: "0.4.1",
    path: "/vendor/acp-agents/adapters/claude/node_modules/.bin/claude-agent-acp",
};

function makeApp(overrides: {
    agents?: ResolvedAgents | "throw";
    platform?: NodeJS.Platform;
    config?: AcpAgentsConfig;
    slots?: AcpSlotInfo[];
    agentStatuses?: Record<string, AdapterStatus>;
    fetchAgentLatest?: AcpSettingsRoutesDeps["fetchAgentLatest"];
    cachedOptions?: Record<string, CachedAgentOptions>;
} = {}) {
    let storedConfig: Record<string, unknown> = { ...(overrides.config ?? {}) };
    const statusMap: Record<string, AdapterStatus> = { ...(overrides.agentStatuses ?? {}) };

    const app = new Hono();
    app.route("/", createAcpAgentsSettingsRoutes({
        platform: overrides.platform ?? "linux",
        readCachedOptions: (alias) => overrides.cachedOptions?.[alias],
        resolveAgents: () => {
            if (overrides.agents === "throw") throw new Error("PATH 探测炸了");
            return overrides.agents ?? { agents: [], skipped: [] };
        },
        loadConfig: () => storedConfig as AcpAgentsConfig,
        updateConfig: (updater) => {
            storedConfig = updater({ ...storedConfig });
        },
        listSlots: () => overrides.slots ?? [],
        readAgentStatus: (preset: AcpAgentPreset) => statusMap[preset.id] ?? notInstalled,
        fetchAgentLatest: overrides.fetchAgentLatest ?? (async () => undefined),
    }));

    return {
        app,
        getConfig: () => storedConfig,
        setAgentStatus: (id: string, next: AdapterStatus) => { statusMap[id] = next; },
    };
}

describe("acp-agents settings routes（GET/PUT /settings + /agents/:id/{refresh,check-update}）", () => {
    it("GET /settings returns presets, defaults, cached options, advanced settings, and custom summary", async () => {
        const { app } = makeApp({
            platform: "win32",
            agentStatuses: { claude: managedClaude },
            config: {
                permission: "allow",
                debugLog: true,
                agents: {
                    claude: { model: "claude-opus", thoughtLevel: "high", mode: "auto" },
                    customBot: { command: "my-bot" },
                },
                groups: {
                    team: { agents: ["claude", "customBot"], strategy: "failover" },
                },
            },
            cachedOptions: {
                claude: {
                    models: [{ id: "claude-opus", name: "Claude Opus" }],
                    currentModel: "claude-opus",
                    thoughtLevels: [{ id: "high", name: "High" }],
                    modes: [{ id: "auto", name: "Auto" }],
                    updatedAt: 1,
                },
            },
        });

        const res = await app.request("/settings");
        expect(res.status).toBe(200);
        const body = (await res.json()) as { ok: true; payload: AcpAgentsSettingsPayload };
        expect(body.ok).toBe(true);
        expect("sdk" in body.payload).toBe(false);
        expect(body.payload.platform).toBe("win32");
        expect(body.payload.customAliases).toEqual(["customBot"]);
        expect(body.payload.groupNames).toEqual(["team"]);
        expect(body.payload.advanced).toMatchObject({ permission: "allow", debugLog: true });

        const claude = body.payload.presets.find((p) => p.id === "claude")!;
        expect(claude.installed).toBe(true);
        expect(claude.defaults).toEqual({ model: "claude-opus", thoughtLevel: "high", mode: "auto" });
        expect(claude.options.models).toHaveLength(1);

        const agy = body.payload.presets.find((p) => p.id === "agy")!;
        expect(agy.winScript).toBe(true);
    });

    it("PUT /settings validates inputs, preserves unchanged ms precision, and keeps custom aliases/groups intact", async () => {
        const { app, getConfig } = makeApp({
            config: {
                permission: "ask",
                promptTimeoutMs: 123_456, // 2.06 min
                handshakeTimeoutMs: 15_500, // 15.5 sec
                agents: {
                    claude: { env: { FOO: "bar" }, disabled: true },
                    codex: { model: "old-model" },
                    customBot: { command: "my-bot" },
                },
                groups: {
                    team: { agents: ["claude"], strategy: "failover" },
                },
            },
        });

        // Invalid permission
        const badPerm = await app.request("/settings", {
            method: "PUT",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ advanced: { permission: "yolo" } }),
        });
        expect(badPerm.status).toBe(400);

        // Invalid handshake timeout (<1s)
        const badHandshake = await app.request("/settings", {
            method: "PUT",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ advanced: { handshakeTimeoutSec: 0 } }),
        });
        expect(badHandshake.status).toBe(400);

        // Valid save: keep unchanged ms, clear codex.model, enable claude preserving env, keep customBot & group
        const ok = await app.request("/settings", {
            method: "PUT",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
                presets: {
                    claude: { enabled: true, model: "new-model", thoughtLevel: "high", mode: "" },
                    codex: { enabled: true, model: "" },
                },
                advanced: {
                    permission: "allow",
                    promptTimeoutMin: 2.06,
                    stallTimeoutMin: 0,
                    idleTimeoutMin: 10,
                    handshakeTimeoutSec: 15.5,
                    debugLog: true,
                },
            }),
        });
        expect(ok.status).toBe(200);
        const cfg = getConfig();
        expect(cfg.permission).toBe("allow");
        expect(cfg.promptTimeoutMs).toBe(123_456);
        expect(cfg.stallTimeoutMs).toBe(0);
        expect(cfg.idleTimeoutMs).toBe(600_000);
        expect(cfg.handshakeTimeoutMs).toBe(15_500);
        expect(cfg.debugLog).toBe(true);
        expect((cfg.agents as Record<string, unknown>).claude).toEqual({
            env: { FOO: "bar" },
            model: "new-model",
            thoughtLevel: "high",
        });
        expect((cfg.agents as Record<string, unknown>).codex).toBeUndefined();
        expect((cfg.agents as Record<string, unknown>).customBot).toEqual({ command: "my-bot" });
        expect(cfg.groups).toEqual({ team: { agents: ["claude"], strategy: "failover" } });
    });

    it("POST /agents/:id/refresh re-reads status and returns updated preset view", async () => {
        const { app, setAgentStatus } = makeApp({ platform: "win32" });
        const before = (await (await app.request("/agents/agy/refresh", { method: "POST" })).json()) as { ok: true; payload: { preset: { installed: boolean } } };
        expect(before.ok).toBe(true);
        expect(before.payload.preset.installed).toBe(false);

        setAgentStatus("agy", { installed: true, managed: false, path: "C:\\bin\\agy.exe" });
        const after = (await (await app.request("/agents/agy/refresh", { method: "POST" })).json()) as { ok: true; payload: { preset: { installed: boolean; statusText: string } } };
        expect(after.payload.preset.installed).toBe(true);
        expect(after.payload.preset.statusText).toContain("C:\\bin\\agy.exe");

        expect((await app.request("/agents/nope/refresh", { method: "POST" })).status).toBe(404);
    });

    it("POST /agents/:id/check-update checks npm latest, handles script presets, and handles errors", async () => {
        const { app } = makeApp({
            agentStatuses: { claude: managedClaude },
            fetchAgentLatest: async () => "0.5.0",
        });

        const npmRes = (await (await app.request("/agents/claude/check-update", { method: "POST" })).json()) as { ok: true; payload: { latest: string; preset: { statusText: string } } };
        expect(npmRes.ok).toBe(true);
        expect(npmRes.payload.latest).toBe("0.5.0");
        expect(npmRes.payload.preset.statusText).toContain("可更新到 v0.5.0");

        const scriptRes = (await (await app.request("/agents/agy/check-update", { method: "POST" })).json()) as { ok: true; payload: { message: string } };
        expect(scriptRes.payload.message).toContain("官方安装包");

        const failApp = makeApp({
            agentStatuses: { claude: managedClaude },
            fetchAgentLatest: async () => { throw new Error("registry down"); },
        }).app;
        const bad = await failApp.request("/agents/claude/check-update", { method: "POST" });
        expect(bad.status).toBe(500);
        expect(((await bad.json()) as { error: string }).error).toContain("registry down");

        expect((await app.request("/agents/nope/check-update", { method: "POST" })).status).toBe(404);
    });

    it("status text helpers format agent statuses accurately", () => {
        const claudePreset = AGENT_PRESETS.find((p) => p.id === "claude")!;
        expect(agentButtonText(claudePreset, notInstalled)).toBe("安装");
        expect(agentButtonText(claudePreset, managedClaude)).toBe("更新");
        expect(agentStatusText(claudePreset, managedClaude, "0.4.1")).toContain("已是最新");
        expect(agentStatusText(claudePreset, managedClaude, "0.5.0")).toContain("可更新到 v0.5.0");
        expect(agentsStatusText({ agents: [], skipped: [{ alias: "claude", reason: "disabled", detail: "" }] })).toContain("已禁用");
    });
});
