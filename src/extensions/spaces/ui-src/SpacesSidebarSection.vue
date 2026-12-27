<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from "vue";
import {
    ChevronDownIcon,
    ChevronRightIcon,
    EllipsisVerticalIcon,
    Squares2X2Icon,
} from "@heroicons/vue/24/outline";
import { pickLocaleText, useHostContext } from "@seedagent/sdk/ui";
import {
    navigateToSpace,
    navigateToSpacesHome,
    SPACES_CHANGED_EVENT,
    type SpacesChangedPayload,
    type SpaceSummary,
} from "./spaces-shared";

const props = defineProps<{
    collapsed?: boolean;
    routePath?: string;
    routeQuery?: Record<string, string>;
    closeSidebar?: () => void;
}>();

const ctx = useHostContext();
const t = (zh: string, en: string) => pickLocaleText(ctx.locale, { zh, en });

const COLLAPSE_STORAGE_KEY = "seedagent.spaces.sidebarExpanded";
const MAX_VISIBLE = 4;

function readExpanded(): boolean {
    try {
        return localStorage.getItem(COLLAPSE_STORAGE_KEY) !== "0";
    } catch {
        return true;
    }
}

const expanded = ref(readExpanded());
const apps = ref<SpaceSummary[]>([]);
const loading = ref(false);
let fetchSeq = 0;

const visibleApps = computed(() => apps.value.slice(0, MAX_VISIBLE));
const hasMore = computed(() => apps.value.length > MAX_VISIBLE);

const activeAppId = computed(() =>
    props.routePath === "/ext/spaces/app" ? (props.routeQuery?.id ?? "") : "",
);
const isHomeActive = computed(() => props.routePath === "/ext/spaces/home");

function toggleExpanded() {
    expanded.value = !expanded.value;
    try {
        localStorage.setItem(COLLAPSE_STORAGE_KEY, expanded.value ? "1" : "0");
    } catch {
        // ignore
    }
}

async function fetchApps() {
    const seq = ++fetchSeq;
    loading.value = true;
    try {
        const res = await ctx.api.ext<{ apps: SpaceSummary[] }>("/apps", { silent: true });
        if (seq !== fetchSeq) return;
        apps.value = res.apps ?? [];
    } catch {
        // keep current list on transient error
    } finally {
        if (seq === fetchSeq) loading.value = false;
    }
}

function openApp(appId: string) {
    closePopover();
    closeItemMenu();
    navigateToSpace(ctx, appId, props.closeSidebar);
}

function openHome() {
    closePopover();
    closeItemMenu();
    navigateToSpacesHome(ctx, props.closeSidebar);
}

// 浮层以实际可见视口为边界，而不是键盘弹出或缩放前的布局视口。
// 先隐藏并约束大小，再按真实 DOM 高度定位，避免假定菜单固定高度。
type Bounds = Pick<DOMRectReadOnly, "left" | "top" | "width" | "height">;

function visualBounds(): Bounds {
    const viewport = window.visualViewport;
    return {
        left: viewport?.offsetLeft ?? 0,
        top: viewport?.offsetTop ?? 0,
        width: viewport?.width ?? window.innerWidth,
        height: viewport?.height ?? window.innerHeight,
    };
}

function floatingStyle(preferredWidth: number, x: number, y: number, measuredHeight?: number): Record<string, string> {
    const viewport = visualBounds();
    const { width, height } = viewport;
    const marginX = Math.min(8, width / 4);
    const marginY = Math.min(8, height / 4);
    const left = viewport.left + marginX;
    const top = viewport.top + marginY;
    const availableWidth = Math.max(0, width - 2 * marginX);
    const availableHeight = Math.max(0, height - 2 * marginY);
    const panelWidth = Math.min(preferredWidth, availableWidth);
    const panelHeight = Math.min(measuredHeight ?? availableHeight, availableHeight);
    const panelTop = Math.max(top, Math.min(y, top + availableHeight - panelHeight));
    return {
        position: "fixed",
        boxSizing: "border-box",
        left: `${Math.max(left, Math.min(x, left + availableWidth - panelWidth))}px`,
        top: `${panelTop}px`,
        width: `${panelWidth}px`,
        // A later list update may grow the popup; constrain it from its final top.
        maxHeight: `${Math.max(0, top + availableHeight - panelTop)}px`,
        visibility: measuredHeight === undefined ? "hidden" : "visible",
    };
}

