import { describe, expect, it } from "vitest";
import { createSuperpowersSettingsRoutes } from "@/extensions/superpowers/settings-routes.js";

describe("superpowers settings routes", () => {
    it("GET /vendor/status：未安装 → 状态行含指引与默认按钮标签", async () => {
        const app = createSuperpowersSettingsRoutes({
            readStatus: () => ({ installed: false }),
        });
        const res = await app.request("/vendor/status");
        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body.ok).toBe(true);
        expect(body.payload.installed).toBe(false);
        expect(body.payload.statusText).toContain("未安装");
        expect(body.payload.installButtonLabel).toBe("安装 / 更新依赖");
        expect(body.payload.title).toContain("Superpowers");
    });

    it("GET /vendor/status：已安装时状态行带 commit 短码", async () => {
        const app = createSuperpowersSettingsRoutes({
            readStatus: () => ({ installed: true, commit: "b36e0829c6d0140e93cfef2ca599b1b07d4a7797" }),
        });
        const res = await app.request("/vendor/status");
        const body = await res.json();
        expect(body.ok).toBe(true);
        expect(body.payload.statusText).toContain("b36e082");
    });

    it("POST /vendor/install：成功 → 200 ok:true + 状态行已是最新", async () => {
        const app = createSuperpowersSettingsRoutes({
            readStatus: () => ({ installed: true, commit: "abc" }),
            install: async () => ({ commit: "abc" }),
            fetchLatest: async () => "abc",
        });
        const res = await app.request("/vendor/install", { method: "POST" });
        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body.ok).toBe(true);
        expect(body.payload.statusText).toContain("已是最新");
        expect(body.payload.installButtonLabel).toBe("安装 / 更新依赖");
    });

    it("POST /vendor/install：失败 → 500 ok:false + status 回写失败文案", async () => {
        const app = createSuperpowersSettingsRoutes({
            readStatus: () => ({ installed: false }),
            fetchLatest: async () => "abc",
            install: async () => {
                throw new Error("网络不可达");
            },
        });
        const res = await app.request("/vendor/install", { method: "POST" });
        expect(res.status).toBe(500);
        const body = await res.json();
        expect(body).toEqual({ ok: false, error: "网络不可达" });

        const statusBody = await (await app.request("/vendor/status")).json();
        expect(statusBody.payload.statusText).toContain("技能包安装失败：网络不可达");
    });

    it("POST /vendor/install：进行中重复调用与检查更新均被 409 互斥挡住", async () => {
        let releaseInstall: (() => void) | undefined;
        const gate = new Promise<void>((resolve) => {
            releaseInstall = resolve;
        });
        const app = createSuperpowersSettingsRoutes({
            readStatus: () => ({ installed: false }),
            fetchLatest: async () => "abc",
            install: async () => {
                await gate;
                return { commit: "abc" };
            },
        });
        const first = app.request("/vendor/install", { method: "POST" });
        const second = await app.request("/vendor/install", { method: "POST" });
        expect(second.status).toBe(409);
        expect((await second.json()).error).toBe("安装正在进行中，请稍候。");

        const blocked = await app.request("/vendor/check-update", { method: "POST" });
        expect(blocked.status).toBe(409);
        expect((await blocked.json()).error).toBe("安装正在进行中，请安装完成后再检查更新。");

        const during = await (await app.request("/vendor/status")).json();
        expect(during.payload.installing).toBe(true);
        expect(during.payload.statusText).toContain("正在下载安装中");

        releaseInstall?.();
        expect((await first).status).toBe(200);
    });

    it("POST /vendor/check-update：已装 vs 最新对比；失败返回 500", async () => {
        const stale = createSuperpowersSettingsRoutes({
            readStatus: () => ({ installed: true, commit: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" }),
            fetchLatest: async () => "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
        });
        const res = await stale.request("/vendor/check-update", { method: "POST" });
        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body.ok).toBe(true);
        expect(body.payload.statusText).toContain("远程最新 commit bbbbbbb");
        expect(body.payload.latest).toBe("bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb");

        const failing = createSuperpowersSettingsRoutes({
            readStatus: () => ({ installed: false }),
            fetchLatest: async () => {
                throw new Error("HTTP 403");
            },
        });
        const bad = await failing.request("/vendor/check-update", { method: "POST" });
        expect(bad.status).toBe(500);
        expect(await bad.json()).toEqual({ ok: false, error: "HTTP 403" });
        const statusBody = await (await failing.request("/vendor/status")).json();
        expect(statusBody.payload.statusText).toContain("技能包版本检查失败：HTTP 403");
    });

    it("POST /vendor/install：成功后触发资源快照失效（失败不触发）", async () => {
        let invalidated = 0;
        const okApp = createSuperpowersSettingsRoutes({
            readStatus: () => ({ installed: true, commit: "abc" }),
            install: async () => ({ commit: "abc" }),
            fetchLatest: async () => "abc",
            invalidate: () => {
                invalidated += 1;
            },
        });
        expect((await okApp.request("/vendor/install", { method: "POST" })).status).toBe(200);
        expect(invalidated).toBe(1);

        let failInvalidated = 0;
        const failApp = createSuperpowersSettingsRoutes({
            readStatus: () => ({ installed: false }),
            fetchLatest: async () => "abc",
            install: async () => {
                throw new Error("网络不可达");
            },
            invalidate: () => {
                failInvalidated += 1;
            },
        });
        await failApp.request("/vendor/install", { method: "POST" });
        expect(failInvalidated).toBe(0);
    });

    it("未知路径返回 404", async () => {
        const app = createSuperpowersSettingsRoutes({ readStatus: () => ({ installed: false }) });
        expect((await app.request("/vendor/nope")).status).toBe(404);
    });
});
