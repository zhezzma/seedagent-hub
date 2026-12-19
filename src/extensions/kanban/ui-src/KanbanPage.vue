<template>
    <div class="h-full min-h-0 flex flex-col overflow-hidden bg-base-100 text-base-content">
        <!-- 顶栏操作区：外层挂扩展作用域标记，使内层容器与按钮均命中 scoped CSS -->
        <Teleport v-if="useHeaderActions" to="#seed-ext-route-actions">
            <div data-seed-ext-scope="kanban">
                <button
                    type="button"
                    class="btn btn-ghost btn-circle btn-xs"
                    :disabled="busyMutation"
                    :title="t('新建看板', 'New Board')"
                    :aria-label="t('新建看板', 'New Board')"
                    @click="openCreateBoard"
                >
                    <PlusIcon class="w-5 h-5" />
                </button>
            </div>
        </Teleport>

        <!-- 无宿主 header slot 时的页内标题栏 -->
        <div
            v-else
            class="shrink-0 flex items-center justify-between gap-2 px-4 py-3 border-b border-base-300 bg-base-100"
        >
            <h1 class="text-base font-bold text-base-content">{{ t("看板", "Kanban") }}</h1>
            <button
                type="button"
                class="btn btn-ghost btn-circle btn-sm"
                :disabled="busyMutation"
                :title="t('新建看板', 'New Board')"
                @click="openCreateBoard"
            >
                <PlusIcon class="w-5 h-5" />
            </button>
        </div>

        <!-- 看板切换与筛选工具栏 -->
        <div
            v-if="boards.length > 0"
            class="shrink-0 border-b border-base-300 bg-base-100/95 px-3 sm:px-5 py-2.5 space-y-2.5"
        >
            <div class="flex flex-wrap items-center justify-between gap-2">
                <!-- 左侧：看板切换（移动端下拉 / 桌面胶囊标签）+ 新建/编辑列 -->
                <div class="flex items-center gap-1.5 min-w-0 flex-1">
                    <!-- 移动端看板选择器 -->
                    <select
                        :value="activeBoardId"
                        :disabled="busyMutation"
                        class="sm:hidden select select-bordered select-sm h-9 min-w-0 flex-1 max-w-[200px] bg-base-100 font-semibold text-sm rounded-xl"
                        @change="onMobileBoardSelect"
                    >
                        <option v-for="b in boards" :key="b.id" :value="b.id">
                            {{ b.name }} ({{ b.cardCount }})
                        </option>
                    </select>

                    <!-- 桌面端看板胶囊切换 -->
                    <div
                        class="hidden sm:flex items-center gap-1 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden py-0.5"
                    >
                        <button
                            v-for="b in boards"
                            :key="b.id"
                            type="button"
                            :disabled="busyMutation"
                            class="inline-flex items-center gap-1.5 rounded-xl px-3 py-1.5 text-xs font-medium border transition-all whitespace-nowrap cursor-pointer disabled:opacity-50"
                            :class="
                                b.id === activeBoardId
                                    ? 'bg-base-300/90 border-base-300 text-base-content font-semibold shadow-2xs'
                                    : 'bg-transparent border-transparent text-base-content/65 hover:text-base-content hover:bg-base-200/80'
                            "
                            @click="selectBoard(b.id)"
                        >
                            <span class="max-w-[160px] truncate">{{ b.name }}</span>
                            <span class="text-[11px] text-base-content/50 tabular-nums">{{ b.cardCount }}</span>
                        </button>
                    </div>

                    <button
                        v-if="activeBoard"
                        type="button"
                        class="btn btn-ghost btn-sm h-9 min-h-9 sm:h-7 sm:min-h-7 sm:px-2 sm:text-xs border border-base-300 rounded-xl sm:rounded-lg text-base-content/75 hover:text-base-content shrink-0 gap-1"
                        :disabled="busyMutation"
                        :title="t('新增列', 'Add Column')"
                        @click="openCreateColumn"
                    >
                        <PlusIcon class="w-4 h-4 sm:w-3.5 sm:h-3.5" />
                        <span>{{ t("新建列", "Column") }}</span>
                    </button>

                    <button
                        v-if="activeBoard"
                        type="button"
                        class="btn btn-ghost btn-sm h-9 min-h-9 w-9 sm:h-7 sm:min-h-7 sm:w-7 p-0 text-base-content/60 hover:text-base-content shrink-0"
                        :disabled="busyMutation"
                        :title="t('编辑当前看板', 'Edit board')"
                        @click="openEditBoard"
                    >
                        <PencilSquareIcon class="w-4 h-4" />
                    </button>

                    <span
                        v-if="activeBoard?.description"
                        class="hidden lg:inline text-xs text-base-content/50 truncate max-w-[260px]"
                        :title="activeBoard.description"
                    >
                        {{ activeBoard.description }}
                    </span>
                </div>


                <!-- 右侧：搜索 + 筛选。桌面端并入本行；移动端首行已满，占满整行自动换到第二行 -->
                <div class="grid grid-cols-2 items-center gap-2 w-full basis-full md:flex md:w-auto md:basis-auto shrink-0">
                    <!-- 搜索框 -->
                    <label class="input input-bordered input-sm h-9 md:h-8 rounded-xl bg-base-100 flex items-center gap-1.5 w-full min-w-0 md:flex-none md:w-[180px]">
                        <MagnifyingGlassIcon class="w-3.5 h-3.5 text-base-content/45 shrink-0" />
                        <input
                            v-model="filter.query"
                            type="text"
                            class="grow min-w-0 text-sm md:text-xs bg-transparent outline-none"
                            :placeholder="t('搜索标题、描述、标签、负责人…', 'Search title, description, tags...')"
                        />
                        <button
                            v-if="filter.query"
                            type="button"
                            class="text-base-content/45 hover:text-base-content cursor-pointer"
                            @click="filter.query = ''"
                        >
                            <XMarkIcon class="w-3.5 h-3.5" />
                        </button>
                    </label>

                    <!-- 优先级筛选 -->
                    <select
                        v-model="filter.priority"
                        class="select select-bordered select-sm h-9 md:h-8 min-h-8 rounded-xl bg-base-100 text-sm md:text-xs w-full min-w-0 md:flex-none md:w-[180px]"
                    >
                        <option value="all">{{ t("全部优先级", "All Priorities") }}</option>
                        <option v-for="opt in PRIORITY_OPTIONS" :key="opt.value" :value="opt.value">
                            {{ t(`优先级：${opt.zh}`, `Priority: ${opt.en}`) }}
                        </option>
                    </select>

                    <!-- 标签筛选 -->
                    <select
                        v-if="boardTags.length > 0"
                        v-model="filter.tag"
                        class="select select-bordered select-sm h-9 md:h-8 min-h-8 rounded-xl bg-base-100 text-sm md:text-xs flex-1 basis-0 min-w-0 md:flex-none md:w-[180px] max-w-full"
                    >
                        <option value="">{{ t("全部标签", "All Tags") }}</option>
                        <option v-for="tag in boardTags" :key="tag" :value="tag">#{{ tag }}</option>
                    </select>

                    <!-- 清除筛选 -->
                    <button
                        v-if="hasActiveFilter"
                        type="button"
                        class="btn btn-ghost btn-xs btn-circle shrink-0"
                        :title="t('清除筛选', 'Reset')"
                        @click="clearFilters"
                    >
                        <XMarkIcon class="w-3.5 h-3.5" />
                    </button>
                </div>
            </div>
        </div>

        <!-- 移动端专属：列快速切换条 + 单列/横向滑动模式切换 -->
        <div
            v-if="activeBoard && sortedColumns.length > 0"
            class="md:hidden shrink-0 border-b border-base-300 bg-base-200/45 px-3 py-2 flex items-center gap-2"
        >
            <div
                class="flex-1 min-w-0 flex items-center gap-1.5 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
            >
                <button
                    v-for="col in sortedColumns"
                    :key="col.id"
                    type="button"
                    class="inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-xs font-medium border whitespace-nowrap transition-all shrink-0 cursor-pointer"
                    :class="
                        activeMobileColumnId === col.id
                            ? 'bg-base-100 border-base-300 text-base-content shadow-xs font-semibold'
                            : 'bg-transparent border-transparent text-base-content/65 hover:text-base-content'
                    "
                    @click="selectMobileColumn(col.id)"
                >
                    <span class="h-2 w-2 rounded-full shrink-0" :class="getColumnColorMeta(col.color).dotClass"></span>
                    <span class="max-w-[110px] truncate">{{ col.title }}</span>
                    <span
                        class="text-[11px] tabular-nums px-1.5 rounded-full"
                        :class="
                            isColumnOverWip(col)
                                ? 'bg-error/15 text-rose-700 dark:text-error font-semibold'
                                : 'bg-base-300/70 text-base-content/65'
                        "
                    >
                        {{ formatMobilePillCount(col) }}
                    </span>
                </button>
            </div>

            <button
                type="button"
                class="btn btn-ghost btn-xs btn-square border border-base-300 bg-base-100 shrink-0"
                :title="
                    mobileLayout === 'single'
                        ? t('切换为多列横向滑动视图', 'Switch to horizontal swipe view')
                        : t('切换为单列聚焦视图', 'Switch to single-column view')
                "
                @click="mobileLayout = mobileLayout === 'single' ? 'scroll' : 'single'"
            >
                <ViewColumnsIcon v-if="mobileLayout === 'single'" class="w-4 h-4" />
                <RectangleStackIcon v-else class="w-4 h-4" />
            </button>
        </div>

        <!-- 加载状态 -->
        <div v-if="loading" class="flex-1 flex items-center justify-center">
            <span class="loading loading-spinner loading-lg text-primary"></span>
        </div>

        <!-- 加载失败状态 -->
        <div
            v-else-if="loadError"
            class="flex-1 min-h-0 flex flex-col items-center justify-center gap-3 p-6 text-center"
        >
            <div class="flex flex-col items-center gap-3 my-auto">
                <ExclamationTriangleIcon class="w-10 h-10 text-error/80" />
                <p class="text-sm text-base-content/75 max-w-md">{{ loadError }}</p>
                <button type="button" class="btn btn-primary btn-sm rounded-xl" @click="refreshAll(false)">
                    {{ t("重试", "Retry") }}
                </button>
            </div>
        </div>

        <!-- 无看板空状态（不依赖父级 flex-1 是否撑满：self-center + min-h 兜底垂直居中） -->
        <div
            v-else-if="boards.length === 0 || !activeBoard"
            class="flex-1 min-h-0 flex flex-col items-center justify-center gap-4 p-6 text-center"
        >
            <div class="flex flex-col items-center gap-4 my-auto">
                <div class="w-14 h-14 rounded-2xl bg-base-200 border border-base-300 flex items-center justify-center text-base-content/50">
                    <ViewColumnsIcon class="w-7 h-7" />
                </div>
                <div class="space-y-1">
                    <h2 class="text-base font-bold text-base-content">{{ t("还没有看板", "No Kanban Boards Yet") }}</h2>
                    <p class="text-xs text-base-content/60 max-w-sm">
                        {{ t("创建一个看板来管理项目任务、迭代计划与待办事项。", "Create a board to organize tasks, sprints, and workflows.") }}
                    </p>
                </div>
                <button type="button" class="btn btn-primary btn-sm rounded-xl gap-1.5" @click="openCreateBoard">
                    <PlusIcon class="w-4 h-4" />
                    <span>{{ t("新建第一个看板", "Create First Board") }}</span>
                </button>
            </div>
        </div>

        <!-- 看板主体内容区 -->
        <div v-else class="flex-1 min-h-0 flex flex-col overflow-hidden">
            <!-- 无列空状态 -->
            <div
                v-if="sortedColumns.length === 0"
                class="flex-1 min-h-0 flex flex-col items-center justify-center gap-3 p-6 text-center"
            >
                <div class="flex flex-col items-center gap-3 my-auto">
                    <p class="text-sm text-base-content/65">
                        {{ t("当前看板暂无任务列，先添加一个列开始吧。", "This board has no columns yet. Add one to get started.") }}
                    </p>
                    <button type="button" class="btn btn-primary btn-sm rounded-xl gap-1.5" @click="openCreateColumn">
                        <PlusIcon class="w-4 h-4" />
                        <span>{{ t("新增列", "Add Column") }}</span>
                    </button>
                </div>
            </div>

            <!-- 看板多列/单列画布 -->
            <div
                v-else
                class="flex-1 min-h-0 flex gap-3 sm:gap-4 p-3 sm:p-4 lg:p-5 overflow-y-hidden"
                :class="[
                    mobileLayout === 'single'
                        ? 'overflow-x-hidden md:overflow-x-auto'
                        : 'overflow-x-auto snap-x snap-mandatory md:snap-none',
                ]"
            >
                <section
                    v-for="(col, colIdx) in sortedColumns"
                    :key="col.id"
                    :ref="(el) => setColumnSectionRef(col.id, el as HTMLElement | null)"
                    class="flex flex-col max-h-full rounded-2xl bg-base-200/75 border border-base-300/85 border-t-2 shadow-2xs transition-all duration-150"
                    :class="[
                        getColumnColorMeta(col.color).accentBorderClass,
                        dragOverColumnId === col.id ? 'ring-2 ring-primary/45 bg-primary/5' : '',
                        mobileLayout === 'single'
                            ? activeMobileColumnId === col.id
                                ? 'w-full shrink-0 md:shrink md:flex-1 md:min-w-[220px]'
                                : 'hidden md:flex shrink-0 md:shrink md:flex-1 md:min-w-[220px]'
                            : 'w-[86vw] max-w-[340px] shrink-0 snap-center md:w-auto md:max-w-none md:shrink md:flex-1 md:min-w-[220px]',
                    ]"
                    @dragover="onColumnDragOver(col.id, $event)"
                    @dragleave="onColumnDragLeave(col.id, $event)"
                    @drop="onColumnDrop(col.id, $event)"
                >
                    <!-- 列头 -->
                    <header class="shrink-0 flex items-center justify-between gap-2 px-3.5 py-3">
                        <div class="flex items-center gap-2 min-w-0">
                            <span
                                class="h-2.5 w-2.5 rounded-full shrink-0"
                                :class="getColumnColorMeta(col.color).dotClass"
                            ></span>
                            <h3 class="text-sm font-bold text-base-content truncate" :title="col.title">
                                {{ col.title }}
                            </h3>
                            <span
                                class="inline-flex items-center rounded-full border px-2 py-0.5 text-[11px] font-medium tabular-nums shrink-0"
                                :class="
                                    isColumnOverWip(col)
                                        ? 'bg-error/15 text-rose-700 dark:text-error border-error/35 font-semibold'
                                        : 'bg-base-300/70 text-base-content/70 border-transparent'
                                "
                                :title="
                                    col.wipLimit
                                        ? t(`WIP 上限：${col.wipLimit}（当前共 ${rawColumnCardCount(col.id)} 张）`, `WIP Limit: ${col.wipLimit} (${rawColumnCardCount(col.id)} total)`)
                                        : undefined
                                "
                            >
                                {{ formatColumnBadge(col) }}
                            </span>
                        </div>

                        <!-- 列操作按钮：添加卡片、左移、右移、编辑 -->
                        <div class="flex items-center gap-0.5 shrink-0">
                            <button
                                type="button"
                                class="btn btn-ghost btn-xs btn-square text-base-content/60 hover:text-primary hover:bg-primary/10"
                                :class="quickAddColumnId === col.id ? 'text-primary bg-primary/10' : ''"
                                :disabled="busyMutation"
                                :title="t('在列顶添加卡片', 'Add card at top')"
                                @click="quickAddColumnId === col.id ? cancelQuickAdd() : startQuickAdd(col.id)"
                            >
                                <PlusIcon class="w-3.5 h-3.5" />
                            </button>
                            <button
                                type="button"
                                class="btn btn-ghost btn-xs btn-square text-base-content/50 hover:text-base-content"
                                :disabled="colIdx === 0 || busyMutation"
                                :title="t('列左移', 'Move column left')"
                                @click="moveColumnBy(col.id, -1)"
                            >
                                <ChevronLeftIcon class="w-3.5 h-3.5" />
                            </button>
                            <button
                                type="button"
                                class="btn btn-ghost btn-xs btn-square text-base-content/50 hover:text-base-content"
                                :disabled="colIdx === sortedColumns.length - 1 || busyMutation"
                                :title="t('列右移', 'Move column right')"
                                @click="moveColumnBy(col.id, 1)"
                            >
                                <ChevronRightIcon class="w-3.5 h-3.5" />
                            </button>
                            <button
                                type="button"
                                class="btn btn-ghost btn-xs btn-square text-base-content/55 hover:text-base-content"
                                :title="t('编辑列设置', 'Edit column')"
                                @click="openEditColumn(col)"
                            >
                                <PencilSquareIcon class="w-3.5 h-3.5" />
                            </button>
                        </div>
                    </header>

                    <!-- 列内卡片滚动区（顶部留 pt-1.5 确保首卡上方拖拽指示条不被裁切） -->
                    <div class="flex-1 min-h-0 overflow-y-auto px-2.5 pt-1.5 pb-2 space-y-2.5">
                        <!-- 快速添加卡片（列顶展开，新卡插入列首） -->
                        <div
                            v-if="quickAddColumnId === col.id"
                            class="rounded-xl border border-primary/45 bg-base-100 p-2 space-y-1.5 shadow-xs"
                        >
                            <textarea
                                ref="quickAddInputRef"
                                v-model="quickAddTitle"
                                rows="2"
                                maxlength="160"
                                class="textarea textarea-bordered w-full bg-base-100 text-sm md:text-xs leading-snug resize-none focus:outline-primary/60"
                                :placeholder="t('输入卡片标题，按回车立即创建…', 'Card title, press Enter to add...')"
                                @keydown.enter.exact="onQuickAddKeyEnter($event, col.id)"
                                @keydown.esc.prevent="cancelQuickAdd"
                            ></textarea>
                            <div class="flex items-center justify-between gap-1.5">
                                <button
                                    type="button"
                                    class="btn btn-primary btn-xs rounded-lg gap-1"
                                    :disabled="busyMutation || !quickAddTitle.trim()"
                                    @click="submitQuickAdd(col.id)"
                                >
                                    <CheckIcon class="w-3.5 h-3.5" />
                                    <span>{{ t("添加", "Add") }}</span>
                                </button>
                                <div class="flex items-center gap-1">
                                    <button
                                        type="button"
                                        class="btn btn-ghost btn-xs text-base-content/65"
                                        @click="expandQuickAddToModal(col.id)"
                                    >
                                        {{ t("更多选项", "Details") }}
                                    </button>
                                    <button
                                        type="button"
                                        class="btn btn-ghost btn-xs btn-square"
                                        @click="cancelQuickAdd"
                                    >
                                        <XMarkIcon class="w-3.5 h-3.5" />
                                    </button>
                                </div>
                            </div>
                        </div>

                        <KanbanCardItem
                            v-for="(card, cardIdx) in getVisibleCards(col.id)"
                            :key="card.id"
                            :card="card"
                            :card-index="cardIdx"
                            :total-in-column="getVisibleCards(col.id).length"
                            :draggable="canDrag"
                            :active-drag="Boolean(draggingCardId)"
                            :busy="busyMutation"
                            :is-dragging="draggingCardId === card.id"
                            :drop-position="
                                dragOverCardId === card.id && draggingCardId !== card.id
                                    ? dragOverPosition
                                    : null
                            "
                            :t="t"
                            @open="openEditCard"
                            @reorder-card="handleReorderCard"
                            @toggle-checklist="handleToggleChecklist"
                            @delete-card="handleQuickDeleteCard"
                            @drag-start="onCardDragStart"
                            @drag-end="onCardDragEnd"
                            @drag-over="onCardDragOver"
                            @drag-leave="onCardDragLeave"
                            @drop="onCardDrop"
                        />

                        <!-- 空列提示 -->
                        <div
                            v-if="getVisibleCards(col.id).length === 0 && quickAddColumnId !== col.id"
                            class="rounded-xl border border-dashed border-base-300/90 py-6 px-3 text-center text-xs text-base-content/45"
                        >
                            {{
                                hasActiveFilter
                                    ? t("无匹配筛选条件的卡片", "No matching cards")
                                    : canDrag
                                      ? t("拖入卡片，或点击列头 + 添加", "Drop cards here or use + above")
                                      : t("点击列头 + 添加卡片", "Use the + above to add a card")
                            }}
                        </div>
                    </div>
                </section>
            </div>
        </div>

        <!-- 弹窗：卡片新建 / 编辑 -->
        <CardEditorModal
            :open="cardModalOpen"
            :card="editingCard"
            :default-column-id="cardModalDefaultColId"
            :initial-title="cardModalInitialTitle"
            :columns="sortedColumns"
            :existing-tags="boardTags"
            :assignee-suggestions="assigneeSuggestions"
            :saving="busyMutation"
            :t="t"
            @close="cardModalOpen = false"
            @save="handleSaveCard"
            @delete="handleDeleteCardFromModal"
        />

        <!-- 弹窗：列新建 / 编辑 -->
        <ColumnEditorModal
            :open="columnModalOpen"
            :column="editingColumn"
            :all-columns="sortedColumns"
            :card-count="editingColumn ? rawColumnCardCount(editingColumn.id) : 0"
            :saving="busyMutation"
            :t="t"
            @close="columnModalOpen = false"
            @save="handleSaveColumn"
            @delete="handleDeleteColumn"
        />

        <!-- 弹窗：看板新建 / 编辑 -->
        <BoardManagerModal
            :open="boardModalOpen"
            :board="editingBoard"
            :saving="busyMutation"
            :t="t"
            @close="boardModalOpen = false"
            @save="handleSaveBoard"
            @delete="handleDeleteBoard"
        />
    </div>
