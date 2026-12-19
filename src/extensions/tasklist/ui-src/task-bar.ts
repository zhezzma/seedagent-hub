import { defineVueExtensionView, pickLocaleText } from "@seedagent/sdk/ui";
import TaskBar from "./TaskBar.vue";
import { taskBarStore, type TaskSnapshotPayload } from "./task-store";

export default defineVueExtensionView(TaskBar, {
	activate(ctx) {
		taskBarStore.setSessionKey(ctx.session.key ?? "");
		const offSession = ctx.events.onSessionChange((key) => {
			taskBarStore.setSessionKey(key ?? "");
		});
		const offEvent = ctx.events.on("ext.tasklist_state", (data, key) => {
			if (data && typeof data === "object") {
				taskBarStore.applySnapshot(data as TaskSnapshotPayload, key);
			}
		});
		const offCmd = ctx.commands.register({
			name: "taskbar",
			description: { zh: "会话工作步骤面板", en: "Session Task List Bar" },
			dropdownLabel: { zh: "/taskbar (会话工作步骤)", en: "/taskbar (Task List)" },
			intercept: "prefix",
			handler() {
				if (!taskBarStore.restore()) {
					const locale = ctx.env.get().locale;
					ctx.ui.toast.info(pickLocaleText(locale, {
						zh: "当前会话暂无工作步骤",
						en: "No tasks in this session",
					}));
				}
			},
		});
		return () => {
			offSession();
			offEvent();
			offCmd();
			taskBarStore.reset();
		};
	},
});
