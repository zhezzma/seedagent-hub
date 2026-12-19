import { describe, expect, it, vi } from "vitest";
import {
    createVendorInstallController,
    createVendorInstallRoutes,
    formatCommitVendorStatusText,
    formatNpmVendorStatusText,
} from "../../src/shared/vendor-status-routes.js";

describe("vendor-status-routes", () => {
    it("formats commit and npm status text consistently", () => {
        const commitFmt = formatCommitVendorStatusText("未安装");
        expect(commitFmt({ installed: false })).toBe("未安装");
        expect(commitFmt({ installed: true, commit: "1234567890" }, "1234567abc")).toContain("已是最新（commit 1234567）");
        expect(commitFmt({ installed: true, commit: "1234567890" }, "abcdef1234")).toContain("远程最新 commit abcdef1");

        const npmFmt = formatNpmVendorStatusText("pkg", "未安装");
        expect(npmFmt({ installed: false })).toBe("未安装");
        expect(npmFmt({ installed: true, version: "1.2.3" }, "1.2.3")).toContain("已是最新（v1.2.3）");
        expect(npmFmt({ installed: true, version: "1.2.3" }, "1.3.0")).toContain("远程最新 v1.3.0");
    });

    it("handles GET /status, POST /install, POST /check-update and concurrency guards", async () => {
        let installed = false;
        let version: string | undefined;
        let releaseInstall!: () => void;
        const installGate = new Promise<void>((resolve) => {
            releaseInstall = resolve;
        });
        const onInstalled = vi.fn();

        const controller = createVendorInstallController({
            title: "demo-tool",
            readStatus: () => ({ installed, version }),
            install: async () => {
                await installGate;
                installed = true;
                version = "2.0.0";
                return { version };
            },
            fetchLatest: async () => "2.0.0",
            statusText: formatNpmVendorStatusText("demo-tool", "未安装 demo-tool"),
            installingText: "安装中…",
            failPrefix: "demo-tool 安装失败",
            onInstalled,
        });

        const app = createVendorInstallRoutes(controller, "/vendor");

        const r0 = await app.request("/vendor/status");
        expect(r0.status).toBe(200);
        expect(await r0.json()).toMatchObject({
            ok: true,
            payload: {
                title: "demo-tool",
                installed: false,
                installing: false,
                checking: false,
            },
        });

        const p1 = app.request("/vendor/install", { method: "POST" });
        await Promise.resolve();

        const rBusy = await app.request("/vendor/install", { method: "POST" });
        expect(rBusy.status).toBe(409);

        const rCheckBusy = await app.request("/vendor/check-update", { method: "POST" });
        expect(rCheckBusy.status).toBe(409);

        releaseInstall();
        const r1 = await p1;
        expect(r1.status).toBe(200);
        expect(onInstalled).toHaveBeenCalledTimes(1);
        expect(await r1.json()).toMatchObject({
            ok: true,
            payload: {
                installed: true,
                installing: false,
                latest: "2.0.0",
            },
        });

        const r2 = await app.request("/vendor/check-update", { method: "POST" });
        expect(r2.status).toBe(200);
        expect(await r2.json()).toMatchObject({
            ok: true,
            payload: {
                installed: true,
                latest: "2.0.0",
            },
        });
    });

    it("surfaces install and check-update failures as 500 and preserves error snapshot", async () => {
        const controller = createVendorInstallController({
            readStatus: () => ({ installed: false }),
            install: async () => {
                throw new Error("network down");
            },
            fetchLatest: async () => {
                throw new Error("timeout");
            },
            statusText: () => "未安装",
            installingText: "安装中…",
            failPrefix: "x 安装失败",
        });
        const app = createVendorInstallRoutes(controller);

        const rInstall = await app.request("/vendor/install", { method: "POST" });
        expect(rInstall.status).toBe(500);
        const s1 = await (await app.request("/vendor/status")).json();
        expect(s1.ok).toBe(true);
        expect(s1.payload.error).toBe("network down");
        expect(s1.payload.statusText).toContain("network down");

        const rCheck = await app.request("/vendor/check-update", { method: "POST" });
        expect(rCheck.status).toBe(500);
        const s2 = await (await app.request("/vendor/status")).json();
        expect(s2.ok).toBe(true);
        expect(s2.payload.error).toBe("timeout");
        expect(s2.payload.statusText).toContain("版本检查失败：timeout");
    });

    it("clears stale error after external install flips installed status", async () => {
        let installed = false;
        const controller = createVendorInstallController({
            readStatus: () => ({ installed, version: installed ? "1.0.0" : undefined }),
            install: async () => {
                throw new Error("network down");
            },
            fetchLatest: async () => "1.0.0",
            statusText: formatNpmVendorStatusText("pkg", "未安装"),
            installingText: "安装中…",
            failPrefix: "pkg 安装失败",
        });
        const app = createVendorInstallRoutes(controller);

        expect((await app.request("/vendor/install", { method: "POST" })).status).toBe(500);
        const s1 = await (await app.request("/vendor/status")).json();
        expect(s1.payload.error).toBe("network down");

        installed = true;
        const s2 = await (await app.request("/vendor/status")).json();
        expect(s2.payload.installed).toBe(true);
        expect(s2.payload.error).toBeUndefined();
        expect(s2.payload.statusText).toContain("v1.0.0");
    });
});