</template>

<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, reactive, ref, watch } from "vue";
import {
    CheckIcon,
    ChevronLeftIcon,
    ChevronRightIcon,
    ExclamationTriangleIcon,
    MagnifyingGlassIcon,
    PencilSquareIcon,
    PlusIcon,
    RectangleStackIcon,
    ViewColumnsIcon,
    XMarkIcon,
} from "@heroicons/vue/24/outline";
import { pickLocaleText, useHostContext } from "@seedagent/sdk/ui";
import BoardManagerModal from "./BoardManagerModal.vue";
import CardEditorModal, { type CardFormPayload } from "./CardEditorModal.vue";
import ColumnEditorModal from "./ColumnEditorModal.vue";
import KanbanCardItem from "./KanbanCardItem.vue";
import {
    collectBoardTags,
    filterCards,
    getColumnColorMeta,
    getSortedColumnCards,
    PRIORITY_OPTIONS,
    type KanbanBoardSummaryView,
    type KanbanBoardView,
    type KanbanCardView,
    type KanbanColumnColor,
    type KanbanColumnView,
    type KanbanFilterState,
} from "./kanban-types";

const LAST_BOARD_STORAGE_PREFIX = "seedagent.kanban.activeBoardId";

const ctx = useHostContext();
const envInit = ctx.env.get();
const locale = ref(envInit.locale || ctx.locale || "zh-CN");
const agentsList = ref<Array<{ id: string }>>(
    (ctx.state.get().agents ?? []).map((a) => ({ id: a.id })),
);
// 以精细指针悬停能力判定是否启用桌面拖拽，与 768px 多列布局一致，避免 768-1023px 桌面窄窗失去拖拽
const canDrag = ref(true);

