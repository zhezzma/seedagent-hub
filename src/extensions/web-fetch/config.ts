import type { ExtensionContext } from "@seedagent/sdk";

export type FetchMode = "direct" | "proxy";
export type FetchConfig = { mode: FetchMode; allowPrivateNetwork: boolean; proxyUrl: string | null };
export type SettingsPayload = {
    mode: FetchMode; allowPrivateNetwork: boolean; hasProxy: boolean; proxyAddress: string; canEdit: boolean;
};
export type Credentials = Pick<ExtensionContext["host"]["credentials"], "readJson" | "writeJson">;
export const CONFIG_FILE = "config.json";
export class InvalidFetchSettings extends Error {}
export const defaultConfig = (): FetchConfig => ({ mode: "direct", allowPrivateNetwork: false, proxyUrl: null });

function record(value: unknown): Record<string, unknown> {
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new InvalidFetchSettings("Invalid web-fetch settings");
    return value as Record<string, unknown>;
}
function proxyUrl(value: unknown): string | null {
    if (value === null) return null;
    if (typeof value !== "string" || value.length > 2048 || /[\r\n\u0000]/.test(value)) throw new InvalidFetchSettings("Invalid proxy URL");
    try {
        const url = new URL(value.trim());
        if (!["http:", "https:"].includes(url.protocol) || !url.hostname || url.pathname !== "/" || url.search || url.hash)
            throw new Error();
        // Verify percent encoded proxy credentials are decodable. Do not echo them.
        decodeURIComponent(url.username); decodeURIComponent(url.password);
        return url.href;
    } catch { throw new InvalidFetchSettings("Proxy must be an HTTP or HTTPS server URL (no path, query or fragment)"); }
}
function validate(value: unknown): FetchConfig {
    const raw = record(value);
    if (raw.mode !== "direct" && raw.mode !== "proxy") throw new InvalidFetchSettings("Invalid connection mode");
    if (typeof raw.allowPrivateNetwork !== "boolean") throw new InvalidFetchSettings("Invalid private-network setting");
    const proxy = proxyUrl(raw.proxyUrl);
    if (raw.mode === "proxy" && (!proxy || raw.allowPrivateNetwork))
        throw new InvalidFetchSettings("Proxy mode requires a proxy URL and does not allow private targets");
    return { mode: raw.mode, allowPrivateNetwork: raw.allowPrivateNetwork, proxyUrl: proxy };
}
export function readConfig(credentials: Credentials): FetchConfig {
    const raw = credentials.readJson(CONFIG_FILE);
    return raw === undefined ? defaultConfig() : validate(raw);
}
export function updateConfig(current: FetchConfig, input: unknown): FetchConfig {
    const patch = record(input);
    return validate({ mode: patch.mode, allowPrivateNetwork: patch.allowPrivateNetwork,
        proxyUrl: patch.proxyUrl === undefined ? current.proxyUrl : patch.proxyUrl });
}
export function settingsPayload(config: FetchConfig, canEdit: boolean): SettingsPayload {
    return { mode: config.mode, allowPrivateNetwork: config.allowPrivateNetwork, hasProxy: !!config.proxyUrl,
        proxyAddress: config.proxyUrl ? new URL(config.proxyUrl).origin : "", canEdit };
}
