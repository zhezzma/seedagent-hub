import { EXTENSION_EVENT_PREFIX } from "@seedagent/sdk";
import { isRecord } from "./record.js";

export type BackgroundWorkStatus = "working" | "idle" | "completed" | "error" | "aborted";
export type BackgroundWorkState = { conversationId: string; status: BackgroundWorkStatus };

const statuses = new Set<string>(["working", "idle", "completed", "error", "aborted"]);

/** Optional common payload of an existing extension-owned session event.
 * IDs are conversation IDs scoped to the parent session carrying the event. */
export function readBackgroundWorkEvent(event: { event: string; data: unknown }): ReadonlyMap<string, BackgroundWorkStatus> | undefined {
    if (!event.event.startsWith(EXTENSION_EVENT_PREFIX) || !isRecord(event.data) || !Array.isArray(event.data.backgroundWork)) return undefined;
    const states = new Map<string, BackgroundWorkStatus>();
    for (const item of event.data.backgroundWork) {
        if (isRecord(item) && typeof item.conversationId === "string" && item.conversationId && typeof item.status === "string" && statuses.has(item.status)) {
            states.set(item.conversationId, item.status as BackgroundWorkStatus);
        }
    }
    return states;
}