const t = (zh: string, en: string) => pickLocaleText(locale.value, { zh, en });

const useHeaderActions = ref(false);
const loading = ref(true);
const busyMutation = ref(false);
const pendingRemoteSync = ref(false);
const loadError = ref("");

let fetchSeq = 0;
const currentEpoch = ref("");
const currentRev = ref(0);
const boards = ref<KanbanBoardSummaryView[]>([]);
const activeBoardId = ref("");
const activeBoard = ref<KanbanBoardView | null>(null);

// 筛选状态
const filter = reactive<KanbanFilterState>({
    query: "",
    priority: "all",
    tag: "",
});

// 移动端视图状态（默认单列聚焦，可切换横向滑动）
const mobileLayout = ref<"single" | "scroll">("single");
const activeMobileColumnId = ref("");
const columnSectionRefs = new Map<string, HTMLElement>();

// 快速添加卡片状态
const quickAddColumnId = ref("");
const quickAddTitle = ref("");
const quickAddInputRef = ref<Array<HTMLTextAreaElement | null> | HTMLTextAreaElement | null>(null);

// 拖拽状态
const draggingCardId = ref("");
const dragOverColumnId = ref("");
const dragOverCardId = ref("");
const dragOverPosition = ref<"before" | "after">("before");

// 弹窗状态
const cardModalOpen = ref(false);
const editingCard = ref<KanbanCardView | null>(null);
const cardModalDefaultColId = ref("");
const cardModalInitialTitle = ref("");

