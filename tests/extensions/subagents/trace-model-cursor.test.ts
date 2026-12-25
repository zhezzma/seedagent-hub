import { expect, it } from "vitest";
import { advanceTraceModelCursor, latestAssistantRef } from "@/extensions/subagents/ui-src/trace-model-cursor.js";

const assistant = (model: string, provider = "p") => ({ kind: "entry", type: "message", message: { role: "assistant", provider, model } });
const other = { kind: "entry", type: "message", message: { role: "user", content: "hi" } };

it("names the model of the newest assistant message and never infers from history without one", () => {
    expect(latestAssistantRef([other, assistant("a"), other, assistant("b")])).toBe("p/b");
    expect(latestAssistantRef([assistant("a"), { message: { role: "assistant", content: "no model metadata" } }])).toBe("");
    expect(latestAssistantRef([other])).toBeUndefined();
});

it("mirrors the host drawer cursor: replace on reload, append only the fresh suffix, never jump or truncate", () => {
    const initial = advanceTraceModelCursor(undefined, 0, [other, assistant("a"), other], 3)!;
    expect(initial).toEqual({ cursor: 3, ref: "p/a" });
    // overlapping stream delta: only the unseen suffix counts
    expect(advanceTraceModelCursor(initial, 1, [other, other, assistant("b"), other], 5)).toEqual({ cursor: 5, ref: "p/b" });
    // stale or duplicate push
    expect(advanceTraceModelCursor(initial, 1, [assistant("b")], 2)).toBe(initial);
    // gap: the host ignores it until realigned
    expect(advanceTraceModelCursor(initial, 5, [assistant("b")], 6)).toBe(initial);
    // tool-only delta keeps the last assistant model
    expect(advanceTraceModelCursor(initial, 3, [other], 4)).toEqual({ cursor: 4, ref: "p/a" });
});

it("follows the host reload after the server shrinks the list (compaction)", () => {
    const before = { cursor: 40, ref: "p/a" };
    // the shrink signal itself is ignored, exactly like the host, which then reloads from 0
    expect(advanceTraceModelCursor(before, 40, [assistant("b")], 6)).toBe(before);
    // that reload replaces everything, so a model switched after compaction shows up at once
    expect(advanceTraceModelCursor(before, 0, [other, assistant("b")], 2, true)).toEqual({ cursor: 2, ref: "p/b" });
    // including when the compacted list is still longer than anything seen before
    expect(advanceTraceModelCursor(before, 0, [...Array.from({ length: 60 }, () => other), assistant("c")], 61, true))
        .toEqual({ cursor: 61, ref: "p/c" });
    // an incremental response that reports a shrunken total is dropped the same way
    expect(advanceTraceModelCursor(before, 40, [other], 12)).toBe(before);
});

it("tells a reload from a pushed delta that starts at zero, and waits for entries a push did not carry", () => {
    const shown = { cursor: 3, ref: "p/a" };
    // a pushed delta from zero only appends what is new: stale or overlapping pushes never move it
    expect(advanceTraceModelCursor(shown, 0, [assistant("b")], 1)).toBe(shown);
    expect(advanceTraceModelCursor(shown, 0, [other, other, other, assistant("c")], 4)).toEqual({ cursor: 4, ref: "p/c" });
    // a push that only advances the total leaves the cursor alone, so the page that brings the entries still counts
    expect(advanceTraceModelCursor(shown, 3, [], 5)).toBe(shown);
    expect(advanceTraceModelCursor(shown, 3, [other, assistant("c")], 5)).toEqual({ cursor: 5, ref: "p/c" });
    // before the first load only a delta from zero has anything to append to
    expect(advanceTraceModelCursor(undefined, 0, [assistant("a")], 1)).toEqual({ cursor: 1, ref: "p/a" });
    expect(advanceTraceModelCursor(undefined, 4, [assistant("a")], 5)).toBeUndefined();
});
