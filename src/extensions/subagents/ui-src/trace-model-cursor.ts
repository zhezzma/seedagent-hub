export interface TraceModelCursor {
    cursor: number;
    ref: string;
}

/** `provider/model` of the newest assistant message: "" when that message carries no model, undefined when there is none. */
export function latestAssistantRef(entries: readonly unknown[]): string | undefined {
    for (let i = entries.length - 1; i >= 0; i--) {
        const msg = (entries[i] as { message?: { role?: string; provider?: string; model?: string } } | null)?.message;
        if (msg?.role !== "assistant") continue;
        return msg.provider && msg.model ? `${msg.provider}/${msg.model}` : "";
    }
    return undefined;
}

/**
 * Mirrors the cursor invariants of the host trace drawer (ExtensionTraceDrawer.vue), so the header
 * names the model of the newest assistant message the drawer is showing. A reload (`reset`) replaces.
 * A pushed delta or a later page, even one that starts at zero, only appends its unseen suffix: gaps,
 * stale or duplicate pushes and totals that moved without new entries leave it untouched, and a
 * shrunken total is left to the reload the host issues next.
 */
export function advanceTraceModelCursor(
    seen: TraceModelCursor | undefined,
    offset: number,
    entries: readonly unknown[],
    total?: number,
    reset = false,
): TraceModelCursor | undefined {
    const end = typeof total === "number" ? total : offset + entries.length;
    if (reset || !seen) {
        if (!reset && offset > 0) return undefined;
        return { cursor: end, ref: latestAssistantRef(entries) ?? "" };
    }
    if (offset > seen.cursor || end <= seen.cursor) return seen;
    const fresh = entries.slice(Math.max(0, seen.cursor - offset));
    if (!fresh.length) return seen;
    return { cursor: Math.max(seen.cursor, end), ref: latestAssistantRef(fresh) ?? seen.ref };
}
