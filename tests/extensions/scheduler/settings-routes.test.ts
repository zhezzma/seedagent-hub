import { beforeEach, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import type { ExtensionContext } from "@seedagent/sdk";
import { setSchedulerContext } from "@/extensions/scheduler/ctx.js";
import { DEFAULT_SCHEDULER_CONFIG } from "@/extensions/scheduler/config.js";
import { createCronRoutes } from "@/extensions/scheduler/server-routes.js";
import { createSchedulerSettingsRoutes, SMTP_PASS_MASK } from "@/extensions/scheduler/settings-routes.js";

const updateExtensionConfig = vi.fn();
let savedConfig: Record<string, unknown> = {};

function installMockSchedulerCtx() {
    setSchedulerContext({
        id: "scheduler",
        config: {
            get: () => savedConfig,
            update: (updater: (cur: Record<string, unknown>) => Record<string, unknown>) => {
                savedConfig = updater(savedConfig);
                return updateExtensionConfig("scheduler", updater);
            },
        },
        log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    } as unknown as ExtensionContext);
}

function createApp() {
    const app = new Hono();
    app.route("/", createSchedulerSettingsRoutes());
    app.route("/", createCronRoutes());
    return app;
}

async function putSettings(app: Hono, body: unknown) {
    return app.request("/settings", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
    });
}

describe("scheduler settings REST routes", () => {
    beforeEach(() => {
        savedConfig = {};
        updateExtensionConfig.mockClear();
        installMockSchedulerCtx();
    });

    it("GET /settings returns defaults without extra delivery targets, mounted before /:id", async () => {
        const app = createApp();
        const res = await app.request("/settings");
        expect(res.status).toBe(200);
        const json = await res.json();
        expect(json.ok).toBe(true);
        expect(json.payload).toMatchObject({
            every: DEFAULT_SCHEDULER_CONFIG.every,
            defaultEvery: DEFAULT_SCHEDULER_CONFIG.every,
            sessionMode: DEFAULT_SCHEDULER_CONFIG.sessionMode,
            newBranchEachRun: true,
            deliveryTarget: "none",
            extraDeliveryTargets: [],
            smtpHost: "",
            smtpPort: "",
            smtpSecure: false,
            smtpUser: "",
            smtpPass: "",
            smtpFrom: "",
        });
    });

    it("GET /settings exposes formatted extra delivery targets (e.g. email)", async () => {
        savedConfig = {
            every: "30m",
            sessionMode: "singleSession",
            deliveryTargets: [{ type: "email", to: ["ops@example.com"] }],
        };
        const app = createApp();
        const res = await app.request("/settings");
        const json = await res.json();
        expect(json.payload.deliveryTarget).toBe("none");
        expect(json.payload.extraDeliveryTargets).toEqual(["email (ops@example.com)"]);
    });

    it("PUT /settings persists valid heartbeat config", async () => {
        const app = createApp();
        const res = await putSettings(app, {
            every: "1h",
            sessionMode: "newSession",
            newBranchEachRun: false,
            deliveryTarget: "notification",
        });
        expect(res.status).toBe(200);
        const json = await res.json();
        expect(json.ok).toBe(true);
        expect(json.payload).toMatchObject({
            every: "1h",
            sessionMode: "newSession",
            newBranchEachRun: false,
            deliveryTarget: "notification",
        });
        expect(updateExtensionConfig).toHaveBeenCalled();
    });

    it("PUT /settings rejects invalid JSON, empty every, invalid sessionMode, deliveryTarget, newBranchEachRun", async () => {
        const app = createApp();
        const badJson = await app.request("/settings", {
            method: "PUT",
            headers: { "content-type": "application/json" },
            body: "{not json",
        });
        expect(badJson.status).toBe(400);

        expect((await putSettings(app, { every: "", sessionMode: "singleSession", deliveryTarget: "none" })).status).toBe(400);
        for (const badEvery of ["abc", "1d", "-5m", "1m2h", "1000h", "596h32m", "35792"]) {
            expect((await putSettings(app, { every: badEvery, sessionMode: "singleSession", deliveryTarget: "none" })).status, badEvery).toBe(400);
        }
        expect((await putSettings(app, { every: "596h31m", sessionMode: "singleSession", deliveryTarget: "none" })).status).toBe(200);
        expect((await putSettings(app, { every: "30m", sessionMode: "bogus", deliveryTarget: "none" })).status).toBe(400);
        expect((await putSettings(app, { every: "30m", sessionMode: "newSession", deliveryTarget: "email" })).status).toBe(400);
        expect((await putSettings(app, { every: "30m", sessionMode: "newSession", deliveryTarget: [] })).status).toBe(400);
        expect((await putSettings(app, { every: "30m", sessionMode: "singleSession", deliveryTarget: "none", newBranchEachRun: "yes" })).status).toBe(400);
    });

    it("PUT /settings preserves existing non-notification delivery targets", async () => {
        savedConfig = {
            every: "30m",
            sessionMode: "singleSession",
            deliveryTargets: [
                { type: "notification" },
                { type: "email", to: ["ops@example.com"] },
            ],
        };
        const app = createApp();

        const offRes = await putSettings(app, {
            every: "15m",
            sessionMode: "singleSession",
            deliveryTarget: "none",
        });
        expect(offRes.status).toBe(200);
        expect(savedConfig.deliveryTargets).toEqual([{ type: "email", to: ["ops@example.com"] }]);

        const onRes = await putSettings(app, {
            every: "15m",
            sessionMode: "singleSession",
            deliveryTarget: "notification",
        });
        expect(onRes.status).toBe(200);
        expect(savedConfig.deliveryTargets).toEqual([
            { type: "notification" },
            { type: "email", to: ["ops@example.com"] },
        ]);
    });
});

