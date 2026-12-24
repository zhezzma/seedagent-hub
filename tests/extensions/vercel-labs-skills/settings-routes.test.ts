import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";
import { activate } from "@/extensions/vercel-labs-skills/index.js";
import { createVercelLabsSkillsSettingsRoutes } from "@/extensions/vercel-labs-skills/settings-routes.js";
import { createMockExtensionContext } from "../../helpers/mock-ctx.js";

describe("vercel-labs-skills settings routes", () => {
    it("GET /vendor/status：未安装 → ok:true + 指引文案与默认按钮标签", async () => {
        const app = createVercelLabsSkillsSettingsRoutes({ readStatus: () => ({ installed: false }) });
        const res = await app.request("/vendor/status");
        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body.ok).toBe(true);
        expect(body.payload.installed).toBe(false);
        expect(body.payload.statusText).toContain("未安装");
        expect(body.payload.installButtonLabel).toBe("安装 / 更新依赖");
        expect(body.payload.title).toContain("Vercel Skills");
    });

    it("GET /vendor/status：已安装 → 状态行带版本", async () => {
        const app = createVercelLabsSkillsSettingsRoutes({
            readStatus: () => ({ installed: true, version: "1.7.2" }),
        });
        const res = await app.request("/vendor/status");
        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body.ok).toBe(true);
        expect(body.payload.statusText).toContain("1.7.2");
    });

    it("POST /vendor/install：成功 → 200 ok:true + payload 含最新状态", async () => {
        const app = createVercelLabsSkillsSettingsRoutes({
            readStatus: () => ({ installed: true, version: "1.7.2" }),
            install: async () => ({ version: "1.7.2", installDir: "/tmp/x" }),
            fetchLatest: async () => "1.7.2",
        });
        const res = await app.request("/vendor/install", { method: "POST" });
        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body.ok).toBe(true);
        expect(body.payload.statusText).toContain("已是最新");
        expect(body.payload.installButtonLabel).toBe("安装 / 更新依赖");
    });

    it("POST /vendor/install：失败 → 500 ok:false，随后 status 含失败前缀与原因", async () => {
        const app = createVercelLabsSkillsSettingsRoutes({
            readStatus: () => ({ installed: false }),
            install: async () => {
                throw new Error("registry 不可达");
            },
        });
        const res = await app.request("/vendor/install", { method: "POST" });
        expect(res.status).toBe(500);
        const body = await res.json();
        expect(body).toEqual({ ok: false, error: "registry 不可达" });

        const statusBody = await (await app.request("/vendor/status")).json();
        expect(statusBody.payload.statusText).toContain("skills CLI 安装失败");
        expect(statusBody.payload.statusText).toContain("registry 不可达");
    });

    it("POST /vendor/check-update：已装旧版 + 远程新版 → 状态行含两个版本对比", async () => {
        const app = createVercelLabsSkillsSettingsRoutes({
            readStatus: () => ({ installed: true, version: "1.0.0" }),
            fetchLatest: async () => "2.0.0",
        });
        const res = await app.request("/vendor/check-update", { method: "POST" });
        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body.ok).toBe(true);
        expect(body.payload.statusText).toContain("1.0.0");
        expect(body.payload.statusText).toContain("2.0.0");
    });

    it("POST /vendor/install：进行中互斥 → 第二次调用返回 409", async () => {
        let release: (() => void) | undefined;
        const fetchLatest = vi.fn(async () => "1");
        const app = createVercelLabsSkillsSettingsRoutes({
            readStatus: () => ({ installed: false }),
            fetchLatest,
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

        expect(fetchLatest).not.toHaveBeenCalled();
        release?.();
        expect((await first).status).toBe(200);
        expect(fetchLatest).toHaveBeenCalledTimes(1);
    });

    it("activate 接线：server.mountRoutes 存在且挂载 /vendor/status", async () => {
        const activation = activate(createMockExtensionContext({ id: "vercel-labs-skills" }));
        expect(activation.server?.mountRoutes).toBeTypeOf("function");
        const app = new Hono();
        await activation.server!.mountRoutes!(app, "/api/extensions/vercel-labs-skills");
        const res = await app.request("/api/extensions/vercel-labs-skills/vendor/status");
        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body.ok).toBe(true);
    });
});
