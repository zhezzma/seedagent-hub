<template>
    <article
        ref="rootRef"
        class="group relative rounded-xl bg-base-100 border border-base-300/90 hover:border-primary/45 shadow-xs hover:shadow-sm transition-all duration-150 select-none"
        :class="[
            isDragging ? 'opacity-40 scale-[0.98] border-dashed border-primary' : '',
            dropPosition === 'before' ? 'ring-2 ring-primary/50 border-t-primary' : '',
            dropPosition === 'after' ? 'ring-2 ring-primary/50 border-b-primary' : '',
        ]"
        :draggable="draggable && !busy"
        @dragstart="onDragStart"
        @dragend="$emit('drag-end')"
        @dragover="onDragOver"
        @dragleave="onDragLeave"
        @drop="onDrop"
    >
        <!-- 落点指示条（上方 / 下方） -->
        <div
            v-if="dropPosition === 'before'"
            class="pointer-events-none absolute -top-1.5 inset-x-2 h-1 rounded-full bg-primary"
        ></div>
        <div
            v-if="dropPosition === 'after'"
            class="pointer-events-none absolute -bottom-1.5 inset-x-2 h-1 rounded-full bg-primary"
        ></div>

        <!-- 编辑按钮独立于卡片主点击区，避免 ARIA role="button" 内嵌套交互控件 -->
        <button
            type="button"
            class="btn btn-ghost btn-xs btn-square absolute top-2 right-2 z-10 text-base-content/50 hover:text-primary hover:bg-primary/10 [@media(hover:hover)]:opacity-0 [@media(hover:hover)]:group-hover:opacity-100 focus:opacity-100 transition-opacity"
            :title="t('编辑', 'Edit')"
            :aria-label="t('编辑', 'Edit')"
            @click.stop="menuOpen = false; $emit('open', card)"
        >
            <PencilSquareIcon class="w-4 h-4" />
        </button>

        <!-- 主点击区：切换展开/收起（子清单勾选、排序、删除） -->
        <div
            class="p-3 space-y-2 cursor-pointer"
            role="button"
            tabindex="0"
            @click="menuOpen = !menuOpen"
            @keydown.enter.prevent="onCardKeyActivate"
            @keydown.space.prevent="onCardKeyActivate"
        >
            <!-- 顶行：优先级（右侧留出按钮位 pr-7） -->
            <div class="flex items-center gap-2 pr-7">
                <span
                    class="inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 text-[11px] font-medium leading-tight"
                    :class="priorityMeta.badgeClass"
                >
                    <span class="h-1.5 w-1.5 rounded-full" :class="priorityMeta.dotClass"></span>
                    <span>{{ t(priorityMeta.zh, priorityMeta.en) }}</span>
                </span>
            </div>

            <!-- 标题 -->
            <h4 class="text-sm font-semibold text-base-content leading-snug break-words line-clamp-2">
                {{ card.title }}
            </h4>

            <!-- 描述摘要 -->
            <p
                v-if="card.description"
                class="text-xs text-base-content/60 leading-relaxed break-words line-clamp-2"
            >
                {{ card.description }}
            </p>

            <!-- 标签 -->
            <div v-if="card.tags.length > 0" class="flex flex-wrap gap-1 pt-0.5">
                <span
                    v-for="tag in card.tags.slice(0, 4)"
                    :key="tag"
                    class="inline-flex items-center rounded-md bg-base-200 border border-base-300/80 px-1.5 py-0.5 text-[11px] font-medium text-base-content/75 max-w-[120px] truncate"
                >
                    #{{ tag }}
                </span>
                <span
                    v-if="card.tags.length > 4"
                    class="inline-flex items-center rounded-md bg-base-200 px-1.5 py-0.5 text-[11px] text-base-content/55"
                >
                    +{{ card.tags.length - 4 }}
                </span>
            </div>

            <!-- 子清单进度条 -->
            <div v-if="checklistProgress.total > 0" class="space-y-1 pt-0.5">
                <div class="flex items-center justify-between text-[11px]">
                    <span
                        class="inline-flex items-center gap-1 font-medium"
                        :class="checklistAllDone ? 'text-emerald-700 dark:text-success' : 'text-base-content/65'"
                    >
                        <CheckCircleIcon class="w-3.5 h-3.5 shrink-0" />
                        <span>{{ checklistProgress.done }}/{{ checklistProgress.total }}</span>
                    </span>
                    <span class="text-base-content/45 tabular-nums">{{ checklistProgress.percent }}%</span>
                </div>
                <div class="h-1.5 w-full rounded-full bg-base-200 overflow-hidden">
                    <div
                        class="h-full rounded-full transition-all duration-200"
                        :class="checklistAllDone ? 'bg-success' : 'bg-primary'"
                        :style="{ width: `${checklistProgress.percent}%` }"
                    ></div>
                </div>
            </div>

            <!-- 底行元信息：截止日期 + 负责人 -->
            <div
                v-if="card.dueDate || card.assignee"
                class="flex flex-wrap items-center justify-between gap-1.5 pt-1 border-t border-base-200/90 text-[11px]"
            >
                <span
                    v-if="card.dueDate"
                    class="inline-flex items-center gap-1 rounded-md border px-1.5 py-0.5 font-medium tabular-nums"
                    :class="dueChipClass"
                >
                    <CalendarDaysIcon class="w-3 h-3 shrink-0" />
                    <span>{{ card.dueDate }}</span>
                </span>
                <span v-else></span>

                <span
                    v-if="card.assignee"
                    class="inline-flex items-center gap-1 rounded-full bg-base-200/90 border border-base-300/70 px-2 py-0.5 text-base-content/75 max-w-[130px] truncate"
                >
                    <UserIcon class="w-3 h-3 shrink-0 text-base-content/50" />
                    <span class="truncate">{{ card.assignee }}</span>
                </span>
            </div>
        </div>

        <!-- 快捷操作区（内联展开，避免在滚动列内被裁切，且移动端单手友好） -->
        <div
            v-if="menuOpen"
            class="border-t border-base-200 bg-base-200/60 px-2.5 py-2 rounded-b-xl space-y-2"
            @click.stop
        >
            <!-- 子清单（直接勾选，无需打开编辑弹窗） -->
            <div class="space-y-1">
                <div class="text-[11px] font-medium text-base-content/55 flex items-center gap-1">
                    <CheckCircleIcon class="w-3 h-3" />
                    <span>{{ t("子清单", "Checklist") }}</span>
                    <span v-if="card.checklist.length > 0" class="tabular-nums">
                        {{ checklistProgress.done }}/{{ checklistProgress.total }}
                    </span>
                </div>
                <div
                    v-if="card.checklist.length > 0"
                    class="max-h-36 overflow-y-auto space-y-0.5"
                >
                    <label
                        v-for="item in card.checklist"
                        :key="item.id"
                        class="flex items-center gap-2 rounded-lg px-1.5 py-1 hover:bg-base-100 cursor-pointer"
                    >
                        <input
                            type="checkbox"
                            class="checkbox checkbox-xs checkbox-primary shrink-0"
                            :checked="item.done"
                            :disabled="busy"
                            @change="($event.target as HTMLInputElement).checked = item.done; $emit('toggle-checklist', { card, itemId: item.id })"
                        />
                        <span
                            class="text-xs leading-snug break-words"
                            :class="item.done ? 'line-through text-base-content/45' : 'text-base-content'"
                        >
                            {{ item.text }}
                        </span>
                    </label>
                </div>
                <button
                    v-else
                    type="button"
                    class="btn btn-ghost btn-xs h-7 min-h-7 w-full justify-start rounded-lg px-1.5 text-base-content/55 hover:text-base-content gap-1"
                    @click="menuOpen = false; $emit('open', card)"
                >
                    <PlusIcon class="w-3.5 h-3.5" />
                    <span>{{ t("添加子任务…", "Add checklist item...") }}</span>
                </button>
            </div>

            <!-- 同列排序 + 删除 -->
            <div class="flex items-center justify-between gap-1 pt-0.5">
                <div class="flex items-center gap-1">
                    <button
                        type="button"
                        class="btn btn-ghost btn-xs h-7 min-h-7 px-1.5"
                        :disabled="busy || cardIndex <= 0"
                        :title="t('上移一位', 'Move up')"
                        @click="handleReorder(-1)"
                    >
                        <ChevronUpIcon class="w-3.5 h-3.5" />
                    </button>
                    <button
                        type="button"
                        class="btn btn-ghost btn-xs h-7 min-h-7 px-1.5"
                        :disabled="busy || cardIndex >= totalInColumn - 1"
                        :title="t('下移一位', 'Move down')"
                        @click="handleReorder(1)"
                    >
                        <ChevronDownIcon class="w-3.5 h-3.5" />
                    </button>
                </div>
                <div class="flex items-center gap-1">
                    <button
                        type="button"
                        class="btn btn-ghost btn-xs h-7 min-h-7 text-error hover:bg-error/10"
                        :disabled="busy"
                        :title="t('删除卡片', 'Delete card')"
                        @click="handleDelete"
                    >
                        <TrashIcon class="w-3.5 h-3.5" />
                    </button>
                </div>
            </div>
        </div>
    </article>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from "vue";
