<script setup lang="ts">
import { computed, onMounted, ref } from "vue";
import { pickLocaleText, useHostContext } from "@seedagent/sdk/ui";
import {
    buildDeliveryEmission,
    parseEmailRecipients,
    stringifyEmailRecipients,
    type DeliveryTarget,
} from "./cron-utils";

type DeliveryTargetType = DeliveryTarget["type"];

interface EditorRow {
    key: string;
    type: DeliveryTargetType;
    recipientsText: string;
}

const props = defineProps<{ modelValue: DeliveryTarget[] }>();
const emit = defineEmits<{
    (e: "update:modelValue", value: DeliveryTarget[]): void;
    (e: "validation-change", payload: { valid: boolean; errors: string[] }): void;
}>();

const ctx = useHostContext();
const L = (zh: string, en: string) => pickLocaleText(ctx.locale, { zh, en });

function createRow(type: DeliveryTargetType, recipientsText = ""): EditorRow {
    return { key: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`, type, recipientsText };
}

function toEditorRows(input: DeliveryTarget[]): EditorRow[] {
    const norm = input?.length === 1 && input[0]?.type === "none" ? [] : input || [];
    return norm.map((t) =>
        t.type === "email" ? createRow("email", stringifyEmailRecipients(t.to)) : createRow(t.type),
    );
}

function toRawTargets(rows: EditorRow[]): DeliveryTarget[] {
    return rows.map((r) =>
        r.type === "email" ? { type: "email", to: parseEmailRecipients(r.recipientsText) } : { type: r.type },
    );
}

const rows = ref<EditorRow[]>(toEditorRows(props.modelValue));
const validationErrors = ref<string[]>([]);
const hasNotification = computed(() => rows.value.some((r) => r.type === "notification"));

function emitChanges() {
    const { modelValue, validation } = buildDeliveryEmission(toRawTargets(rows.value), ctx.locale);
    validationErrors.value = validation.errors;
    emit("update:modelValue", modelValue);
    emit("validation-change", validation);
}

function addTarget(type: DeliveryTargetType) {
    if (type === "notification" && hasNotification.value) return;
    rows.value.push(createRow(type));
    emitChanges();
}

function removeTarget(key: string) {
    rows.value = rows.value.filter((r) => r.key !== key);
    emitChanges();
}

function handleTypeChange(row: EditorRow, type: DeliveryTargetType) {
    if (type === "notification" && rows.value.some((r) => r.key !== row.key && r.type === "notification")) {
        return;
    }
    row.type = type;
    if (type !== "email") row.recipientsText = "";
    emitChanges();
}

onMounted(() => emitChanges());
</script>

<template>
    <div class="space-y-3 rounded-box border border-base-300 bg-base-100/60 p-4">
        <div class="flex items-start justify-between gap-3">
            <div>
                <h4 class="font-medium">{{ L("投递目标", "Delivery Targets") }}</h4>
                <p class="text-xs text-base-content/60 mt-1">
                    {{ L("任务完成后将结果推送到所选通道", "Deliver task results after completion") }}
                </p>
            </div>
            <div class="flex flex-wrap justify-end gap-2">
                <button type="button" class="btn btn-xs btn-outline" :disabled="hasNotification" @click="addTarget('notification')">
                    {{ L("+ 通知", "+ Notification") }}
                </button>
                <button type="button" class="btn btn-xs btn-outline" @click="addTarget('email')">
                    {{ L("+ 邮件", "+ Email") }}
                </button>
            </div>
        </div>

        <div
            v-if="rows.length === 0"
            class="rounded-box border border-dashed border-base-300 px-3 py-4 text-sm text-base-content/50"
        >
            {{ L("不投递（仅写入会话与日志）", "No delivery (session and logs only)") }}
        </div>

        <div v-for="row in rows" :key="row.key" class="rounded-box border border-base-300 p-3 space-y-3">
            <div class="flex items-center gap-2">
                <div class="flex-1">
                    <label class="label py-1">
                        <span class="label-text text-xs">{{ L("通道类型", "Type") }}</span>
                    </label>
                    <select
                        class="select select-bordered select-sm w-full"
                        :value="row.type"
                        @change="handleTypeChange(row, ($event.target as HTMLSelectElement).value as DeliveryTargetType)"
                    >
                        <option value="notification" :disabled="hasNotification && row.type !== 'notification'">{{ L("系统通知", "Notification") }}</option>
                        <option value="email">{{ L("邮件", "Email") }}</option>
                        <option value="none">{{ L("不投递", "None") }}</option>
                    </select>
                </div>
                <button type="button" class="btn btn-sm btn-ghost text-error mt-6" @click="removeTarget(row.key)">
                    {{ L("删除", "Delete") }}
                </button>
            </div>

            <div v-if="row.type === 'email'" class="flex flex-col gap-1 w-full">
                <label class="label py-1">
                    <span class="label-text text-xs">{{ L("收件人邮箱", "Recipients") }}</span>
                </label>
                <textarea
                    v-model="row.recipientsText"
                    class="textarea textarea-bordered min-h-24 w-full"
                    :placeholder="L('每行或逗号分隔一个邮箱', 'One email per line or comma-separated')"
                    @input="emitChanges"
                />
            </div>
        </div>

        <div v-if="validationErrors.length > 0" class="alert alert-warning py-2 text-sm">
            <ul class="list-disc pl-5">
                <li v-for="error in validationErrors" :key="error">{{ error }}</li>
            </ul>
        </div>
    </div>
</template>
