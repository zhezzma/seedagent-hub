<script setup lang="ts">
import { ChevronRightIcon } from "@heroicons/vue/24/outline";
import { pickLocaleText, useHostContext } from "@seedagent/sdk/ui";
import type { FamiliarMemoryKind as RecordKind, FamiliarMemoryRecord as MemoryRecord } from "../types.js";

defineProps<{ records: MemoryRecord[] }>();
const ctx = useHostContext();
const tr = (zh: string, en: string) => pickLocaleText(ctx.locale, { zh, en });
const kinds: Array<[RecordKind, string, string]> = [
    ["preference", "偏好", "Preference"], ["decision", "决策", "Decision"], ["project", "项目", "Project"],
    ["commitment", "承诺", "Commitment"], ["fact", "事实", "Fact"],
];
const label = (kind: RecordKind) => {
    const match = kinds.find(([key]) => key === kind);
    return match ? tr(match[1], match[2]) : kind;
};
</script>

<template>
    <details class="group">
        <summary class="list-none w-full min-h-11 py-2 flex items-center gap-2 text-sm cursor-pointer select-none">
            <span class="flex-1 font-medium">{{ tr("结构化记忆", "Organized memories") }}</span>
            <span class="text-xs text-base-content/55">{{ records.length }}</span>
            <ChevronRightIcon class="w-4 h-4 text-base-content/50 group-open:rotate-90" />
        </summary>
        <div class="divide-y divide-base-300/60 pb-2">
            <p v-if="!records.length" class="text-sm text-base-content/55 py-3">{{ tr("尚无整理的记忆", "No organized memories") }}</p>
            <details v-for="record in records" :key="record.id" class="py-2">
                <summary class="min-h-11 cursor-pointer select-none text-sm">
                    <span class="block font-medium break-words">{{ record.topic }} · {{ record.key }}</span>
                    <span class="block text-xs text-base-content/60 line-clamp-2 break-words">{{ record.content }}</span>
                    <span class="block text-xs text-base-content/55 mt-1">{{ label(record.kind) }} · {{ record.source.kind === "manual" ? tr("手动记录", "Manual") : tr("来自对话", "From chat") }} · {{ new Date(record.updatedAt).toLocaleString() }}</span>
                </summary>
                <p class="py-2 text-sm whitespace-pre-wrap break-words">{{ record.content }}</p>
            </details>
        </div>
    </details>
</template>
