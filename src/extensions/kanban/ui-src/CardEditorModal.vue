<template>
    <dialog
        ref="dialogRef"
        class="modal"
        @cancel.prevent="requestClose"
        @close="onNativeClose"
    >
        <div
            class="modal-box w-11/12 max-w-xl rounded-2xl max-h-[90vh] [@supports(height:90dvh)]:max-h-[90dvh] flex flex-col p-0 overflow-hidden bg-base-100 border border-base-300 shadow-xl"
        >
            <!-- 头部 -->
            <div class="flex items-center justify-between gap-3 px-5 py-3.5 border-b border-base-300 shrink-0">
                <div class="flex items-center gap-2 min-w-0">
                    <h3 class="text-base font-bold text-base-content truncate">
                        {{ isEdit ? t("编辑卡片", "Edit Card") : t("新建卡片", "New Card") }}
                    </h3>
                    <span
                        v-if="isEdit && card"
                        class="text-[11px] font-mono text-base-content/45 hidden sm:inline"
                    >
                        #{{ card.id }}
                    </span>
                </div>
                <button
                    type="button"
                    class="btn btn-ghost btn-sm btn-circle"
                    :disabled="saving"
                    :aria-label="t('关闭', 'Close')"
                    @click="requestClose"
                >
                    <XMarkIcon class="w-5 h-5" />
                </button>
            </div>

            <!-- 表单主体 -->
            <form class="flex-1 min-h-0 overflow-y-auto px-5 py-4 space-y-4" @submit.prevent="submit">
                <!-- 标题 -->
                <div class="space-y-1.5">
                    <label class="text-xs font-semibold text-base-content/75">
                        {{ t("标题", "Title") }} <span class="text-error">*</span>
                    </label>
                    <input
                        ref="titleInputRef"
                        v-model="form.title"
                        type="text"
                        required
                        maxlength="160"
                        class="input input-bordered w-full bg-base-100 text-sm"
                        :placeholder="t('输入任务标题…', 'Enter card title...')"
                    />
                </div>

                <!-- 子清单 -->
                <div class="space-y-2">
                    <div class="flex items-center justify-between">
                        <label class="text-xs font-semibold text-base-content/75">
                            {{ t("子清单", "Checklist") }}
                            <span v-if="form.checklist.length > 0" class="text-base-content/50 font-normal ml-1">
                                ({{ checklistDoneCount }}/{{ form.checklist.length }})
                            </span>
                        </label>
                        <span
                            v-if="form.checklist.length >= MAX_CHECKLIST_ITEMS"
                            class="text-[11px] text-amber-800 dark:text-warning"
                        >
                            {{ t(`已达上限 ${MAX_CHECKLIST_ITEMS} 条`, `Limit ${MAX_CHECKLIST_ITEMS} reached`) }}
                        </span>
                    </div>

                    <div v-if="form.checklist.length > 0" class="space-y-1.5">
                        <div
                            v-for="(item, idx) in form.checklist"
                            :key="item.id"
                            class="flex items-center gap-2 rounded-lg bg-base-200/70 border border-base-300/70 px-2.5 py-1.5"
                        >
                            <input
                                v-model="item.done"
                                type="checkbox"
                                class="checkbox checkbox-xs checkbox-primary shrink-0"
                            />
                            <input
                                v-model="item.text"
                                type="text"
                                maxlength="200"
                                class="flex-1 min-w-0 bg-transparent outline-none text-sm"
                                :class="item.done ? 'line-through text-base-content/45' : 'text-base-content'"
                            />
                            <button
                                type="button"
                                class="btn btn-ghost btn-xs btn-square shrink-0 text-base-content/45 hover:text-error"
                                :title="t('删除子项', 'Remove item')"
                                @click="form.checklist.splice(idx, 1)"
                            >
                                <XMarkIcon class="w-3.5 h-3.5" />
                            </button>
                        </div>
                    </div>

                    <div class="flex items-center gap-2">
                        <input
                            v-model="newChecklistText"
                            type="text"
                            maxlength="200"
                            :disabled="form.checklist.length >= MAX_CHECKLIST_ITEMS"
                            class="input input-bordered input-sm flex-1 min-w-0 bg-base-100 text-sm"
                            :placeholder="t('添加一条子任务…', 'Add a checklist item...')"
                            @keydown.enter="onChecklistKeyEnter"
                        />
                        <button
                            type="button"
                            class="btn btn-sm btn-ghost border border-base-300 shrink-0"
                            :disabled="!newChecklistText.trim() || form.checklist.length >= MAX_CHECKLIST_ITEMS"
                            @click="addChecklistItem"
                        >
                            <PlusIcon class="w-4 h-4" />
                            <span>{{ t("添加", "Add") }}</span>
                        </button>
                    </div>
                </div>

                <!-- 描述 -->
                <div class="space-y-1.5">
                    <label class="text-xs font-semibold text-base-content/75">
                        {{ t("详细描述", "Description") }}
                    </label>
                    <textarea
                        v-model="form.description"
                        rows="3"
                        maxlength="10000"
                        class="textarea textarea-bordered w-full bg-base-100 text-sm leading-relaxed"
                        :placeholder="t('补充需求背景、验收标准或相关链接…', 'Add context, acceptance criteria, or links...')"
                    ></textarea>
                </div>

                <!-- 所属列 + 优先级 -->
                <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <div class="space-y-1.5">
                        <label class="text-xs font-semibold text-base-content/75">
                            {{ t("所属列", "Column") }}
                        </label>
                        <select
                            v-model="form.columnId"
                            class="select select-bordered w-full select-sm h-10 bg-base-100 text-sm"
                        >
                            <option v-for="col in columns" :key="col.id" :value="col.id">
                                {{ col.title }}
                            </option>
                        </select>
                    </div>

                    <div class="space-y-1.5">
                        <label class="text-xs font-semibold text-base-content/75">
                            {{ t("优先级", "Priority") }}
                        </label>
                        <div class="grid grid-cols-4 gap-1 rounded-xl bg-base-200 p-1 border border-base-300/80">
                            <button
                                v-for="opt in PRIORITY_OPTIONS"
                                :key="opt.value"
                                type="button"
                                class="flex items-center justify-center gap-1 rounded-lg px-1 py-1.5 text-xs font-medium min-w-0 transition-all cursor-pointer"
                                :class="
                                    form.priority === opt.value
                                        ? 'bg-base-100 text-base-content shadow-xs border border-base-300'
                                        : 'text-base-content/60 hover:text-base-content border border-transparent'
                                "
                                @click="form.priority = opt.value"
                            >
                                <span class="h-1.5 w-1.5 rounded-full shrink-0" :class="opt.dotClass"></span>
                                <span class="truncate">{{ t(opt.zh, opt.en) }}</span>
                            </button>
                        </div>
                    </div>
                </div>

                <!-- 截止日期 + 负责人 -->
                <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <div class="space-y-1.5">
                        <label class="text-xs font-semibold text-base-content/75">
                            {{ t("截止日期", "Due Date") }}
                        </label>
                        <div class="flex items-center gap-1.5">
                            <input
                                v-model="form.dueDate"
                                type="date"
                                class="input input-bordered input-sm h-10 flex-1 min-w-0 bg-base-100 text-sm dark:[color-scheme:dark]"
                            />
                            <button
                                v-if="form.dueDate"
                                type="button"
                                class="btn btn-ghost btn-sm btn-square shrink-0"
                                :title="t('清除日期', 'Clear date')"
                                @click="form.dueDate = ''"
                            >
                                <XMarkIcon class="w-4 h-4" />
                            </button>
                        </div>
                    </div>

                    <div class="space-y-1.5">
                        <label class="text-xs font-semibold text-base-content/75">
                            {{ t("负责人", "Assignee") }}
                        </label>
                        <input
                            v-model="form.assignee"
                            type="text"
                            maxlength="80"
                            list="kanban-assignee-suggestions"
                            class="input input-bordered input-sm h-10 w-full bg-base-100 text-sm"
                            :placeholder="t('如 coder、张三（可选）', 'e.g. coder, Alex (optional)')"
                        />
                        <datalist id="kanban-assignee-suggestions">
                            <option v-for="name in assigneeSuggestions" :key="name" :value="name" />
                        </datalist>
                    </div>
                </div>

                <!-- 标签 -->
                <div class="space-y-1.5">
                    <label class="text-xs font-semibold text-base-content/75">
                        {{ t("标签", "Tags") }}
                    </label>
                    <div class="flex flex-wrap items-center gap-1.5 p-2 rounded-xl border border-base-300 bg-base-100 focus-within:border-primary/60">
                        <span
                            v-for="tag in form.tags"
                            :key="tag"
                            class="inline-flex items-center gap-1 rounded-md bg-base-200 border border-base-300 px-2 py-0.5 text-xs font-medium text-base-content"
                        >
                            <span>#{{ tag }}</span>
                            <button
                                type="button"
                                class="text-base-content/50 hover:text-error cursor-pointer"
                                @click="removeTag(tag)"
                            >
                                <XMarkIcon class="w-3 h-3" />
                            </button>
                        </span>
                        <input
                            v-model="tagInput"
                            type="text"
                            maxlength="32"
                            class="flex-1 min-w-[110px] bg-transparent outline-none text-sm text-base-content placeholder:text-base-content/40 px-1 py-0.5"
                            :placeholder="t('输入标签后按回车添加…', 'Type tag and press Enter...')"
                            @keydown.enter="onTagKeyEnter"
                            @keydown.,.prevent="commitTagInput"
                            @blur="commitTagInput"
                        />
                    </div>
                    <div v-if="suggestedTags.length > 0" class="flex flex-wrap items-center gap-1 pt-0.5">
                        <span class="text-[11px] text-base-content/45">{{ t("已有标签：", "Existing:") }}</span>
                        <button
                            v-for="tag in suggestedTags"
                            :key="tag"
                            type="button"
                            class="badge badge-xs badge-ghost border border-base-300 hover:border-primary cursor-pointer"
                            @click="addTag(tag)"
                        >
                            + {{ tag }}
                        </button>
                    </div>
                </div>

                <!-- 错误提示 -->
                <div v-if="errorMsg" class="alert alert-error py-2 px-3 text-xs">
                    <span>{{ errorMsg }}</span>
                </div>
            </form>

            <!-- 底部操作栏（含移动端底部安全区） -->
            <div
                class="flex items-center justify-between gap-2 px-5 pt-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] border-t border-base-300 bg-base-200/40 shrink-0"
            >
                <div>
                    <template v-if="isEdit && card">
                        <button
                            v-if="!confirmDelete"
                            type="button"
                            class="btn btn-ghost btn-sm text-error hover:bg-error/10 gap-1"
                            :disabled="saving"
                            @click="confirmDelete = true"
                        >
                            <TrashIcon class="w-4 h-4" />
                            <span>{{ t("删除", "Delete") }}</span>
                        </button>
                        <div v-else class="flex items-center gap-1.5">
                            <button
                                type="button"
                                class="btn btn-error btn-sm"
                                :disabled="saving"
                                @click="$emit('delete', card)"
                            >
                                {{ t("确认删除", "Confirm") }}
                            </button>
                            <button
                                type="button"
                                class="btn btn-ghost btn-sm"
                                :disabled="saving"
                                @click="confirmDelete = false"
                            >
                                {{ t("取消", "Cancel") }}
                            </button>
                        </div>
                    </template>
                </div>

                <div class="flex items-center gap-2">
                    <button
                        type="button"
                        class="btn btn-ghost btn-sm"
                        :disabled="saving"
                        @click="requestClose"
                    >
                        {{ t("取消", "Cancel") }}
                    </button>
                    <button
                        type="button"
                        class="btn btn-primary btn-sm"
                        :disabled="saving"
                        @click="submit"
                    >
                        <span v-if="saving" class="loading loading-spinner loading-xs"></span>
                        <span>{{ isEdit ? t("保存修改", "Save Changes") : t("创建卡片", "Create Card") }}</span>
                    </button>
                </div>
            </div>
        </div>
        <form method="dialog" class="modal-backdrop" @submit.prevent="requestClose">
            <button type="button" @click="requestClose">close</button>
        </form>
    </dialog>