const columnModalOpen = ref(false);
const editingColumn = ref<KanbanColumnView | null>(null);

const boardModalOpen = ref(false);
const editingBoard = ref<KanbanBoardView | null>(null);

// ── 计算属性 ───────────────────────────────────────────────────────────────

const sortedColumns = computed(() => {
    if (!activeBoard.value) return [];
    return [...activeBoard.value.columns].sort((a, b) => a.order - b.order);
});

const boardTags = computed(() => {
    if (!activeBoard.value) return [];
    return collectBoardTags(activeBoard.value.cards);
});

const assigneeSuggestions = computed(() => {
    const set = new Set<string>();
    for (const agent of agentsList.value) {
        if (agent.id) set.add(agent.id);
    }
    if (activeBoard.value) {
        for (const c of activeBoard.value.cards) {
            if (c.assignee) set.add(c.assignee);
        }
    }
    return [...set].sort();
});

const hasActiveFilter = computed(
    () => Boolean(filter.query.trim() || filter.priority !== "all" || filter.tag),
);

const filteredCards = computed(() => {
    if (!activeBoard.value) return [];
    return filterCards(activeBoard.value.cards, filter);
});

// 单次按列分组并排序，避免模板渲染期重复遍历
const visibleCardsByColumn = computed(() => {
    const map = new Map<string, KanbanCardView[]>();
    for (const card of filteredCards.value) {
        const list = map.get(card.columnId);
        if (list) list.push(card);
        else map.set(card.columnId, [card]);
    }
    for (const list of map.values()) {
        list.sort((a, b) => a.order - b.order);
    }
    return map;
});

const rawCountByColumn = computed(() => {
    const map = new Map<string, number>();
    if (activeBoard.value) {
        for (const card of activeBoard.value.cards) {
            map.set(card.columnId, (map.get(card.columnId) ?? 0) + 1);
        }
    }
    return map;
});

function getVisibleCards(columnId: string): KanbanCardView[] {
    return visibleCardsByColumn.value.get(columnId) ?? [];
}

function rawColumnCardCount(columnId: string): number {
    return rawCountByColumn.value.get(columnId) ?? 0;
}

function isColumnOverWip(col: KanbanColumnView): boolean {
    return typeof col.wipLimit === "number" && rawColumnCardCount(col.id) > col.wipLimit;
}

function formatColumnBadge(col: KanbanColumnView): string {
    const raw = rawColumnCardCount(col.id);
    const vis = getVisibleCards(col.id).length;
    if (typeof col.wipLimit === "number") {
        // 筛选态下仍以真实总数对照 WIP，避免出现红色 1/3 的误导文案
        return hasActiveFilter.value ? `${vis} · ${raw}/${col.wipLimit}` : `${raw} / ${col.wipLimit}`;
    }
    return hasActiveFilter.value ? `${vis}/${raw}` : String(raw);
}

function formatMobilePillCount(col: KanbanColumnView): string {
    const raw = rawColumnCardCount(col.id);
    const vis = getVisibleCards(col.id).length;
    return hasActiveFilter.value ? `${vis}/${raw}` : String(raw);
}

function setColumnSectionRef(columnId: string, el: HTMLElement | null) {
    if (el) columnSectionRefs.set(columnId, el);
    else columnSectionRefs.delete(columnId);
}

