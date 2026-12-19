import { describe, expect, it } from "vitest";
import { createAgentDesktopSettingsRoutes } from "@/extensions/agent-desktop/settings-routes.js";

describe("agent-desktop settings routes", () => {
    it("GET /vendor/status：未安装 → ok:true + 指引文案与默认按钮标签", async () => {
        const app = createAgentDesktopSettingsRoutes({ readStatus: () => ({ installed: false }) });
        const res = await app.request("/vendor/status");
        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body.ok).toBe(true);
        expect(body.payload.installed).toBe(false);
        expect(body.payload.installing).toBe(false);
        expect(body.payload.statusText).toContain("未安装");
        expect(body.payload.installButtonLabel).toBe("安装 / 更新依赖");
        expect(body.payload.title).toContain("Agent Desktop");
    });

    it("GET /vendor/status：已安装 → 状态行带版本", async () => {
        const app = createAgentDesktopSettingsRoutes({
            readStatus: () => ({ installed: true, version: "1.1.0" }),
        });
        const res = await app.request("/vendor/status");
        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body.ok).toBe(true);
        expect(body.payload.installed).toBe(true);
        expect(body.payload.statusText).toContain("1.1.0");
    });

    it("POST /vendor/install：成功 → 200 ok:true + payload 含最新状态", async () => {
        const app = createAgentDesktopSettingsRoutes({
            readStatus: () => ({ installed: true, version: "1.1.0" }),
            install: async () => ({ version: "1.1.0", installDir: "/tmp/x" }),
            fetchLatest: async () => "1.1.0",
        });
        const res = await app.request("/vendor/install", { method: "POST" });
        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body.ok).toBe(true);
        expect(body.payload.statusText).toContain("已是最新");
        expect(body.payload.installButtonLabel).toBe("安装 / 更新依赖");
    });

    it("POST /vendor/install：失败 → 500 ok:false，随后 status 含失败前缀与原因", async () => {
        const app = createAgentDesktopSettingsRoutes({
            readStatus: () => ({ installed: false }),
            install: async () => {
                throw new Error("registry 不可达");
            },
        });
        const res = await app.request("/vendor/install", { method: "POST" });
        expect(res.status).toBe(500);
        const body = await res.json();
        expect(body).toEqual({ ok: false, error: "registry 不可达" });

        const statusRes = await app.request("/vendor/status");
        const statusBody = await statusRes.json();
        expect(statusBody.payload.statusText).toContain("agent-desktop CLI 安装失败");
        expect(statusBody.payload.statusText).toContain("registry 不可达");
        expect(statusBody.payload.error).toBe("registry 不可达");
    });

    it("POST /vendor/check-update：已装旧版 + 远程新版 → 状态行含两个版本对比", async () => {
        const app = createAgentDesktopSettingsRoutes({
            readStatus: () => ({ installed: true, version: "1.0.0" }),
            fetchLatest: async () => "2.0.0",
        });
        const res = await app.request("/vendor/check-update", { method: "POST" });
        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body.ok).toBe(true);
        expect(body.payload.statusText).toContain("1.0.0");
        expect(body.payload.statusText).toContain("2.0.0");
        expect(body.payload.latest).toBe("2.0.0");
    });

    it("POST /vendor/install：进行中互斥 → 重复安装与检查更新均返回 409", async () => {
        let release: (() => void) | undefined;
        const app = createAgentDesktopSettingsRoutes({
            readStatus: () => ({ installed: false }),
            install: () =>
                new Promise<{ version: string; installDir: string }>((resolve) => {
                    release = () => resolve({ version: "1", installDir: "/tmp" });
                }),
        });
        const first = app.request("/vendor/install", { method: "POST" });
        const second = await app.request("/vendor/install", { method: "POST" });
        expect(second.status).toBe(409);
        const secondBody = await second.json();
        expect(secondBody.ok).toBe(false);
        expect(secondBody.error).toContain("正在进行中");

        const blocked = await app.request("/vendor/check-update", { method: "POST" });
        expect(blocked.status).toBe(409);
        const blockedBody = await blocked.json();
        expect(blockedBody.ok).toBe(false);
        expect(blockedBody.error).toContain("安装正在进行中");

        const statusDuring = await (await app.request("/vendor/status")).json();
        expect(statusDuring.payload.installing).toBe(true);
        expect(statusDuring.payload.installButtonLabel).toBe("安装中…");
        expect(statusDuring.payload.statusText).toContain("正在下载安装中");

        release?.();
        expect((await first).status).toBe(200);
    });

    it("POST /vendor/install：成功但 fetchLatest 失败 → 200 ok:true（best-effort）", async () => {
        const app = createAgentDesktopSettingsRoutes({
            readStatus: () => ({ installed: true, version: "1.1.0" }),
            install: async () => ({ version: "1.1.0", installDir: "/tmp/x" }),
            fetchLatest: async () => {
                throw new Error("网络不可达");
            },
        });
        const res = await app.request("/vendor/install", { method: "POST" });
        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body.ok).toBe(true);
        expect(body.payload.statusText).toContain("已安装（v1.1.0）");
        expect(body.payload.statusText).toContain("检查更新");
    });

    it("未知路径返回 404", async () => {
        const app = createAgentDesktopSettingsRoutes({ readStatus: () => ({ installed: false }) });
        const res = await app.request("/vendor/bogus");
        expect(res.status).toBe(404);
    });
});