</template>

<script setup lang="ts">
import { computed, nextTick, reactive, ref, watch } from "vue";
import { PlusIcon, TrashIcon, XMarkIcon } from "@heroicons/vue/24/outline";
import {
    MAX_CHECKLIST_ITEMS,
    PRIORITY_OPTIONS,
    type KanbanCardView,
    type KanbanChecklistItemView,
    type KanbanColumnView,
    type KanbanPriority,
} from "./kanban-types";

export interface CardFormPayload {
    columnId: string;
    title: string;
    description: string;
    priority: KanbanPriority;
    tags: string[];
    assignee: string | null;
    dueDate: string | null;
    checklist: KanbanChecklistItemView[];
}

const props = defineProps<{
    open: boolean;
    card: KanbanCardView | null;
    defaultColumnId: string;
    initialTitle?: string;
    columns: KanbanColumnView[];
    existingTags: string[];
    assigneeSuggestions: string[];
    saving: boolean;
    t: (zh: string, en: string) => string;
}>();

const emit = defineEmits<{
    close: [];
    save: [payload: CardFormPayload];
    delete: [card: KanbanCardView];
}>();

const dialogRef = ref<HTMLDialogElement | null>(null);
const titleInputRef = ref<HTMLInputElement | null>(null);
const tagInput = ref("");
const newChecklistText = ref("");
const confirmDelete = ref(false);
const errorMsg = ref("");