// 保持移动端选中列始终有效
watch(
    sortedColumns,
    (cols) => {
        if (cols.length === 0) {
            activeMobileColumnId.value = "";
            return;
        }
        if (!cols.some((c) => c.id === activeMobileColumnId.value)) {
            activeMobileColumnId.value = cols[0].id;
        }
    },
    { immediate: true },
);

// 删除或修改最后一张带某标签的卡片后，自动清空失效标签筛选
watch(boardTags, (tags) => {
    if (filter.tag && !tags.includes(filter.tag)) {
        filter.tag = "";
    }
});

// 本地写操作结束后若期间收到过远端同步事件，自动补拉最新状态
watch(busyMutation, (busy) => {
    if (!busy && pendingRemoteSync.value) {
        pendingRemoteSync.value = false;
        void refreshAll(true);
    }
});

// ── 工具函数 ───────────────────────────────────────────────────────────────

function errorMessageOf(err: unknown, fallbackZh: string, fallbackEn: string): string {
    return err instanceof Error && err.message ? err.message : t(fallbackZh, fallbackEn);
}

function focusQuickAddInput() {
    const refVal = quickAddInputRef.value;
    const el = Array.isArray(refVal) ? refVal.find(Boolean) : refVal;
    el?.focus();
}

function getBoardStorageKey(): string {
    try {
        const base = typeof ctx.api.getBaseUrl === "function" ? ctx.api.getBaseUrl() : "";
        return base ? `${LAST_BOARD_STORAGE_PREFIX}:${base}` : LAST_BOARD_STORAGE_PREFIX;
    } catch {
        return LAST_BOARD_STORAGE_PREFIX;
    }
}

function readSavedBoardId(): string {
    try {
        return localStorage.getItem(getBoardStorageKey()) || "";
    } catch {
        return "";
    }
}

function saveBoardId(boardId: string) {
    try {
        const key = getBoardStorageKey();
        if (boardId) localStorage.setItem(key, boardId);
        else localStorage.removeItem(key);
    } catch {
        // ignore storage restrictions
    }
}

function clearFilters() {
    filter.query = "";
    filter.priority = "all";
    filter.tag = "";
}

function syncSummaryFromBoard(board: KanbanBoardView) {
    const idx = boards.value.findIndex((b) => b.id === board.id);
    const summary: KanbanBoardSummaryView = {
        id: board.id,
        name: board.name,
        description: board.description,
        columnCount: board.columns.length,
        cardCount: board.cards.length,
        createdAt: board.createdAt,
        updatedAt: board.updatedAt,
    };
    if (idx >= 0) {
        boards.value.splice(idx, 1, summary);
    } else {
        boards.value.push(summary);
    }
}

function applyAuthoritativeRevision(rev?: number, epoch?: string) {
    if (typeof epoch === "string" && epoch) {
        currentEpoch.value = epoch;
    }
    if (typeof rev === "number") {
        currentRev.value = rev;
    }
}

/** 远端同步或刷新后对账已打开弹窗，避免编辑已被删除的卡片/列/看板导致 404 或错写 */
function reconcileModalsWithBoard(board: KanbanBoardView | null) {
    if (boardModalOpen.value && editingBoard.value) {
        if (!board || board.id !== editingBoard.value.id) {
            boardModalOpen.value = false;
            editingBoard.value = null;
            ctx.ui.toast.info(t("正在编辑的看板已被删除或切换", "The board being edited was removed"));
        } else {
            editingBoard.value = board;
        }
    }

    if (columnModalOpen.value && editingColumn.value) {
        const latestCol = board?.columns.find((c) => c.id === editingColumn.value!.id);
        if (!latestCol) {
            columnModalOpen.value = false;
            editingColumn.value = null;
            ctx.ui.toast.info(t("正在编辑的列已被其他操作删除", "The column being edited was removed"));
        } else {
            editingColumn.value = latestCol;
        }
    }

    if (cardModalOpen.value) {
        if (editingCard.value) {
            const latestCard = board?.cards.find((c) => c.id === editingCard.value!.id);
            if (!latestCard) {
                cardModalOpen.value = false;
                editingCard.value = null;
                ctx.ui.toast.info(t("正在编辑的卡片已被删除", "The card being edited was removed"));
            }
        } else if (board && !board.columns.some((c) => c.id === cardModalDefaultColId.value)) {
            cardModalDefaultColId.value = board.columns[0]?.id ?? "";
        }
    }
}

/** 写操作成功后安全回填：仅当仍停留在目标看板时更新画布，并推进 fetchSeq 阻断早发旧读回滚 */
function applyMutationBoardResult(
    targetBoardId: string,
    res: { epoch?: string; rev: number; board: KanbanBoardView },
) {
    ++fetchSeq;
    applyAuthoritativeRevision(res.rev, res.epoch);
    syncSummaryFromBoard(res.board);
    if (activeBoardId.value === targetBoardId) {
        activeBoard.value = res.board;
    }
}

// ── 数据拉取（带单调序号防护，避免旧看板慢请求覆盖新看板/新写）────────────────

async function fetchBoardDetail(boardId: string, silent: boolean, seq: number) {
    const res = await ctx.api.ext<{ epoch?: string; rev: number; board: KanbanBoardView }>(
        `/boards/${encodeURIComponent(boardId)}`,
        { silent },
    );
    if (seq !== fetchSeq) return;
    if (res?.board) {
        applyAuthoritativeRevision(res.rev, res.epoch);
        activeBoard.value = res.board;
        activeBoardId.value = res.board.id;
        saveBoardId(res.board.id);
        syncSummaryFromBoard(res.board);
        reconcileModalsWithBoard(res.board);
    }
}

async function refreshAll(silent = true) {
    const seq = ++fetchSeq;
    if (loading.value) {
        loadError.value = "";
    }
    try {
        const listRes = await ctx.api.ext<{
            epoch?: string;
            rev: number;
            boards: KanbanBoardSummaryView[];
        }>("/boards", { silent: true });
        if (seq !== fetchSeq) return;
        applyAuthoritativeRevision(listRes?.rev, listRes?.epoch);
        boards.value = listRes?.boards ?? [];

        if (boards.value.length === 0) {
            activeBoard.value = null;
            activeBoardId.value = "";
            saveBoardId("");
            reconcileModalsWithBoard(null);
            return;
        }

        const preferred = activeBoardId.value || readSavedBoardId();
        const targetId = boards.value.some((b) => b.id === preferred)
            ? preferred
            : boards.value[0].id;
        await fetchBoardDetail(targetId, true, seq);
    } catch (err) {
        if (seq !== fetchSeq) return;
        const msg = errorMessageOf(err, "加载看板失败", "Failed to load kanban");
        if (loading.value) {
            loadError.value = msg;
        } else if (!silent) {
            ctx.ui.toast.error(msg);
        }
    } finally {
        if (seq === fetchSeq) {
            loading.value = false;
        }
    }
}

async function onMobileBoardSelect(event: Event) {
    const selectEl = event.target as HTMLSelectElement;
    const ok = await selectBoard(selectEl.value);
    if (!ok) {
        selectEl.value = activeBoardId.value;
    }
}

