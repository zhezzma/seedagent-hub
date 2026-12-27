export type FeedReadImage = { sourceUrl: string; contentType: string; base64: string };

export interface FeedSettings {
    interests: string;
    researchPrompt: string;
    enabled: boolean;
    times: string[];
    timeZone: string;
    maxPosts: number;
    agentId: string | null;
    /** Optional Feed session model as "provider/modelId"; null follows the Agent default. */
    model: string | null;
}
export interface FeedState extends FeedSettings {
    version: number;
    scheduleId: string;
    sessionId: string | null;
    nextRunAt: number | null;
    lastSuccessAt: number | null;
    coverageStartAt: number | null;
}
export type RunStatus = "claimed" | "running" | "success" | "no-results" | "partial" | "failed" | "cancelled";
export interface FeedRun {
    id: string;
    status: RunStatus;
    trigger: "manual" | "scheduled";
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
}
export interface FeedPost {
    id: string;
    title: string;
    summary: string;
    reason: string;
    url: string;
    source: string;
    publishedAt: number | null;
    dateOnly: boolean;
    collectedAt: number;
    favorite: boolean;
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
    kind: "news" | "reference";
    proof: { quote: string }[];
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
    kind: FeedCandidate["kind"];
}
export interface VerifiedSubmission {
    coverage: FeedSubmission["coverage"];
    message?: string;
    candidates: VerifiedCandidate[];
    rejected: number;
}
