import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createSSRApp, defineComponent, h } from "vue";
import { renderToString } from "@vue/server-renderer";
import { defineMediaTaskBarView, type MediaTaskStatus } from "@seedagent/sdk/ui";

interface DemoMediaTask extends MediaTaskStatus {
	engine: string;
}

const DummyIcon = defineComponent({
	name: "DummyIcon",
	render() {
		return h("svg", { "data-testid": "media-icon" });
	},
});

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

function makeView() {
	return defineMediaTaskBarView<DemoMediaTask>({
		componentName: "DemoMediaBar",
		storagePrefix: "seedcode_demobar_",
		stateEvent: "ext.demo_state",
		listKey: "items",
		stopPath: (sessionKey, taskId) =>
			`/sessions/${encodeURIComponent(sessionKey)}/demo/${encodeURIComponent(taskId)}/stop`,
		stopErrorText: { zh: "停止演示任务失败", en: "Failed to stop demo task" },
		icon: DummyIcon,
		subtitleOf: (t) => t.engine,
		command: {
			name: "demobar",
			description: { zh: "演示状态条", en: "Demo Bar" },
			dropdownLabel: { zh: "/demobar (演示状态条)", en: "/demobar (Demo Bar)" },
			emptyToast: { zh: "暂无演示任务", en: "No demo tasks" },
		},
		labels: {
			title: { zh: "演示生成", en: "Demo Generation" },
			dismissAriaLabel: { zh: "隐藏演示状态条", en: "Hide demo bar" },
			stopTitle: { zh: "停止演示", en: "Stop demo" },
		},
	});
}

describe("ext-ui-sdk defineMediaTaskBarView", () => {
	let storage: Map<string, string>;

	beforeEach(() => {
		storage = installMemoryLocalStorage();
	});

	afterEach(() => {
		Reflect.deleteProperty(globalThis, "localStorage");
		Reflect.deleteProperty(globalThis, "__SEED_SHARED__");
	});

	it("renders all status badge classes, zh/en text, fallback dismiss title, and hides stop button on terminal tasks", async () => {
		const view = makeView();
		const hostContextKey = Symbol("hostCtx");
		(globalThis as Record<string, unknown>).__SEED_SHARED__ = { hostContextKey };

		const ctx = {
			locale: "zh",
			session: { key: "s1", agentId: "a1" },
			api: { getBaseUrl: () => "https://gw.test", ext: vi.fn() },
			events: { onSessionChange: () => () => {}, on: () => () => {} },
			commands: { register: () => () => {} },
			ui: { toast: { info: vi.fn(), error: vi.fn() } },
		} as any;

		// Empty state renders nothing (comment placeholder)
		const emptyApp = createSSRApp({ render: () => h(view.component) });
		emptyApp.provide(hostContextKey, ctx);
		expect(await renderToString(emptyApp)).toBe("<!---->");

		view.store.applyState("s1", [
			{ taskId: "t1", caption: "clip1", engine: "E1", status: "working", lastActivityAt: 40 },
			{ taskId: "t2", caption: "", engine: "E2", status: "completed", lastActivityAt: 30 },
			{ taskId: "t3", caption: "clip3", engine: "E3", status: "error", lastActivityAt: 20 },
			{ taskId: "t4", caption: "clip4", engine: "E4", status: "aborted", lastActivityAt: 10 },
		]);
		view.store.togglePanel();

		const app = createSSRApp({ render: () => h(view.component, { sessionKey: "s1" }) });
		app.provide(hostContextKey, ctx);
		const html = await renderToString(app);

		expect(html).toContain('data-testid="media-icon"');
		expect(html).toContain("演示生成");
		expect(html).toContain("· 1 生成中");
		expect(html).toContain("rotate-180");
		expect(html).toContain("text-primary");
		expect(html).toContain("隐藏状态条（/demobar 可恢复）");
		expect(html).toContain("badge-primary");
		expect(html).toContain("badge-success badge-outline");
		expect(html).toContain("badge-error badge-outline");
		expect(html).toContain("badge-warning badge-outline");
		expect(html).toContain("已完成");
		expect(html).toContain("失败");
		expect(html).toContain("已停止");
		// Only 1 working task => exactly 1 stop button
		expect(html.match(/title="停止演示"/g)).toHaveLength(1);
		// Subtitle-only task has no separator bullet
		expect(html).toContain(">E2<");
		expect(html).toContain('title="E2"');
	});

	it("delegates mount() to ctx.mountVue and safely no-ops stopTask when no active session", async () => {
		const view = makeView();
		const mountVue = vi.fn().mockReturnValue({ unmount: vi.fn() });
		const extApi = vi.fn();
		const container = {} as Parameters<NonNullable<typeof view.mount>>[0];
		const ctx = {
			locale: "en",
			session: { key: undefined, agentId: "a1" },
			api: { ext: extApi, getBaseUrl: () => "" },
			mountVue,
			ui: { toast: { info: vi.fn(), error: vi.fn() } },
		} as any;

		view.mount?.(container, ctx, { sessionKey: "s9" });
		expect(mountVue).toHaveBeenCalledWith(view.component, container, { sessionKey: "s9" });

		await view.stopTask(ctx, "t1");
		expect(extApi).not.toHaveBeenCalled();

		// LocalStorage key respects storagePrefix without trailing colon duplication
		view.store.syncSession("s9");
		view.store.applyState("s9", [{ taskId: "t1", caption: "a", engine: "E", status: "working", lastActivityAt: 1 }]);
		view.store.dismissBar();
		expect([...storage.keys()]).toEqual(["seedcode_demobar_"]);
	});
});
