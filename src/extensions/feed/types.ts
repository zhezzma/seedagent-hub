export type FeedReadImage = { sourceUrl: string; contentType: string; base64: string };

/** Canonical identity for an already validated URL, shared by source UI and backend. */
export function canonicalSourceUrl(url: URL): string {
    const tracking = /^(utm_.+|fbclid|gclid|dclid|msclkid|mc_cid|mc_eid|_ga|ref_src)$/i;
    url.hash = "";
    for (const name of [...url.searchParams.keys()]) if (tracking.test(name)) url.searchParams.delete(name);
    url.searchParams.sort();
    return url.href;
}

export type SourceMode = { kind: "rss"; instruction?: never } | { kind: "ai"; instruction: string };
export function isSourceMode(value: { kind?: unknown; instruction?: unknown }): value is SourceMode {
    return value?.kind === "rss" ? !("instruction" in value) :
        value?.kind === "ai" && typeof value.instruction === "string" && value.instruction.length <= 2000 && !!value.instruction.trim();
}
export type FeedSource = {
    id: string;
    name: string;
    target: string;
    enabled: boolean;
    lastSuccessAt: number | null;
} & SourceMode;

/** Bounded, untrusted text and real links from a single read of an AI source. */
export interface SourcePage {
    sourceId: string;
    url: string;
    sections: { text: string; links: string[] }[];
    truncated: boolean;
}
export const pageKey = (page: SourcePage) => "page/" + page.sourceId;
export interface SourceItem {
    sourceId: string;
    /** Original RSS/Atom feed URL, to distinguish syndicated links from publisher entries. */
    feedUrl?: string;
    id: string;
    url: string;
    title: string;
    text: string;
    publishedAt: number;
    eventKey: string;
    eventRevision?: string;
    kind: "news" | "technical";
}
export const sourceItemKey=(item:Pick<SourceItem,"sourceId"|"id">)=>item.sourceId+":"+item.id;
export interface SourceBatch { items: SourceItem[]; pages: SourcePage[]; successfulSourceIds: string[]; failed: number; }
export const MAX_RESEARCH_TIMEOUT_MINUTES = Math.floor(2_147_483_647 / 60_000); // Node timer limit
// Include 12 page instructions (up to 2000 characters each) and JSON escaping.
export const FEED_MAX_JSON_BYTES = 560 * 1024;
export interface FeedSettings {
    sources: FeedSource[];
    interests: string;
    autoFocus: boolean;
    researchPrompt: string;
    enabled: boolean;
    times: string[];
    timeZone: string;
    maxPosts: number;
    researchTimeoutMinutes: number;
    agentId: string | null;
    /** Optional Feed session model as "provider/modelId"; null follows the Agent default. */
    model: string | null;
    /** Agents excluded from automatic focus capture; empty means every Agent. */
    focusExcludedAgents: string[];
}
/** Eligibility to wake, not permission to search without an actual topic. */
export const hasFeedInput=(s:FeedSettings)=>s.autoFocus||!!s.interests.trim()||s.sources.some(source=>source.enabled);
export interface FeedState extends FeedSettings {
    version: number;
    scheduleId: string;
    sessionId: string | null;
    nextRunAt: number | null;
    lastSuccessAt: number | null;
}
export type RunStatus = "claimed" | "running" | "success" | "no-results" | "partial" | "failed" | "cancelled";
export interface FeedRun {
    id: string;
    status: RunStatus;
    trigger: "manual" | "scheduled" | "recommend";
    startedAt: number;
    finishedAt: number | null;
    publishedCount: number;
    message?: string;
}
export interface FeedClaim extends FeedRun {
    version: number;
    scheduleId: string;
    agentId: string;
    sessionId: string;
    originalRunAt: number | null;
    stagedSubmissionId?: number;
    sourceBatch?: SourceBatch;
    recommendationKey?: string;
    recommendations?: FeedSource[];
}
export type FeedKind = "news" | "technical" | "observation" | "resource";
export interface FeedPost {
    id: string;
    kind: FeedKind;
    title: string;
    summary: string;
    reason: string;
    url: string;
    source: string;
    publishedAt: number | null;
    dateOnly: boolean;
    collectedAt: number;
    favorite: boolean;
    tags?: string[];
    images?: { credit?: string }[];
}
export interface FeedCandidate {
    title: string;
    summary: string;
    reason: string;
    source: string;
    url: string;
    publishedAt?: string | null;
    dateQuote?: string;
    eventKey: string;
    eventRevision?: string;
    kind: FeedKind;
    sourceItemId?: string;
    proof: { quote: string }[];
    tags?: string[];
    /** Chosen by the research Agent in its session; downloaded in order by the feed. */
    imageUrls?: string[];
}
export interface FeedSubmission {
    coverage: "complete" | "partial" | "failed";
    message?: string;
    candidates: FeedCandidate[];
}
export interface VerifiedCandidate extends Omit<FeedPost, "id" | "collectedAt" | "favorite" | "images"> {
    images?: FeedReadImage[];
    canonicalUrl: string;
    eventKey: string;
    eventRevision: string | null;
    fingerprint: string;
}
export interface VerifiedSubmission {
    coverage: FeedSubmission["coverage"];
    message?: string;
    candidates: VerifiedCandidate[];
    rejected: number;
    sourcesResearched?: boolean;
    recommendations?: FeedSource[];
}
