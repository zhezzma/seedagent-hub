<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from "vue";
import { ChevronDownIcon, XMarkIcon, StopIcon, PlayIcon, ArrowPathIcon, TrashIcon } from "@heroicons/vue/24/outline";
import { pickLocaleText, useHostContext } from "@seedagent/sdk/ui";
import { goalBarStore } from "./goal-store";

const props = defineProps<{ sessionKey?: string }>();
const ctx = useHostContext();
const locale = ref(ctx.env.get().locale);
const unsubEnv = ctx.env.onChange((e) => {
	locale.value = e.locale;
});
const t = (zh: string, en: string) => pickLocaleText(locale.value, { zh, en });

const expanded = ref(false);
const flashed = ref(false);
const stopping = ref(false);
const resuming = ref(false);
const restarting = ref(false);
const clearing = ref(false);
let flashTimer: ReturnType<typeof setTimeout> | undefined;

const goalState = computed(() => goalBarStore.state.value);
const visibleBar = computed(() => goalBarStore.visibleBar.value);

watch(
	() => props.sessionKey ?? ctx.session.key,
	(key) => {
		goalBarStore.setSessionKey(key ?? "");
		expanded.value = false;
	},
	{ immediate: true },
);

watch(goalBarStore.expandRequest, () => {
	expanded.value = true;
	flashed.value = false;
	if (flashTimer !== undefined) clearTimeout(flashTimer);
	flashTimer = setTimeout(() => {
		flashed.value = true;
		flashTimer = setTimeout(() => {
			flashed.value = false;
			flashTimer = undefined;
		}, 1000);
	}, 0);
});

async function stopGoal() {
	const key = props.sessionKey ?? ctx.session.key;
	if (stopping.value || !key) return;
	stopping.value = true;
	try {
		const res = await ctx.api.ext<{ ok: boolean; state?: any }>(`/${encodeURIComponent(key)}/stop`, { method: "POST" });
		goalBarStore.applyState(res?.state ?? null, key);
	} catch {
		// toast 由宿主统一处理
	} finally {
		stopping.value = false;
	}
}

async function resumeGoal() {
	const key = props.sessionKey ?? ctx.session.key;
	if (resuming.value || !key) return;
	resuming.value = true;
	try {
		const res = await ctx.api.ext<{ ok: boolean; state?: any }>(`/${encodeURIComponent(key)}/resume`, { method: "POST" });
		goalBarStore.applyState(res?.state ?? null, key);
		if (res?.state?.enabled) ctx.ui.attachToSession(key);
	} catch {
		// ignore
	} finally {
		resuming.value = false;
	}
}

async function restartGoal() {
	const key = props.sessionKey ?? ctx.session.key;
	if (restarting.value || !key) return;
	restarting.value = true;
	try {
		const res = await ctx.api.ext<{ ok: boolean; state?: any }>(`/${encodeURIComponent(key)}/restart`, { method: "POST" });
		goalBarStore.applyState(res?.state ?? null, key);
		if (res?.state?.enabled) ctx.ui.attachToSession(key);
	} catch {
		// ignore
	} finally {
		restarting.value = false;
	}
}

async function clearGoal() {
	const key = props.sessionKey ?? ctx.session.key;
	if (clearing.value || !key) return;
	const ok = await ctx.ui.confirm({
		message: t(
			"清除后服务器上该 goal 的全部状态（含可恢复进度与重新开始配置）将被删除，无法恢复。确定清除？",
			"All server-side state for this goal (including resumable progress and restart config) will be removed and cannot be recovered. Clear it?",
		),
		danger: true,
	});
	if (!ok) return;
	clearing.value = true;
	try {
		await ctx.api.ext(`/${encodeURIComponent(key)}/clear`, { method: "POST" });
		goalBarStore.applyState(null, key);
	} catch {
		// ignore
	} finally {
		clearing.value = false;
	}
}

onBeforeUnmount(() => {
	if (flashTimer !== undefined) clearTimeout(flashTimer);
	unsubEnv();
});
</script>

