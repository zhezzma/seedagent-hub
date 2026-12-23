import { describe, expect, it, vi } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
	emptyHookForm,
	hookFormToPayload,
	validateHookForm,
} from "@/extensions/hooks/ui-src/hooks-logic.js";

vi.mock("@/extensions/subagents/ui-src/BgAgentsBar.vue", () => ({ default: {} }));
vi.mock("@/extensions/subagents/ui-src/TraceHeaderConfig.vue", () => ({ default: {} }));
vi.mock("@/extensions/team-chat/ui-src/GroupTurnBar.vue", () => ({ default: {} }));
vi.mock("@seedagent/sdk/ui", async (importOriginal) => importOriginal());

import bgAgentsBarView from "@/extensions/subagents/ui-src/bg-agents-bar.js";
import { currentAgents } from "@/extensions/subagents/ui-src/bg-store.js";
import { openSubagentTraceDrawer } from "@/extensions/subagents/ui-src/trace-helpers.js";
import groupSessionView from "@/extensions/team-chat/ui-src/group-session.js";
import { useGroupStore } from "@/extensions/team-chat/ui-src/group-store.js";

const repoRoot = resolve(import.meta.dirname, "..", "..");

function readExtFile(relPath: string): string {
	return readFileSync(join(repoRoot, "src", "extensions", relPath), "utf-8");
}

describe("hooks-logic form validation & payload conversion", () => {
	it("validates required command, timeout bounds, args limit, custom JSON, and target agents", () => {
		const blank = emptyHookForm();
		expect(validateHookForm(blank)).toEqual(["commandRequired"]);

		const invalidTimeout = { ...blank, command: "echo ok", timeoutSec: 601 };
		expect(validateHookForm(invalidTimeout)).toEqual(["timeoutInvalid"]);

		const serverStop = { ...blank, event: "ServerStop" as const, command: "cleanup.sh", timeoutSec: 31 };
		expect(validateHookForm(serverStop)).toEqual(["timeoutInvalid"]);

		const badCustom = { ...blank, command: "echo ok", customText: "[]" };
		expect(validateHookForm(badCustom)).toEqual(["customInvalid"]);

		const tooManyArgs = {
			...blank,
			command: "node",
			argsText: Array.from({ length: 101 }, (_, i) => `--arg-${i}`).join("\n"),
		};
		expect(validateHookForm(tooManyArgs)).toEqual(["argsMax"]);

		const missingAgents = { ...blank, command: "echo ok", agentsAll: false, agents: [] };
		expect(validateHookForm(missingAgents)).toEqual(["agentsRequired"]);

		const validProcess = {
			...blank,
			event: "SessionStart" as const,
			runMode: "process" as const,
			command: "/usr/bin/node",
			argsText: " script.js \n\n --flag ",
			matcher: "bash",
			background: true,
			customText: '{"env":"prod"}',
		};
		expect(validateHookForm(validProcess)).toEqual([]);
		expect(hookFormToPayload(validProcess)).toMatchObject({
			event: "SessionStart",
			runMode: "process",
			command: "/usr/bin/node",
			args: ["script.js", "--flag"],
			matcher: "",
			background: false,
			custom: { env: "prod" },
			agents: "*",
		});
	});
});