async function selectBoard(boardId: string): Promise<boolean> {
    if (busyMutation.value) return false;
    if (!boardId || boardId === activeBoardId.value) return true;
    const seq = ++fetchSeq;
    clearFilters();
    cancelQuickAdd();
    try {
        await fetchBoardDetail(boardId, true, seq);
        return true;
    } catch (err) {
        if (seq === fetchSeq) {
            ctx.ui.toast.error(errorMessageOf(err, "切换看板失败", "Failed to switch board"));
        }
        return false;
    }
}

function selectMobileColumn(columnId: string) {
    activeMobileColumnId.value = columnId;
    if (mobileLayout.value === "scroll") {
        const el = columnSectionRefs.get(columnId);
        el?.scrollIntoView({ behavior: "smooth", inline: "center", block: "nearest" });
    }
}

// ── 看板 CRUD ──────────────────────────────────────────────────────────────

function openCreateBoard() {
    if (busyMutation.value) return;
    editingBoard.value = null;
    boardModalOpen.value = true;
}

function openEditBoard() {
    if (busyMutation.value || !activeBoard.value) return;
    editingBoard.value = activeBoard.value;
    boardModalOpen.value = true;
}

async function handleSaveBoard(payload: {
    name: string;
    description: string;
    columns?: Array<{ title: string; color: KanbanColumnColor; wipLimit?: number }>;
}) {
    if (busyMutation.value) return;
    busyMutation.value = true;
    ++fetchSeq;
    try {
        if (editingBoard.value) {
            const targetId = editingBoard.value.id;
            const res = await ctx.api.ext<{ epoch?: string; rev: number; board: KanbanBoardView }>(
                `/boards/${encodeURIComponent(targetId)}`,
                {
                    method: "PATCH",
                    body: { name: payload.name, description: payload.description },
                    silent: true,
                },
            );
            applyMutationBoardResult(targetId, res);
            ctx.ui.toast.success(t("看板已更新", "Board updated"));
        } else {
            const res = await ctx.api.ext<{ epoch?: string; rev: number; board: KanbanBoardView }>(
                "/boards",
                {
                    method: "POST",
                    body: payload,
                    silent: true,
                },
            );
            ++fetchSeq;
            applyAuthoritativeRevision(res.rev, res.epoch);
            activeBoard.value = res.board;
            activeBoardId.value = res.board.id;
            saveBoardId(res.board.id);
            syncSummaryFromBoard(res.board);
            clearFilters();
            ctx.ui.toast.success(t("已创建新看板", "Board created"));
        }
        boardModalOpen.value = false;
    } catch (err) {
        ctx.ui.toast.error(errorMessageOf(err, "保存看板失败", "Failed to save board"));
    } finally {
        busyMutation.value = false;
    }
}

async function handleDeleteBoard(boardId: string) {
    if (busyMutation.value) return;
    busyMutation.value = true;
    ++fetchSeq;
    try {
        const res = await ctx.api.ext<{ epoch?: string; rev: number; deleted: string }>(
            `/boards/${encodeURIComponent(boardId)}`,
            { method: "DELETE", silent: true },
        );
        const seq = ++fetchSeq;
        applyAuthoritativeRevision(res.rev, res.epoch);
        boards.value = boards.value.filter((b) => b.id !== boardId);
        activeBoard.value = null;
        activeBoardId.value = "";
        saveBoardId("");
        boardModalOpen.value = false;
        ctx.ui.toast.success(t("看板已删除", "Board deleted"));

        if (boards.value.length > 0) {
            await fetchBoardDetail(boards.value[0].id, true, seq);
        }
    } catch (err) {
        ctx.ui.toast.error(errorMessageOf(err, "删除看板失败", "Failed to delete board"));
    } finally {
        busyMutation.value = false;
    }
}

// ── 列 CRUD 与排序 ──────────────────────────────────────────────────────────

function openCreateColumn() {
    if (busyMutation.value) return;
    editingColumn.value = null;
    columnModalOpen.value = true;
}

function openEditColumn(col: KanbanColumnView) {
    if (busyMutation.value) return;
    editingColumn.value = col;
    columnModalOpen.value = true;
}

async function handleSaveColumn(payload: {
    title: string;
    color: KanbanColumnColor;
    wipLimit: number | null;
}) {
    if (busyMutation.value || !activeBoard.value) return;
    const boardId = activeBoard.value.id;
    busyMutation.value = true;
    ++fetchSeq;
    try {
        if (editingColumn.value) {
            const res = await ctx.api.ext<{ epoch?: string; rev: number; board: KanbanBoardView }>(
                `/boards/${encodeURIComponent(boardId)}/columns/${encodeURIComponent(editingColumn.value.id)}`,
                { method: "PATCH", body: payload, silent: true },
            );
            applyMutationBoardResult(boardId, res);
            ctx.ui.toast.success(t("列设置已更新", "Column updated"));
        } else {
            const res = await ctx.api.ext<{
                epoch?: string;
                rev: number;
                column: KanbanColumnView;
                board: KanbanBoardView;
            }>(`/boards/${encodeURIComponent(boardId)}/columns`, {
                method: "POST",
                body: payload,
                silent: true,
            });
            applyMutationBoardResult(boardId, res);
            activeMobileColumnId.value = res.column.id;
            ctx.ui.toast.success(t("已新增列", "Column added"));
        }
        columnModalOpen.value = false;
    } catch (err) {
        ctx.ui.toast.error(errorMessageOf(err, "保存列设置失败", "Failed to save column"));
    } finally {
        busyMutation.value = false;
    }
}

async function handleDeleteColumn(payload: { columnId: string; moveCardsTo?: string }) {
    if (busyMutation.value || !activeBoard.value) return;
    const boardId = activeBoard.value.id;
    busyMutation.value = true;
    ++fetchSeq;
    try {
        const query = payload.moveCardsTo
            ? `?moveCardsTo=${encodeURIComponent(payload.moveCardsTo)}`
            : "";
        const res = await ctx.api.ext<{ epoch?: string; rev: number; board: KanbanBoardView }>(
            `/boards/${encodeURIComponent(boardId)}/columns/${encodeURIComponent(payload.columnId)}${query}`,
            { method: "DELETE", silent: true },
        );
        applyMutationBoardResult(boardId, res);
        columnModalOpen.value = false;
        ctx.ui.toast.success(t("列已删除", "Column deleted"));
    } catch (err) {
        ctx.ui.toast.error(errorMessageOf(err, "删除列失败", "Failed to delete column"));
    } finally {
        busyMutation.value = false;
    }
}

async function moveColumnBy(columnId: string, delta: -1 | 1) {
    if (!activeBoard.value || busyMutation.value) return;
    const boardId = activeBoard.value.id;
    const ids = sortedColumns.value.map((c) => c.id);
    const idx = ids.indexOf(columnId);
    const nextIdx = idx + delta;
    if (idx < 0 || nextIdx < 0 || nextIdx >= ids.length) return;
    [ids[idx], ids[nextIdx]] = [ids[nextIdx], ids[idx]];

    busyMutation.value = true;
    ++fetchSeq;
    try {
        const res = await ctx.api.ext<{ epoch?: string; rev: number; board: KanbanBoardView }>(
            `/boards/${encodeURIComponent(boardId)}/columns/reorder`,
            { method: "POST", body: { columnIds: ids }, silent: true },
        );
        applyMutationBoardResult(boardId, res);
    } catch (err) {
        ctx.ui.toast.error(errorMessageOf(err, "调整列顺序失败", "Failed to reorder columns"));
    } finally {
        busyMutation.value = false;
    }
}

