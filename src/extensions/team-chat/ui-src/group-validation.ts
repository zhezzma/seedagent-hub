import {
    GROUP_NAME_MAX_CHARS,
    MEMBER_DESCRIPTION_MAX_CHARS,
    MEMBER_NAME_MAX_CHARS,
    type DefaultResponder,
} from "../types.js";
import type { MemberDraft } from "./member-source";

export { GROUP_NAME_MAX_CHARS, MEMBER_NAME_MAX_CHARS, MEMBER_DESCRIPTION_MAX_CHARS };

export type GroupResponderKind = DefaultResponder["kind"];

export interface TeamCatalog {
    tools: Array<{ name: string; description?: string }>;
    skills: Array<{ id: string; name: string }>;
    extensions: Array<{ id: string; name: string }>;
}

export interface AvailableModelGroup {
    provider: string;
    models: Array<{ id: string; name: string }>;
}

export interface ExistingMemberSummary {
    name: string;
    type: "agent" | "inline";
    agentId?: string;
}

export type LocaleTranslator = (zh: string, en: string) => string;

export function createEmptyMemberDraft(type: "agent" | "inline" = "inline"): MemberDraft {
    return {
        type,
        name: "",
        description: "",
        agentId: "",
        systemPrompt: "",
        persistent: false,
        provider: "",
        model: "",
        thinkingLevel: "",
        disabledTools: [],
        skillsType: "inherit",
        disabledSkills: [],
        extensionsMode: "inherit",
        extensions: [],
    };
}

export function validateGroupName(name: string, tr: LocaleTranslator): string {
    const trimmed = name.trim();
    if (!trimmed) return tr("群聊名称不能为空", "Group name is required");
    if (trimmed.length > GROUP_NAME_MAX_CHARS) {
        return tr(
            `群聊名称不能超过 ${GROUP_NAME_MAX_CHARS} 字符`,
            `Group name must be at most ${GROUP_NAME_MAX_CHARS} characters`,
        );
    }
    return "";
}

/** 校验单条成员草稿（GroupCreatePage 与 GroupManageDrawer 共用同口径）。 */
export function validateMemberDraft(
    draft: Pick<MemberDraft, "type" | "name" | "description" | "agentId">,
    otherMembers: ReadonlyArray<ExistingMemberSummary>,
    tr: LocaleTranslator,
): string {
    const trimmed = draft.name.trim();
    if (!trimmed) return tr("请输入成员称呼", "Member name is required");
    if (trimmed.length > MEMBER_NAME_MAX_CHARS) {
        return tr(
            `成员称呼不能超过 ${MEMBER_NAME_MAX_CHARS} 字符`,
            `Member name must be at most ${MEMBER_NAME_MAX_CHARS} characters`,
        );
    }
    if (draft.description.trim().length > MEMBER_DESCRIPTION_MAX_CHARS) {
        return tr(
            `成员简介不能超过 ${MEMBER_DESCRIPTION_MAX_CHARS} 字符`,
            `Description must be at most ${MEMBER_DESCRIPTION_MAX_CHARS} characters`,
        );
    }
    const lower = trimmed.toLowerCase();
    if (lower === "everyone") {
        return tr("成员名不能使用保留词 everyone", 'Member name cannot be "everyone"');
    }
    if (otherMembers.some((m) => m.name.trim().toLowerCase() === lower)) {
        return tr(`成员名重复：「${trimmed}」`, `Duplicate member name: "${trimmed}"`);
    }
    if (draft.type === "agent") {
        const aid = draft.agentId.trim();
        if (!aid) return tr("请选择智能体", "Please select an agent");
        if (otherMembers.some((m) => m.type === "agent" && (m.agentId ?? "").trim() === aid)) {
            return tr("该智能体已在群聊中，不能重复添加", "This agent is already in the group");
        }
    }
    // inline 成员允许空 systemPrompt（仅称呼必填，见 server-routes.ts）
    return "";
}
