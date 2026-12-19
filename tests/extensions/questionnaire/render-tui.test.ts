import { describe, expect, it } from "vitest";
import { renderQuestionnaireToA2UI } from "@/extensions/questionnaire/render.js";

describe("questionnaire render module", () => {
    it("renderQuestionnaireToA2UI 把传入的 surfaceId 写进 createSurface 并输出 submit 事件", () => {
        const a2ui = renderQuestionnaireToA2UI(
            {
                title: "测试问卷",
                questions: [{ id: "q1", type: "single", text: "请选择", options: [{ label: "A", value: "a" }] }],
            },
            "surface-abc",
        );

        expect(a2ui).toContain("dev.seedcode/basic");
        expect(a2ui).toContain('"version":"v1.0"');
        expect(a2ui).not.toContain("v0.9");
        expect(a2ui).toContain("questionnaire.submit");
        expect(a2ui).toContain(`"surfaceId":"surface-abc"`);
    });
});