// ─── 窄栏折叠态右侧浮层 ───────────────────────────────────────────────────────
const collapsedBtnRef = ref<HTMLElement | null>(null);
const popoverPanelRef = ref<HTMLElement | null>(null);
const popoverOpen = ref(false);
const popoverStyle = ref<Record<string, string>>({});

function togglePopover() {
    if (popoverOpen.value) {
        closePopover();
        return;
    }
    const rect = collapsedBtnRef.value?.getBoundingClientRect();
    if (!rect) return;
    closeItemMenu();
    const x = rect.right + 8;
    const y = rect.top;
    popoverStyle.value = floatingStyle(220, x, y);
    popoverOpen.value = true;
    void nextTick(() => {
        if (!popoverOpen.value || !popoverPanelRef.value) return;
        updateFloatingPosition();
    });
}

function closePopover() {
    popoverOpen.value = false;
}

// ─── 行内更多/右键菜单 & 行内重命名 ───────────────────────────────────────────
const menuApp = ref<SpaceSummary | null>(null);
const menuStyle = ref<Record<string, string>>({});
const menuPanelRef = ref<HTMLElement | null>(null);
let menuTrigger: HTMLElement | null = null;
const renamingId = ref<string | null>(null);
const renameText = ref("");
const renameInputRef = ref<HTMLInputElement | null>(null);
const setRenameInput = (el: unknown) => {
    renameInputRef.value = el instanceof HTMLInputElement ? el : null;
};

function openItemMenu(app: SpaceSummary, ev: MouseEvent) {
    ev.stopPropagation();
    ev.preventDefault();
    if (menuApp.value?.id === app.id) {
        closeItemMenu();
        return;
    }
    menuTrigger = ev.type === "click" && ev.currentTarget instanceof HTMLElement ? ev.currentTarget : null;
    closePopover();
    const rect = menuTrigger?.getBoundingClientRect();
    const x = ev.detail === 0 && rect ? rect.right : ev.clientX;
    const y = ev.detail === 0 && rect ? rect.bottom : ev.clientY;
    menuStyle.value = floatingStyle(144, x, y);
    menuApp.value = app;
    void nextTick(() => {
        if (menuApp.value?.id !== app.id || !menuPanelRef.value) return;
        if (menuTrigger) updateFloatingPosition();
        else menuStyle.value = floatingStyle(144, x, y, menuPanelRef.value.getBoundingClientRect().height);
    });
}

function closeItemMenu() {
    menuApp.value = null;
    menuTrigger = null;
}

async function togglePin(app: SpaceSummary) {
    closeItemMenu();
    try {
        await ctx.api.ext(`/apps/${encodeURIComponent(app.id)}`, {
            method: "PATCH",
            body: { pinned: !app.pinned },
            silent: true,
        });
        await fetchApps();
    } catch (err: any) {
        ctx.ui.toast.error(err?.message || String(err));
    }
}

async function startRename(app: SpaceSummary) {
    closeItemMenu();
    renamingId.value = app.id;
    renameText.value = app.name;
    await nextTick();
    renameInputRef.value?.focus();
    renameInputRef.value?.select();
}

function cancelRename() {
    renamingId.value = null;
    renameText.value = "";
}

async function confirmRename(app: SpaceSummary) {
    if (renamingId.value !== app.id) return;
    const nextName = renameText.value.trim();
    renamingId.value = null;
    renameText.value = "";
    if (!nextName || nextName === app.name) return;
    try {
        await ctx.api.ext(`/apps/${encodeURIComponent(app.id)}`, {
            method: "PATCH",
            body: { name: nextName },
            silent: true,
        });
        await fetchApps();
    } catch (err: any) {
        ctx.ui.toast.error(err?.message || String(err));
    }
}

async function removeApp(app: SpaceSummary) {
    closeItemMenu();
    const ok = await ctx.ui.confirm({
        title: t("删除空间", "Delete Space"),
        message: t(
            `确定永久删除空间「${app.name}」及其所有数据吗？`,
            `Permanently delete space "${app.name}" and all its data?`,
        ),
        danger: true,
    });
    if (!ok) return;
    try {
        await ctx.api.ext(`/apps/${encodeURIComponent(app.id)}`, { method: "DELETE", silent: true });
        await fetchApps();
        if (activeAppId.value === app.id) {
            navigateToSpacesHome(ctx, props.closeSidebar);
        }
    } catch (err: any) {
        ctx.ui.toast.error(err?.message || String(err));
    }
}

