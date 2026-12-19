import { VideoCameraIcon } from "@heroicons/vue/24/outline";
import { defineMediaTaskBarView, type MediaTaskStatus } from "@seedagent/sdk/ui";

export interface VideoTaskStatus extends MediaTaskStatus {
	model: string;
}

export default defineMediaTaskBarView<VideoTaskStatus>({
	componentName: "VideoBar",
	storagePrefix: "seedcode_videobar_",
	stateEvent: "ext.video_state",
	listKey: "videos",
	stopPath: (sessionKey, taskId) =>
		`/sessions/${encodeURIComponent(sessionKey)}/video/${encodeURIComponent(taskId)}/stop`,
	stopErrorText: { zh: "停止视频任务失败", en: "Failed to stop video task" },
	icon: VideoCameraIcon,
	subtitleOf: (task) => task.model,
	command: {
		name: "videobar",
		description: { zh: "视频生成状态条", en: "Video Generation Bar" },
		dropdownLabel: { zh: "/videobar (视频生成状态条)", en: "/videobar (Video Generation)" },
		emptyToast: { zh: "当前会话暂无视频生成任务", en: "No video generation tasks in this session" },
	},
	labels: {
		title: { zh: "视频生成", en: "Video Generation" },
		dismissTitle: { zh: "隐藏状态条（/videobar 可恢复）", en: "Hide bar (/videobar to restore)" },
		dismissAriaLabel: { zh: "隐藏视频生成状态条", en: "Hide video bar" },
		stopTitle: {
			zh: "停止生成（仅排队中可在上游取消，已开始生成的仍会计费）",
			en: "Stop generation (only queued tasks can be cancelled upstream; started tasks may still incur charges)",
		},
	},
});
