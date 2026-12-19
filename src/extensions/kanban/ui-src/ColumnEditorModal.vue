<template>
    <dialog
        ref="dialogRef"
        class="modal"
        @cancel.prevent="requestClose"
        @close="onNativeClose"
    >
        <div
            class="modal-box w-11/12 max-w-md rounded-2xl max-h-[90vh] [@supports(height:90dvh)]:max-h-[90dvh] flex flex-col p-0 overflow-hidden bg-base-100 border border-base-300 shadow-xl"
        >
            <div class="flex items-center justify-between px-5 py-3.5 border-b border-base-300 shrink-0">
                <h3 class="text-base font-bold text-base-content">
                    {{ isEdit ? t("编辑列设置", "Edit Column") : t("新增列", "Add Column") }}
                </h3>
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

            <form class="flex-1 min-h-0 overflow-y-auto px-5 py-4 space-y-4" @submit.prevent="submit">
                <div class="space-y-1.5">
                    <label class="text-xs font-semibold text-base-content/75">
                        {{ t("列标题", "Column Title") }} <span class="text-error">*</span>
                    </label>
                    <input
                        ref="titleInputRef"
                        v-model="form.title"
                        type="text"
                        required
                        maxlength="60"
                        class="input input-bordered w-full bg-base-100 text-sm"
                        :placeholder="t('如：待评审、已发布…', 'e.g. Review, Shipped...')"
                    />
                </div>

                <!-- 语义色选择 -->
                <div class="space-y-1.5">
                    <label class="text-xs font-semibold text-base-content/75">
                        {{ t("标识颜色", "Accent Color") }}
                    </label>
                    <div class="grid grid-cols-3 gap-2">
                        <button
                            v-for="opt in COLUMN_COLOR_OPTIONS"
                            :key="opt.value"
                            type="button"
                            class="flex items-center gap-2 rounded-xl border px-3 py-2 text-xs font-medium transition-all cursor-pointer"
                            :class="
                                form.color === opt.value
                                    ? 'border-primary bg-primary/10 text-base-content'
                                    : 'border-base-300 bg-base-200/50 text-base-content/75 hover:border-base-content/30'
                            "
                            @click="form.color = opt.value"
                        >
                            <span class="h-2.5 w-2.5 rounded-full shrink-0" :class="opt.dotClass"></span>
                            <span class="truncate">{{ t(opt.zh, opt.en) }}</span>
                        </button>
                    </div>
                </div>

                <!-- WIP 上限 -->
                <div class="space-y-1.5">
                    <label class="text-xs font-semibold text-base-content/75">
                        {{ t("WIP 上限（可选）", "WIP Limit (Optional)") }}
                    </label>
                    <input
                        v-model="form.wipLimitStr"
                        type="number"
                        min="1"
                        max="999"
                        class="input input-bordered input-sm h-10 w-full bg-base-100 text-sm"
                        :placeholder="t('留空表示不限制，超限时列头标红提示', 'Leave blank for unlimited')"
                    />
                </div>

                <!-- 删除列与卡片迁移（编辑态） -->
                <div
                    v-if="isEdit && column"
                    class="rounded-xl border border-error/25 bg-error/5 p-3 space-y-2.5"
                >
                    <div class="flex items-center justify-between gap-2">
                        <span class="text-xs font-semibold text-error">
                            {{ t("危险操作", "Danger Zone") }}
                        </span>
                        <span v-if="cardCount > 0" class="text-[11px] text-base-content/65">
                            {{ t(`当前列内有 ${cardCount} 张卡片`, `${cardCount} card(s) in column`) }}
                        </span>
                    </div>

                    <div v-if="cardCount > 0 && otherColumns.length > 0" class="space-y-1">
                        <label class="text-[11px] text-base-content/70">
                            {{ t("删除前卡片处理方式", "Before deleting, handle cards:") }}
                        </label>
                        <select
                            v-model="moveCardsTo"
                            class="select select-bordered select-sm h-9 w-full bg-base-100 text-sm md:text-xs"
                        >
                            <option v-for="other in otherColumns" :key="other.id" :value="other.id">
                                {{ t(`迁移到「${other.title}」`, `Move to "${other.title}"`) }}
                            </option>
                            <option value="">
                                {{ t("同时永久删除这些卡片", "Delete all cards in this column") }}
                            </option>
                        </select>
                    </div>

                    <div class="flex items-center gap-2">
                        <button
                            v-if="!confirmDelete"
                            type="button"
                            class="btn btn-outline btn-error btn-xs"
                            :disabled="saving"
                            @click="confirmDelete = true"
                        >
                            <TrashIcon class="w-3.5 h-3.5" />
                            <span>{{ t("删除此列", "Delete Column") }}</span>
                        </button>
                        <template v-else>
                            <button
                                type="button"
                                class="btn btn-error btn-xs"
                                :disabled="saving"
                                @click="confirmDeleteColumn"
                            >
                                {{ t("确认删除列", "Confirm Delete") }}
                            </button>
                            <button
                                type="button"
                                class="btn btn-ghost btn-xs"
                                :disabled="saving"
                                @click="confirmDelete = false"
                            >
                                {{ t("取消", "Cancel") }}
                            </button>
                        </template>
                    </div>
                </div>

                <div v-if="errorMsg" class="alert alert-error py-2 px-3 text-xs">
                    <span>{{ errorMsg }}</span>
                </div>
            </form>

            <div
                class="flex items-center justify-end gap-2 px-5 pt-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] border-t border-base-300 bg-base-200/40 shrink-0"
            >
                <button type="button" class="btn btn-ghost btn-sm" :disabled="saving" @click="requestClose">
                    {{ t("取消", "Cancel") }}
                </button>
                <button type="button" class="btn btn-primary btn-sm" :disabled="saving" @click="submit">
                    <span v-if="saving" class="loading loading-spinner loading-xs"></span>
                    <span>{{ isEdit ? t("保存", "Save") : t("添加列", "Add Column") }}</span>
                </button>
            </div>
        </div>
        <form method="dialog" class="modal-backdrop" @submit.prevent="requestClose">
            <button type="button" @click="requestClose">close</button>
        </form>
    </dialog>
