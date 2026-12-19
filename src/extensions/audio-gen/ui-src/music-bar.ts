import { MusicalNoteIcon } from "@heroicons/vue/24/outline";
import { defineMediaTaskBarView, type MediaTaskStatus } from "@seedagent/sdk/ui";

export interface MusicTaskStatus extends MediaTaskStatus {
	provider: string;
}

export default defineMediaTaskBarView<MusicTaskStatus>({
	componentName: "MusicBar",
	storagePrefix: "seedcode_musicbar_",
	stateEvent: "ext.music_state",
	listKey: "musics",
	stopPath: (sessionKey, taskId) =>
		`/sessions/${encodeURIComponent(sessionKey)}/music/${encodeURIComponent(taskId)}/stop`,
	stopErrorText: { zh: "停止音乐任务失败", en: "Failed to stop music task" },
	icon: MusicalNoteIcon,
	subtitleOf: (task) => task.provider,
	command: {
		name: "musicbar",
		description: { zh: "音乐生成状态条", en: "Music Generation Bar" },
		dropdownLabel: { zh: "/musicbar (音乐生成状态条)", en: "/musicbar (Music Generation)" },
		emptyToast: { zh: "当前会话暂无音乐生成任务", en: "No music generation tasks in this session" },
	},
	labels: {
		title: { zh: "音乐生成", en: "Music Generation" },
		dismissTitle: { zh: "隐藏状态条（/musicbar 可恢复）", en: "Hide bar (/musicbar to restore)" },
		dismissAriaLabel: { zh: "隐藏音乐生成状态条", en: "Hide music bar" },
		stopTitle: { zh: "停止生成", en: "Stop" },
	},
});