const form = reactive<{
    columnId: string;
    title: string;
    description: string;
    priority: KanbanPriority;
    tags: string[];
    assignee: string;
    dueDate: string;
    checklist: KanbanChecklistItemView[];
}>({
    columnId: "",
    title: "",
    description: "",
    priority: "medium",
    tags: [],
    assignee: "",
    dueDate: "",
    checklist: [],
});

const isEdit = computed(() => Boolean(props.card));
const checklistDoneCount = computed(() => form.checklist.filter((i) => i.done).length);
const suggestedTags = computed(() =>
    props.existingTags.filter((tag) => !form.tags.includes(tag)).slice(0, 8),
);

function requestClose() {
    if (props.saving) return;
    emit("close");
}

function onNativeClose() {
    // 当浏览器 CloseWatcher / Android 返回键强行关闭原生 <dialog> 时同步关闭父态，防止永久锁死
    if (props.open) {
        emit("close");
    }
}

watch(
    () => props.columns,
    (cols) => {
        if (!props.open) return;
        if (form.columnId && !cols.some((c) => c.id === form.columnId)) {
            form.columnId = cols[0]?.id ?? "";
        }
    },
);

watch(
    () => props.open,
    async (opened) => {
        if (!opened) {
            if (dialogRef.value?.open) dialogRef.value.close();
            return;
        }
        errorMsg.value = "";
        confirmDelete.value = false;
        tagInput.value = "";
        newChecklistText.value = "";

        if (props.card) {
            form.columnId = props.card.columnId;
            form.title = props.card.title;
            form.description = props.card.description;
            form.priority = props.card.priority;
            form.tags = [...props.card.tags];
            form.assignee = props.card.assignee ?? "";
            form.dueDate = props.card.dueDate ?? "";
            form.checklist = props.card.checklist.map((i) => ({ ...i }));
        } else {
            form.columnId = props.defaultColumnId || props.columns[0]?.id || "";
            form.title = props.initialTitle?.trim() ?? "";
            form.description = "";
            form.priority = "medium";
            form.tags = [];
            form.assignee = "";
            form.dueDate = "";
            form.checklist = [];
        }

        await nextTick();
        if (dialogRef.value && !dialogRef.value.open) {
            dialogRef.value.showModal();
        }
        // 仅新建态自动聚焦，避免移动端点击已有卡片查看/勾选清单时强弹软键盘
        if (!props.card) {
            titleInputRef.value?.focus();
        }
    },
);

