import type { FamiliarStatePayload } from "../types.js";

/** Only an existing healthy dedicated session may be opened directly. */
export function getExistingFamiliarRoute(data: FamiliarStatePayload | null): string | undefined {
    if (!data?.initialized || data.boundAgentMissing || data.needsModel || !data.sessionExists
        || !data.config.sessionId || data.legacyBinding) return undefined;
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
            needsModel: previous.needsModel,
            legacyBinding: previous.legacyBinding,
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
