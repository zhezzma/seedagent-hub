import type { FamiliarStatePayload } from "../types.js";

/** Existing healthy session only: pending retirement must run through ensure() to retry cleanup. */
export function getExistingFamiliarRoute(data: FamiliarStatePayload | null): string | undefined {
    if (!data?.initialized || data.boundAgentMissing || !data.sessionExists
        || !data.config.sessionId || data.config.pendingRetirement) return undefined;
    return `/chat/${encodeURIComponent(data.config.sessionId)}`;
}

/** Config and activity state have independent monotonically increasing versions.
 * HTTP fetches and extension broadcasts can arrive in either order. */
export function mergeFamiliarState(previous: FamiliarStatePayload | null, incoming: FamiliarStatePayload): FamiliarStatePayload {
    if (!previous) return incoming;
    const oldConfig = incoming.config.updatedAt < previous.config.updatedAt;
    const sameConfig = incoming.config.updatedAt === previous.config.updatedAt;
    const config = oldConfig || sameConfig ? previous.config : incoming.config;
    const oldActivities = incoming.rev <= previous.rev;
    const sameAgent = previous.config.boundAgentId === config.boundAgentId;
    return {
        ...incoming,
        config,
        ...(oldConfig ? {
            initialized: previous.initialized,
            sessionExists: previous.sessionExists,
            boundAgentMissing: previous.boundAgentMissing,
            agents: previous.agents,
            rebound: undefined,
        } : {}),
        ...(oldActivities ? {
            rev: previous.rev,
            activities: previous.activities,
            counts: previous.counts,
        } : {}),
        memory: oldConfig ? previous.memory : incoming.memory ?? previous.memory,
        capabilities: oldConfig ? previous.capabilities : incoming.capabilities ?? (sameAgent ? previous.capabilities : undefined),
    };
}