</template>

<script setup lang="ts">
import { computed, nextTick, reactive, ref, watch } from "vue";
import { TrashIcon, XMarkIcon } from "@heroicons/vue/24/outline";
import {
    COLUMN_COLOR_OPTIONS,
    type KanbanColumnColor,
    type KanbanColumnView,
} from "./kanban-types";

const props = defineProps<{
    open: boolean;
    column: KanbanColumnView | null;
    allColumns: KanbanColumnView[];
    cardCount: number;
    saving: boolean;
    t: (zh: string, en: string) => string;
}>();

const emit = defineEmits<{
    close: [];
    save: [payload: { title: string; color: KanbanColumnColor; wipLimit: number | null }];
    delete: [payload: { columnId: string; moveCardsTo?: string }];
}>();

const dialogRef = ref<HTMLDialogElement | null>(null);
const titleInputRef = ref<HTMLInputElement | null>(null);
const confirmDelete = ref(false);
const moveCardsTo = ref("");
const errorMsg = ref("");

const form = reactive<{
    title: string;
    color: KanbanColumnColor;
    wipLimitStr: string;
}>({
    title: "",
    color: "neutral",
    wipLimitStr: "",
});

const isEdit = computed(() => Boolean(props.column));
const otherColumns = computed(() =>
    props.column ? props.allColumns.filter((c) => c.id !== props.column!.id) : [],
);

function requestClose() {
    if (props.saving) return;
    emit("close");
}

function onNativeClose() {
    if (props.open) {
        emit("close");
    }
}

// 远端同步导致候选迁移列消失时，自动同步清理 moveCardsTo，避免删列 404
watch(otherColumns, (cols) => {
    if (moveCardsTo.value && !cols.some((c) => c.id === moveCardsTo.value)) {
        moveCardsTo.value = cols[0]?.id ?? "";
    }
});

watch(
    () => props.open,
    async (opened) => {
        if (!opened) {
            if (dialogRef.value?.open) dialogRef.value.close();
            return;
        }
        errorMsg.value = "";
        confirmDelete.value = false;
        if (props.column) {
            form.title = props.column.title;
            form.color = props.column.color;
            form.wipLimitStr = props.column.wipLimit ? String(props.column.wipLimit) : "";
            moveCardsTo.value = otherColumns.value[0]?.id ?? "";
        } else {
            form.title = "";
            form.color = "info";
            form.wipLimitStr = "";
            moveCardsTo.value = "";
        }
        await nextTick();
        if (dialogRef.value && !dialogRef.value.open) {
            dialogRef.value.showModal();
        }
        if (!props.column) {
            titleInputRef.value?.focus();
        }
    },
);

function confirmDeleteColumn() {
    if (props.saving || !props.column) return;
    const validTarget =
        moveCardsTo.value && otherColumns.value.some((c) => c.id === moveCardsTo.value)
            ? moveCardsTo.value
            : undefined;
    emit("delete", { columnId: props.column.id, moveCardsTo: validTarget });
}

function submit() {
    if (props.saving) return;
    const title = form.title.trim();
    if (!title) {
        errorMsg.value = props.t("请输入列标题", "Column title is required");
        titleInputRef.value?.focus();
        return;
    }
    let wipLimit: number | null = null;
    const rawWip = String(form.wipLimitStr ?? "").trim();
    if (rawWip) {
        const parsed = Number(rawWip);
        if (!Number.isInteger(parsed) || parsed < 1 || parsed > 999) {
            errorMsg.value = props.t("WIP 上限须为 1~999 之间的整数", "WIP limit must be an integer between 1 and 999");
            return;
        }
        wipLimit = parsed;
    }
    errorMsg.value = "";
    emit("save", { title, color: form.color, wipLimit });
}
</script>
