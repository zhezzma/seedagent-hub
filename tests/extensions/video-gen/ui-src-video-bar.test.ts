import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createSSRApp, h } from "vue";
import { renderToString } from "@vue/server-renderer";

vi.mock("@seedagent/ext-ui-sdk", async () =>
	vi.importActual<typeof import("../../../packages/ext-ui-sdk/src/index.js")>(
		"../../../packages/ext-ui-sdk/src/index.js",
	),
);

import videoBarView from "@/extensions/video-gen/ui-src/video-bar.js";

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

describe("video-gen video-bar view & store", () => {
	let storage: Map<string, string>;

	beforeEach(() => {
		storage = installMemoryLocalStorage();
		videoBarView.store.reset();
	});

	afterEach(() => {
		Reflect.deleteProperty(globalThis, "localStorage");
		Reflect.deleteProperty(globalThis, "__SEED_SHARED__");
	});

	it("filters entries without taskId, invokes all disposers on deactivate, and namespaces storage by gateway URL", () => {
		let onVideoState: ((payload: unknown, sessionId?: string) => void) | undefined;
		let registeredCmd: { name: string; intercept?: string; handler: () => void } | undefined;
		const offSession = vi.fn();
		const offState = vi.fn();
		const offCmd = vi.fn();
		const toastInfo = vi.fn();

		const dispose = videoBarView.activate?.({
			locale: "en",
			session: { key: "s1", agentId: "a1" },
			api: { getBaseUrl: () => "https://gw-b.local" },
			events: {
				onSessionChange: () => offSession,
				on: (name: string, fn: (payload: unknown, sessionId?: string) => void) => {
					if (name === "ext.video_state") onVideoState = fn;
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

		expect(registeredCmd?.name).toBe("videobar");
		expect(registeredCmd?.intercept).toBe("prefix");
		registeredCmd?.handler();
		expect(toastInfo).toHaveBeenCalledWith("No video generation tasks in this session");

		// Non-array payloads and items without a non-empty string taskId are ignored
		onVideoState?.({ videos: "bad" }, "s1");
		onVideoState?.({ videos: [{ taskId: 123, status: "working" }, { taskId: "" }] }, "s1");
		expect(videoBarView.store.currentItems.value).toEqual([]);

		// Valid payload applies
		const valid = [{ taskId: "v1", caption: "cat", model: "MiniMax", status: "working" as const, lastActivityAt: 200 }];
		onVideoState?.({ videos: valid }, "s1");
		expect(videoBarView.store.currentItems.value).toEqual(valid);
		expect(videoBarView.store.barVisible.value).toBe(true);

		// Mixed array keeps valid tasks and drops malformed items without taskId
		const nextValid = { taskId: "v2", caption: "dog", model: "MiniMax", status: "completed" as const, lastActivityAt: 300 };
		onVideoState?.({ videos: [nextValid, null, { taskId: "" }] }, "s1");
		expect(videoBarView.store.currentItems.value).toEqual([nextValid]);

		// Dismiss writes to gateway-namespaced key
		videoBarView.store.dismissBar();
		expect(videoBarView.store.barVisible.value).toBe(false);
		expect([...storage.keys()]).toEqual(["seedcode_videobar_:https://gw-b.local"]);

		// Cleanup invokes all three disposers
		dispose?.();
		expect(offSession).toHaveBeenCalledTimes(1);
		expect(offState).toHaveBeenCalledTimes(1);
		expect(offCmd).toHaveBeenCalledTimes(1);
		expect(videoBarView.store.currentItems.value).toEqual([]);
	});

	it("calls video stop endpoint, updates state, and renders bilingual DOM with upstream cancellation tooltip", async () => {
		const extApi = vi.fn().mockResolvedValue({
			videos: [{ taskId: "v/1", caption: "cat", model: "MiniMax", status: "aborted", lastActivityAt: 300 }],
		});
		const toastError = vi.fn();
		const hostContextKey = Symbol("hostContext");
		(globalThis as Record<string, unknown>).__SEED_SHARED__ = { hostContextKey };

		const ctx = {
			locale: "en-US",
			session: { key: "s/2", agentId: "a1" },
			api: { getBaseUrl: () => "https://gw-b.local", ext: extApi },
			events: { onSessionChange: () => () => {}, on: () => () => {} },
			commands: { register: () => () => {} },
			ui: { toast: { info: vi.fn(), error: toastError } },
		} as any;

		videoBarView.store.syncSession("s/2");
		videoBarView.store.applyState("s/2", [
			{ taskId: "v/1", caption: "cat", model: "MiniMax", status: "working", lastActivityAt: 200 },
		]);
		videoBarView.store.togglePanel();

		const app = createSSRApp({ render: () => h(videoBarView.component, { sessionKey: "s/2" }) });
		app.provide(hostContextKey, ctx);
		const html = await renderToString(app);

		expect(html).toContain("Video Generation");
		expect(html).toContain("· 1 generating");
		expect(html).toContain("Hide bar (/videobar to restore)");
		expect(html).toContain("Hide video bar");
		expect(html).toContain('title="MiniMax · cat"');
		expect(html).toContain("cat · MiniMax");
		expect(html).toContain(
			"Stop generation (only queued tasks can be cancelled upstream; started tasks may still incur charges)",
		);

		await videoBarView.stopTask(ctx, "v/1");
		expect(extApi).toHaveBeenCalledWith(
			"/sessions/s%2F2/video/v%2F1/stop",
			{ method: "POST", silent: true },
		);
		expect(videoBarView.store.currentItems.value[0]?.status).toBe("aborted");

		extApi.mockRejectedValueOnce(new Error("upstream 500"));
		await videoBarView.stopTask(ctx, "v/1");
		expect(toastError).toHaveBeenCalledWith("upstream 500");

		extApi.mockRejectedValueOnce({});
		await videoBarView.stopTask(ctx, "v/1");
		expect(toastError).toHaveBeenCalledWith("Failed to stop video task");
	});
});
