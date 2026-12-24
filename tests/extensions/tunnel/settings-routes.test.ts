import { beforeEach, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";

// per-provider 保存即断开：stop 须在模块加载前 mock，避免拉起真实子进程依赖
const idleState = { status: "idle" as const, url: null, error: null, lastReadyAt: null, pendingReconnect: 0, urlVerified: null };
const sshProviderMock = vi.hoisted(() => ({ stop: vi.fn(() => ({ status: "idle" as const, url: null, error: null, lastReadyAt: null, pendingReconnect: 0, urlVerified: null })) }));
const devbridgeProviderMock = vi.hoisted(() => ({ stop: vi.fn(() => ({ status: "idle" as const, url: null, error: null, lastReadyAt: null, pendingReconnect: 0, urlVerified: null })) }));
const cloudflareProviderMock = vi.hoisted(() => ({ stop: vi.fn(() => ({ status: "idle" as const, url: null, error: null, lastReadyAt: null, pendingReconnect: 0, urlVerified: null })) }));

vi.mock("@/extensions/tunnel/providers/ssh.js", () => ({
    sshProvider: { id: "ssh", label: "SSH 反向隧道", stop: sshProviderMock.stop },
}));
vi.mock("@/extensions/tunnel/providers/devbridge.js", () => ({
    devbridgeProvider: { id: "devbridge", label: "DevBridge 隧道", stop: devbridgeProviderMock.stop },
}));
vi.mock("@/extensions/tunnel/providers/cloudflare.js", () => ({
    cloudflareProvider: { id: "cloudflare", label: "Cloudflare Tunnel", stop: cloudflareProviderMock.stop },
}));

import type { ExtensionContext } from "@seedagent/sdk";
import { SECRET_FIELD_MASK } from "@/shared/model-selection.js";
import { configureTunnelRuntime } from "@/extensions/tunnel/runtime.js";
import { createTunnelSettingsRoutes, type TunnelSettingsPayload, type TunnelSettingsRoutesDeps } from "@/extensions/tunnel/settings-routes.js";
import { readTunnelProvidersConfig } from "@/extensions/tunnel/config.js";

const store: { config: Record<string, unknown> } = { config: {} };
const configManagerMock = {
    get: vi.fn(() => ({ server: { host: "0.0.0.0", port: 18789 } })),
    getExtensionConfig: vi.fn(() => store.config["tunnel"]),
    updateExtensionConfig: vi.fn((id: string, updater: (cur: Record<string, unknown>) => Record<string, unknown>) => {
        store.config[id] = updater({ ...(store.config[id] as Record<string, unknown> ?? {}) });
    }),
};

function installTunnelCtx() {
    configureTunnelRuntime({
        id: "tunnel",
        log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
        paths: { vendorDir: () => "/tmp/vendor/tunnel" },
        config: {
            get: () => configManagerMock.getExtensionConfig(),
            update: (updater: (cur: Record<string, unknown>) => Record<string, unknown>) =>
                configManagerMock.updateExtensionConfig("tunnel", updater),
            host: () => ({ serverHost: "0.0.0.0", serverPort: configManagerMock.get().server?.port ?? 18789 }),
        },
        host: { isShuttingDown: () => false, credentials: { assertReady: () => {} } },
    } as unknown as ExtensionContext);
}

const uninstalledDeps: TunnelSettingsRoutesDeps = {
    devbridge: { readStatus: () => ({ installed: false }) },
    cloudflared: { readStatus: () => ({ installed: false }) },
};

function makeApp(deps: TunnelSettingsRoutesDeps = uninstalledDeps): Hono {
    const app = new Hono();
    app.route("/", createTunnelSettingsRoutes(deps));
    return app;
}

function fullSave(overrides: {
    ssh?: Record<string, unknown>;
    devbridge?: Record<string, unknown>;
    cloudflare?: Record<string, unknown>;
} = {}) {
    return {
        ssh: {
            host: "1.2.3.4", port: 22, remotePort: 18799, adminUsername: "root", adminPassword: "p", autostart: false,
            ...overrides.ssh,
        },
        devbridge: {
            apiKey: "k", tunnelName: "seedagent", autostart: false,
            ...overrides.devbridge,
        },
        cloudflare: {
            token: "tok", publicUrl: "https://old.example.com", autostart: false,
            ...overrides.cloudflare,
        },
    };
}

function seedStore(
    ssh: Record<string, unknown> = {},
    devbridge: Record<string, unknown> = {},
    cloudflare: Record<string, unknown> = {},
): void {
    store.config["tunnel"] = {
        providers: {
            ssh: { host: "1.2.3.4", port: 22, remotePort: 18799, adminUsername: "root", adminPassword: "p", autostart: false, ...ssh },
            devbridge: { apiKey: "k", tunnelName: "seedagent", autostart: false, ...devbridge },
            cloudflare: { token: "tok", publicUrl: "https://old.example.com", autostart: false, ...cloudflare },
        },
    };
}

async function putSettings(app: Hono, body: unknown) {
    return app.request("/settings", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
    });
}