// ── 卡片快速添加 & 弹窗 CRUD ────────────────────────────────────────────────

async function startQuickAdd(columnId: string) {
    quickAddColumnId.value = columnId;
    quickAddTitle.value = "";
    await nextTick();
    focusQuickAddInput();
}

function cancelQuickAdd() {
    quickAddColumnId.value = "";
    quickAddTitle.value = "";
}

function onQuickAddKeyEnter(e: KeyboardEvent, columnId: string) {
    if (e.isComposing || e.keyCode === 229) return;
    e.preventDefault();
    void submitQuickAdd(columnId);
}

async function submitQuickAdd(columnId: string) {
    const title = quickAddTitle.value.trim();
    if (!title || !activeBoard.value || busyMutation.value) return;
    const boardId = activeBoard.value.id;
    busyMutation.value = true;
    ++fetchSeq;
    try {
        const res = await ctx.api.ext<{
            epoch?: string;
            rev: number;
            card: KanbanCardView;
            board: KanbanBoardView;
        }>(`/boards/${encodeURIComponent(boardId)}/cards`, {
            method: "POST",
            body: { columnId, title },
            silent: true,
        });
        applyMutationBoardResult(boardId, res);
        quickAddTitle.value = "";

        if (hasActiveFilter.value && !filteredCards.value.some((c) => c.id === res.card.id)) {
            ctx.ui.toast.info(
                t("卡片已添加（当前被筛选条件隐藏）", "Card added (hidden by active filters)"),
            );
        }

        await nextTick();
        focusQuickAddInput();
    } catch (err) {
        ctx.ui.toast.error(errorMessageOf(err, "添加卡片失败", "Failed to add card"));
    } finally {
        busyMutation.value = false;
    }
}

function expandQuickAddToModal(columnId: string) {
    const draft = quickAddTitle.value.trim();
    cancelQuickAdd();
    openCreateCard(columnId, draft);
}

function openCreateCard(columnId?: string, initialTitle = "") {
    if (busyMutation.value) return;
    editingCard.value = null;
    cardModalDefaultColId.value =
        columnId || activeMobileColumnId.value || sortedColumns.value[0]?.id || "";
    cardModalInitialTitle.value = initialTitle;
    cardModalOpen.value = true;
}

function openEditCard(card: KanbanCardView) {
    if (busyMutation.value) return;
    editingCard.value = card;
    cardModalDefaultColId.value = card.columnId;
    cardModalInitialTitle.value = "";
    cardModalOpen.value = true;
}

async function handleSaveCard(payload: CardFormPayload) {
    if (busyMutation.value || !activeBoard.value) return;
    const boardId = activeBoard.value.id;
    busyMutation.value = true;
    ++fetchSeq;
    try {
        if (editingCard.value) {
            const res = await ctx.api.ext<{ epoch?: string; rev: number; board: KanbanBoardView }>(
                `/boards/${encodeURIComponent(boardId)}/cards/${encodeURIComponent(editingCard.value.id)}`,
                { method: "PATCH", body: payload, silent: true },
            );
            applyMutationBoardResult(boardId, res);
            ctx.ui.toast.success(t("卡片已保存", "Card saved"));
        } else {
            const res = await ctx.api.ext<{ epoch?: string; rev: number; board: KanbanBoardView }>(
                `/boards/${encodeURIComponent(boardId)}/cards`,
                { method: "POST", body: { ...payload, position: 0 }, silent: true },
            );
            applyMutationBoardResult(boardId, res);
            ctx.ui.toast.success(t("卡片已创建", "Card created"));
        }
        cardModalOpen.value = false;
    } catch (err) {
        ctx.ui.toast.error(errorMessageOf(err, "保存卡片失败", "Failed to save card"));
    } finally {
        busyMutation.value = false;
    }
}

async function handleDeleteCardFromModal(card: KanbanCardView) {
    const ok = await deleteCardById(card.id);
    if (ok) cardModalOpen.value = false;
}

async function handleQuickDeleteCard(card: KanbanCardView) {
    if (busyMutation.value) return;
    const confirmed = await ctx.ui.confirm({
        title: t("删除卡片", "Delete Card"),
        message: t(`确定要永久删除卡片「${card.title}」吗？`, `Permanently delete card "${card.title}"?`),
        confirmText: t("删除", "Delete"),
        cancelText: t("取消", "Cancel"),
        danger: true,
    });
    if (!confirmed) return;
    await deleteCardById(card.id);
}

async function deleteCardById(cardId: string): Promise<boolean> {
    if (!activeBoard.value || busyMutation.value) return false;
    const boardId = activeBoard.value.id;
    busyMutation.value = true;
    ++fetchSeq;
    try {
        const res = await ctx.api.ext<{ epoch?: string; rev: number; board: KanbanBoardView }>(
            `/boards/${encodeURIComponent(boardId)}/cards/${encodeURIComponent(cardId)}`,
            { method: "DELETE", silent: true },
        );
        applyMutationBoardResult(boardId, res);
        ctx.ui.toast.success(t("卡片已删除", "Card deleted"));
        return true;
    } catch (err) {
        ctx.ui.toast.error(errorMessageOf(err, "删除卡片失败", "Failed to delete card"));
        return false;
    } finally {
        busyMutation.value = false;
    }
}

async function handleReorderCard(payload: { card: KanbanCardView; delta: -1 | 1 }) {
    if (!activeBoard.value || busyMutation.value) return;
    const visible = getVisibleCards(payload.card.columnId);
    const visIdx = visible.findIndex((c) => c.id === payload.card.id);
    const neighbor = visible[visIdx + payload.delta];
    if (!neighbor) return;

    const rawOthers = getSortedColumnCards(activeBoard.value.cards, payload.card.columnId).filter(
        (c) => c.id !== payload.card.id,
    );
    const neighborIdx = rawOthers.findIndex((c) => c.id === neighbor.id);
    if (neighborIdx < 0) return;

    const targetIndex = payload.delta < 0 ? neighborIdx : neighborIdx + 1;
    await handleMoveCard({
        cardId: payload.card.id,
        targetColumnId: payload.card.columnId,
        targetIndex,
    });
}

async function handleToggleChecklist(payload: { card: KanbanCardView; itemId: string }) {
    if (!activeBoard.value || busyMutation.value) return;
    const boardId = activeBoard.value.id;
    busyMutation.value = true;
    ++fetchSeq;
    try {
        // 走原子 toggle 端点，避免整写 checklist 覆盖 Agent 并发新增/修改的子项
        const res = await ctx.api.ext<{
            epoch?: string;
            rev: number;
            card: KanbanCardView;
            board: KanbanBoardView;
        }>(
            `/boards/${encodeURIComponent(boardId)}/cards/${encodeURIComponent(payload.card.id)}/checklist/${encodeURIComponent(payload.itemId)}/toggle`,
            { method: "POST", silent: true },
        );
        applyMutationBoardResult(boardId, res);
    } catch (err) {
        ctx.ui.toast.error(errorMessageOf(err, "更新子清单失败", "Failed to update checklist"));
    } finally {
        busyMutation.value = false;
    }
}

