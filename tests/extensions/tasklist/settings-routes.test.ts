import { beforeEach, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import { createTasklistSettingsRoutes } from "@/extensions/tasklist/settings-routes.js";

describe("tasklist settings routes", () => {
	let store: Record<string, unknown>;
	let authorizedCatalog: Array<{ provider: string; models: string[] }>;
	let registryCatalog: Array<{ provider: string; models: string[] }>;
	let registryError: Error | null;
	let lastAuthQuery: unknown;
	let lastRegistryQuery: unknown;
	let app: Hono;

	beforeEach(() => {
		store = { onlineCompact: { enabled: false, cacheWriteReadRatio: 12.5 } };
		authorizedCatalog = [
			{ provider: "p", models: ["m"] },
			{ provider: "old", models: ["old"] },
		];
		registryCatalog = [...authorizedCatalog];
		registryError = null;
		lastAuthQuery = undefined;
		lastRegistryQuery = undefined;
		const ctx = {
			config: {
				get: <T>() => store as T,
				update: (updater: (c: Record<string, unknown>) => Record<string, unknown>) => {
					store = updater(store);
				},
			} as never,
			models: {
				ensureBuilt: vi.fn(async () => {
					if (registryError) throw registryError;
				}),
				listAuthorizedCatalog: async (opts?: unknown) => {
					lastAuthQuery = opts;
					if (registryError) throw registryError;
					return authorizedCatalog;
				},
				listCatalog: async (opts?: unknown) => {
					lastRegistryQuery = opts;
					if (registryError) throw registryError;
					return registryCatalog;
				},
			} as never,
		};
		app = new Hono().route("/", createTasklistSettingsRoutes(ctx));
	});

	function putJson(body: unknown) {
		return app.request("/settings", {
			method: "PUT",
			headers: { "content-type": "application/json" },
			body: JSON.stringify(body),
		});
	}

	it("GET /settings 返回当前配置与模型分组；默认 useSessionModel=true", async () => {
		const res = await app.request("/settings");
		expect(res.status).toBe(200);
		expect(lastAuthQuery).toEqual({ type: "chat" });
		const body = await res.json();
		expect(body.ok).toBe(true);
		expect(body.payload).toEqual({
			onlineCompactEnabled: false,
			cacheWriteReadRatio: 12.5,
			useSessionModel: true,
			compactModel: "",
			modelGroups: [
				{ provider: "old", models: [{ id: "old", name: "old" }] },
				{ provider: "p", models: [{ id: "m", name: "m" }] },
			],
		});
	});

	it("GET /settings 已配置压缩模型时返回 useSessionModel=false", async () => {
		store.compactModel = { provider: "old", model: "old" };
		const res = await app.request("/settings");
		expect(res.status).toBe(200);
		const body = await res.json();
		expect(body.payload).toMatchObject({
			useSessionModel: false,
			compactModel: "old/old",
		});
	});

	it("GET /settings 注册表不可用时 modelGroups 降级为空数组", async () => {
		registryError = new Error("ModelBridge is not built");
		store.compactModel = { provider: "old", model: "old" };
		const res = await app.request("/settings");
		expect(res.status).toBe(200);
		const body = await res.json();
		expect(body.payload).toEqual({
			onlineCompactEnabled: false,
			cacheWriteReadRatio: 12.5,
			useSessionModel: false,
			compactModel: "old/old",
			modelGroups: [],
		});
	});

	it("PUT /settings 非法 JSON 返回 400", async () => {
		const res = await app.request("/settings", {
			method: "PUT",
			headers: { "content-type": "application/json" },
			body: "{bad",
		});
		expect(res.status).toBe(400);
	});

	it("PUT /settings：仅开关 & 非布尔开关拒绝", async () => {
		const bad = await putJson({ onlineCompactEnabled: "yes" });
		expect(bad.status).toBe(400);
		expect((await bad.json()).error).toBe("onlineCompactEnabled 必须是布尔值");

		const ok = await putJson({ onlineCompactEnabled: true });
		expect(ok.status).toBe(200);
		expect((store.onlineCompact as { enabled: boolean }).enabled).toBe(true);
	});

	it("PUT /settings：比例非法拒绝（含 <=1、字符串、布尔）", async () => {
		for (const badRatio of ["abc", "0.5", 1, true]) {
			const res = await putJson({ cacheWriteReadRatio: badRatio });
			expect(res.status).toBe(400);
			expect((await res.json()).error).toBe("cacheWriteReadRatio 必须是大于 1 的数字");
		}
		const ok = await putJson({ cacheWriteReadRatio: "20" });
		expect(ok.status).toBe(200);
		expect((store.onlineCompact as { cacheWriteReadRatio: number }).cacheWriteReadRatio).toBe(20);
	});

	it("PUT /settings：勾选 session 模型清除配置；未传字段保留已有配置", async () => {
		store.onlineCompact = { enabled: true, cacheWriteReadRatio: 18 };
		store.compactModel = { provider: "old", model: "old" };
		expect((await putJson({})).status).toBe(200);
		expect(store.onlineCompact).toEqual({ enabled: true, cacheWriteReadRatio: 18 });
		expect(store.compactModel).toEqual({ provider: "old", model: "old" });

		expect((await putJson({ useSessionModel: true })).status).toBe(200);
		expect(store.compactModel).toBeUndefined();
		expect(store.onlineCompact).toEqual({ enabled: true, cacheWriteReadRatio: 18 });
	});

	it("PUT /settings：非布尔 useSessionModel 与非字符串 compactModel 拒绝", async () => {
		const res = await putJson({ useSessionModel: "on" });
		expect(res.status).toBe(400);
		expect((await res.json()).error).toContain("布尔");

		const badModel = await putJson({ compactModel: 123 });
		expect(badModel.status).toBe(400);
		expect((await badModel.json()).error).toBe("compactModel 必须是字符串");
	});

	it("PUT /settings：取消勾选 + 缺 model = 必填错误", async () => {
		const res = await putJson({ useSessionModel: false, compactModel: "p/" });
		expect(res.status).toBe(400);
		expect((await res.json()).error).toContain("必填");
	});

	it("PUT /settings：取消勾选 + 成对有效时保存；注册表未就绪时未改模型放行，修改模型 fail-closed", async () => {
		const ok = await putJson({ useSessionModel: false, compactModel: "p/m" });
		expect(ok.status).toBe(200);
		expect(lastRegistryQuery).toEqual({ type: "chat" });
		expect(store.compactModel).toEqual({ provider: "p", model: "m" });

		registryError = new Error("ModelBridge is not built");
		const unchanged = await putJson({
			onlineCompactEnabled: true,
			cacheWriteReadRatio: 18,
			useSessionModel: false,
			compactModel: "p/m",
		});
		expect(unchanged.status).toBe(200);
		expect(store.onlineCompact).toEqual({ enabled: true, cacheWriteReadRatio: 18 });
		expect(store.compactModel).toEqual({ provider: "p", model: "m" });

		const rejected = await putJson({ useSessionModel: false, compactModel: "p/other" });
		expect(rejected.status).toBe(400);
		expect((await rejected.json()).error).toBe("模型注册表未就绪，暂无法校验提供者与模型");
	});
});