describe("tunnel settings routes（SSH / DevBridge / Cloudflare + vendor routes）", () => {
    beforeEach(() => {
        store.config = {};
        vi.clearAllMocks();
        configManagerMock.get.mockImplementation(() => ({ server: { host: "0.0.0.0", port: 18789 } }));
        configManagerMock.getExtensionConfig.mockImplementation(() => store.config["tunnel"]);
        installTunnelCtx();
    });

    it("GET /settings returns default config and serverPort", async () => {
        const res = await makeApp().request("/settings");
        expect(res.status).toBe(200);
        const body = (await res.json()) as { ok: true; payload: TunnelSettingsPayload };
        expect(body.ok).toBe(true);
        expect(body.payload).toEqual({
            serverPort: 18789,
            ssh: { host: "", port: 22, remotePort: 18799, adminUsername: "root", adminPassword: "", autostart: false },
            devbridge: { apiKey: "", tunnelName: "seedagent", autostart: false },
            cloudflare: { token: "", publicUrl: "", autostart: false },
        });
    });

    it("GET /settings masks saved secrets (ssh.adminPassword, devbridge.apiKey, cloudflare.token) and returns prefilled fields", async () => {
        store.config["tunnel"] = {
            providers: {
                ssh: {
                    host: "1.2.3.4", port: 22, username: "tunnel", password: "auto-pw",
                    remotePort: 18800, autostart: true, adminUsername: "admin", adminPassword: "adminpw",
                    hostFingerprint: "fp", hostFingerprintHost: "1.2.3.4",
                },
                devbridge: { apiKey: "k-123", tunnelName: "my-tunnel", autostart: true },
                cloudflare: { token: "cf-secret-token", publicUrl: "https://old.example.com", autostart: true },
            },
        };
        const res = await makeApp().request("/settings");
        expect(res.status).toBe(200);
        const { payload } = (await res.json()) as { payload: TunnelSettingsPayload };
        expect(payload.ssh).toEqual({
            host: "1.2.3.4", port: 22, remotePort: 18800, adminUsername: "admin", adminPassword: SECRET_FIELD_MASK, autostart: true,
        });
        expect(payload.ssh.adminPassword).not.toContain("adminpw");
        expect(payload.devbridge).toEqual({ apiKey: SECRET_FIELD_MASK, tunnelName: "my-tunnel", autostart: true });
        expect(payload.devbridge.apiKey).not.toContain("k-123");
        expect(payload.cloudflare.token).toBe(SECRET_FIELD_MASK);
        expect(payload.cloudflare.token).not.toContain("cf-secret-token");
        expect(payload.cloudflare.publicUrl).toBe("https://old.example.com");
        expect(payload.cloudflare.autostart).toBe(true);
    });

    it("PUT /settings: changing cloudflare token writes first then stops only cloudflare", async () => {
        store.config["tunnel"] = {
            providers: {
                ssh: { host: "1.2.3.4", port: 22, remotePort: 18799, adminUsername: "root", adminPassword: "p", username: "tunnel", password: "auto-pw" },
                devbridge: { apiKey: "k", tunnelName: "seedagent", autostart: false },
                cloudflare: { token: "old-tok", publicUrl: "https://old.example.com", autostart: false },
            },
        };
        cloudflareProviderMock.stop.mockImplementationOnce(() => {
            expect(readTunnelProvidersConfig().cloudflare.token).toBe("new-tok");
            return { ...idleState };
        });

        const res = await putSettings(makeApp(), fullSave({ cloudflare: { token: "new-tok" } }));
        expect(res.status).toBe(200);
        expect(configManagerMock.updateExtensionConfig).toHaveBeenCalledTimes(1);
        expect(cloudflareProviderMock.stop).toHaveBeenCalledTimes(1);
        expect(sshProviderMock.stop).not.toHaveBeenCalled();
        expect(devbridgeProviderMock.stop).not.toHaveBeenCalled();

        const saved = readTunnelProvidersConfig();
        expect(saved.cloudflare).toMatchObject({ token: "new-tok", publicUrl: "https://old.example.com", autostart: false });
        expect(saved.ssh).toMatchObject({ host: "1.2.3.4", username: "tunnel", password: "auto-pw" });
        expect(saved.devbridge).toEqual({ apiKey: "k", tunnelName: "seedagent", autostart: false });
    });

    it("PUT /settings: masked secrets keep existing values without stopping", async () => {
        seedStore({ adminPassword: " keep-pw " }, { apiKey: "keep-key" }, { token: "keep-me", autostart: true });
        const res = await putSettings(makeApp(), fullSave({
            ssh: { adminPassword: SECRET_FIELD_MASK },
            devbridge: { apiKey: SECRET_FIELD_MASK },
            cloudflare: { token: SECRET_FIELD_MASK },
        }));
        expect(res.status).toBe(200);
        expect(sshProviderMock.stop).not.toHaveBeenCalled();
        expect(devbridgeProviderMock.stop).not.toHaveBeenCalled();
        expect(cloudflareProviderMock.stop).not.toHaveBeenCalled();
        expect(readTunnelProvidersConfig().ssh.adminPassword).toBe(" keep-pw ");
        expect(readTunnelProvidersConfig().devbridge.apiKey).toBe("keep-key");
        expect(readTunnelProvidersConfig().cloudflare.token).toBe("keep-me");
    });

    it("PUT /settings: publicUrl change stops only cloudflare", async () => {
        seedStore();
        const res = await putSettings(makeApp(), fullSave({ cloudflare: { token: SECRET_FIELD_MASK, publicUrl: "https://new.example.com" } }));
        expect(res.status).toBe(200);
        expect(cloudflareProviderMock.stop).toHaveBeenCalledTimes(1);
        expect(sshProviderMock.stop).not.toHaveBeenCalled();
        expect(devbridgeProviderMock.stop).not.toHaveBeenCalled();
        expect(readTunnelProvidersConfig().cloudflare.publicUrl).toBe("https://new.example.com");
    });

    it("PUT /settings: apiKey change stops only devbridge; tunnelName change does not stop", async () => {
        seedStore({}, { apiKey: "old-k" });
        const app = makeApp();

        const renameRes = await putSettings(app, fullSave({
            cloudflare: { token: SECRET_FIELD_MASK },
            devbridge: { apiKey: "old-k", tunnelName: "renamed" },
        }));
        expect(renameRes.status).toBe(200);
        expect(devbridgeProviderMock.stop).not.toHaveBeenCalled();
        expect(readTunnelProvidersConfig().devbridge).toEqual({ apiKey: "old-k", tunnelName: "renamed", autostart: false });

        devbridgeProviderMock.stop.mockClear();
        const keyRes = await putSettings(app, fullSave({
            cloudflare: { token: SECRET_FIELD_MASK },
            devbridge: { apiKey: "new-k", tunnelName: "renamed" },
        }));
        expect(keyRes.status).toBe(200);
        expect(devbridgeProviderMock.stop).toHaveBeenCalledTimes(1);
        expect(sshProviderMock.stop).not.toHaveBeenCalled();
        expect(cloudflareProviderMock.stop).not.toHaveBeenCalled();
    });

    it("PUT /settings: ssh connection field changes stop only ssh", async () => {
        seedStore();
        const app = makeApp();
        for (const patch of [
            { host: "5.6.7.8" },
            { adminPassword: "changed" },
            { adminUsername: "ops" },
            { port: "2222" },
            { remotePort: "18800" },
        ]) {
            sshProviderMock.stop.mockClear();
            const res = await putSettings(app, fullSave({ ssh: patch }));
            expect(res.status).toBe(200);
            expect(sshProviderMock.stop, JSON.stringify(patch)).toHaveBeenCalledTimes(1);
            expect(devbridgeProviderMock.stop).not.toHaveBeenCalled();
            expect(cloudflareProviderMock.stop).not.toHaveBeenCalled();
        }
    });

    it("PUT /settings: autostart-only changes do not stop any provider", async () => {
        seedStore();
        const res = await putSettings(makeApp(), fullSave({
            ssh: { autostart: true },
            devbridge: { autostart: true },
            cloudflare: { autostart: true },
        }));
        expect(res.status).toBe(200);
        expect(sshProviderMock.stop).not.toHaveBeenCalled();
        expect(devbridgeProviderMock.stop).not.toHaveBeenCalled();
        expect(cloudflareProviderMock.stop).not.toHaveBeenCalled();
    });

    it("PUT /settings: validation failure returns 400 without writing or stopping", async () => {
        store.config["tunnel"] = {
            providers: {
                ssh: { host: "1.2.3.4", port: 22, remotePort: 18799, adminUsername: "root", adminPassword: "p" },
                cloudflare: { token: "tok", publicUrl: "", autostart: false },
            },
        };
        const app = makeApp();
        expect((await putSettings(app, { devbridge: {}, cloudflare: {} })).status).toBe(400);
        expect((await putSettings(app, { ssh: [], devbridge: {}, cloudflare: {} })).status).toBe(400);
        expect((await putSettings(app, { ssh: {}, cloudflare: {} })).status).toBe(400);
        expect((await putSettings(app, { ssh: {}, devbridge: {} })).status).toBe(400);
        expect((await putSettings(app, fullSave({ ssh: { adminPassword: 123 } }))).status).toBe(400);
        expect((await putSettings(app, fullSave({ devbridge: { apiKey: null } }))).status).toBe(400);
        expect((await putSettings(app, fullSave({ cloudflare: { token: 42 } }))).status).toBe(400);
        expect((await putSettings(app, fullSave({ ssh: { port: "0" } }))).status).toBe(400);
        expect((await putSettings(app, fullSave({ ssh: { port: "" } }))).status).toBe(400);
        expect((await putSettings(app, fullSave({ ssh: { remotePort: "x" } }))).status).toBe(400);
        expect((await putSettings(app, fullSave({ cloudflare: { publicUrl: "not-a-url" } }))).status).toBe(400);
        expect(readTunnelProvidersConfig().ssh).toMatchObject({ host: "1.2.3.4", port: 22 });
        expect(sshProviderMock.stop).not.toHaveBeenCalled();
        expect(devbridgeProviderMock.stop).not.toHaveBeenCalled();
        expect(cloudflareProviderMock.stop).not.toHaveBeenCalled();
    });

    it("PUT /settings preserves ssh auto credentials & TOFU fingerprint and drops legacy flat keys", async () => {
        store.config["tunnel"] = {
            legacyFlatKey: true,
            providers: {
                ssh: {
                    host: "old", port: 22, username: "tunnel", password: "auto-pw",
                    remotePort: 18799, autostart: false, adminUsername: "root", adminPassword: "",
                    hostFingerprint: "feedface", hostFingerprintHost: "old",
                },
            },
        };
        const res = await putSettings(makeApp(), fullSave({
            ssh: { host: " 1.2.3.4 ", port: "22", remotePort: "18801", adminUsername: " admin ", adminPassword: "adminpw", autostart: true },
            cloudflare: { token: "", publicUrl: "", autostart: false },
        }));
        expect(res.status).toBe(200);
        expect((store.config["tunnel"] as Record<string, unknown>).legacyFlatKey).toBeUndefined();
        expect(readTunnelProvidersConfig().ssh).toEqual({
            host: "1.2.3.4",
            port: 22,
            username: "tunnel",
            password: "auto-pw",
            remotePort: 18801,
            adminUsername: "admin",
            adminPassword: "adminpw",
            autostart: true,
            hostFingerprint: "feedface",
            hostFingerprintHost: "old",
        });
    });

    it("vendor routes: /vendor/{devbridge,cloudflare} support status / install / check-update", async () => {
        const installs = {
            devbridge: vi.fn(async () => ({ version: "0.2.2" })),
            cloudflared: vi.fn(async () => ({ version: "2026.1.0" })),
        };
        const fetchCfLatest = vi.fn(async () => "2027.1.0");
        const app = makeApp({
            devbridge: { readStatus: () => ({ installed: true, version: "0.2.2", ok: true }), install: installs.devbridge },
            cloudflared: { readStatus: () => ({ installed: true, version: "2026.1.0" }), install: installs.cloudflared, fetchLatest: fetchCfLatest },
        });

        expect((await app.request("/vendor/ssh/status")).status).toBe(404);

        const dbInstall = (await (await app.request("/vendor/devbridge/install", { method: "POST" })).json()) as { ok: true; payload: { statusText: string } };
        expect(installs.devbridge).toHaveBeenCalledTimes(1);
        expect(dbInstall.payload.statusText).toContain("官方脚本通道");

        const cfCheck = (await (await app.request("/vendor/cloudflare/check-update", { method: "POST" })).json()) as { ok: true; payload: { statusText: string; latest: string } };
        expect(fetchCfLatest).toHaveBeenCalledTimes(1);
        expect(cfCheck.payload.latest).toBe("2027.1.0");
        expect(cfCheck.payload.statusText).toContain("远程最新 v2027.1.0");
    });

    it("vendor routes: install / check-update failures return 500 and persist error snapshot", async () => {
        const app = makeApp({
            devbridge: { readStatus: () => ({ installed: false }), install: async () => { throw new Error("网络不可达"); } },
            cloudflared: { readStatus: () => ({ installed: false }), fetchLatest: async () => { throw new Error("DNS 解析失败"); } },
        });

        const badInstall = await app.request("/vendor/devbridge/install", { method: "POST" });
        expect(badInstall.status).toBe(500);
        const dbState = (await (await app.request("/vendor/devbridge/status")).json()) as { payload: { statusText: string; error?: string } };
        expect(dbState.payload.statusText).toContain("DevBridge 安装失败：网络不可达");
        expect(dbState.payload.error).toBe("网络不可达");

        const badCheck = await app.request("/vendor/cloudflare/check-update", { method: "POST" });
        expect(badCheck.status).toBe(500);
        const cfState = (await (await app.request("/vendor/cloudflare/status")).json()) as { payload: { statusText: string } };
        expect(cfState.payload.statusText).toContain("cloudflared 版本检查失败：DNS 解析失败");
    });

    it("GET /settings handles corrupted config read errors with 500 JSON", async () => {
        configManagerMock.getExtensionConfig.mockImplementationOnce(() => { throw new Error("配置文件损坏"); });
        const res = await makeApp().request("/settings");
        expect(res.status).toBe(500);
        const json = (await res.json()) as { ok: false; error: string };
        expect(json.ok).toBe(false);
        expect(json.error).toContain("读取隧道配置失败");
    });
});
