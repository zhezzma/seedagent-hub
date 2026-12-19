import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/extensions/goal/ui-src/GoalBar.vue", () => ({
	default: {},
}));
vi.mock("@seedagent/sdk/ui", async (importOriginal) => {
	const actual = await importOriginal<typeof import("@seedagent/sdk/ui")>();
	return {
		...actual,
		defineVueExtensionView: (_component: unknown, mod: Record<string, unknown>) => mod,
		pickLocaleText: (locale: string, text: { zh: string; en: string }) =>
			String(locale ?? "").toLowerCase().startsWith("zh") ? text.zh : text.en,
		useExtensionStore: (ctx: { shared?: Record<string, unknown> }, key: string, factory: () => unknown) => {
			const bag = (ctx.shared ??= {});
			if (!(key in bag)) bag[key] = factory();
			return bag[key];
		},
	};
});

import { createDismissibleTaskBarStore } from "@seedagent/sdk/ui";
import {
	summarizeDeliveryTargets,
	validateCronForm,
	validateDeliveryTargets,
} from "@/extensions/scheduler/ui-src/cron-utils.js";
import {
	buildTraceDelta,
	getLiveSubagentTraceStatus,
	setLiveSubagentTraceStatus,
} from "@/extensions/subagents/executor.js";
import replyPredictionView from "@/extensions/reply-prediction/ui-src/reply-prediction.js";
import goalBarView from "@/extensions/goal/ui-src/goal-bar.js";
import { goalBarStore } from "@/extensions/goal/ui-src/goal-store.js";
import { applyTeamState, resetGroupStore, useGroupStore } from "@/extensions/team-chat/ui-src/group-store.js";

function installMemoryLocalStorage() {
	const map = new Map<string, string>();
	Object.defineProperty(globalThis, "localStorage", {
		configurable: true,
		value: {
			get length() {
				return map.size;
			},
			key: (i: number) => [...map.keys()][i] ?? null,
			getItem: (k: string) => map.get(k) ?? null,
			setItem: (k: string, v: string) => {
				map.set(k, String(v));
			},
			removeItem: (k: string) => {
				map.delete(k);
			},
			clear: () => map.clear(),
		},
	});
	return map;
}

describe("task-bar-store bounded single-key LRU storage", () => {
	let storageMap: Map<string, string>;

	beforeEach(() => {
		storageMap = installMemoryLocalStorage();
	});

	it("stores per-session memory in one bounded LRU key (max 64 sessions)", () => {
		const store = createDismissibleTaskBarStore<{ id: string; at: number; working: boolean }>({
			storagePrefix: "test-taskbar:",
			getStorageNamespace: () => "https://gw.local",
			getId: (x) => x.id,
			getActivityAt: (x) => x.at,
			isWorking: (x) => x.working,
		});

		for (let i = 0; i < 70; i++) {
			const sid = `sess-${i}`;
			store.syncSession(sid);
			store.applyState(sid, [{ id: `t-${i}`, at: i + 1, working: false }]);
			store.dismissBar();
		}

		expect(storageMap.size).toBe(1);
		const raw = storageMap.get("test-taskbar:https://gw.local");
		expect(raw).toBeTruthy();
		const parsed = JSON.parse(raw!);
		expect(parsed.order).toHaveLength(64);
		expect(parsed.entries["sess-0"]).toBeUndefined();
		expect(parsed.entries["sess-5"]).toBeUndefined();
		expect(parsed.entries["sess-6"]).toBeDefined();
		expect(parsed.entries["sess-69"]).toBeDefined();
	});
});

describe("scheduler cron-utils bilingual validation & summaries", () => {
	it("supports zh and en messages without hardcoded single-locale text", () => {
		const form = {
			name: "",
			description: "",
			executionTarget: { type: "newSession" as const, agentId: "" },
			enabled: true,
			scheduleKind: "cron" as const,
			scheduleAt: "",
			everyAmount: "10",
			everyUnit: "minutes" as const,
			cronExpr: "",
			cronTz: "",
			payloadText: "",
			deliveryTargets: [],
		};
		const zhErrors = validateCronForm(form, false, true, "zh-CN");
		const enErrors = validateCronForm(form, false, true, "en");
		expect(zhErrors.some((e) => e.includes("任务名称"))).toBe(true);
		expect(enErrors.some((e) => e.includes("Name is required"))).toBe(true);

		expect(validateDeliveryTargets([{ type: "none" }, { type: "notification" }], "zh")).toEqual([
			"“不投递”不能与其他投递目标同时使用",
		]);
		expect(summarizeDeliveryTargets([{ type: "notification" }], "zh")).toBe("系统通知");
		expect(summarizeDeliveryTargets([{ type: "notification" }], "en")).toBe("Notification");
	});
});

describe("subagents executor live trace status & buildTraceDelta", () => {
	it("records and retrieves live trace status and builds incremental trace delta", () => {
		setLiveSubagentTraceStatus("parent-1", "child-9", {
			status: "completed",
			done: true,
			turns: 3,
		});
		const live = getLiveSubagentTraceStatus("parent-1", "child-9");
		expect(live).toMatchObject({ status: "completed", done: true, turns: 3 });

		const delta = buildTraceDelta(
			[
				{ id: 1 as any, parentId: null, kind: "entry", model: [{ role: "user", content: "hi", timestamp: 1 } as any] },
				{ id: 2 as any, parentId: 1 as any, kind: "entry", model: [{ role: "assistant", content: [], timestamp: 2 } as any] },
			],
			1,
		);
		expect(delta).toMatchObject({ total: 2, baseOffset: 1 });
		expect(delta?.entries).toHaveLength(1);
	});
});