function onGlobalPointerDown(ev: PointerEvent) {
    // Trigger buttons live inside the extension shadow root, so document-level
    // event.target can be retargeted to the extension host.
    const path = ev.composedPath();
    const inside = (el: HTMLElement | null) => el !== null && path.includes(el);
    if (popoverOpen.value && !inside(popoverPanelRef.value) && !inside(collapsedBtnRef.value)) {
        closePopover();
    }
    if (menuApp.value && !inside(menuPanelRef.value) && !inside(menuTrigger)) {
        closeItemMenu();
    }
}

function closeMenus() {
    closePopover();
    closeItemMenu();
}

function updateFloatingPosition() {
    // Follow the anchor on scroll/resize. A delayed scroll event when tapping a
    // newly visible row must not dismiss its menu or leave it outside the viewport.
    if (popoverOpen.value) {
        const anchor = collapsedBtnRef.value;
        if (!anchor?.isConnected) return closePopover();
        const rect = anchor.getBoundingClientRect();
        const height = popoverPanelRef.value?.getBoundingClientRect().height;
        if (height !== undefined) popoverStyle.value = floatingStyle(220, rect.right + 8, rect.top, height);
    } else if (menuApp.value) {
        // Free-position context menus have no persistent button anchor.
        if (!menuTrigger?.isConnected) return closeItemMenu();
        const rect = menuTrigger.getBoundingClientRect();
        const height = menuPanelRef.value?.getBoundingClientRect().height;
        if (height !== undefined) menuStyle.value = floatingStyle(144, rect.right, rect.bottom, height);
    }
}

function onViewportScroll(ev: Event) {
    // Menus scroll independently when the viewport is shorter than their contents.
    const path = ev.composedPath();
    if ((popoverPanelRef.value && path.includes(popoverPanelRef.value)) || (menuPanelRef.value && path.includes(menuPanelRef.value))) return;
    updateFloatingPosition();
}


function onGlobalKeydown(ev: KeyboardEvent) {
    if (ev.key !== "Escape") return;
    if (menuApp.value) {
        closeItemMenu();
        ev.stopPropagation();
    } else if (popoverOpen.value) {
        closePopover();
        ev.stopPropagation();
    }
}

watch(
    () => [props.collapsed, props.routePath, props.routeQuery?.id],
    () => {
        closePopover();
        closeItemMenu();
    },
);

let unsubEvents: (() => void) | null = null;

onMounted(() => {
    void fetchApps();
    document.addEventListener("pointerdown", onGlobalPointerDown, true);
    // Pointer events inside a space iframe do not bubble to the host document.
    window.addEventListener("blur", closeMenus);
    window.addEventListener("resize", updateFloatingPosition);
    window.addEventListener("scroll", onViewportScroll, true);
    window.visualViewport?.addEventListener("resize", updateFloatingPosition);
    window.visualViewport?.addEventListener("scroll", updateFloatingPosition);
    document.addEventListener("keydown", onGlobalKeydown);
    unsubEvents = ctx.events.on<SpacesChangedPayload>(
        SPACES_CHANGED_EVENT,
        (ev) => {
            if (!ev || ev.kind === "data_changed") return;
            void fetchApps();
        },
        { replay: false },
    );
});

onBeforeUnmount(() => {
    document.removeEventListener("pointerdown", onGlobalPointerDown, true);
    window.removeEventListener("blur", closeMenus);
    window.removeEventListener("resize", updateFloatingPosition);
    window.removeEventListener("scroll", onViewportScroll, true);
    window.visualViewport?.removeEventListener("resize", updateFloatingPosition);
    window.visualViewport?.removeEventListener("scroll", updateFloatingPosition);
    document.removeEventListener("keydown", onGlobalKeydown);
    unsubEvents?.();
});
</script>

