/**
 * router：一条人消息/接力文本 → 应答成员集合的决选（纯函数）。
 *
 * 规则：
 * - 显式 @ 命中（parseMentions）优先，defaultResponder 只在无 @ 时生效；
 * - 接力链（relayDepth>0）只走显式 @——bot 间接力必须有明确指向；
 * - 四模式：member（归一化保证指向活成员）/ everyone / mentions（无 @ 静默）/
 *   auto（decider 选应答者，失败/低置信降级 members[0]）；
 * - spoken 去重：支持按链内发言次数上限（默认 1，接力链可放宽至 2 以支持
 *   「群主派活 → 成员做完 → @群主 汇总验收」闭环）与排除集合（禁止自指）。
 */
import { parseMentions } from "./mentions.js";
import type { GroupMemberDoc } from "./types.js";

/** router 需要的 doc 投影（读 group-doc 后传入）。 */
export interface RouterDoc {
    members: readonly GroupMemberDoc[];
    defaultResponder: { kind: "member" | "everyone" | "mentions" | "auto"; memberKey?: string };
}

export interface ResolveResponderOptions {
    /** 同链单成员最多发言次数（默认 1，严格去重；接力场景可设为 2 允许回报验收）。 */
    maxSpokenCount?: number;
    /** 本次决选必须排除的成员 key（如当前回合刚发言者，防自指成环）。 */
    excludeKeys?: readonly string[];
}

export type ResponderResolution =
    | { kind: "dispatch"; picks: string[] }
    | { kind: "skip"; reason: string };

/** 决选：text=消息文本；relayDepth=0 人消息 / >0 接力链；spokenKeys=本链已应答列表。 */
export function resolveResponders(
    text: string,
    doc: RouterDoc,
    relayDepth: number,
    spokenKeys: readonly string[] = [],
    options?: ResolveResponderOptions,
): ResponderResolution {
    const maxSpokenCount = Math.max(1, options?.maxSpokenCount ?? 1);
    const exclude = new Set(options?.excludeKeys ?? []);
    const spokenCounts = new Map<string, number>();
    for (const key of spokenKeys) {
        spokenCounts.set(key, (spokenCounts.get(key) ?? 0) + 1);
    }
    const isBlockedBySpoken = (key: string) =>
        exclude.has(key) || (spokenCounts.get(key) ?? 0) >= maxSpokenCount;

    const members = doc.members;
    const alive = (key: string) => members.some((m) => m.key === key);

    const dispatch = (picks: string[]): ResponderResolution => {
        const deduped = picks.filter((key) => !isBlockedBySpoken(key));
        const filtered = deduped.filter((key) => alive(key));
        if (filtered.length > 0) return { kind: "dispatch", picks: filtered };
        if (deduped.length === 0) return { kind: "skip", reason: "已应答（spoken 去重）" };
        return { kind: "skip", reason: "成员已不在群（可能被移除）" };
    };

    // 1) 显式 @ 优先（接力链 relayDepth > 0 禁止 bot 触发 @everyone 风暴，仅认定向 @成员）
    const parsed = parseMentions(text, members);
    const allowEveryone = relayDepth === 0 && parsed.everyone;
    if (allowEveryone || parsed.picks.length > 0) {
        const picks = allowEveryone
            ? members.map((m) => m.key)
            : parsed.picks;
        const result = dispatch(picks);
        return result.kind === "dispatch" ? result
            : (parsed.picks.length === 0 && allowEveryone && members.every((m) => isBlockedBySpoken(m.key))
                ? { kind: "skip", reason: "全员已应答（spoken 去重）" }
                : result);
    }

    // 2) 接力链：无显式 @ 不接力
    if (relayDepth > 0) {
        return { kind: "skip", reason: "接力链无显式 @" };
    }

    // 3) defaultResponder 四模式（仅人消息直发）
    const responder = doc.defaultResponder;
    switch (responder.kind) {
        case "everyone":
            return dispatch(members.map((m) => m.key));
        case "member": {
            if (!responder.memberKey || !alive(responder.memberKey)) {
                return { kind: "skip", reason: "默认应答成员已不存在" };
            }
            return dispatch([responder.memberKey]);
        }
        case "auto":
            return members.length > 0
                ? dispatch([members[0]!.key])
                : { kind: "skip", reason: "群内无成员" };
        case "mentions":
        default:
            return { kind: "skip", reason: "mentions 模式：无 @ 不接话" };
    }
}