<template>
	<div v-if="visibleBar && goalState" class="border-t border-base-300 bg-base-100/40 px-4 py-1 text-xs select-none"
		:class="{ 'goalbar-flash': flashed }">
		<div class="mx-auto w-full max-w-3xl">
			<div class="flex items-center gap-1.5 py-0.5">
				<button type="button"
					class="flex min-w-0 flex-1 items-center gap-1.5 text-left text-base-content/70 hover:text-base-content transition-colors cursor-pointer"
					@click="expanded = !expanded">
					<span aria-hidden="true">{{ goalState.enabled ? "🔄" : "⏸" }}</span>
					<span class="font-medium whitespace-nowrap">
						{{ goalState.enabled
							? t("自动续跑中", "Goal running")
							: (goalState.resumable ? t("自动续跑已暂停", "Goal paused") : t("自动续跑已结束", "Goal finished")) }}
					</span>
					<span v-if="goalState.enabled || goalState.maxTurns > 0" class="whitespace-nowrap">
						{{ goalState.maxTurns > 0
							? t(`第 ${goalState.turnCount}/${goalState.maxTurns} 轮`, `Turn ${goalState.turnCount}/${goalState.maxTurns}`)
							: t(`第 ${goalState.turnCount} 轮`, `Turn ${goalState.turnCount}`) }}
					</span>
					<span v-if="goalState.enabled && goalState.judgeEnabled" class="text-base-content/50 truncate">
						· {{ t("裁判：", "Judge: ") }}{{ goalState.judgeModel || t("当前模型", "Session model") }}
					</span>
					<ChevronDownIcon class="ml-auto h-3.5 w-3.5 shrink-0 transition-transform duration-200"
						:class="{ 'rotate-180': expanded }" />
				</button>
				<button v-if="goalState.enabled" type="button" :disabled="stopping"
					class="btn btn-ghost btn-xs btn-circle shrink-0 text-base-content/50 hover:text-error"
					:title="t('停止自动续跑', 'Stop')" :aria-label="t('停止自动续跑', 'Stop')" @click="stopGoal()">
					<StopIcon class="h-3.5 w-3.5" />
				</button>
				<button v-if="!goalState.enabled && goalState.resumable" type="button" :disabled="resuming"
					class="btn btn-ghost btn-xs btn-circle shrink-0 text-base-content/50 hover:text-success"
					:title="t('恢复续跑', 'Resume')" :aria-label="t('恢复续跑', 'Resume')" @click="resumeGoal()">
					<PlayIcon class="h-3.5 w-3.5" />
				</button>
				<button v-if="!goalState.enabled" type="button" :disabled="restarting"
					class="btn btn-ghost btn-xs btn-circle shrink-0 text-base-content/50 hover:text-warning"
					:title="t('重新开始', 'Restart')" :aria-label="t('重新开始', 'Restart')" @click="restartGoal()">
					<ArrowPathIcon class="h-3.5 w-3.5" />
				</button>
				<button v-if="!goalState.enabled" type="button" :disabled="clearing"
					class="btn btn-ghost btn-xs btn-circle shrink-0 text-base-content/50 hover:text-error"
					:title="t('清除', 'Clear')" :aria-label="t('清除', 'Clear')" @click="clearGoal()">
					<TrashIcon class="h-3.5 w-3.5" />
				</button>
				<button type="button"
					class="btn btn-ghost btn-xs btn-circle shrink-0 text-base-content/50 hover:text-base-content"
					:title="t('隐藏状态条（可用 /goalbar 恢复）', 'Dismiss (/goalbar to restore)')"
					:aria-label="t('隐藏状态条', 'Dismiss')"
					@click="goalBarStore.dismiss()">
					<XMarkIcon class="h-3.5 w-3.5" />
				</button>
			</div>

			<div v-if="expanded" class="flex flex-col gap-1 pb-1.5 pt-1 max-h-64 overflow-y-auto">
				<div class="text-base-content/40 pt-0.5">{{ t("起始任务", "Start message") }}</div>
				<div class="rounded-lg border border-base-300 bg-base-200 px-2 py-1 text-base-content/70">
					{{ goalState.startMessage }}
				</div>
				<div class="text-base-content/40 pt-0.5">{{ t("续跑提示词", "Turn prompt") }}</div>
				<div class="rounded-lg border border-base-300 bg-base-200 px-2 py-1 text-base-content/70">
					{{ goalState.turnMessage }}
				</div>
				<template v-if="goalState.maxTurns > 0">
					<div class="text-base-content/40 pt-0.5">{{ t("轮数上限", "Max turns") }}</div>
					<div class="rounded-lg border border-base-300 bg-base-200 px-2 py-1 text-base-content/70">
						{{ t(`第 ${goalState.turnCount}/${goalState.maxTurns} 轮`, `Turn ${goalState.turnCount}/${goalState.maxTurns}`) }}
					</div>
				</template>
				<template v-if="goalState.judgeEnabled">
					<div class="text-base-content/40 pt-0.5">{{ t("裁判模型", "Judge model") }}</div>
					<div class="rounded-lg border border-base-300 bg-base-200 px-2 py-1 text-base-content/70">
						{{ goalState.judgeModel || t("当前模型", "Session model") }}
					</div>
				</template>
				<template v-if="goalState.judgePrompt">
					<div class="text-base-content/40 pt-0.5">{{ t("裁判规则", "Judge prompt") }}</div>
					<div class="whitespace-pre-wrap break-words rounded-lg border border-base-300 bg-base-200 px-2 py-1 text-base-content/70">
						{{ goalState.judgePrompt }}
					</div>
				</template>
			</div>
		</div>
	</div>
</template>

<style scoped>
.goalbar-flash {
	animation: goalbar-flash 1s ease-out;
}
@keyframes goalbar-flash {
	0% { background-color: color-mix(in oklab, var(--color-primary) 16%, transparent); }
	100% { background-color: transparent; }
}
@media (prefers-reduced-motion: reduce) {
	.goalbar-flash { animation: none; }
}
</style>
