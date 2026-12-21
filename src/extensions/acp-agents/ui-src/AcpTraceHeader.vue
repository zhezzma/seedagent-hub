<script setup lang="ts">
import { computed, onUnmounted, ref, watch } from "vue";
import { pickLocaleText, useHostContext, type TraceDrawerTab } from "@seedagent/sdk/ui";
import {
    applyLiveRuntimePatch,
    emptyTraceHeaderMeta,
    extractInitialTabMeta,
    normalizeMetaText,
    TERMINAL_TRACE_STATUSES,
    type AcpTraceHeaderMeta,
} from "./trace-header-meta";

const props = defineProps<{ tab: TraceDrawerTab }>();
const ctx = useHostContext();
const tr = (zh: string, en: string) => pickLocaleText(ctx.locale, { zh, en });

const model = ref("");
const thoughtLevel = ref("");
const mode = ref("");

const liveCache = new Map<string, AcpTraceHeaderMeta>();
let currentSessionKey = "";
let currentSubId = "";
let fetchSeq = 0;

const tabIdentity = computed(() => {
    const meta = (props.tab?.meta ?? {}) as Record<string, unknown>;
    return {
        sessionKey: normalizeMetaText(meta.sessionKey),
        subId: normalizeMetaText(meta.subId),
    };
});

const tabKey = computed(() => {
    const { sessionKey, subId } = tabIdentity.value;
    return sessionKey && subId ? `${sessionKey}::${subId}` : "";
});

function setDisplay(next: AcpTraceHeaderMeta): void {
    model.value = next.model;
    thoughtLevel.value = next.thoughtLevel;
    mode.value = next.mode;
}

watch(
    tabKey,
    () => {
        const { sessionKey, subId } = tabIdentity.value;
        if (sessionKey !== currentSessionKey) {
            liveCache.clear();
        }
        currentSessionKey = sessionKey;
        currentSubId = subId;

        const seq = ++fetchSeq;
        const cached = subId ? liveCache.get(subId) : undefined;
        const initial = cached ?? extractInitialTabMeta(props.tab?.meta as Record<string, unknown> | undefined);
        setDisplay(initial);

        const tabStatus = normalizeMetaText(props.tab?.status);
        const shouldReconcile =
            Boolean(sessionKey && subId && !cached)
            && (!TERMINAL_TRACE_STATUSES.has(tabStatus) || (!initial.model && !initial.thoughtLevel && !initial.mode));
        if (!shouldReconcile) return;

        void ctx.api
            .ext<Record<string, unknown>>(
                `/sessions/${encodeURIComponent(sessionKey)}/traces/${encodeURIComponent(subId)}?metaOnly=1`,
                { silent: true },
            )
            .then((res) => {
                if (seq !== fetchSeq || !res) return;
                const base = liveCache.get(subId) ?? {
                    model: model.value,
                    thoughtLevel: thoughtLevel.value,
                    mode: mode.value,
                };
                const { next, touched } = applyLiveRuntimePatch(base, res);
                if (!touched) return;
                liveCache.set(subId, next);
                if (subId === currentSubId) {
                    setDisplay(next);
                }
            })
            .catch(() => {
                /* 忽略运行配置补拉失败 */
            });
    },
    { immediate: true },
);

const offTrace = ctx.events.on("ext.acp_trace", (payload: unknown, eventSessionKey?: string) => {
    if (eventSessionKey && currentSessionKey && eventSessionKey !== currentSessionKey) return;
    const p = payload as Record<string, unknown> | undefined;
    if (!p) return;
    const subId = normalizeMetaText(p.subId);
    if (!subId) return;

    const base =
        liveCache.get(subId)
        ?? (subId === currentSubId
            ? { model: model.value, thoughtLevel: thoughtLevel.value, mode: mode.value }
            : emptyTraceHeaderMeta());
    const { next, touched } = applyLiveRuntimePatch(base, p);
    if (!touched) return;
    liveCache.set(subId, next);
    if (subId === currentSubId) {
        fetchSeq++;
        setDisplay(next);
    }
});

onUnmounted(() => {
    fetchSeq++;
    liveCache.clear();
    offTrace();
});
</script>

<template>
    <span
        v-if="model"
        class="badge badge-sm bg-base-100 border-base-300 text-base-content/85 gap-1 font-mono min-w-0 max-w-[16rem]"
        :title="`${tr('模型', 'Model')}: ${model}`"
    >
        <span class="opacity-60 font-sans shrink-0">{{ tr("模型", "Model") }}</span>
        <span class="truncate">{{ model }}</span>
    </span>
    <span
        v-if="thoughtLevel"
        class="badge badge-sm bg-base-100 border-base-300 text-base-content/85 gap-1 font-mono min-w-0 max-w-[10rem]"
        :title="`${tr('思考', 'Thinking')}: ${thoughtLevel}`"
    >
        <span class="opacity-60 font-sans shrink-0">{{ tr("思考", "Thinking") }}</span>
        <span class="truncate">{{ thoughtLevel }}</span>
    </span>
    <span
        v-if="mode"
        class="badge badge-sm bg-base-100 border-base-300 text-base-content/85 gap-1 font-mono min-w-0 max-w-[10rem]"
        :title="`${tr('模式', 'Mode')}: ${mode}`"
    >
        <span class="opacity-60 font-sans shrink-0">{{ tr("模式", "Mode") }}</span>
        <span class="truncate">{{ mode }}</span>
    </span>
</template>
