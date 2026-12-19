<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from "vue";
import { ChevronDownIcon, XMarkIcon } from "@heroicons/vue/24/outline";
import { pickLocaleText, useHostContext } from "@seedagent/sdk/ui";
import { taskBarStore } from "./task-store";

const props = defineProps<{ sessionKey?: string }>();
const ctx = useHostContext();
const locale = ref(ctx.env.get().locale);
const unsubEnv = ctx.env.onChange((e) => {
	locale.value = e.locale;
});
const t = (zh: string, en: string) => pickLocaleText(locale.value, { zh, en });

const expanded = ref(false);
const flashed = ref(false);
let flashTimer: ReturnType<typeof setTimeout> | undefined;

const tasks = computed(() => taskBarStore.tasks.value);
const counts = computed(() => taskBarStore.counts.value);
const inProgress = computed(() => taskBarStore.inProgress.value);
const allDone = computed(() => taskBarStore.allDone.value);
const visibleBar = computed(() => taskBarStore.visibleBar.value);

const groups = computed(() => [
	{ key: "inProgress", label: t("进行中", "In Progress"), items: tasks.value.filter((x) => x.status === "in_progress") },
	{ key: "pending", label: t("待处理", "Pending"), items: tasks.value.filter((x) => x.status === "pending") },
	{ key: "completed", label: t("已完成", "Completed"), items: tasks.value.filter((x) => x.status === "completed") },
]);

watch(
	() => props.sessionKey ?? ctx.session.key,
	(key) => {
		taskBarStore.setSessionKey(key ?? "");
		expanded.value = false;
	},
	{ immediate: true },
);

watch(taskBarStore.expandRequest, () => {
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

onBeforeUnmount(() => {
	if (flashTimer !== undefined) clearTimeout(flashTimer);
	unsubEnv();
});
</script>

<template>
	<div v-if="visibleBar" class="border-t border-base-300 bg-base-100/40 px-4 py-1 text-xs select-none"
		:class="{ 'taskbar-flash': flashed }">
		<div class="mx-auto w-full max-w-3xl">
			<div class="flex items-center gap-1.5 py-0.5">
				<button type="button"
					class="flex min-w-0 flex-1 items-center gap-1.5 text-left text-base-content/70 hover:text-base-content transition-colors cursor-pointer"
					@click="expanded = !expanded">
					<span aria-hidden="true">{{ allDone ? "✓" : "📋" }}</span>
					<span class="font-medium whitespace-nowrap">
						{{ allDone
							? t(`全部完成 (${counts.done}/${counts.total})`, `All done (${counts.done}/${counts.total})`)
							: t(`步骤进度 ${counts.done}/${counts.total}`, `Tasks ${counts.done}/${counts.total}`) }}
					</span>
					<span v-if="inProgress && !allDone" class="text-base-content/50 truncate">
						· {{ t("", "Working on ") }}{{ inProgress.activeForm || inProgress.subject }}
					</span>
					<span v-if="!allDone && !expanded" class="text-base-content/40 whitespace-nowrap">
						· {{ t("点击展开", "Click to expand") }}
					</span>
					<ChevronDownIcon class="ml-auto h-3.5 w-3.5 shrink-0 transition-transform duration-200"
						:class="{ 'rotate-180': expanded }" />
				</button>
				<button type="button"
					class="btn btn-ghost btn-xs btn-circle shrink-0 text-base-content/50 hover:text-base-content"
					:title="t('隐藏步骤条（可用 /taskbar 恢复）', 'Dismiss (/taskbar to restore)')"
					:aria-label="t('隐藏步骤条', 'Dismiss task bar')"
					@click="taskBarStore.dismiss()">
					<XMarkIcon class="h-3.5 w-3.5" />
				</button>
			</div>

			<div v-if="expanded" class="flex flex-col gap-1 pb-1.5 pt-1 max-h-64 overflow-y-auto">
				<template v-for="group in groups" :key="group.key">
					<template v-if="group.items.length > 0">
						<div class="text-base-content/40 pt-0.5">{{ group.label }}</div>
						<div v-for="item in group.items" :key="item.id"
							class="flex items-center gap-2 rounded-lg border border-base-300 px-2 py-1"
							:class="item.status === 'completed'
								? 'bg-base-200/40 text-base-content/40 line-through'
								: (item.status === 'in_progress' ? 'bg-base-200 border-primary/30' : 'bg-base-200')">
							<span class="shrink-0" aria-hidden="true">{{ item.status === "completed" ? "✓" : item.status === "in_progress" ? "◐" : "○" }}</span>
							<span class="min-w-0 flex-1 truncate" :title="item.description || item.subject">
								{{ item.status === "in_progress" && item.activeForm ? item.activeForm : item.subject }}
							</span>
							<span class="badge badge-ghost badge-xs shrink-0 font-normal">#{{ item.id }}</span>
						</div>
					</template>
				</template>
			</div>
		</div>
	</div>
</template>

<style scoped>
.taskbar-flash {
	animation: taskbar-flash 1s ease-out;
}
@keyframes taskbar-flash {
	0% { background-color: color-mix(in oklab, var(--color-primary) 16%, transparent); }
	100% { background-color: transparent; }
}
@media (prefers-reduced-motion: reduce) {
	.taskbar-flash { animation: none; }
}
</style>
