import { describe, expect, it } from "vitest";
import { activate } from "@/extensions/mattpocock-skills/index.js";
import { createMockExtensionContext } from "../../helpers/mock-ctx.js";

function setup() {
    const ctx = createMockExtensionContext({
        id: "mattpocock-skills",
        overrides: {
            sessions: {
                readAgentId: async () => "agent-1",
            },
            host: {
                contracts: {
                    getInteractiveTools: async () => ({
                        ask_question: "提问",
                        show_questionnaire: "问卷",
                    }),
                    toolsForCapability: (cap: string, opts?: { availableToolNames?: Set<string> }) => {
                        if (cap === "delegation") return opts?.availableToolNames?.has("subagent") ? ["subagent"] : [];
                        return [];
                    },
                },
            },
        },
    });
    const activation = activate(ctx);
    const mapping = activation.extension.sections?.[0];
    if (!mapping) throw new Error("mattpocock-skills 缺少交互提问映射 section");
    return mapping;
}

describe("mattpocock-skills 交互提问工具映射 section", () => {
    it("section key 与 tag:false（原文直出，不加 <key> 包裹）", () => {
        const mapping = setup();
        expect(mapping.key).toBe("mattpocock-question-tools");
        expect(mapping.tag).toBe(false);
    });

    it("交互工具契约中仅提及当前实际在场的工具（不提及已禁用工具）", async () => {
        const mapping = setup();
        const renderWithTools = (tools: Array<{ name: string }>) =>
            mapping.render({ agent: { tools }, read: {} } as never, {} as never);

        const both = await renderWithTools([{ name: "ask_question" }, { name: "show_questionnaire" }]);
        expect(both).toContain("ask_question");
        expect(both).toContain("show_questionnaire");
        expect(both).toContain("grilling");
        expect(both).toContain("to-questionnaire");

        const onlyQuestion = await renderWithTools([{ name: "ask_question" }]);
        expect(onlyQuestion).toContain("ask_question");
        expect(onlyQuestion).not.toContain("show_questionnaire");

        const onlyQuestionnaire = await renderWithTools([{ name: "show_questionnaire" }]);
        expect(onlyQuestionnaire).toContain("show_questionnaire");
        expect(onlyQuestionnaire).not.toContain("ask_question");
    });

    it("交互工具均不在场时不注入（undefined 省略，不空喊）", async () => {
        const mapping = setup();
        const text = await mapping.render({ agent: { tools: [{ name: "read" }, { name: "bash" }] }, read: {} } as never, {} as never);
        expect(text).toBeUndefined();
    });
});
