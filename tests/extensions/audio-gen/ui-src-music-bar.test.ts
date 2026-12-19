import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createSSRApp, h } from "vue";
import { renderToString } from "@vue/server-renderer";

vi.mock("@seedagent/sdk/ui", async (importOriginal) => importOriginal());

import musicBarView from "@/extensions/audio-gen/ui-src/music-bar.js";

function installMemoryLocalStorage() {
	const map = new Map<string, string>();
	Object.defineProperty(globalThis, "localStorage", {
		configurable: true,
		value: {
			getItem: (k: string) => map.get(k) ?? null,
			setItem: (k: string, v: string) => void map.set(k, v),
			removeItem: (k: string) => void map.delete(k),
		},
	});
	return map;
}

describe("audio-gen music-bar view & store", () => {
	let storage: Map<string, string>;

	beforeEach(() => {
		storage = installMemoryLocalStorage();
		musicBarView.store.reset();
	});

	afterEach(() => {
		Reflect.deleteProperty(globalThis, "localStorage");
		Reflect.deleteProperty(globalThis, "__SEED_SHARED__");
	});

	it("filters entries without taskId, invokes all disposers on deactivate, and namespaces storage by gateway URL", () => {
		let onMusicState: ((payload: unknown, sessionId?: string) => void) | undefined;
		let registeredCmd: { name: string; intercept?: string; handler: () => void } | undefined;
		const offSession = vi.fn();
		const offState = vi.fn();
		const offCmd = vi.fn();
		const toastInfo = vi.fn();

		const dispose = musicBarView.activate?.({
			locale: "en",
			session: { key: "s1", agentId: "a1" },
			api: { getBaseUrl: () => "https://gw-a.local" },
			events: {
				onSessionChange: () => offSession,
				on: (name: string, fn: (payload: unknown, sessionId?: string) => void) => {
					if (name === "ext.music_state") onMusicState = fn;
					return offState;
				},
			},
			commands: {
				register: (cmd: { name: string; intercept?: string; handler: () => void }) => {
					registeredCmd = cmd;
					return offCmd;
				},
			},
			ui: { toast: { info: toastInfo, error: vi.fn() } },
		} as any);

		expect(registeredCmd?.name).toBe("musicbar");
		expect(registeredCmd?.intercept).toBe("prefix");
		registeredCmd?.handler();
		expect(toastInfo).toHaveBeenCalledWith("No music generation tasks in this session");

		// Non-array payloads and items without a non-empty string taskId are ignored
		onMusicState?.({ musics: "bad" }, "s1");
		onMusicState?.({ musics: [{ taskId: 123, status: "working" }, { taskId: "" }] }, "s1");
		expect(musicBarView.store.currentItems.value).toEqual([]);

		// Valid payload applies
		const valid = [{ taskId: "m1", caption: "lofi", provider: "step", status: "working" as const, lastActivityAt: 100 }];
		onMusicState?.({ musics: valid }, "s1");
		expect(musicBarView.store.currentItems.value).toEqual(valid);
		expect(musicBarView.store.barVisible.value).toBe(true);

		// Mixed array keeps valid tasks and drops malformed items without taskId
		const nextValid = { taskId: "m2", caption: "jazz", provider: "step", status: "completed" as const, lastActivityAt: 200 };
		onMusicState?.({ musics: [nextValid, null, { taskId: "" }] }, "s1");
		expect(musicBarView.store.currentItems.value).toEqual([nextValid]);

		// Dismiss writes to gateway-namespaced key
		musicBarView.store.dismissBar();
		expect(musicBarView.store.barVisible.value).toBe(false);
		expect([...storage.keys()]).toEqual(["seedcode_musicbar_:https://gw-a.local"]);

		// Cleanup invokes all three disposers
		dispose?.();
		expect(offSession).toHaveBeenCalledTimes(1);
		expect(offState).toHaveBeenCalledTimes(1);
		expect(offCmd).toHaveBeenCalledTimes(1);
		expect(musicBarView.store.currentItems.value).toEqual([]);
	});

	it("calls music stop endpoint, updates state, and renders bilingual DOM identically", async () => {
		const extApi = vi.fn().mockResolvedValue({
			musics: [{ taskId: "m/1", caption: "lofi", provider: "step", status: "aborted", lastActivityAt: 300 }],
		});
		const toastError = vi.fn();
		const hostContextKey = Symbol("hostContext");
		(globalThis as Record<string, unknown>).__SEED_SHARED__ = { hostContextKey };

		const ctx = {
			locale: "zh-CN",
			session: { key: "s/1", agentId: "a1" },
			api: { getBaseUrl: () => "https://gw-a.local", ext: extApi },
			events: { onSessionChange: () => () => {}, on: () => () => {} },
			commands: { register: () => () => {} },
			ui: { toast: { info: vi.fn(), error: toastError } },
		} as any;

		musicBarView.store.syncSession("s/1");
		musicBarView.store.applyState("s/1", [
			{ taskId: "m/1", caption: "lofi", provider: "step", status: "working", lastActivityAt: 100 },
			{ taskId: "m2", caption: "", provider: "elevenlabs", status: "completed", lastActivityAt: 50 },
		]);
		musicBarView.store.togglePanel();

		const app = createSSRApp({ render: () => h(musicBarView.component, { sessionKey: "s/1" }) });
		app.provide(hostContextKey, ctx);
		const html = await renderToString(app);

		expect(html).toContain("音乐生成");
		expect(html).toContain("· 1 生成中");
		expect(html).toContain("隐藏状态条（/musicbar 可恢复）");
		expect(html).toContain("隐藏音乐生成状态条");
		expect(html).toContain('title="step · lofi"');
		expect(html).toContain("lofi · step");
		expect(html).toContain('title="elevenlabs"');
		expect(html).toContain('title="停止生成"');

		await musicBarView.stopTask(ctx, "m/1");
		expect(extApi).toHaveBeenCalledWith(
			"/sessions/s%2F1/music/m%2F1/stop",
			{ method: "POST", silent: true },
		);
		expect(musicBarView.store.currentItems.value[0]?.status).toBe("aborted");

		extApi.mockRejectedValueOnce(new Error(""));
		await musicBarView.stopTask(ctx, "m/1");
		expect(toastError).toHaveBeenCalledWith("停止音乐任务失败");
	});
});