describe("reply-prediction live event while busy", () => {
	it("accepts live ext.reply_suggestion even when snap.isBusy is true", () => {
		let onEventCb: ((data: unknown, key?: string) => void) | undefined;
		let onStateCb: ((snap: any) => void) | undefined;
		const setGhostSuggestion = vi.fn();
		let currentBusy = true;

		const dispose = replyPredictionView.activate?.({
			state: {
				get: () => ({ sessionKey: "s1", isBusy: currentBusy }),
				onChange: (fn: (snap: any) => void) => {
					onStateCb = fn;
					return () => {};
				},
			},
			events: {
				on: (_name: string, fn: (data: unknown, key?: string) => void) => {
					onEventCb = fn;
					return () => {};
				},
			},
			input: {
				setGhostSuggestion,
			},
		} as any);

		onEventCb?.({ text: "Continue cleanly" }, "s1");
		expect(setGhostSuggestion).toHaveBeenCalledWith("s1", "Continue cleanly");

		currentBusy = false;
		onStateCb?.({ sessionKey: "s1", isBusy: false });
		currentBusy = true;
		onStateCb?.({ sessionKey: "s1", isBusy: true });
		expect(setGhostSuggestion).toHaveBeenCalledWith("s1", null);
		dispose?.();
	});
});

describe("goal-bar unified ext.goal_state { cleared: true }", () => {
	beforeEach(() => {
		installMemoryLocalStorage();
		goalBarStore.reset();
	});

	it("clears goal state via ext.goal_state { cleared: true } and ignores malformed objects", () => {
		let onGoalState: ((data: unknown, key?: string) => void) | undefined;
		const dispose = goalBarView.activate?.({
			session: { key: "s-goal" },
			env: { get: () => ({ locale: "en" }) },
			events: {
				onSessionChange: () => () => {},
				on: (name: string, fn: (data: unknown, key?: string) => void) => {
					if (name === "ext.goal_state") onGoalState = fn;
					return () => {};
				},
			},
			commands: { register: () => () => {} },
			ui: { toast: { info: vi.fn() } },
		} as any);

		onGoalState?.(
			{
				enabled: true,
				resumable: true,
				turnCount: 1,
				maxTurns: 5,
				startMessage: "go",
				turnMessage: "next",
				startedAt: 123,
				judgeEnabled: false,
			},
			"s-goal",
		);
		expect(goalBarStore.state.value?.enabled).toBe(true);

		// Malformed payload without numeric fields should be ignored
		onGoalState?.({ enabled: false }, "s-goal");
		expect(goalBarStore.state.value?.enabled).toBe(true);

		// Unified clear signal
		onGoalState?.({ cleared: true }, "s-goal");
		expect(goalBarStore.state.value).toBeNull();
		dispose?.();
	});
});

describe("team-chat group-store turn-boundary progress cleanup", () => {
	it("clears stale activeMemberNames and picks when headTaskId changes or busy flips false", () => {
		const ctx = {
			shared: {},
			state: { get: () => ({ session: { ownerExtensionId: "team-chat" } }) },
		} as any;
		resetGroupStore(ctx);
		const store = useGroupStore(ctx);
		store.activeSessionKey.value = "g1";

		applyTeamState(ctx, "g1", {
			busy: true,
			headTaskId: "101",
			activeMemberKeys: ["m1"],
			activeMemberNames: ["Alice"],
			completedMemberKeys: ["m0"],
			picks: ["m0", "m1"],
			statusText: "Alice thinking",
		});
		expect(store.currentTurnState.value?.activeMemberNames).toEqual(["Alice"]);

		// Same turn queue-only update (omits activeMemberNames) must preserve live fields
		applyTeamState(ctx, "g1", {
			busy: true,
			headTaskId: "101",
			queueLength: 2,
		});
		expect(store.currentTurnState.value?.activeMemberNames).toEqual(["Alice"]);
		expect(store.currentTurnState.value?.activeMemberKeys).toEqual(["m1"]);
		expect(store.currentTurnState.value?.completedMemberKeys).toEqual(["m0"]);
		expect(store.currentTurnState.value?.picks).toEqual(["m0", "m1"]);
		expect(store.currentTurnState.value?.statusText).toBe("Alice thinking");

		applyTeamState(ctx, "g1", {
			busy: true,
			headTaskId: "102",
			queueLength: 1,
		});
		expect(store.currentTurnState.value?.activeMemberNames).toBeUndefined();
		expect(store.currentTurnState.value?.picks).toBeUndefined();
		expect(store.currentTurnState.value?.statusText).toBeUndefined();

		applyTeamState(ctx, "g1", { busy: false });
		expect(store.currentTurnState.value?.busy).toBe(false);
		expect(store.currentTurnState.value?.headTaskId).toBeUndefined();
	});
});