import {
    CalendarDaysIcon,
    CheckCircleIcon,
    ChevronDownIcon,
    ChevronUpIcon,
    PencilSquareIcon,
    PlusIcon,
    TrashIcon,
    UserIcon,
} from "@heroicons/vue/24/outline";
import {
    getChecklistProgress,
    getDueStatus,
    getPriorityMeta,
    type KanbanCardView,
} from "./kanban-types";

export type DropPosition = "before" | "after" | null;

const props = defineProps<{
    card: KanbanCardView;
    cardIndex: number;
    totalInColumn: number;
    draggable: boolean;
    activeDrag: boolean;
    busy: boolean;
    isDragging: boolean;
    dropPosition: DropPosition;
    t: (zh: string, en: string) => string;
}>();

const emit = defineEmits<{
    open: [card: KanbanCardView];
    "reorder-card": [payload: { card: KanbanCardView; delta: -1 | 1 }];
    "toggle-checklist": [payload: { card: KanbanCardView; itemId: string }];
    "delete-card": [card: KanbanCardView];
    "drag-start": [card: KanbanCardView];
    "drag-end": [];
    "drag-over": [payload: { card: KanbanCardView; position: "before" | "after" }];
    "drag-leave": [cardId: string];
    drop: [payload: { card: KanbanCardView; position: "before" | "after" }];
}>();

