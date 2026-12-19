/**
 * 群成员 prompt 装配：成员能力摘要 + 群公告 + transcript 窗口（persistent 成员支持增量水位）
 * + 群协作协议（群主与普通成员均可见名册、@ 触发规则与 (pass) 沉默协议）+ 本条消息。
 */
import type { ConversationId } from "@earendil-works/pi-durable";
import { getTeamChatContext, SEED_MESSAGE_KIND, type SeedAttributedMessageData } from "./ctx.js";
import { HUB_AGENT_ID } from "./group-space.js";
import { readAgentBriefPrompt } from "./member-config.js";
import { buildTranscriptWindow, fromNote } from "./provenance.js";
import type { DefaultResponder, GroupMemberDoc } from "./types.js";
import type { TurnInput } from "./turn-task.js";

/** transcript 窗口长度（成员看到的最近群消息条数）。 */
const TRANSCRIPT_WINDOW = 30;

/** 成员能力摘要截断长度：够看懂能力定位，不把多成员人格堆爆 prompt */
const MEMBER_BRIEF_MAX = 60;

/** transcript 行结构（含时间戳与成员/任务元数据，支持 persistent 增量水位与 crash 幂等去重）。 */
export interface TranscriptLine {
    speaker: string;
    text: string;
    ts?: number;
    memberKey?: string;
    taskId?: string;
}

/** 成员能力摘要：显式 description 最优先；inline 回退人格压平截断；
 *  agent 引用优先附 SYSTEM.md 摘要，读不到回退 `agent <agentId>`。
 *  可选传入回合内缓存 Map，避免多成员回合重复同步读盘。 */
export function memberBrief(member: GroupMemberDoc, briefCache?: Map<string, string>): string {
    const cached = briefCache?.get(member.key);
    if (cached !== undefined) return cached;

    let result: string;
    const desc = member.description?.replace(/\s+/g, " ").trim();
    if (desc) {
        result = desc.length > MEMBER_BRIEF_MAX ? `${desc.slice(0, MEMBER_BRIEF_MAX)}…` : desc;
    } else if (member.source.type !== "inline") {
        const flat = readAgentBriefPrompt(member.source.agentId).replace(/\s+/g, " ").trim();
        if (flat) {
            const clipped = flat.length > MEMBER_BRIEF_MAX ? `${flat.slice(0, MEMBER_BRIEF_MAX)}…` : flat;
            result = `agent ${member.source.agentId}：${clipped}`;
        } else {
            result = `agent ${member.source.agentId}`;
        }
    } else {
        const flat = member.source.systemPrompt.replace(/\s+/g, " ").trim();
        result = !flat
            ? "未指定人格"
            : (flat.length > MEMBER_BRIEF_MAX ? `${flat.slice(0, MEMBER_BRIEF_MAX)}…` : flat);
    }

    briefCache?.set(member.key, result);
    return result;
}

/** 计算 transcript 列表中的最大时间戳（作为成员本回合实际看过的群消息水位）。 */
export function maxTranscriptTs(lines: readonly TranscriptLine[]): number | undefined {
    let max: number | undefined;
    for (const line of lines) {
        if (typeof line.ts === "number" && Number.isFinite(line.ts) && line.ts > 0) {
            if (max === undefined || line.ts > max) max = line.ts;
        }
    }
    return max;
}

/** 群消息行视图（buildMemberPrompt 内部用）。 */
export interface MemberPromptDoc {
    bulletin: string;
    members: GroupMemberDoc[];
    defaultResponder?: DefaultResponder;
}

/** 群消息行提取（deliver 相共享前置：每回合读一次，串行同回合内可追加刚产出的回复）。 */
export async function readTranscriptLines(shellConversationId: ConversationId): Promise<TranscriptLine[]> {
    const entries = (await getTeamChatContext().sessions.branchEntries(HUB_AGENT_ID, shellConversationId)) ?? [];
    const lines: TranscriptLine[] = [];
    for (const record of entries) {
        if (record.kind !== SEED_MESSAGE_KIND) continue;
        const data = record.data as SeedAttributedMessageData | undefined;
        if (!data || data.role === "system" || typeof data.content !== "string") continue;
        const meta = data.meta as { memberKey?: string; taskId?: string } | undefined;
        lines.push({
            speaker: data.sender?.name ?? "系统",
            text: data.content,
            ts: typeof data.ts === "number" ? data.ts : undefined,
            memberKey: typeof meta?.memberKey === "string" ? meta.memberKey : data.sender?.key,
            taskId: typeof meta?.taskId === "string" ? meta.taskId : undefined,
        });
    }
    return lines;
}

