/**
 * status 设置路由单测：GET /settings 预填显示开关（脏配置回退默认全开）+
 * PUT /settings 校验与整体覆盖写入。
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import { createStatusSettingsRoutes } from "@/extensions/status/settings-routes.js";

let displayStore: Record<string, unknown> | undefined;
const updateSpy = vi.fn((updater: (current: Record<string, unknown>) => Record<string, unknown>) => {
    updater(displayStore !== undefined ? { display: displayStore } : {});
});
const warnSpy = vi.fn();

const app = new Hono();
app.route(
    "/api/extensions/status",
    createStatusSettingsRoutes({
        config: {
            get: <T>() => (displayStore === undefined ? {} : { display: displayStore }) as T,
            update: updateSpy,
            set: vi.fn(),
            readHost: vi.fn(),
        } as never,
        log: { warn: warnSpy, info: vi.fn(), error: vi.fn(), debug: vi.fn() } as never,
    }),
);

function putSettings(body: unknown) {
    return app.request("/api/extensions/status/settings", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
    });
}

describe("status settings routes", () => {
    beforeEach(() => {
        updateSpy.mockClear();
        warnSpy.mockClear();
        displayStore = undefined;
    });

    it("GET /settings 返回当前显示开关；未配置/脏配置回退默认全开", async () => {
        displayStore = { tokens: false, model: true, cpu: false, memory: true, disk: false };
        const res = await app.request("/api/extensions/status/settings");
        expect(res.status).toBe(200);
        await expect(res.json()).resolves.toEqual({
            ok: true,
            payload: { tokens: false, model: true, cpu: false, memory: true, disk: false },
        });

        displayStore = { broken: true };
        const fallbackRes = await app.request("/api/extensions/status/settings");
        expect(fallbackRes.status).toBe(200);
        await expect(fallbackRes.json()).resolves.toEqual({
            ok: true,
            payload: { tokens: true, model: true, cpu: true, memory: true, disk: true },
        });
    });

    it("PUT /settings 校验通过时整体写入五段开关并返回新状态", async () => {
        const res = await putSettings({ tokens: false, model: true, cpu: false, memory: false, disk: true });
        expect(res.status).toBe(200);
        await expect(res.json()).resolves.toEqual({
            ok: true,
            payload: { tokens: false, model: true, cpu: false, memory: false, disk: true },
        });
        expect(updateSpy).toHaveBeenCalledTimes(1);
        const updater = updateSpy.mock.calls[0]![0];
        expect(updater({ keep: 1 })).toEqual({
            keep: 1,
            display: { tokens: false, model: true, cpu: false, memory: false, disk: true },
        });
    });

    it("PUT /settings 拒绝缺失键、非布尔值与非法 JSON", async () => {
        const missingRes = await putSettings({ tokens: true, model: true, cpu: true, memory: true });
        expect(missingRes.status).toBe(400);
        await expect(missingRes.json()).resolves.toEqual({ ok: false, error: "disk 必须是布尔值" });

        const nonBoolRes = await putSettings({ tokens: "yes", model: true, cpu: true, memory: true, disk: true });
        expect(nonBoolRes.status).toBe(400);
        await expect(nonBoolRes.json()).resolves.toEqual({ ok: false, error: "tokens 必须是布尔值" });

        const badJsonRes = await app.request("/api/extensions/status/settings", {
            method: "PUT",
            headers: { "content-type": "application/json" },
            body: "{not-json",
        });
        expect(badJsonRes.status).toBe(400);
        expect(updateSpy).not.toHaveBeenCalled();
    });
});
