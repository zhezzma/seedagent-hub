import type { ModelGroupOption } from "../../shared/model-selection.js";

export interface PoolEntry {
    provider: string;
    model: string;
    enabled: boolean;
    alias?: string;
    tags: string[];
}

export type PoolMention = Pick<PoolEntry, "provider" | "model" | "alias">;
export type BuiltinId = "quick" | "coding" | "reasoning";
export interface TaskTag { id: string; name: string; description?: string }
export interface PoolSettings {
    autoSelectModel: boolean;
    modelPool: PoolEntry[];
    customTags: TaskTag[];
    tagDescriptionOverrides: Partial<Record<BuiltinId, string>>;
}
export interface PoolCatalog {
    modelGroups: ModelGroupOption[];
    unavailableGroups: ModelGroupOption[];
    builtinTags: (Required<TaskTag> & { id: BuiltinId })[];
}