async function handleMoveCard(payload: {
    cardId: string;
    targetColumnId: string;
    targetIndex?: number;
}) {
    if (!activeBoard.value || busyMutation.value) return;
    const boardId = activeBoard.value.id;
    const sourceCard = activeBoard.value.cards.find((c) => c.id === payload.cardId);
    if (!sourceCard) return;

    // 基于列内真实排序下标判断同列无位移短路，避免依赖可能稀疏的原始 order 值
    if (sourceCard.columnId === payload.targetColumnId) {
        const sortedCol = getSortedColumnCards(activeBoard.value.cards, payload.targetColumnId);
        const currentIdx = sortedCol.findIndex((c) => c.id === sourceCard.id);
        const effectiveIndex =
            payload.targetIndex === undefined
                ? sortedCol.length - 1
                : Math.min(payload.targetIndex, sortedCol.length - 1);
        if (currentIdx >= 0 && effectiveIndex === currentIdx) return;
    }

    busyMutation.value = true;
    ++fetchSeq;
    try {
        const res = await ctx.api.ext<{ epoch?: string; rev: number; board: KanbanBoardView }>(
            `/boards/${encodeURIComponent(boardId)}/cards/${encodeURIComponent(payload.cardId)}/move`,
            {
                method: "POST",
                body: {
                    targetColumnId: payload.targetColumnId,
                    ...(payload.targetIndex !== undefined ? { targetIndex: payload.targetIndex } : {}),
                },
                silent: true,
            },
        );
        applyMutationBoardResult(boardId, res);
    } catch (err) {
        ctx.ui.toast.error(errorMessageOf(err, "移动卡片失败", "Failed to move card"));
    } finally {
        busyMutation.value = false;
    }
}

// ── 桌面端拖拽排序与跨列移动 ─────────────────────────────────────────────────

function onCardDragStart(card: KanbanCardView) {
    draggingCardId.value = card.id;
}

function onCardDragEnd() {
    draggingCardId.value = "";
    dragOverColumnId.value = "";
    dragOverCardId.value = "";
    dragOverPosition.value = "before";
}

function onColumnDragOver(columnId: string, event: DragEvent) {
    if (!draggingCardId.value || busyMutation.value) return;
    event.preventDefault();
    dragOverColumnId.value = columnId;
}

function onColumnDragLeave(columnId: string, event: DragEvent) {
    if (!draggingCardId.value) return;
    const container = event.currentTarget as HTMLElement | null;
    const related = event.relatedTarget as Node | null;
    if (container && related && container.contains(related)) return;
    if (dragOverColumnId.value === columnId) {
        dragOverColumnId.value = "";
    }
}

function onCardDragOver(payload: { card: KanbanCardView; position: "before" | "after" }) {
    if (!draggingCardId.value || busyMutation.value || draggingCardId.value === payload.card.id) return;
    dragOverColumnId.value = payload.card.columnId;
    dragOverCardId.value = payload.card.id;
    dragOverPosition.value = payload.position;
}

function onCardDragLeave(cardId: string) {
    if (dragOverCardId.value === cardId) {
        dragOverCardId.value = "";
    }
}

async function onCardDrop(payload: { card: KanbanCardView; position: "before" | "after" }) {
    const sourceId = draggingCardId.value;
    onCardDragEnd();
    if (!sourceId || sourceId === payload.card.id || !activeBoard.value || busyMutation.value) return;

    const rawTargetCol = getSortedColumnCards(activeBoard.value.cards, payload.card.columnId).filter(
        (c) => c.id !== sourceId,
    );
    const baseIdx = rawTargetCol.findIndex((c) => c.id === payload.card.id);
    const targetIdx =
        baseIdx < 0
            ? rawTargetCol.length
            : payload.position === "after"
              ? baseIdx + 1
              : baseIdx;

    await handleMoveCard({
        cardId: sourceId,
        targetColumnId: payload.card.columnId,
        targetIndex: targetIdx,
    });
}

async function onColumnDrop(columnId: string, event: DragEvent) {
    if (!draggingCardId.value) return;
    event.preventDefault();
    const sourceId = draggingCardId.value;
    onCardDragEnd();
    if (!sourceId || !activeBoard.value || busyMutation.value) return;
    await handleMoveCard({ cardId: sourceId, targetColumnId: columnId });
}

// ── 生命周期与实时同步 ──────────────────────────────────────────────────────

let unsubscribeChanged: (() => void) | null = null;
let unsubscribeEnv: (() => void) | null = null;
let unsubscribeState: (() => void) | null = null;
let pointerMql: MediaQueryList | null = null;
let onPointerMediaChange: ((e: MediaQueryListEvent) => void) | null = null;
let syncTimer: ReturnType<typeof setTimeout> | null = null;

onMounted(() => {
    useHeaderActions.value = ctx.ui.hasHeaderSlot();

    if (typeof window !== "undefined" && typeof window.matchMedia === "function") {
        pointerMql = window.matchMedia("(hover: hover) and (pointer: fine)");
        canDrag.value = pointerMql.matches;
        onPointerMediaChange = (e: MediaQueryListEvent) => {
            canDrag.value = e.matches;
        };
        pointerMql.addEventListener?.("change", onPointerMediaChange);
    }

    void refreshAll(true);

    unsubscribeEnv = ctx.env.onChange((env) => {
        if (env.locale) locale.value = env.locale;
    });

    unsubscribeState = ctx.state.onChange((snap) => {
        agentsList.value = (snap.agents ?? []).map((a) => ({ id: a.id }));
    });

    // 跳过 onExtensionEvent 注册期对历史缓存事件的同步重放，避免与首拉 refreshAll 竞争
    let registering = true;
    unsubscribeChanged = ctx.events.on("ext.kanban_changed", (raw) => {
        if (registering) return;
        const data = raw as { rev?: number; epoch?: string; boardId?: string } | undefined;
        const epochChanged =
            Boolean(data?.epoch) && Boolean(currentEpoch.value) && data!.epoch !== currentEpoch.value;
        if (!epochChanged && typeof data?.rev === "number" && data.rev <= currentRev.value) return;
        if (syncTimer) clearTimeout(syncTimer);
        syncTimer = setTimeout(() => {
            if (busyMutation.value) {
                pendingRemoteSync.value = true;
            } else {
                void refreshAll(true);
            }
        }, 120);
    });
    registering = false;
});

onUnmounted(() => {
    unsubscribeChanged?.();
    unsubscribeChanged = null;
    unsubscribeEnv?.();
    unsubscribeEnv = null;
    unsubscribeState?.();
    unsubscribeState = null;
    if (pointerMql && onPointerMediaChange) {
        pointerMql.removeEventListener?.("change", onPointerMediaChange);
    }
    pointerMql = null;
    onPointerMediaChange = null;
    if (syncTimer) {
        clearTimeout(syncTimer);
        syncTimer = null;
    }
});
</script>
