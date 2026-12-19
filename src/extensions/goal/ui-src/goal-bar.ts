import { defineVueExtensionView, pickLocaleText } from "@seedagent/sdk/ui";
import GoalBar from "./GoalBar.vue";
import { goalBarStore, type GoalStatePayload } from "./goal-store";

function isGoalStatePayload(data: unknown): data is GoalStatePayload {
	if (!data || typeof data !== "object") return false;
	const d = data as Record<string, unknown>;
	return (
		typeof d.enabled === "boolean"
		&& typeof d.resumable === "boolean"
		&& typeof d.turnCount === "number"
		&& typeof d.maxTurns === "number"
		&& typeof d.startedAt === "number"
		&& (d.startMessage === undefined || typeof d.startMessage === "string")
		&& (d.turnMessage === undefined || typeof d.turnMessage === "string")
		&& (d.judgeEnabled === undefined || typeof d.judgeEnabled === "boolean")
	);
}

export default defineVueExtensionView(GoalBar, {
	activate(ctx) {
		goalBarStore.setSessionKey(ctx.session.key ?? "");
		const offSession = ctx.events.onSessionChange((key) => {
			goalBarStore.setSessionKey(key ?? "");
		});
		const offState = ctx.events.on("ext.goal_state", (data, key) => {
			if (data && typeof data === "object" && (data as { cleared?: unknown }).cleared === true) {
				goalBarStore.applyState(null, key);
				return;
			}
			if (isGoalStatePayload(data)) {
				goalBarStore.applyState(data, key);
			}
		});
		const offCmd = ctx.commands.register({
			name: "goalbar",
			description: { zh: "自动续跑状态条", en: "Goal Auto-Run Bar" },
			dropdownLabel: { zh: "/goalbar (自动续跑状态条)", en: "/goalbar (Goal Bar)" },
			intercept: "prefix",
			handler() {
				if (!goalBarStore.restore()) {
					const locale = ctx.env.get().locale;
					ctx.ui.toast.info(pickLocaleText(locale, {
						zh: "当前会话暂无自动续跑任务",
						en: "No Goal running in this session",
					}));
				}
			},
		});
		return () => {
			offSession();
			offState();
			offCmd();
			goalBarStore.reset();
		};
	},
});
