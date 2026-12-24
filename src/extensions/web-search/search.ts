import { PROVIDERS, type ProviderId, type SearchConfig } from "./config.js";

export const PROVIDER_LABEL: Record<ProviderId, string> = { tavily: "Tavily", keenable: "Keenable" };
export const DEFAULT_SEARCH_TIMEOUT_MS = 15_000;
export const MAX_RESULTS = 20;
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;

type Hit = { title: string; url: string; snippet: string };
export type SearchResult = Hit & { sources: ProviderId[] };
export type SearchError = { provider: ProviderId; message: string };
export type SearchReport = { results: SearchResult[]; errors: SearchError[]; providers: ProviderId[] };

class ProviderFailure extends Error {}
function responseError(status: number): string {
    if (status === 401 || status === 403) return "API key rejected";
    if (status === 402) return "Insufficient balance (402)";
    if (status === 429) return "Rate limited (429)";
    return `HTTP ${status}`;
}
function urlKey(raw: string): string | undefined {
    try {
        const url = new URL(raw);
        if (!["https:", "http:"].includes(url.protocol) || url.username || url.password) return undefined;
        url.hash = "";
        for (const key of [...url.searchParams.keys()]) {
            if (/^(utm_|fbclid$|gclid$)/i.test(key)) url.searchParams.delete(key);
        }
        return url.href;
    } catch { return undefined; }
}

function normalizeHits(value: unknown, textField: "content" | "snippet", maxResults: number): Hit[] {
    if (!value || typeof value !== "object" || !Array.isArray((value as { results?: unknown }).results))
        throw new ProviderFailure("Invalid search response");
    const hits: Hit[] = [];
    for (const entry of (value as { results: unknown[] }).results.slice(0, maxResults)) {
        if (!entry || typeof entry !== "object") continue;
        const row = entry as Record<string, unknown>;
        if (typeof row.url !== "string" || row.url.length > 4096 || !urlKey(row.url)) continue;
        hits.push({
            title: typeof row.title === "string" ? row.title.slice(0, 500) : row.url,
            url: row.url,
            snippet: typeof row[textField] === "string" ? row[textField].slice(0, 2000) : "",
        });
    }
    return hits;
}

/** The external service is not trusted to honor max_results. Bound bytes before JSON parsing. */
async function readResponse(response: Response): Promise<unknown> {
    if (!response.body) throw new ProviderFailure("Invalid search response");
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let bytes = 0;
    try {
        while (true) {
            const next = await reader.read();
            if (next.done) break;
            bytes += next.value.byteLength;
            if (bytes > MAX_RESPONSE_BYTES) {
                void reader.cancel().catch(() => {});
                throw new ProviderFailure("Search response too large");
            }
            chunks.push(next.value);
        }
    } finally { reader.releaseLock(); }
    try { return JSON.parse(Buffer.concat(chunks, bytes).toString("utf8")); }
    catch { throw new ProviderFailure("Invalid search response"); }
}

async function searchProvider(provider: ProviderId, config: SearchConfig, query: string, maxResults: number,
    userSignal: AbortSignal | undefined, timeoutMs: number): Promise<Hit[]> {
    const timeout = AbortSignal.timeout(timeoutMs);
    const signal = userSignal ? AbortSignal.any([userSignal, timeout]) : timeout;
    const keys = config.apiKeys[provider];
    const key = keys[Math.floor(Math.random() * keys.length)]!;
    const endpoint = provider === "tavily" ? "https://api.tavily.com/search" : "https://api.keenable.ai/v1/search";
    const body = provider === "tavily"
        ? { query, max_results: maxResults, search_depth: "basic", include_answer: false }
        : { query, max_results: maxResults, mode: config.keenableMode };
    try {
        const response = await fetch(endpoint, {
            method: "POST", redirect: "error", signal,
            headers: { "Content-Type": "application/json", ...(provider === "tavily"
                ? { Authorization: `Bearer ${key}` } : { "X-API-Key": key }) },
            body: JSON.stringify(body),
        });
        if (!response.ok) {
            void response.body?.cancel().catch(() => {});
            throw new ProviderFailure(responseError(response.status));
        }
        return normalizeHits(await readResponse(response), provider === "tavily" ? "content" : "snippet", maxResults);
    } catch (error) {
        if (error instanceof ProviderFailure) throw error;
        throw new ProviderFailure(timeout.aborted ? "Search timed out" : userSignal?.aborted ? "Search cancelled" : "Search request failed");
    }
}

/** Round-robin by provider's original rank, merging all sources before trimming to the requested total. */
function mergeHits(batches: Array<{ provider: ProviderId; hits: Hit[] }>, maxResults: number): SearchResult[] {
    const merged = new Map<string, SearchResult>();
    for (let rank = 0; rank < maxResults; rank++) {
        for (const { provider, hits } of batches) {
            const hit = hits[rank];
            if (!hit) continue;
            const key = urlKey(hit.url)!;
            const existing = merged.get(key);
            if (existing) {
                if (!existing.sources.includes(provider)) existing.sources.push(provider);
            } else merged.set(key, { ...hit, sources: [provider] });
        }
    }
    return [...merged.values()].slice(0, maxResults);
}

export async function searchWeb(config: SearchConfig, query: string, maxResults: number,
    userSignal?: AbortSignal, timeoutMs = DEFAULT_SEARCH_TIMEOUT_MS): Promise<SearchReport> {
    const providers = config.mode === "mixed" ? [...PROVIDERS] : [config.mode];
    // A missing selected key is a settings error, not permission to fall back to another provider.
    const missing = providers.filter(provider => !config.apiKeys[provider].length);
    if (missing.length) throw new Error(`Configure API keys in the web-search extension settings: ${missing.map(provider => PROVIDER_LABEL[provider]).join(", ")}`);
    const settled = await Promise.allSettled(providers.map(provider => searchProvider(provider, config, query, maxResults, userSignal, timeoutMs)));
    const batches: Array<{ provider: ProviderId; hits: Hit[] }> = [];
    const errors: SearchError[] = [];
    settled.forEach((result, index) => {
        const provider = providers[index]!;
        if (result.status === "fulfilled") batches.push({ provider, hits: result.value });
        else errors.push({ provider, message: result.reason instanceof ProviderFailure ? result.reason.message : "Search request failed" });
    });
    if (!batches.length && !userSignal?.aborted) throw new Error(errors.map(e => `${PROVIDER_LABEL[e.provider]}: ${e.message}`).join("; "));
    return { results: mergeHits(batches, maxResults), errors, providers };
}
