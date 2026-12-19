<script setup lang="ts">
import { ModelPicker, type HostModelGroup } from "@seedagent/sdk/ui";

withDefaults(
    defineProps<{
        modelValue: string;
        models?: HostModelGroup[];
        label?: string;
        hint?: string;
        emptyLabel?: string;
        allowEmpty?: boolean;
        disabled?: boolean;
    }>(),
    {
        allowEmpty: true,
        disabled: false,
    },
);

const emit = defineEmits<{
    "update:modelValue": [value: string];
}>();
</script>

<template>
    <div class="flex flex-col gap-1.5">
        <label v-if="label" class="text-xs font-medium text-base-content/80">
            {{ label }}
        </label>
        <ModelPicker
            :model-value="modelValue"
            :models="models"
            :allow-empty="allowEmpty"
            :empty-label="emptyLabel"
            :disabled="disabled"
            variant="panel"
            @update:model-value="emit('update:modelValue', $event)"
        />
        <p v-if="hint" class="text-xs text-base-content/60 leading-relaxed">
            {{ hint }}
        </p>
    </div>
</template>
