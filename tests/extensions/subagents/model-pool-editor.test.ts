import { expect, it } from "vitest";
import { newPoolRow, selectRowModel, serializeRows, choicesFor, removeTag, resetDescription, firstIncompleteRow } from "@/extensions/subagents/ui-src/model-pool-editor.js";

it("keeps independent blank rows, excludes occupied IDs and preserves row metadata on replacement and removal", () => {
    const a = newPoolRow(), b = newPoolRow();
    expect(a.rowKey).not.toBe(b.rowKey);
    expect(a).toMatchObject({ model: "", enabled: true, tags: [] });
    const first = selectRowModel(a, "p/a");
    const second = selectRowModel({ ...b, alias: "dev", enabled: false, tags: ["coding"] }, "p/x/y");
    expect(firstIncompleteRow([first, b])).toBe(2);
    const groups = [{ provider: "p", models: [{ id: "a", name: "A" }, { id: "x/y", name: "Nested" }] }];
    expect(choicesFor(second, [first, second], groups)).toEqual([{ provider: "p", models: [{ id: "x/y", name: "Nested" }] }]);
    const changed = selectRowModel(second, "q/a");
    expect(changed.rowKey).toBe(b.rowKey);
    expect(serializeRows([changed])).toEqual([{ provider: "q", model: "a", enabled: false, alias: "dev", tags: ["coding"] }]);
});

it("deletes shared references and resets just one built-in description", () => {
    const draft = { autoSelectModel: true, customTags: [{ id: "doc", name: "文档" }], tagDescriptionOverrides: { coding: "代码", quick: "简短" },
        modelPool: [{ ...newPoolRow(), tags: ["coding", "doc"] }, { ...newPoolRow(), tags: ["doc"] }] };
    removeTag(draft, "doc");
    resetDescription(draft, "coding");
    expect(draft.customTags).toEqual([]);
    expect(draft.modelPool.map(row => row.tags)).toEqual([["coding"], []]);
    expect(draft.tagDescriptionOverrides).toEqual({ quick: "简短" });
});