function addTag(raw: string) {
    const clean = raw.trim().replace(/^#/, "");
    if (!clean || form.tags.includes(clean) || form.tags.length >= 20) return;
    form.tags.push(clean.slice(0, 32));
}

function commitTagInput() {
    if (!tagInput.value.trim()) return;
    for (const part of tagInput.value.split(/[,，]/)) {
        addTag(part);
    }
    tagInput.value = "";
}

function onTagKeyEnter(e: KeyboardEvent) {
    if (e.isComposing || e.keyCode === 229) return;
    e.preventDefault();
    commitTagInput();
}

function removeTag(tag: string) {
    form.tags = form.tags.filter((t) => t !== tag);
}

function addChecklistItem() {
    const text = newChecklistText.value.trim();
    if (!text || form.checklist.length >= MAX_CHECKLIST_ITEMS) return;
    form.checklist.push({
        id: `chk_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
        text: text.slice(0, 200),
        done: false,
    });
    newChecklistText.value = "";
}

function onChecklistKeyEnter(e: KeyboardEvent) {
    if (e.isComposing || e.keyCode === 229) return;
    e.preventDefault();
    addChecklistItem();
}

function submit() {
    if (props.saving) return;
    commitTagInput();
    if (newChecklistText.value.trim() && form.checklist.length < MAX_CHECKLIST_ITEMS) {
        addChecklistItem();
    }
    const title = form.title.trim();
    if (!title) {
        errorMsg.value = props.t("请输入卡片标题", "Card title is required");
        titleInputRef.value?.focus();
        return;
    }
    if (!form.columnId || !props.columns.some((c) => c.id === form.columnId)) {
        errorMsg.value = props.t("请选择有效的所属列", "Please select a valid column");
        return;
    }
    errorMsg.value = "";
    emit("save", {
        columnId: form.columnId,
        title,
        description: form.description.trim(),
        priority: form.priority,
        tags: [...form.tags],
        assignee: form.assignee.trim() || null,
        dueDate: form.dueDate.trim() || null,
        checklist: form.checklist
            .map((i) => ({ ...i, text: i.text.trim() }))
            .filter((i) => i.text.length > 0),
    });
}
</script>
