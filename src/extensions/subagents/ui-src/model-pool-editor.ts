import { splitModelId } from "@seedagent/sdk/ui";
import type { BuiltinId, PoolCatalog, PoolEntry, PoolSettings } from "../model-pool-types";

export type PoolDraftRow = PoolEntry & { rowKey: number };
export type PoolDraft = Omit<PoolSettings, "modelPool"> & { modelPool: PoolDraftRow[] };
let nextKey = 0;

export function newPoolRow(entry?: PoolEntry): PoolDraftRow {
    return { provider: "", model: "", enabled: true, tags: [], ...entry, rowKey: ++nextKey };
}

export function selectRowModel(row: PoolDraftRow, ref: string): PoolDraftRow {
    const selected = splitModelId(ref);
    return selected ? { ...row, ...selected } : row;
}

export function choicesFor(row: PoolDraftRow, rows: PoolDraftRow[], groups: PoolCatalog["modelGroups"]) {
    const taken = new Set(rows.filter(other => other.rowKey !== row.rowKey).map(other => `${other.provider}/${other.model}`));
    return groups.map(({ provider, models }) => ({
        provider, models: models.filter(model => !taken.has(`${provider}/${model.id}`)),
    })).filter(group => group.models.length);
}

/** 1-based for the error message; zero means ready to save. */
export function firstIncompleteRow(rows: readonly PoolDraftRow[]): number {
    return rows.findIndex(row => !row.provider || !row.model) + 1;
}

export function serializeRows(rows: readonly PoolDraftRow[]): PoolEntry[] {
    return rows.map(({ rowKey, ...entry }) => entry);
}

export function removeTag(draft: PoolDraft, id: string) {
    draft.customTags = draft.customTags.filter(tag => tag.id !== id);
    for (const row of draft.modelPool) row.tags = row.tags.filter(tag => tag !== id);
}

export function resetDescription(draft: PoolDraft, id: BuiltinId) {
    delete draft.tagDescriptionOverrides[id];
}
