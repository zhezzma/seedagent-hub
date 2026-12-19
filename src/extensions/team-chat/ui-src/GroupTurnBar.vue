<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { UserGroupIcon, StopIcon, ChevronDownIcon } from "@heroicons/vue/24/outline";
import { useHostContext, pickLocaleText } from "@seedagent/sdk/ui";
import {
    formatActiveMembersProgress,
    loadGroupDetail,
    syncGroupSession,
    useGroupStore,
} from "./group-store";

const props = defineProps<{ sessionKey?: string }>();
const ctx = useHostContext();
const tr = (zh: string, en: string) => pickLocaleText(ctx.locale, { zh, en });
const { currentGroupDetail, currentTurnState } = useGroupStore(ctx);

const expanded = ref(false);
const stopping = ref(false);

const sessionKey = computed(() => props.sessionKey ?? ctx.session.key);

watch(sessionKey, (key) => {
    expanded.value = false;
    syncGroupSession(ctx, key);
}, { immediate: true });

const busy = computed(() => Boolean(currentTurnState.value?.busy));
const queue = computed(() => currentTurnState.value?.queue ?? currentGroupDetail.value?.queue ?? []);
const memberNameByKey = computed(() => {
    const map = new Map<string, string>();
    for (const m of currentGroupDetail.value?.members ?? []) {
        map.set(m.key, m.name);
    }
    return map;
});

function formatPicksLabel(picks: string[] | undefined): string {
    if (!Array.isArray(picks) || picks.length === 0) return "";
    return picks.map((k) => memberNameByKey.value.get(k) || k).join(tr("、", ", "));
}

const statusLabel = computed(() =>
    formatActiveMembersProgress(currentTurnState.value, memberNameByKey.value, ctx.locale, "replying"),
);

async function stopTurn(scope: "current" | "all", taskId?: string) {
    const key = sessionKey.value;
    if (!key || stopping.value) return;
    stopping.value = true;
    try {
        const res = await ctx.api.ext<{ stopped?: boolean; reason?: string }>(
            `/groups/${encodeURIComponent(key)}/stop`,
            { method: "POST", body: taskId ? { taskId } : { scope }, silent: true },
        );
        if (res && res.stopped === false && res.reason) {
            ctx.ui.toast.info(res.reason);
        } else if (taskId) {
            ctx.ui.toast.info(tr("已请求取消该排队回合", "Cancellation requested"));
        } else if (scope === "all") {
            ctx.ui.toast.info(tr("已请求停止全部排队回合", "Stop all requested"));
        } else {
            ctx.ui.toast.info(tr("已请求停止当前回合", "Stop requested"));
        }
        await loadGroupDetail(ctx, key);
    } catch (e: any) {
        ctx.ui.toast.error(e?.message || tr("停止失败", "Failed to stop"));
    } finally {
        stopping.value = false;
    }
}
</script>

<template>
    <div v-if="busy" class="border-t border-base-300 bg-base-100/40 px-4 py-1 text-xs select-none">
        <div class="mx-auto w-full max-w-3xl">
            <div class="flex items-center gap-1.5 py-0.5">
                <button type="button"
                    class="flex min-w-0 flex-1 items-center gap-1.5 text-left text-primary hover:text-primary/80 transition-colors cursor-pointer"
                    :aria-expanded="expanded" @click="expanded = !expanded">
                    <span class="loading loading-spinner loading-xs shrink-0"></span>
                    <UserGroupIcon class="h-3.5 w-3.5 shrink-0" />
                    <span class="font-medium truncate">{{ statusLabel }}</span>
                    <span v-if="queue.length > 1" class="badge badge-ghost badge-xs shrink-0">
                        +{{ queue.length - 1 }} {{ tr("排队", "queued") }}
                    </span>
                    <ChevronDownIcon class="ml-auto h-3.5 w-3.5 shrink-0 transition-transform duration-200"
                        :class="{ 'rotate-180': expanded }" />
                </button>
                <button type="button"
                    class="btn btn-ghost btn-xs text-error/80 hover:text-error gap-1 shrink-0"
                    :disabled="stopping"
                    :title="tr('停止当前回合', 'Stop current turn')"
                    :aria-label="tr('停止当前回合', 'Stop current turn')"
                    @click="stopTurn('current')">
                    <StopIcon class="h-3.5 w-3.5" />
                    <span>{{ tr("停止", "Stop") }}</span>
                </button>
                <button v-if="queue.length > 1" type="button"
                    class="btn btn-ghost btn-xs text-error/70 hover:text-error shrink-0"
                    :disabled="stopping"
                    :title="tr('停止并清空全部队列', 'Stop all queued turns')"
                    :aria-label="tr('停止并清空全部队列', 'Stop all queued turns')"
                    @click="stopTurn('all')">
                    <span>{{ tr("全停", "Stop all") }}</span>
                </button>
            </div>

            <div v-if="expanded && queue.length > 0" class="flex flex-col gap-1 pb-1.5 pt-1 max-h-48 overflow-y-auto">
                <div v-for="(item, idx) in queue" :key="item.taskId"
                    class="flex items-center gap-2 rounded-lg border border-base-300 bg-base-200 px-2 py-1">
                    <span class="badge badge-xs shrink-0" :class="idx === 0 ? 'badge-primary' : 'badge-ghost'">
                        {{ idx === 0 ? tr("进行中", "Active") : `#${idx + 1}` }}
                    </span>
                    <span class="min-w-0 flex-1 truncate opacity-75" :title="item.message">
                        {{ item.message }}
                    </span>
                    <span v-if="formatPicksLabel(item.picks)"
                        class="badge badge-outline badge-xs max-w-[10rem] truncate shrink-0"
                        :title="formatPicksLabel(item.picks)">
                        {{ formatPicksLabel(item.picks) }}
                    </span>
                    <button type="button" class="btn btn-ghost btn-xs btn-circle text-error/70 hover:text-error"
                        :disabled="stopping"
                        :title="tr('取消该排队回合', 'Cancel queued turn')"
                        :aria-label="tr('取消该排队回合', 'Cancel queued turn')"
                        @click="stopTurn('current', item.taskId)">
                        <StopIcon class="h-3.5 w-3.5" />
                    </button>
                </div>
            </div>
        </div>
    </div>
</template>
