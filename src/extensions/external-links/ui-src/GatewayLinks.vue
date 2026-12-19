<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from "vue";
import { ArrowTopRightOnSquareIcon } from "@heroicons/vue/24/outline";
import { pickLocaleText, useHostContext } from "@seedagent/sdk/ui";

interface ExternalLinkItem {
    id: string;
    name: string;
    url: string;
}

const props = defineProps<{
    closeMenu?: () => void;
}>();

const ctx = useHostContext();
const links = ref<ExternalLinkItem[]>([]);
const loading = ref(false);
const loadFailed = ref(false);
const submenuOpen = ref(false);
let closeTimer: ReturnType<typeof setTimeout> | undefined;
let reqSeq = 0;
let touchTapPending = false;

const labels = computed(() => ({
    title: pickLocaleText(ctx.locale, { zh: "外部链接", en: "External Links" }),
    loading: pickLocaleText(ctx.locale, { zh: "加载中...", en: "Loading..." }),
    failed: pickLocaleText(ctx.locale, { zh: "加载外部链接失败", en: "Failed to load links" }),
    empty: pickLocaleText(ctx.locale, { zh: "暂无外部链接", en: "No external links" }),
}));

function linkLabel(link: ExternalLinkItem): string {
    if (link.name.trim()) return link.name;
    try {
        return new URL(link.url).host || link.url;
    } catch {
        return link.url;
    }
}

function isAllowedHttpUrl(rawUrl: string): boolean {
    try {
        const protocol = new URL(rawUrl).protocol.toLowerCase();
        return protocol === "http:" || protocol === "https:";
    } catch {
        return false;
    }
}

async function loadLinks() {
    loading.value = true;
    loadFailed.value = false;
    const seq = ++reqSeq;
    try {
        const payload = await ctx.api.ext<{ links?: Array<{ id?: unknown; name?: unknown; url?: unknown }> }>("/links", {
            silent: true,
        });
        if (seq !== reqSeq) return;
        links.value = (payload?.links ?? [])
            .map((l, idx) => ({
                id: typeof l?.id === "string" && l.id ? l.id : `idx-${idx}`,
                name: typeof l?.name === "string" ? l.name : "",
                url: typeof l?.url === "string" ? l.url.trim() : "",
            }))
            .filter((l) => l.url !== "" && isAllowedHttpUrl(l.url));
    } catch {
        if (seq === reqSeq) loadFailed.value = true;
    } finally {
        if (seq === reqSeq) loading.value = false;
    }
}

function cancelClose() {
    if (closeTimer !== undefined) {
        clearTimeout(closeTimer);
        closeTimer = undefined;
    }
}

function scheduleClose() {
    cancelClose();
    closeTimer = setTimeout(() => {
        submenuOpen.value = false;
        closeTimer = undefined;
    }, 150);
}

function onPointerDown(e: PointerEvent) {
    touchTapPending = e.pointerType !== "mouse";
}

function onEnter() {
    if (!touchTapPending) {
        cancelClose();
        submenuOpen.value = true;
    }
}

function onLeave() {
    if (!touchTapPending) scheduleClose();
}

function toggleSubmenu() {
    touchTapPending = false;
    if (submenuOpen.value) {
        cancelClose();
        submenuOpen.value = false;
    } else {
        cancelClose();
        submenuOpen.value = true;
    }
}

function openLink(link: ExternalLinkItem) {
    props.closeMenu?.();
    ctx.ui.openExternalLink(link.url);
}

onMounted(() => {
    void loadLinks();
});
onUnmounted(() => {
    reqSeq++;
    cancelClose();
});
</script>

<template>
    <div data-seed-ext-scope="external-links" class="w-full">
        <div
            class="relative w-full mt-1 pt-1 border-t border-base-300"
            @mouseenter="onEnter"
            @mouseleave="onLeave"
        >
            <ul class="menu menu-sm w-full p-0" role="menu">
                <li role="none">
                    <button
                        type="button"
                        role="menuitem"
                        class="rounded-xl px-3 py-2 text-sm w-full"
                        :aria-expanded="submenuOpen"
                        aria-haspopup="menu"
                        @pointerdown="onPointerDown"
                        @click="toggleSubmenu"
                    >
                        <ArrowTopRightOnSquareIcon class="h-4 w-4" />
                        {{ labels.title }}
                    </button>
                </li>
            </ul>
            <div
                v-if="submenuOpen"
                class="external-links-submenu block absolute z-50 left-0 right-0 bottom-full top-auto mb-1 w-auto rounded-2xl border border-base-300 bg-base-100 p-1 shadow-lg max-h-64 overflow-y-auto lg:left-full lg:right-auto lg:bottom-0 lg:mb-0 lg:ml-1 lg:w-56 lg:max-h-96"
                role="menu"
                @mouseenter="cancelClose"
                @mouseleave="scheduleClose"
                @click.stop
            >
                <div v-if="loading" class="flex items-center gap-2 px-3 py-2 text-sm text-base-content/50">
                    <span class="loading loading-spinner loading-sm"></span>
                    {{ labels.loading }}
                </div>
                <div v-else-if="loadFailed" class="px-3 py-2 text-xs text-base-content/50">
                    {{ labels.failed }}
                </div>
                <div v-else-if="links.length === 0" class="px-3 py-2 text-xs text-base-content/50">
                    {{ labels.empty }}
                </div>
                <template v-else>
                    <button
                        v-for="link in links"
                        :key="link.id"
                        type="button"
                        role="menuitem"
                        class="flex w-full items-center gap-2 rounded-xl px-3 py-2 text-sm cursor-pointer transition-colors hover:bg-base-300/90"
                        :title="link.url"
                        @click="openLink(link)"
                    >
                        <span class="min-w-0 flex-1 truncate text-left">{{ linkLabel(link) }}</span>
                    </button>
                </template>
            </div>
        </div>
    </div>
</template>