const menuOpen = ref(false);
const rootRef = ref<HTMLElement | null>(null);

// 点外部任意处 / Esc 关闭快捷菜单，避免菜单悬在页面上不收起
function onDocPointerDown(e: Event) {
    if (!menuOpen.value) return;
    if (rootRef.value && e.target instanceof Node && !rootRef.value.contains(e.target)) {
        menuOpen.value = false;
    }
}

function onDocKeydown(e: KeyboardEvent) {
    if (e.key === "Escape" && menuOpen.value) {
        menuOpen.value = false;
    }
}

let docListenersBound = false;

function bindDocListeners() {
    if (docListenersBound) return;
    docListenersBound = true;
    document.addEventListener("pointerdown", onDocPointerDown, true);
    document.addEventListener("keydown", onDocKeydown, true);
}

function unbindDocListeners() {
    if (!docListenersBound) return;
    docListenersBound = false;
    document.removeEventListener("pointerdown", onDocPointerDown, true);
    document.removeEventListener("keydown", onDocKeydown, true);
}

// 仅在卡片快捷菜单展开时动态挂载全局捕获监听，关闭与卸载时立即清理，避免百卡看板全局事件扇出
watch(menuOpen, (open) => {
    if (open) bindDocListeners();
    else unbindDocListeners();
});

onBeforeUnmount(() => {
    unbindDocListeners();
});

const priorityMeta = computed(() => getPriorityMeta(props.card.priority));
const checklistProgress = computed(() => getChecklistProgress(props.card.checklist));
const checklistAllDone = computed(
    () => checklistProgress.value.total > 0 && checklistProgress.value.done === checklistProgress.value.total,
);
const dueStatus = computed(() => getDueStatus(props.card.dueDate));
const dueChipClass = computed(() => {
    if (dueStatus.value === "overdue") return "bg-error/10 text-rose-700 dark:text-error border-error/30";
    if (dueStatus.value === "today") return "bg-warning/20 text-amber-800 dark:text-warning border-warning/40";
    return "bg-base-200/80 text-base-content/70 border-base-300/70";
});

function onCardKeyActivate(e: KeyboardEvent) {
    if (e.target !== e.currentTarget) return;
    menuOpen.value = !menuOpen.value;
}

function computePosition(e: DragEvent): "before" | "after" {
    const el = e.currentTarget as HTMLElement | null;
    if (!el) return "before";
    const rect = el.getBoundingClientRect();
    return e.clientY > rect.top + rect.height / 2 ? "after" : "before";
}

function onDragStart(e: DragEvent) {
    if (!props.draggable || props.busy) return;
    e.dataTransfer?.setData("text/plain", props.card.id);
    if (e.dataTransfer) {
        e.dataTransfer.effectAllowed = "move";
    }
    emit("drag-start", props.card);
}

function onDragOver(e: DragEvent) {
    if (!props.draggable || !props.activeDrag || props.busy) return;
    e.preventDefault();
    e.stopPropagation();
    emit("drag-over", { card: props.card, position: computePosition(e) });
}

function onDragLeave(e: DragEvent) {
    if (!props.activeDrag) return;
    const container = e.currentTarget as HTMLElement | null;
    const related = e.relatedTarget as Node | null;
    if (container && related && container.contains(related)) return;
    emit("drag-leave", props.card.id);
}

function onDrop(e: DragEvent) {
    if (!props.draggable || !props.activeDrag || props.busy) return;
    e.preventDefault();
    e.stopPropagation();
    emit("drop", { card: props.card, position: computePosition(e) });
}

function handleReorder(delta: -1 | 1) {
    if (props.busy) return;
    const nextIndex = props.cardIndex + delta;
    if (nextIndex < 0 || nextIndex >= props.totalInColumn) return;
    emit("reorder-card", { card: props.card, delta });
}

function handleDelete() {
    if (props.busy) return;
    menuOpen.value = false;
    emit("delete-card", props.card);
}
</script>
