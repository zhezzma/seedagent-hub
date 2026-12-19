import { describe, expect, it } from "vitest";
import { renderQuestionToA2UI } from "@/extensions/question/render.js";

describe("question render module", () => {
    it("renderQuestionToA2UI 把传入的 surfaceId 写进 createSurface 并输出 submit 事件", () => {
        const a2ui = renderQuestionToA2UI(
            { question: "选哪个？", options: [{ label: "A", value: "a" }] },
            "surface-xyz",
        );

        expect(a2ui).toContain("dev.seedcode/basic");
        expect(a2ui).toContain('"version":"v1.0"');
        expect(a2ui).not.toContain("v0.9");
        expect(a2ui).toContain("question.submit");
        expect(a2ui).toContain(`"surfaceId":"surface-xyz"`);
        // B-07 回归：TextField 使用 a2ui v0.9+ variant 字段而非旧 textFieldType
        expect(a2ui).toContain(`"variant":"shortText"`);
        expect(a2ui).not.toContain("textFieldType");
    });
});
