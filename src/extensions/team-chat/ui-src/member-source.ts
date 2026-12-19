import type { GroupMemberSource } from "../types.js";

export interface MemberDraft {
    key?: string;
    type: "agent" | "inline";
    name: string;
    description: string;
    agentId: string;
    systemPrompt: string;
    persistent: boolean;
    provider: string;
    model: string;
    thinkingLevel: string;
    disabledTools: string[];
    skillsType: "inherit" | "none" | "custom";
    disabledSkills: string[];
    extensionsMode: "inherit" | "custom";
    extensions: string[];
}

export type MemberApiSource = GroupMemberSource;

export function buildMemberSource(d: MemberDraft): MemberApiSource {
    if (d.type === "agent") {
        return { type: "agent", agentId: d.agentId };
    }
    const skills: Extract<MemberApiSource, { type: "inline" }>["skills"] =
        d.skillsType === "none"
            ? { type: "none" }
            : d.skillsType === "custom"
              ? { type: "custom", disabledSkills: [...d.disabledSkills] }
              : undefined;
    return {
        type: "inline",
        systemPrompt: d.systemPrompt,
        ...(d.provider && d.model ? { provider: d.provider, model: d.model } : {}),
        ...(d.thinkingLevel ? { thinkingLevel: d.thinkingLevel } : {}),
        ...(d.disabledTools.length ? { disabledTools: [...d.disabledTools] } : {}),
        ...(skills ? { skills } : {}),
        ...(d.extensionsMode === "custom" ? { extensions: [...d.extensions] } : {}),
    };
}