describe("extension UI regression guards", () => {
	it("AgentSubagentsTab computes parent disabled counts, separates inherit hints, uses SELF_EXTENSION_ID, and guards PUT/POST responses (#2, B13)", () => {
		const src = readExtFile("subagents/ui-src/AgentSubagentsTab.vue");

		expect(src).toContain('const SELF_EXTENSION_ID = "subagents"');
		expect(src).toContain("t.extensionId !== SELF_EXTENSION_ID");
		expect(src).toContain("parentDeniedToolsCount");
		expect(src).toContain("parentDisabledSkillsCount");
		expect(src).toContain("父智能体已禁用 ${parentDeniedToolsCount} 个工具");
		expect(src).toContain("父智能体已禁用 ${parentDisabledSkillsCount} 个技能");
		expect(src).toContain("form.skillsType === 'inherit' && availableSkills.length > 0");

		// Extensions global-default hint must appear only once (in the Extensions section, not Tools/Skills)
		const extHintMatches = src.match(/使用系统全局默认启用扩展集（排除 subagents 防递归）/g) ?? [];
		expect(extHintMatches).toHaveLength(1);

		// Fail-fast response validation on PUT / POST
		expect(src).toContain("!updated || typeof updated.id !== \"string\" || !updated.id");
		expect(src).toContain("!created || typeof created.id !== \"string\" || !created.id");
	});

	it("HooksPage disables Save via live validationErrors and renders process-mode command & args hints (#3, #4)", () => {
		const src = readExtFile("hooks/ui-src/HooksPage.vue");

		expect(src).toContain("const validationErrors = computed(() => validateHookForm(form.value))");
		expect(src).toContain(':disabled="validationErrors.length > 0 || saving"');
		expect(src).toContain('v-if="form.runMode === \'process\'"');
		expect(src).toContain("进程模式：参数写在下方「参数」框里，命令本身不带参数。");
		expect(src).toContain("每行一个 argv 参数。");
	});

	it("ExecutionTargetEditor reopens candidate dropdown on @click while focused (#5)", () => {
		const src = readExtFile("scheduler/ui-src/ExecutionTargetEditor.vue");
		expect(src).toContain('@focus="handleInputFocus"');
		expect(src).toContain('@click="handleInputFocus"');
	});

	it("GoalBar clear confirm warns about irreversible deletion of server-side state (#7)", () => {
		const src = readExtFile("goal/ui-src/GoalBar.vue");
		expect(src).toContain("无法恢复");
		expect(src).toContain("cannot be recovered");
	});

	it("group-session guards state.onChange with syncedKey to avoid retry storms on failed group detail", () => {
		const src = readExtFile("team-chat/ui-src/group-session.ts");
		expect(src).toContain("let syncedKey: string | undefined");
		expect(src).toContain("syncedKey !== snap.sessionKey");
	});

	it("bg-agents-bar captures and invokes all 3 disposers, resets storage namespace and store on deactivate (A9)", () => {
		const src = readExtFile("subagents/ui-src/bg-agents-bar.ts");
		expect(src).toContain("setBgStorageNamespace(undefined)");
		expect(src).toContain("resetBgStore()");

		const offSession = vi.fn();
		const offState = vi.fn();
		const offCmd = vi.fn();
		let onSubagentState: ((payload: unknown, sessionId?: string) => void) | undefined;

		const dispose = bgAgentsBarView.activate?.({
			locale: "en",
			session: { key: "s1", agentId: "a1" },
			api: { getBaseUrl: () => "https://gw-a.local" },
			events: {
				onSessionChange: () => offSession,
				on: (name: string, fn: (payload: unknown, sessionId?: string) => void) => {
					if (name === "ext.subagent_state") onSubagentState = fn;
					return offState;
				},
			},
			commands: { register: () => offCmd },
			ui: { toast: { info: vi.fn() } },
		} as any);

		onSubagentState?.(
			{
				agents: [
					{
						name: "worker-1",
						subagentId: "sub-1",
						conversationId: "conv-1",
						status: "working",
						lastActivityAt: 100,
					},
				],
			},
			"s1",
		);
		expect(currentAgents.value).toHaveLength(1);

		dispose?.();
		expect(offSession).toHaveBeenCalledTimes(1);
		expect(offState).toHaveBeenCalledTimes(1);
		expect(offCmd).toHaveBeenCalledTimes(1);
		expect(currentAgents.value).toEqual([]);
	});

	it("openSubagentTraceDrawer treats ext.subagent_state idle status as terminal (done: true) to avoid 8s polling loop", () => {
		let onSubagentState: ((payload: unknown, sessionId?: string) => void) | undefined;
		let capturedConfig: any;
		const ctx = {
			locale: "zh-CN",
			api: { ext: vi.fn() },
			events: {
				on: (name: string, fn: (payload: unknown, sessionId?: string) => void) => {
					if (name === "ext.subagent_state") onSubagentState = fn;
					return () => {};
				},
			},
			ui: {
				openTraceDrawer: (cfg: unknown) => {
					capturedConfig = cfg;
				},
			},
		} as any;

		openSubagentTraceDrawer(ctx, "sess-1", [
			{ subagentSessionId: "bg-1", agent: "worker", status: "working", task: "watch" },
		]);
		expect(capturedConfig).toBeDefined();

		const onDelta = vi.fn();
		const unsubscribe = capturedConfig.subscribeDelta(onDelta);
		onSubagentState?.(
			{
				agents: [
					{ conversationId: "bg-1", status: "idle" },
					{ conversationId: "bg-2", status: "working" },
					{ conversationId: "bg-3", status: "completed" },
				],
			},
			"sess-1",
		);

		expect(onDelta).toHaveBeenNthCalledWith(1, "bg-1", { status: "idle", done: true });
		expect(onDelta).toHaveBeenNthCalledWith(2, "bg-2", { status: "working", done: false });
		expect(onDelta).toHaveBeenNthCalledWith(3, "bg-3", { status: "completed", done: true });
		unsubscribe();
	});

	it("group-session captures and invokes all 4 disposers and resets store on deactivate (A8①)", () => {
		const offSession = vi.fn();
		const offState = vi.fn();
		const offTeamState = vi.fn();
		const offTrigger = vi.fn();
		let onTeamState: ((payload: unknown, sessionId?: string) => void) | undefined;

		const ctx = {
			locale: "zh-CN",
			session: { key: "g1", agentId: "team-chat-hub" },
			shared: new Map<string, unknown>(),
			api: { ext: vi.fn().mockResolvedValue(null) },
			state: {
				get: () => ({ sessionKey: "g1", session: { ownerExtensionId: "other" } }),
				onChange: () => offState,
			},
			events: {
				onSessionChange: () => offSession,
				on: (name: string, fn: (payload: unknown, sessionId?: string) => void) => {
					if (name === "ext.team_state") onTeamState = fn;
					return offTeamState;
				},
			},
			input: {
				registerTriggerProvider: () => offTrigger,
			},
		} as any;

		const dispose = groupSessionView.activate?.(ctx);
		onTeamState?.({ busy: true, headTaskId: "t1" }, "g1");
		const store = useGroupStore(ctx);
		expect(store.activeSessionKey.value).toBe("g1");
		expect(store.turnStateBySession.value["g1"]?.busy).toBe(true);

		dispose?.();
		expect(offSession).toHaveBeenCalledTimes(1);
		expect(offState).toHaveBeenCalledTimes(1);
		expect(offTeamState).toHaveBeenCalledTimes(1);
		expect(offTrigger).toHaveBeenCalledTimes(1);
		expect(store.activeSessionKey.value).toBeUndefined();
		expect(store.turnStateBySession.value).toEqual({});
	});

	it("team-chat UI regression guards: Hub tools ext route, drawer Escape dialog guard & lead sync, no dead activeMember fields (A1, A8②③, M7②)", () => {
		const hubSrc = readExtFile("team-chat/ui-src/GroupHubPage.vue");
		expect(hubSrc).toContain('ctx.api.ext<{ disabledTools?: string[] }>("/hub/tools"');
		expect(hubSrc).not.toContain('ctx.api.patch<{ disabledTools?: string[] }>');

		const drawerSrc = readExtFile("team-chat/ui-src/GroupManageDrawer.vue");
		expect(drawerSrc).toContain("if (ctx.ui.hasOpenDialog()) return;");
		expect(drawerSrc).toContain("hydratedSettings.defaultResponderMemberKey === oldLeadKey");
		// 7.4 TraceDrawer 状态枚举收敛：waiting/pending/sleeping → pending（非终态 idle），不透出裸 failed
		expect(drawerSrc).toContain('if (st === "waiting" || st === "pending" || st === "sleeping") return "pending";');
		expect(drawerSrc).not.toContain('if (st === "waiting" || st === "pending" || st === "sleeping") return "idle";');
		expect(drawerSrc).not.toContain('outcome === "failed"');

		const acpSrc = readExtFile("acp-agents/ui-src/AcpToolCard.vue");
		// 7.4 AcpToolCard：fetchEntries 显式 boolean；subscribeDelta 在 ext.acp_trace 仅含元信息更新时不强制写 false 覆盖终态
		expect(acpSrc).toContain("done: Boolean(res?.done),");
		expect(acpSrc).toContain("done: typeof p?.done === \"boolean\" ? p.done : undefined,");
		expect(acpSrc).not.toContain("done: res?.done === true ? true : undefined");
		expect(acpSrc).not.toContain("done: p?.done === true ? true : undefined");

		const storeSrc = readExtFile("team-chat/ui-src/group-store.ts");
		expect(storeSrc).not.toMatch(/\bactiveMembers?\b/);
	});

	it("SubagentToolCard & AcpToolCard truncate long agent names on mobile without clipping elapsed/icon", () => {
		for (const rel of ["subagents/ui-src/SubagentToolCard.vue", "acp-agents/ui-src/AcpToolCard.vue"]) {
			const src = readExtFile(rel);
			expect(src, rel).toContain("font-mono font-medium min-w-0 flex-1 sm:flex-initial truncate");
			expect(src, rel).not.toContain('class="font-mono font-medium shrink-0"');
			expect(src, rel).toContain("sm:hidden flex items-center");
			expect(src, rel).toContain('<ToolCard v-if="!hasAnyTrace"');
			expect(src, rel).not.toContain("function formatFallbackResult");
		}
	});

	it("all extension package.json view labels & emptyLabels standardize on zh-CN / en-US (B12)", () => {
		const extDir = join(repoRoot, "src", "extensions");
		for (const ent of readdirSync(extDir, { withFileTypes: true })) {
			if (!ent.isDirectory()) continue;
			const pkgPath = join(extDir, ent.name, "package.json");
			let raw: string;
			try {
				raw = readFileSync(pkgPath, "utf-8");
			} catch {
				continue;
			}
			const pkg = JSON.parse(raw) as { pi?: { views?: Array<Record<string, unknown>> } };
			for (const view of pkg.pi?.views ?? []) {
				for (const field of ["label", "emptyLabel"] as const) {
					const val = view[field];
					if (val && typeof val === "object" && !Array.isArray(val)) {
						const keys = Object.keys(val);
						expect(keys, `${ent.name}/${String(view.id)}.${field}`).not.toContain("zh");
						expect(keys, `${ent.name}/${String(view.id)}.${field}`).not.toContain("en");
						expect(keys, `${ent.name}/${String(view.id)}.${field}`).toContain("zh-CN");
						expect(keys, `${ent.name}/${String(view.id)}.${field}`).toContain("en-US");
					}
				}
			}
		}
	});
});
