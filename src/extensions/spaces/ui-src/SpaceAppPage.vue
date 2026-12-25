<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { ArrowPathIcon, CodeBracketIcon, SparklesIcon, Squares2X2Icon } from "@heroicons/vue/24/outline";
import { defineVueExtensionView, pickLocaleText, useHostContext } from "@seedagent/sdk/ui";
import SpaceFrame from "./SpaceFrame.vue";
import SpaceSourceModal from "./SpaceSourceModal.vue";
import { askAiWithSpace, navigateToSpacesHome, type SpaceDetail } from "./spaces-shared";

const props = defineProps<{
    routeQuery?: Record<string, string>;
    setTitle?: (title: string) => void;
    routeActive?: boolean;
    headerTarget?: string;
}>();

const ctx = useHostContext();
const t = (zh: string, en: string) => pickLocaleText(ctx.locale, { zh, en });
const sourceModalView = defineVueExtensionView(SpaceSourceModal);

const appId = computed(() => (props.routeQuery?.id ?? "").trim());
const currentDetail = ref<SpaceDetail | null>(null);
const reloadNonce = ref(0);
const hasHeaderSlot = computed(() => ctx.ui.hasHeaderSlot());

function syncTitle() {
    const detail = currentDetail.value;
    if (detail && detail.manifest.id === appId.value) {
        const label = detail.manifest.icon
            ? `${detail.manifest.icon} ${detail.manifest.name}`
            : detail.manifest.name;
        props.setTitle?.(label);
    } else {
        props.setTitle?.(appId.value || t("空间", "Space"));
    }
}

watch(
    appId,
    () => {
        currentDetail.value = null;
        syncTitle();
    },
    { immediate: true },
);

watch(
    () => props.setTitle,
    () => {
        syncTitle();
    },
);

function onLoaded(detail: SpaceDetail) {
    currentDetail.value = detail;
    syncTitle();
}

function onDeleted() {
    if (props.routeActive !== false) navigateToSpacesHome(ctx);
}

function openAiEdit() {
    if (!appId.value) return;
    const name = currentDetail.value?.manifest.name ?? appId.value;
    askAiWithSpace(
        ctx,
        t(
            `修改空间「${name}」(id: ${appId.value})：`,
            `Update space "${name}" (id: ${appId.value}): `,
        ),
    );
}

function openSourceModal() {
    if (!appId.value) return;
    const name = currentDetail.value?.manifest.name ?? appId.value;
    ctx.ui.openModal({
        id: "space-source",
        title: t(`${name} · 源码与数据`, `${name} · Source & Data`),
        size: "xl",
        view: sourceModalView,
        props: { appId: appId.value },
    });
}
</script>

<template>
    <div class="flex-1 min-h-0 flex flex-col w-full h-full bg-base-100 overflow-hidden">
        <Teleport v-if="hasHeaderSlot && appId" :to="headerTarget ?? '#seed-ext-route-actions'">
            <div data-seed-ext-scope="spaces" class="flex items-center gap-1">
                <button
                    type="button"
                    class="btn btn-ghost btn-circle btn-xs text-base-content"
                    :title="t('让 AI 修改这个空间', 'Edit with AI')"
                    :aria-label="t('让 AI 修改这个空间', 'Edit with AI')"
                    @click="openAiEdit"
                >
                    <SparklesIcon class="w-4 h-4" aria-hidden="true" />
                </button>
                <button
                    type="button"
                    class="btn btn-ghost btn-circle btn-xs"
                    :title="t('源码与数据', 'Source & Data')"
                    :aria-label="t('源码与数据', 'Source & Data')"
                    @click="openSourceModal"
                >
                    <CodeBracketIcon class="w-4 h-4" />
                </button>
                <button
                    type="button"
                    class="btn btn-ghost btn-circle btn-xs"
                    :title="t('刷新', 'Reload')"
                    :aria-label="t('刷新', 'Reload')"
                    @click="reloadNonce++"
                >
                    <ArrowPathIcon class="w-4 h-4" />
                </button>
            </div>
        </Teleport>

        <div
            v-if="!appId"
            class="flex-1 flex flex-col items-center justify-center gap-3 p-6 text-center text-base-content/60"
        >
            <Squares2X2Icon class="w-10 h-10 opacity-40" />
            <p class="text-sm">{{ t("未指定空间 ID", "No space ID specified") }}</p>
            <button type="button" class="btn btn-sm btn-primary rounded-xl" @click="navigateToSpacesHome(ctx)">
                {{ t("查看全部空间", "Browse All Spaces") }}
            </button>
        </div>

        <SpaceFrame
            v-else
            :app-id="appId"
            :reload-nonce="reloadNonce"
            :route-active="routeActive !== false"
            @loaded="onLoaded"
            @deleted="onDeleted"
        />
    </div>
</template>
