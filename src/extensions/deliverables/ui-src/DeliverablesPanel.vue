<script setup lang="ts">
import { computed } from "vue";
import { useHostContext, pickLocaleText } from "@seedagent/sdk/ui";

interface DeliverableFile {
    path: string;
    abs: string;
    repo: string | null;
    change: "created" | "modified" | "renamed" | "deleted";
    mode: "unstaged" | "staged" | "untracked" | "commit" | null;
    ref: string | null;
    status: string | null;
    via: "tool-input";
    tool: string | null;
}

interface DeliverableSummary {
    created: number;
    modified: number;
    renamed: number;
    deleted: number;
}

const props = defineProps<{
    customType?: string;
    data?: { files?: DeliverableFile[]; summary?: DeliverableSummary } | null;
}>();

const ctx = useHostContext();
const tr = (zh: string, en: string) => pickLocaleText(ctx.locale, { zh, en });

const files = computed<DeliverableFile[]>(() =>
    Array.isArray(props.data?.files) ? props.data!.files : [],
);

const summary = computed<DeliverableSummary>(() => {
    const s = props.data?.summary;
    if (s && typeof s === "object") {
        return {
            created: Number(s.created ?? 0),
            modified: Number(s.modified ?? 0),
            renamed: Number(s.renamed ?? 0),
            deleted: Number(s.deleted ?? 0),
        };
    }
    const out: DeliverableSummary = { created: 0, modified: 0, renamed: 0, deleted: 0 };
    for (const f of files.value) {
        if (f.change in out) out[f.change] += 1;
    }
    return out;
});

const changeMeta = {
    created: { badge: "+", cls: "badge-success" },
    modified: { badge: "~", cls: "badge-warning" },
    renamed: { badge: "→", cls: "badge-info" },
    deleted: { badge: "−", cls: "badge-error" },
} as const;

const splitPath = (path: string): { dir: string; base: string } => {
    const idx = path.lastIndexOf("/");
    return idx >= 0 ? { dir: `${path.slice(0, idx + 1)}`, base: path.slice(idx + 1) } : { dir: "", base: path };
};

const displayPath = (item: DeliverableFile): string =>
    item.repo && item.repo !== "." ? `${item.repo}/${item.path}` : item.path;

function open(item: DeliverableFile) {
    if (item.repo && item.mode) {
        ctx.ui.openWorkspaceDiff({
            repo: item.repo,
            mode: item.mode,
            file: item.path,
            ref: item.ref ?? undefined,
            deleted: item.change === "deleted",
        });
    } else if (item.abs) {
        ctx.ui.openWorkspaceFile(item.abs);
    }
}

const viaTitle = (tool: string | null): string => {
    const prefix = tr("工具写入", "Via tool");
    return `${prefix}${tool ? ` · ${tool}` : ""}`;
};
</script>

<template>
    <div v-if="files.length > 0" class="text-sm min-w-0">
        <div class="flex items-center gap-2 flex-wrap select-none mb-2">
            <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke-width="1.5"
                stroke="currentColor" class="w-4 h-4 opacity-60 shrink-0">
                <path stroke-linecap="round" stroke-linejoin="round"
                    d="M19.5 14.25v-2.625a3.375 3.375 0 00-3.375-3.375h-1.5A1.125 1.125 0 0113.5 7.125v-1.5a3.375 3.375 0 00-3.375-3.375H8.25m2.25 0H5.625c-.621 0-1.125.504-1.125 1.125v17.25c0 .621.504 1.125 1.125 1.125h12.75c.621 0 1.125-.504 1.125-1.125V11.25a9 9 0 00-9-9z" />
            </svg>
            <span class="text-xs font-medium opacity-70">{{ tr("本轮产出物", "Deliverables") }}</span>
            <div class="flex items-center gap-1">
                <span v-if="summary.created > 0" class="badge badge-success badge-sm font-mono">{{ summary.created }}+</span>
                <span v-if="summary.modified > 0" class="badge badge-warning badge-sm font-mono">{{ summary.modified }}~</span>
                <span v-if="summary.renamed > 0" class="badge badge-info badge-sm font-mono">{{ summary.renamed }}→</span>
                <span v-if="summary.deleted > 0" class="badge badge-error badge-sm font-mono">{{ summary.deleted }}−</span>
            </div>
        </div>
        <div class="grid grid-cols-2 md:grid-cols-4 gap-2">
            <div v-for="(item, i) in files" :key="`${item.change}-${i}`" role="button" tabindex="0"
                class="rounded-lg border border-base-300/60 bg-base-200 px-2.5 py-2 cursor-pointer hover:bg-base-200/80 hover:border-base-300 transition-colors focus:outline-none focus-visible:border-primary min-w-0"
                :title="viaTitle(item.tool)"
                @click="open(item)" @keydown.enter.prevent="open(item)" @keydown.space.prevent="open(item)">
                <div class="flex items-center gap-1.5 min-w-0">
                    <span class="badge badge-sm font-mono shrink-0" :class="changeMeta[item.change]?.cls ?? 'badge-ghost'">
                        {{ changeMeta[item.change]?.badge ?? "~" }}
                    </span>
                    <span class="font-mono text-xs font-semibold truncate"
                        :class="item.change === 'deleted' ? 'line-through opacity-60' : ''">
                        {{ splitPath(displayPath(item)).base }}
                    </span>
                    <svg v-if="item.repo && item.mode" xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24"
                        stroke-width="1.5" stroke="currentColor" class="w-3 h-3 opacity-40 shrink-0 ml-auto">
                        <path stroke-linecap="round" stroke-linejoin="round"
                            d="M2.25 12.75V12A2.25 2.25 0 014.5 9.75h15A2.25 2.25 0 0121.75 12v.75m-8.69-6.44l-2.12-2.12a1.5 1.5 0 00-1.061-.44H4.5A2.25 2.25 0 002.25 6v12a2.25 2.25 0 002.25 2.25h15A2.25 2.25 0 0021.75 18V9a2.25 2.25 0 00-2.25-2.25h-5.379a1.5 1.5 0 00-1.06.44z" />
                    </svg>
                </div>
                <div v-if="splitPath(displayPath(item)).dir || item.status || item.ref" class="flex items-center gap-1.5 mt-1 min-w-0">
                    <span class="font-mono text-[10px] opacity-40 truncate">{{ splitPath(displayPath(item)).dir }}</span>
                    <span v-if="item.status || item.ref" class="font-mono text-[10px] opacity-40 shrink-0 ml-auto">
                        {{ item.status }}{{ item.ref ? ` @${item.ref.slice(0, 7)}` : "" }}
                    </span>
                </div>
            </div>
        </div>
    </div>
</template>