/** 成员 prompt：群公告 + transcript 窗口（persistent 成员支持增量水位）+ 群协作说明 + 本条消息。 */
export async function buildMemberPrompt(
    input: TurnInput,
    doc: MemberPromptDoc,
    member: GroupMemberDoc,
    lines?: TranscriptLine[],
    options?: { sinceTs?: number; briefCache?: Map<string, string> },
): Promise<string> {
    let transcript = lines ?? await readTranscriptLines(input.shellConversationId as ConversationId);

    // 同源去重：本条消息若已在 transcript 末尾附近，删去最后一条同 (speaker, text) 行
    for (let index = transcript.length - 1; index >= 0; index -= 1) {
        const line = transcript[index]!;
        if (line.speaker === input.speakerName && line.text === input.message) {
            transcript = transcript.slice(0, index).concat(transcript.slice(index + 1));
            break;
        }
    }

    // persistent 成员增量水位：会话本身已保留此前回合上下文与自己的发言，
    // 只注入水位之后其他人的新增群消息，避免上下文膨胀且不漏读多成员/并发回复
    const isDelta = Boolean(member.persistent && options?.sinceTs !== undefined && options.sinceTs > 0);
    if (isDelta) {
        const watermark = options!.sinceTs!;
        transcript = transcript.filter((line) => {
            if (line.memberKey === member.key) return false;
            return line.ts === undefined || line.ts > watermark;
        });
    }

    const sections: string[] = [];
    if (doc.bulletin) {
        sections.push(`群公告（全体成员共读的常设指令）：\n${doc.bulletin}`);
    }
    const window = buildTranscriptWindow(transcript, TRANSCRIPT_WINDOW);
    if (window.length > 0) {
        const label = isDelta
            ? "群消息（你上次发言后的新增消息，[From 发言者] 标注来源）："
            : "群消息（最近窗口，[From 发言者] 标注来源）：";
        sections.push(`${label}\n${window.join("\n")}`);
    }

    // 群协作说明（多成员群对所有成员注入名册与协作规则；群主按真实 defaultResponder 提示）
    const owner = doc.members[0];
    if (doc.members.length > 1) {
        const others = doc.members.filter((m) => m.key !== member.key);
        const roster = others.map((m) => `@${m.name}（${memberBrief(m, options?.briefCache)}）`).join("、");
        if (owner && owner.key === member.key) {
            const isDefaultOwner = !doc.defaultResponder
                || (doc.defaultResponder.kind === "member" && doc.defaultResponder.memberKey === owner.key);
            const roleIntro = isDefaultOwner
                ? "你是本群群主（无 @ 的人消息默认由你应答）。"
                : "你是本群群主。";
            sections.push(
                `${roleIntro}需要其他成员干活时，在回复末尾写 @成员名 并说明任务（可用成员：${roster}），被 @ 的成员会自动接力执行；按成员能力派活。注意：@提及是行动指令，写出来该成员就会立即执行——仅在确实需要对方接手时才用 @；否定句中提及成员时不要带 @（写「不用惊动 游戏开发」而不是「不用惊动 @游戏开发」）。若本消息不需要你补充或表态，可直接回复 (pass) 保持沉默。`,
            );
        } else {
            sections.push(
                `群内协作说明：本群其他成员包括 ${roster}。注意：@提及是行动指令——仅在确实需要某位成员接手下一步、复核或汇报总结时，才在回复中写 @成员名 并说明事项；普通提及或否定句请不要带 @。若本条消息与你无关或无需你发言，请直接回复 (pass) 保持沉默。`,
            );
        }
    }

    sections.push(`本条消息（你是 ${member.name}，按你的人格回应）：\n${fromNote(input.speakerName)}${JSON.stringify(input.message)}`);
    return sections.join("\n\n");
}