<template>
    <div class="w-full">
        <!-- 桌面折叠态（w-16）：单图标 + 右侧浮层 -->
        <div v-if="collapsed" class="hidden lg:flex justify-center">
            <button
                ref="collapsedBtnRef"
                type="button"
                class="group flex items-center justify-center p-1.5 rounded-2xl transition-all duration-200 hover:bg-base-300/90 cursor-pointer"
                :class="{ 'bg-base-300 text-primary shadow-sm': Boolean(activeAppId) || isHomeActive }"
                :title="t('空间', 'Spaces')"
                :aria-label="t('空间', 'Spaces')"
                :aria-expanded="popoverOpen"
                @click.stop="togglePopover"
            >
                <Squares2X2Icon class="w-5 h-5" />
            </button>
        </div>

        <!-- 桌面展开态 & 移动端抽屉 -->
        <div :class="collapsed ? 'lg:hidden' : ''" class="flex flex-col gap-1.5">
            <!-- 分组头 -->
            <div class="group/space-section flex items-center gap-1 pl-2.5 py-0.5">
                <button
                    type="button"
                    class="group/space-toggle flex items-center gap-1 flex-1 min-w-0 text-left text-sm font-semibold text-base-content/50 hover:text-base-content transition-colors cursor-pointer py-0.5"
                    :aria-expanded="expanded"
                    @click="toggleExpanded"
                >
                    <span class="truncate">{{ t("空间", "Spaces") }}</span>
                    <ChevronDownIcon v-if="expanded" class="w-3.5 h-3.5 shrink-0 opacity-100 lg:opacity-0 lg:group-hover/space-section:opacity-100 lg:group-focus-visible/space-toggle:opacity-100 transition-opacity" />
                    <ChevronRightIcon v-else class="w-3.5 h-3.5 shrink-0 opacity-100 lg:opacity-0 lg:group-hover/space-section:opacity-100 lg:group-focus-visible/space-toggle:opacity-100 transition-opacity" />
                </button>
                <button
                    type="button"
                    class="btn btn-ghost btn-circle btn-xs w-8 shrink-0 text-base-content/55 hover:text-base-content opacity-100 lg:opacity-0 lg:group-hover/space-section:opacity-100 lg:focus-visible:opacity-100 transition-opacity"
                    :class="{ 'text-primary': isHomeActive }"
                    :title="t('全部空间', 'All Spaces')"
                    :aria-label="t('全部空间', 'All Spaces')"
                    @click="openHome"
                >
                    <Squares2X2Icon class="w-3.5 h-3.5" />
                </button>
            </div>

            <!-- 空间列表 -->
            <div v-if="expanded" class="flex flex-col gap-0.5">
                <div v-if="loading && apps.length === 0" class="px-3 py-1.5 text-xs text-base-content/45">
                    {{ t("加载中...", "Loading...") }}
                </div>

                <div v-else-if="apps.length === 0" class="px-3 py-1.5 text-xs text-base-content/45">
                    {{ t("暂无空间", "No spaces yet") }}
                </div>

                <template v-else>
                    <div
                        v-for="app in visibleApps"
                        :key="app.id"
                        class="group flex items-center gap-2 pl-2.5 py-1 rounded-xl cursor-pointer transition-colors"
                        :class="
                            activeAppId === app.id
                                ? 'bg-base-300 text-primary font-semibold'
                                : 'text-base-content/75 hover:bg-base-300/80 hover:text-base-content'
                        "
                        @click="renamingId !== app.id && openApp(app.id)"
                        @contextmenu="openItemMenu(app, $event)"
                    >
                        <span class="text-sm leading-none shrink-0 w-4 text-center">{{ app.icon || "✦" }}</span>

                        <input
                            v-if="renamingId === app.id"
                            :ref="setRenameInput"
                            v-model="renameText"
                            type="text"
                            class="input input-xs input-bordered flex-1 min-w-0 h-6 rounded-lg"
                            @click.stop
                            @keydown.enter.prevent="confirmRename(app)"
                            @keydown.esc.prevent="cancelRename"
                            @blur="confirmRename(app)"
                        />

                        <template v-else>
                            <span class="text-sm truncate flex-1">{{ app.name }}</span>
                            <span v-if="app.pinned" class="text-[10px] opacity-60 shrink-0" aria-hidden="true">📌</span>
                            <button
                                type="button"
                                class="btn btn-ghost btn-xs min-h-0 h-5 w-8 shrink-0 px-1 rounded-full opacity-100 lg:opacity-0 lg:group-hover:opacity-100 transition-opacity"
                                :title="t('更多', 'More')"
                                :aria-label="t('更多', 'More')"
                                :aria-expanded="menuApp?.id === app.id"
                                @click="openItemMenu(app, $event)"
                            >
                                <EllipsisVerticalIcon class="w-3.5 h-3.5" />
                            </button>
                        </template>
                    </div>

                    <button
                        v-if="hasMore"
                        type="button"
                        class="flex items-center justify-between pl-2.5 py-1 rounded-xl text-xs text-base-content/55 hover:text-base-content hover:bg-base-300/70 transition-colors cursor-pointer"
                        @click="openHome"
                    >
                        <span>{{ t("查看更多", "View more") }}</span>
                        <span class="w-8 shrink-0 grid place-items-center"><ChevronRightIcon class="w-3.5 h-3.5" /></span>
                    </button>
                </template>
            </div>
        </div>

        <!-- 折叠态右侧浮层 -->
        <Teleport to="body">
            <div
                v-if="popoverOpen && collapsed"
                ref="popoverPanelRef"
                data-seed-ext-scope="spaces"
                :style="popoverStyle"
                class="z-[160] rounded-xl border border-base-300 bg-base-100 p-1.5 shadow-xl overflow-y-auto overflow-x-hidden flex flex-col gap-0.5 [&>*]:shrink-0"
            >
                <div class="flex items-center justify-between px-2 py-1 text-xs font-semibold text-base-content/60">
                    <span>{{ t("空间", "Spaces") }}</span>
                </div>
                <div v-if="apps.length === 0" class="px-2 py-2 text-xs text-base-content/50">
                    {{ t("暂无空间", "No spaces yet") }}
                </div>
                <button
                    v-for="app in visibleApps"
                    :key="app.id"
                    type="button"
                    class="flex items-center gap-2 w-full px-2.5 py-1.5 rounded-lg text-sm text-left transition-colors cursor-pointer"
                    :class="
                        activeAppId === app.id
                            ? 'bg-base-300 text-primary font-semibold'
                            : 'text-base-content hover:bg-base-200'
                    "
                    @click="openApp(app.id)"
                >
                    <span class="text-sm shrink-0">{{ app.icon || "✦" }}</span>
                    <span class="truncate flex-1">{{ app.name }}</span>
                </button>
                <div class="border-t border-base-300 my-1"></div>
                <button
                    type="button"
                    class="flex items-center gap-2 w-full px-2.5 py-1.5 rounded-lg text-xs text-base-content/70 hover:bg-base-200 cursor-pointer text-left"
                    @click="openHome"
                >
                    <ChevronRightIcon v-if="hasMore" class="w-3.5 h-3.5" />
                    <Squares2X2Icon v-else class="w-3.5 h-3.5" />
                    <span>{{ hasMore ? t("查看更多", "View more") : t("管理全部空间", "Manage All Spaces") }}</span>
                </button>
            </div>
        </Teleport>

        <!-- 单项右键 / 更多菜单 -->
        <Teleport to="body">
            <ul
                v-if="menuApp"
                ref="menuPanelRef"
                data-seed-ext-scope="spaces"
                :style="menuStyle"
                class="menu fixed z-[165] p-1.5 shadow-xl bg-base-100 rounded-xl border border-base-300 text-sm flex-nowrap overflow-y-auto overflow-x-hidden [&>li]:shrink-0"
                @click.stop
            >
                <li>
                    <button type="button" class="rounded-lg py-1.5" @click="togglePin(menuApp)">
                        {{ menuApp.pinned ? t("取消置顶", "Unpin") : t("置顶", "Pin") }}
                    </button>
                </li>
                <li>
                    <button type="button" class="rounded-lg py-1.5" @click="startRename(menuApp)">
                        {{ t("重命名", "Rename") }}
                    </button>
                </li>
                <li>
                    <button
                        type="button"
                        class="rounded-lg py-1.5 text-error hover:bg-error/10"
                        @click="removeApp(menuApp)"
                    >
                        {{ t("删除", "Delete") }}
                    </button>
                </li>
            </ul>
        </Teleport>
    </div>
</template>
