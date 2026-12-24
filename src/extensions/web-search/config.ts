import type { ExtensionContext } from "@seedagent/sdk";

export const PROVIDERS = ["tavily", "keenable"] as const;
export type ProviderId = typeof PROVIDERS[number];
export type SearchMode = ProviderId | "mixed";
export type KeenableMode = "pro" | "realtime";
export type SearchConfig = {
    mode: SearchMode;
    keenableMode: KeenableMode;
    apiKeys: Record<ProviderId, string[]>;
};
export type SettingsPayload = {
    mode: SearchMode;
    keenableMode: KeenableMode;
    keyCounts: Record<ProviderId, number>;
    canEdit: boolean;
};
export type Credentials = Pick<ExtensionContext["host"]["credentials"], "readJson" | "writeJson">;
export const CONFIG_FILE = "config.json";

export class InvalidSearchSettings extends Error {}

function record(value: unknown): Record<string, unknown> {
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new InvalidSearchSettings("Invalid web-search settings");
    return value as Record<string, unknown>;
}

function searchMode(value: unknown): SearchMode {
    if (value === "tavily" || value === "keenable" || value === "mixed") return value;
    throw new InvalidSearchSettings("Invalid search mode");
}
function keenableMode(value: unknown): KeenableMode {
    if (value === "pro" || value === "realtime") return value;
    throw new InvalidSearchSettings("Invalid Keenable mode");
}

function validateKeys(keys: unknown): string[] {
    if (!Array.isArray(keys) || keys.length > 20 || keys.some(key =>
        typeof key !== "string" || !/^[\x21-\x7e]{1,2048}$/.test(key) || key.includes(":")
    )) throw new InvalidSearchSettings("Invalid API key list");
    return [...new Set<string>(keys)];
}

export function readConfig(credentials: Credentials): SearchConfig {
    const raw = credentials.readJson(CONFIG_FILE);
    if (raw === undefined) return { mode: "tavily", keenableMode: "pro", apiKeys: { tavily: [], keenable: [] } };
    const data = record(raw);
    const keys = record(data.apiKeys);
    return { mode: searchMode(data.mode), keenableMode: keenableMode(data.keenableMode),
        apiKeys: { tavily: validateKeys(keys.tavily), keenable: validateKeys(keys.keenable) } };
}

export function settingsPayload(config: SearchConfig, canEdit:boolean): SettingsPayload {
    return { mode: config.mode, keenableMode: config.keenableMode, canEdit,
        keyCounts: { tavily: config.apiKeys.tavily.length, keenable: config.apiKeys.keenable.length } };
}

/** Blank/omitted input never replaces a stored key. Explicit null clears a provider. */
export function updateConfig(current: SearchConfig, input: unknown): SearchConfig {
    const data = record(input);
    const apiKeys = { ...current.apiKeys };
    if (data.apiKeys !== undefined) {
        const patch = record(data.apiKeys);
        if (Object.keys(patch).some(key => !PROVIDERS.includes(key as ProviderId))) throw new InvalidSearchSettings("Invalid provider");
        for (const provider of PROVIDERS) {
            const value = patch[provider];
            if (value === undefined) continue;
            if (value === null) { apiKeys[provider] = []; continue; }
            if (typeof value !== "string" || value.length > 41_000) throw new InvalidSearchSettings("Invalid API key list");
            const keys = validateKeys(value.split(/[:\r\n]+/).map(key => key.trim()).filter(Boolean));
            if (!keys.length) throw new InvalidSearchSettings("Use explicit clear to remove API keys");
            apiKeys[provider] = keys;
        }
    }
    return { mode: searchMode(data.mode), keenableMode: keenableMode(data.keenableMode), apiKeys };
}
