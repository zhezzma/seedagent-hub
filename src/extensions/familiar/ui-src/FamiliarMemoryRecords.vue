<script setup lang="ts">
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
    <section class="flex flex-col">
        <div class="flex items-center justify-between gap-2 py-2 text-sm border-b border-base-300/60">
            <span class="font-medium">{{ tr("记忆条目", "Memory entries") }}</span>
            <span class="text-xs text-base-content/55">{{ records.length }}</span>
        </div>
        <div class="divide-y divide-base-300/60 pb-2">
            <p v-if="!records.length" class="text-sm text-base-content/55 py-4 text-center">{{ tr("尚无整理的记忆条目", "No memory entries yet") }}</p>
            <article v-for="record in records" :key="record.id" class="py-2.5 flex flex-col gap-1.5">
                <div class="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs">
                    <span class="badge badge-xs badge-ghost shrink-0">{{ label(record.kind) }}</span>
                    <span class="font-medium text-sm text-base-content break-words min-w-0">{{ record.topic }} · {{ record.key }}</span>
                </div>
                <p class="text-sm leading-relaxed whitespace-pre-wrap break-words text-base-content/90">{{ record.content }}</p>
                <div class="text-[11px] text-base-content/55 flex flex-wrap items-center gap-x-1.5 gap-y-0.5">
                    <span>{{ record.source.kind === "manual" ? tr("手动记录", "Manual") : tr("来自对话", "From chat") }}</span>
                    <span>·</span>
                    <time>{{ new Date(record.updatedAt).toLocaleString() }}</time>
                </div>
            </article>
        </div>
    </section>
</template>