describe("scheduler settings REST routes SMTP", () => {
    beforeEach(() => {
        savedConfig = {};
        updateExtensionConfig.mockClear();
        installMockSchedulerCtx();
    });

    it("persists full SMTP config while preserving unrelated keys", async () => {
        savedConfig = { existingKey: true };
        const app = createApp();
        const res = await putSettings(app, {
            every: "30m",
            sessionMode: "singleSession",
            deliveryTarget: "none",
            smtpHost: "smtp.example.com",
            smtpPort: "465",
            smtpSecure: true,
            smtpUser: "bot@example.com",
            smtpPass: "secret",
            smtpFrom: "seedagent@example.com",
        });
        expect(res.status).toBe(200);
        expect(savedConfig.existingKey).toBe(true);
        expect(savedConfig.smtp).toEqual({
            host: "smtp.example.com",
            port: 465,
            secure: true,
            user: "bot@example.com",
            pass: "secret",
            from: "seedagent@example.com",
        });
        const json = await res.json();
        expect(json.payload.smtpPass).toBe(SMTP_PASS_MASK);
    });

    it("rejects partial SMTP config", async () => {
        const app = createApp();
        const res = await putSettings(app, {
            every: "30m",
            sessionMode: "singleSession",
            deliveryTarget: "none",
            smtpHost: "smtp.example.com",
        });
        expect(res.status).toBe(400);
        const json = await res.json();
        expect(json.error).toContain("SMTP 配置不完整");
    });

    it("clears SMTP config when all SMTP fields are empty", async () => {
        savedConfig = {
            smtp: { host: "x", port: 25, secure: false, user: "u", pass: "p", from: "f@x.com" },
        };
        const app = createApp();
        const res = await putSettings(app, {
            every: "30m",
            sessionMode: "singleSession",
            deliveryTarget: "none",
        });
        expect(res.status).toBe(200);
        expect(savedConfig.smtp).toBeUndefined();
    });

    it("masks stored SMTP password on GET and keeps original when mask is submitted back", async () => {
        savedConfig = {
            smtp: { host: "smtp.example.com", port: 587, secure: false, user: "u", pass: "stored-pass", from: "f@x.com" },
        };
        const app = createApp();
        const getRes = await app.request("/settings");
        const getJson = await getRes.json();
        expect(getJson.payload).toMatchObject({
            smtpHost: "smtp.example.com",
            smtpPort: "587",
            smtpSecure: false,
            smtpUser: "u",
            smtpPass: SMTP_PASS_MASK,
            smtpFrom: "f@x.com",
        });

        const putRes = await putSettings(app, {
            every: "30m",
            sessionMode: "singleSession",
            deliveryTarget: "none",
            smtpHost: "smtp.example.com",
            smtpPort: "587",
            smtpSecure: false,
            smtpUser: "u",
            smtpPass: SMTP_PASS_MASK,
            smtpFrom: "f@x.com",
        });
        expect(putRes.status).toBe(200);
        expect((savedConfig.smtp as Record<string, unknown>).pass).toBe("stored-pass");
    });

    it("does not trim smtpPass", async () => {
        const app = createApp();
        const res = await putSettings(app, {
            every: "30m",
            sessionMode: "singleSession",
            deliveryTarget: "none",
            smtpHost: "smtp.example.com",
            smtpPort: "465",
            smtpSecure: true,
            smtpUser: "u",
            smtpPass: "  padded pass  ",
            smtpFrom: "f@x.com",
        });
        expect(res.status).toBe(200);
        expect((savedConfig.smtp as Record<string, unknown>).pass).toBe("  padded pass  ");
    });

    it("validates smtpPort range (1..65535) and smtpSecure boolean", async () => {
        const app = createApp();
        const base = {
            every: "30m",
            sessionMode: "singleSession",
            deliveryTarget: "none",
            smtpHost: "smtp.example.com",
            smtpSecure: true,
            smtpUser: "u",
            smtpPass: "p",
            smtpFrom: "f@x.com",
        };
        const outOfRange = await putSettings(app, { ...base, smtpPort: "65536" });
        expect(outOfRange.status).toBe(400);
        expect((await outOfRange.json()).error).toContain("smtpPort");

        expect((await putSettings(app, { ...base, smtpPort: "65535" })).status).toBe(200);
        expect((await putSettings(app, { ...base, smtpPort: "587", smtpSecure: "on" })).status).toBe(400);
    });

    it("rejects SMTP_PASS_MASK when no stored password exists", async () => {
        savedConfig = {};
        const app = createApp();
        const res = await putSettings(app, {
            every: "30m",
            sessionMode: "singleSession",
            deliveryTarget: "none",
            smtpHost: "smtp.example.com",
            smtpPort: "587",
            smtpSecure: false,
            smtpUser: "u",
            smtpPass: SMTP_PASS_MASK,
            smtpFrom: "f@x.com",
        });
        expect(res.status).toBe(400);
        expect((await res.json()).error).toContain("SMTP 密码未保存，请重新输入密码");
    });
});
