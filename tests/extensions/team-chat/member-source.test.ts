import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { buildMemberSource, type MemberDraft } from "@/extensions/team-chat/ui-src/member-source.js";
import { validateGroupName, validateMemberDraft } from "@/extensions/team-chat/ui-src/group-validation.js";

function baseDraft(overrides: Partial<MemberDraft> = {}): MemberDraft {
    return {
        type: "inline",
        name: "架构师",
        description: "",
        agentId: "",
        systemPrompt: "你是架构师",
        persistent: false,
        provider: "",
        model: "",
        thinkingLevel: "",
        disabledTools: [],
        skillsType: "inherit",
        disabledSkills: [],
        extensionsMode: "inherit",
        extensions: [],
        ...overrides,
    };
}

describe("team-chat member-source", () => {
    it("agent 成员返回 agent source", () => {
        expect(buildMemberSource(baseDraft({ type: "agent", agentId: "coder" }))).toEqual({
            type: "agent",
            agentId: "coder",
        });
    });

    it("inline 成员 skillsType=inherit 时省略 skills 字段", () => {
        const src = buildMemberSource(baseDraft({ skillsType: "inherit", disabledSkills: ["ignored"] }));
        expect(src).toEqual({
            type: "inline",
            systemPrompt: "你是架构师",
        });
        expect("skills" in src).toBe(false);
    });

    it("inline 成员 skillsType=none 时输出 { type: 'none' }", () => {
        const src = buildMemberSource(baseDraft({ skillsType: "none" }));
        expect(src).toEqual({
            type: "inline",
            systemPrompt: "你是架构师",
            skills: { type: "none" },
        });
    });

    it("inline 成员 skillsType=custom 时输出 disabledSkills 并克隆数组", () => {
        const disabledSkills = ["skill-a", "skill-b"];
        const src = buildMemberSource(
            baseDraft({
                provider: "openai",
                model: "gpt-5",
                thinkingLevel: "high",
                disabledTools: ["bash"],
                skillsType: "custom",
                disabledSkills,
                extensionsMode: "custom",
                extensions: ["web-search"],
            }),
        );
        expect(src).toEqual({
            type: "inline",
            systemPrompt: "你是架构师",
            provider: "openai",
            model: "gpt-5",
            thinkingLevel: "high",
            disabledTools: ["bash"],
            skills: { type: "custom", disabledSkills: ["skill-a", "skill-b"] },
            extensions: ["web-search"],
        });
        if (src.type === "inline" && src.skills?.type === "custom") {
            expect(src.skills.disabledSkills).not.toBe(disabledSkills);
        }
    });

    it("inline 成员 extensionsMode=custom 空选输出 extensions: []，inherit 时省略 extensions", () => {
        const customEmpty = buildMemberSource(
            baseDraft({ extensionsMode: "custom", extensions: [] }),
        );
        expect(customEmpty).toEqual({
            type: "inline",
            systemPrompt: "你是架构师",
            extensions: [],
        });

        const inherited = buildMemberSource(
            baseDraft({ extensionsMode: "inherit", extensions: ["ignored-ext"] }),
        );
        expect(inherited).toEqual({
            type: "inline",
            systemPrompt: "你是架构师",
        });
        expect("extensions" in inherited).toBe(false);
    });

    it("MemberEditor 渲染技能选择且建群/群管理共用 buildMemberSource", () => {
        const uiDir = resolve(process.cwd(), "src/extensions/team-chat/ui-src");
        const editor = readFileSync(resolve(uiDir, "MemberEditor.vue"), "utf-8");
        const createPage = readFileSync(resolve(uiDir, "GroupCreatePage.vue"), "utf-8");
        const manageDrawer = readFileSync(resolve(uiDir, "GroupManageDrawer.vue"), "utf-8");

        expect(editor).toContain('v-model="draft.skillsType"');
        expect(editor).toContain("toggleDisabledSkill");
        expect(editor).toContain("catalog.skills");
        expect(createPage).toContain("buildMemberSource");
        expect(manageDrawer).toContain("buildMemberSource");
        expect(createPage).toContain("GroupDefaultSettingsFields");
        expect(manageDrawer).toContain("GroupDefaultSettingsFields");
        // GroupManageDrawer 编辑 inline 成员时须按 skills.type === "custom" 收窄再读 disabledSkills（防 TS2339）
        expect(manageDrawer).toContain('disabledSkills: m.source.skills?.type === "custom" ? [...(m.source.skills.disabledSkills ?? [])] : []');
    });

    it("共享表单校验（validateGroupName / validateMemberDraft）覆盖空名、保留词、重名与重复 agent", () => {
        const tr = (zh: string) => zh;
        expect(validateGroupName("   ", tr)).toContain("不能为空");
        expect(validateGroupName("a".repeat(65), tr)).toContain("不能超过 64");
        expect(validateGroupName("研发群", tr)).toBe("");

        expect(validateMemberDraft(baseDraft({ name: "" }), [], tr)).toContain("成员称呼");
        expect(validateMemberDraft(baseDraft({ name: "Everyone" }), [], tr)).toContain("everyone");
        expect(
            validateMemberDraft(baseDraft({ name: "bob" }), [{ name: "Bob", type: "inline" }], tr),
        ).toContain("重复");
        expect(
            validateMemberDraft(
                baseDraft({ type: "agent", name: "Coder2", agentId: "coder" }),
                [{ name: "Coder1", type: "agent", agentId: "coder" }],
                tr,
            ),
        ).toContain("已在群聊中");
        expect(validateMemberDraft(baseDraft({ name: "新成员" }), [{ name: "Bob", type: "inline" }], tr)).toBe("");
    });
});
