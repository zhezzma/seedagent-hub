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
                    {{ isEdit ? t("编辑看板", "Edit Board") : t("新建看板", "New Board") }}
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
                        {{ t("看板名称", "Board Name") }} <span class="text-error">*</span>
                    </label>
                    <input
                        ref="nameInputRef"
                        v-model="form.name"
                        type="text"
                        required
                        maxlength="80"
                        class="input input-bordered w-full bg-base-100 text-sm"
                        :placeholder="t('如：Q3 研发迭代、个人待办…', 'e.g. Sprint Q3, Personal Tasks...')"
                    />
                </div>

                <div class="space-y-1.5">
                    <label class="text-xs font-semibold text-base-content/75">
                        {{ t("简介（可选）", "Description (Optional)") }}
                    </label>
                    <textarea
                        v-model="form.description"
                        rows="2"
                        maxlength="500"
                        class="textarea textarea-bordered w-full bg-base-100 text-sm"
                        :placeholder="t('简短说明此看板的用途…', 'Brief description of this board...')"
                    ></textarea>
                </div>

                <!-- 新建时可选列模板 -->
                <div v-if="!isEdit" class="space-y-1.5">
                    <label class="text-xs font-semibold text-base-content/75">
                        {{ t("初始列模板", "Column Template") }}
                    </label>
                    <div class="space-y-2">
                        <button
                            v-for="tpl in BOARD_TEMPLATES"
                            :key="tpl.id"
                            type="button"
                            class="w-full text-left rounded-xl border p-2.5 transition-all cursor-pointer"
                            :class="
                                form.templateId === tpl.id
                                    ? 'border-primary bg-primary/10'
                                    : 'border-base-300 bg-base-200/50 hover:border-base-content/30'
                            "
                            @click="form.templateId = tpl.id"
                        >
                            <div class="text-xs font-semibold text-base-content">
                                {{ t(tpl.zh, tpl.en) }}
                            </div>
                            <div class="flex flex-wrap gap-1 mt-1.5">
                                <span
                                    v-for="(col, idx) in tpl.columns"
                                    :key="idx"
                                    class="inline-flex items-center gap-1 rounded-md bg-base-100 border border-base-300 px-1.5 py-0.5 text-[11px] text-base-content/75"
                                >
                                    <span
                                        class="h-1.5 w-1.5 rounded-full"
                                        :class="getColumnColorMeta(col.color).dotClass"
                                    ></span>
                                    <span>{{ t(col.titleZh, col.titleEn) }}</span>
                                </span>
                            </div>
                        </button>
                    </div>
                </div>

                <!-- 编辑态允许删除看板 -->
                <div
                    v-if="isEdit && board"
                    class="rounded-xl border border-error/25 bg-error/5 p-3 flex items-center justify-between gap-2"
                >
                    <div class="text-xs text-error font-medium">
                        {{ t("删除整个看板及全部卡片", "Delete this board and all cards") }}
                    </div>
                    <button
                        v-if="!confirmDelete"
                        type="button"
                        class="btn btn-outline btn-error btn-xs shrink-0"
                        :disabled="saving"
                        @click="confirmDelete = true"
                    >
                        <TrashIcon class="w-3.5 h-3.5" />
                        <span>{{ t("删除", "Delete") }}</span>
                    </button>
                    <div v-else class="flex items-center gap-1.5 shrink-0">
                        <button
                            type="button"
                            class="btn btn-error btn-xs"
                            :disabled="saving"
                            @click="$emit('delete', board.id)"
                        >
                            {{ t("确认", "Confirm") }}
                        </button>
                        <button
                            type="button"
                            class="btn btn-ghost btn-xs"
                            :disabled="saving"
                            @click="confirmDelete = false"
                        >
                            {{ t("取消", "Cancel") }}
                        </button>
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
                    <span>{{ isEdit ? t("保存", "Save") : t("创建看板", "Create Board") }}</span>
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
    BOARD_TEMPLATES,
    getColumnColorMeta,
    type KanbanBoardView,
    type KanbanColumnColor,
} from "./kanban-types";

const props = defineProps<{
    open: boolean;
    board: KanbanBoardView | null;
    saving: boolean;
    t: (zh: string, en: string) => string;
}>();

const emit = defineEmits<{
    close: [];
    save: [
        payload: {
            name: string;
            description: string;
            columns?: Array<{ title: string; color: KanbanColumnColor; wipLimit?: number }>;
        },
    ];
    delete: [boardId: string];
}>();

const dialogRef = ref<HTMLDialogElement | null>(null);
const nameInputRef = ref<HTMLInputElement | null>(null);
const confirmDelete = ref(false);
const errorMsg = ref("");

const form = reactive({
    name: "",
    description: "",
    templateId: "standard",
});

const isEdit = computed(() => Boolean(props.board));

function requestClose() {
    if (props.saving) return;
    emit("close");
}

function onNativeClose() {
    if (props.open) {
        emit("close");
    }
}

watch(
    () => props.open,
    async (opened) => {
        if (!opened) {
            if (dialogRef.value?.open) dialogRef.value.close();
            return;
        }
        errorMsg.value = "";
        confirmDelete.value = false;
        if (props.board) {
            form.name = props.board.name;
            form.description = props.board.description;
        } else {
            form.name = "";
            form.description = "";
            form.templateId = "standard";
        }
        await nextTick();
        if (dialogRef.value && !dialogRef.value.open) {
            dialogRef.value.showModal();
        }
        if (!props.board) {
            nameInputRef.value?.focus();
        }
    },
);

function submit() {
    if (props.saving) return;
    const name = form.name.trim();
    if (!name) {
        errorMsg.value = props.t("请输入看板名称", "Board name is required");
        nameInputRef.value?.focus();
        return;
    }
    errorMsg.value = "";
    if (isEdit.value) {
        emit("save", { name, description: form.description.trim() });
        return;
    }
    const tpl = BOARD_TEMPLATES.find((item) => item.id === form.templateId) ?? BOARD_TEMPLATES[0];
    emit("save", {
        name,
        description: form.description.trim(),
        columns: tpl.columns.map((c) => ({
            title: props.t(c.titleZh, c.titleEn),
            color: c.color,
            ...(c.wipLimit ? { wipLimit: c.wipLimit } : {}),
        })),
    });
}
</script>
