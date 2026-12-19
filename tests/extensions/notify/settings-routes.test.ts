import { beforeEach, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import type { AutoNotifyConfigState } from "@/extensions/notify/config.js";

const writeSpy = vi.fn();
const emitSpy = vi.fn();
let currentState: AutoNotifyConfigState = { status: "unset" };

vi.mock("@/extensions/notify/config.js", () => ({
    readAutoNotifyConfigState: () => currentState,
    writeAutoNotifyConfig: (next: unknown) => writeSpy(next),
    shouldAutoNotifyForTarget: (sessionId: string, agentId?: string | null) => {
        if (currentState.status !== "valid") return false;
        if (Object.hasOwn(currentState.config.sessions, sessionId)) {
            return Boolean(currentState.config.sessions[sessionId]);
        }
        if (agentId && Object.hasOwn(currentState.config.agents, agentId)) {
            return Boolean(currentState.config.agents[agentId]);
        }
        return currentState.config.default;
    },
}));

vi.mock("@/extensions/notify/state-event.js", () => ({
    emitNotifyStateEvent: (...args: unknown[]) => emitSpy(...args),
    buildNotifyStatePayload: (sessionId: string, agentId?: string | null) => {
        if (currentState.status !== "valid") return { sessionId, enabled: false };
        const enabled = Object.hasOwn(currentState.config.sessions, sessionId)
            ? Boolean(currentState.config.sessions[sessionId])
            : agentId && Object.hasOwn(currentState.config.agents, agentId)
                ? Boolean(currentState.config.agents[agentId])
                : currentState.config.default;
        return { sessionId, enabled };
    },
}));

import { createNotifyGlobalSettingsRoutes } from "@/extensions/notify/settings-routes.js";

function buildApp(): Hono {
    const app = new Hono();
    app.route("/api/extensions/notify", createNotifyGlobalSettingsRoutes({ list: () => ["coder", "main"] }));
    return app;
}

describe("notify settings routes", () => {
    beforeEach(() => {
        writeSpy.mockClear();
        emitSpy.mockClear();
        currentState = { status: "unset" };
    });

    it("GET /settings returns default and per-agent overrides; sessions are excluded", async () => {
        currentState = {
            status: "valid",
            config: { default: true, agents: { coder: false }, sessions: { s1: true } },
        };
        const res = await buildApp().request("/api/extensions/notify/settings");
        expect(res.status).toBe(200);
        await expect(res.json()).resolves.toEqual({
            ok: true,
            payload: {
                corrupt: false,
                default: true,
                agentIds: ["coder", "main"],
                agents: { coder: "disable", main: "default" },
            },
        });
    });

    it("GET /settings flags corrupt config without crashing", async () => {
        currentState = { status: "invalid" };
        const res = await buildApp().request("/api/extensions/notify/settings");
        expect(res.status).toBe(200);
        await expect(res.json()).resolves.toEqual({
            ok: true,
            payload: {
                corrupt: true,
                default: false,
                agentIds: ["coder", "main"],
                agents: { coder: "default", main: "default" },
            },
        });
    });

    it("PUT /settings persists only explicit agent overrides and preserves sessions", async () => {
        currentState = {
            status: "valid",
            config: { default: false, agents: {}, sessions: { s1: true } },
        };
        const res = await buildApp().request("/api/extensions/notify/settings", {
            method: "PUT",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ default: true, agents: { coder: "default", main: "disable" } }),
        });
        expect(res.status).toBe(200);
        expect(writeSpy).toHaveBeenCalledWith({
            default: true,
            agents: { main: false },
            sessions: { s1: true },
        });
    });

    it("PUT /settings supports creating config from unset state", async () => {
        currentState = { status: "unset" };
        const res = await buildApp().request("/api/extensions/notify/settings", {
            method: "PUT",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ default: false, agents: { coder: "enable", main: "default" } }),
        });
        expect(res.status).toBe(200);
        expect(writeSpy).toHaveBeenCalledWith({
            default: false,
            agents: { coder: true },
            sessions: {},
        });
    });

    it("PUT /settings returns 409 when config is corrupt and refuses to overwrite sessions", async () => {
        currentState = { status: "invalid" };
        const res = await buildApp().request("/api/extensions/notify/settings", {
            method: "PUT",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ default: true, agents: { coder: "default", main: "default" } }),
        });
        expect(res.status).toBe(409);
        const body = await res.json() as { ok: boolean; error: string };
        expect(body.ok).toBe(false);
        expect(body.error).toContain("损坏");
        expect(writeSpy).not.toHaveBeenCalled();
    });

    it("PUT /settings rejects non-boolean default and invalid agents values", async () => {
        const app = buildApp();
        const badDefault = await app.request("/api/extensions/notify/settings", {
            method: "PUT",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ default: "yes", agents: {} }),
        });
        expect(badDefault.status).toBe(400);
        await expect(badDefault.json()).resolves.toEqual({ ok: false, error: "default 必须是布尔值" });

        for (const badAgents of [
            { coder: "on" },
            { coder: ["enable"] },
            { coder: true },
            null,
            [],
        ]) {
            const res = await app.request("/api/extensions/notify/settings", {
                method: "PUT",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({ default: true, agents: badAgents }),
            });
            expect(res.status).toBe(400);
        }
        expect(writeSpy).not.toHaveBeenCalled();
    });

    it("PUT /settings rejects invalid JSON body", async () => {
        const res = await buildApp().request("/api/extensions/notify/settings", {
            method: "PUT",
            headers: { "content-type": "application/json" },
            body: "{not-json",
        });
        expect(res.status).toBe(400);
        expect(writeSpy).not.toHaveBeenCalled();
    });

    it("PUT /settings emits ext.notify_state and returns activeSession when sessionId query is passed", async () => {
        currentState = {
            status: "valid",
            config: { default: false, agents: {}, sessions: {} },
        };
        writeSpy.mockImplementation((next: any) => {
            currentState = { status: "valid", config: next };
        });
        const res = await buildApp().request("/api/extensions/notify/settings?sessionId=s1&agentId=coder", {
            method: "PUT",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ default: false, agents: { coder: "enable", main: "default" } }),
        });
        expect(res.status).toBe(200);
        expect(emitSpy).toHaveBeenCalledWith("s1", "coder");
        const body = await res.json() as { ok: boolean; payload: { activeSession?: { sessionId: string; enabled: boolean } } };
        expect(body.payload.activeSession).toEqual({ sessionId: "s1", enabled: true });
    });
});
