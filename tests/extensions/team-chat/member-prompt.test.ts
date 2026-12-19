/**
 * buildMemberPrompt 单测：本条消息同源去重（POST 人消息与接力末文本都先回投
 * transcript 再建任务——「窗口+本条」会让成员看到同一条两次，白耗上下文）。
 * 钉四形态：末行命中去重 / 展开文本≠原文不去重 / 失败行垫尾时扫全窗取最后
 * 一次匹配 / 无匹配窗口原样。
 */
import { describe, expect, it, vi } from "vitest";

vi.mock("@/agent/session/session-ops.js", () => ({
    sessionOps: { readBranchEntries: vi.fn(async () => []) },
}));
// 隔离 group-space 的重依赖链（node:fs/agent-host/config）：本测试只消费
// HUB_AGENT_ID 常量；TurnInput 是 type-only import（运行时擦除，零加载）
vi.mock("@/extensions/team-chat/group-space.js", () => ({ HUB_AGENT_ID: "team-chat-hub" }));

import { buildMemberPrompt } from "@/extensions/team-chat/member-prompt.js";
import type { GroupMemberDoc } from "@/extensions/team-chat/types.js";
import type { TurnInput } from "@/extensions/team-chat/turn-task.js";

const members: GroupMemberDoc[] = [
    { key: "in-bob", name: "Bob", source: { type: "inline", systemPrompt: "x" }, persistent: false },
    { key: "in-cara", name: "Cara", source: { type: "inline", systemPrompt: "y" }, persistent: false },
];
const doc = { bulletin: "", members };

function turn(speakerName: string, message: string): TurnInput {
    return { shellConversationId: 42, speakerName, message, picks: ["in-bob"], relayDepth: 0, answered: [] };
}

/** provenance 行：[From 发言者] "文本"（窗口与本条消息同格式，按出现次数断言）。 */
function provenance(speaker: string, text: string): string {
    return `[From ${speaker}] ${JSON.stringify(text)}`;
}

function count(haystack: string, needle: string): number {
    return haystack.split(needle).length - 1;
}

describe("buildMemberPrompt（本条消息同源去重）", () => {
    it("末行=本条消息（人消息先回投再建任务）→ 窗口去重，全 prompt 仅一次", async () => {
        const prompt = await buildMemberPrompt(
            turn("主人", "hi"),
            doc,
            members[0]!,
            [{ speaker: "Bob", text: "早" }, { speaker: "主人", text: "hi" }],
        );
        expect(count(prompt, provenance("主人", "hi"))).toBe(1);
        // 他人历史行不受影响
        expect(prompt).toContain(provenance("Bob", "早"));
    });

    it("展开文本≠原文（/ 命令：transcript 记原文、任务投展开）→ 不去重，两条都在", async () => {
        const prompt = await buildMemberPrompt(
            turn("主人", "展开后的模板正文"),
            doc,
            members[0]!,
            [{ speaker: "主人", text: "/greet" }],
        );
        expect(prompt).toContain(provenance("主人", "/greet"));
        expect(prompt).toContain(provenance("主人", "展开后的模板正文"));
    });

    it("接力末文本不在末行（混合成败回合失败行垫尾）→ 扫全窗删最后一次匹配，失败行保留", async () => {
        const prompt = await buildMemberPrompt(
            turn("Bob", "去问 @Cara"),
            doc,
            members[1]!,
            [
                { speaker: "Bob", text: "去问 @Cara" },
                { speaker: "Cara", text: "（Cara 本回合失败：x）" },
            ],
        );
        expect(count(prompt, provenance("Bob", "去问 @Cara"))).toBe(1);
        expect(prompt).toContain(provenance("Cara", "（Cara 本回合失败：x）"));
    });

    it("本条消息不在窗口（无匹配）→ 窗口原样不删", async () => {
        const prompt = await buildMemberPrompt(
            turn("主人", "新话"),
            doc,
            members[0]!,
            [{ speaker: "Bob", text: "早" }],
        );
        expect(prompt).toContain(provenance("Bob", "早"));
        expect(count(prompt, provenance("主人", "新话"))).toBe(1);
    });
});

describe("buildMemberPrompt（空人格成员）", () => {
    it("inline 成员人格为空时，群主名册不出现空括号，显示「未指定人格」", async () => {
        const emptyPersona: GroupMemberDoc[] = [
            { key: "in-owner", name: "Owner", source: { type: "inline", systemPrompt: "host" }, persistent: true },
            { key: "in-bob", name: "Bob", source: { type: "inline", systemPrompt: "" }, persistent: false },
        ];
        const ownerDoc = { bulletin: "", members: emptyPersona };
        // 给群主（members[0]）建任务：名册才会渲染
        const prompt = await buildMemberPrompt(
            { shellConversationId: 42, speakerName: "Owner", message: "hi", picks: ["in-bob"], relayDepth: 0, answered: [] },
            ownerDoc,
            emptyPersona[0]!,
            [],
        );
        expect(prompt).toContain("@Bob（未指定人格）");
        expect(prompt).not.toContain("@Bob（）");
    });

    it("成员 description 优先于人格截断；普通成员也能看到群名册与 (pass) 协议", async () => {
        const roster: GroupMemberDoc[] = [
            { key: "in-owner", name: "Owner", description: "负责整体拆解与汇总", source: { type: "inline", systemPrompt: "host" }, persistent: true },
            { key: "in-dev", name: "Dev", description: "负责后端代码实现", source: { type: "inline", systemPrompt: "写代码" }, persistent: true },
        ];
        const promptForDev = await buildMemberPrompt(
            turn("Owner", "@Dev 帮忙写接口"),
            { bulletin: "", members: roster, defaultResponder: { kind: "mentions" } },
            roster[1]!,
            [],
        );
        expect(promptForDev).toContain("@Owner（负责整体拆解与汇总）");
        expect(promptForDev).toContain("(pass)");
        expect(promptForDev).not.toContain("你是本群群主");

        // defaultResponder=mentions 时群主不应被错标“无 @ 的人消息默认由你应答”
        const promptForOwner = await buildMemberPrompt(
            turn("主人", "@Owner 看看"),
            { bulletin: "", members: roster, defaultResponder: { kind: "mentions" } },
            roster[0]!,
            [],
        );
        expect(promptForOwner).toContain("你是本群群主。");
        expect(promptForOwner).not.toContain("无 @ 的人消息默认由你应答");
        expect(promptForOwner).toContain("@Dev（负责后端代码实现）");
    });

    it("persistent 成员传入 sinceTs 水位时仅注入新增群消息", async () => {
        const persistentMember: GroupMemberDoc = {
            key: "in-bob", name: "Bob", source: { type: "inline", systemPrompt: "x" }, persistent: true,
        };
        const prompt = await buildMemberPrompt(
            turn("主人", "最新问题"),
            { bulletin: "", members: [persistentMember] },
            persistentMember,
            [
                { speaker: "主人", text: "旧消息", ts: 100 },
                { speaker: "Bob", text: "旧回复", ts: 150 },
                { speaker: "主人", text: "增量消息", ts: 250 },
            ],
            { sinceTs: 200 },
        );
        expect(prompt).not.toContain("旧消息");
        expect(prompt).not.toContain("旧回复");
        expect(prompt).toContain("增量消息");
        expect(prompt).toContain("你上次发言后的新增消息");
    });
});
