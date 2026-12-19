/**
 * router 单测：四模式（member/everyone/mentions/auto）、显式 @ 优先、
 * 归一化（死成员→mentions）、spoken 剔除、接力深度规则。
 */
import { describe, expect, it } from "vitest";

import { resolveResponders } from "@/extensions/team-chat/router.js";
import type { GroupMemberDoc } from "@/extensions/team-chat/types.js";

function member(key: string, name: string): GroupMemberDoc {
    return { key, name, source: { type: "inline", systemPrompt: "" }, persistent: false };
}

const doc = {
    members: [member("in-alice", "Alice"), member("in-bob", "Bob"), member("in-carol", "Carol")],
    name: "g",
    bulletin: "",
    defaultResponder: { kind: "mentions" as const },
    persistentSessions: {},
    queue: [],
} as const;

describe("resolveResponders", () => {
    it("显式 @ 命中 → dispatch 该成员（越权 defaultResponder）", () => {
        expect(resolveResponders("@Bob 干活", doc, 0)).toEqual({ kind: "dispatch", picks: ["in-bob"] });
    });

    it("显式 @ 但 spoken 已全应答 → skip", () => {
        expect(resolveResponders("@Bob 干活", doc, 0, ["in-bob"])).toEqual({ kind: "skip", reason: "已应答（spoken 去重）" });
    });

    it("无 @ + depth>0（接力链）→ skip（接力只在显式 @ 时发生）", () => {
        expect(resolveResponders("没有 at 的接力文本", doc, 1)).toEqual({ kind: "skip", reason: "接力链无显式 @" });
    });

    it("无 @ + depth=0 + mentions 模式 → skip（干活群默认：没人被 @ 宁可没人跑）", () => {
        expect(resolveResponders("大家好", doc, 0)).toEqual({ kind: "skip", reason: "mentions 模式：无 @ 不接话" });
    });

    it("无 @ + depth=0 + member 模式 → 指定成员", () => {
        const state = { ...doc, defaultResponder: { kind: "member" as const, memberKey: "in-carol" } };
        expect(resolveResponders("大家好", state, 0)).toEqual({ kind: "dispatch", picks: ["in-carol"] });
    });

    it("member 模式指向死成员 → 归一化回退 mentions（skip）", () => {
        const state = { ...doc, defaultResponder: { kind: "member" as const, memberKey: "in-gone" } };
        expect(resolveResponders("大家好", state, 0)).toEqual({ kind: "skip", reason: "默认应答成员已不存在" });
    });

    it("member 模式成员在 spoken → skip", () => {
        const state = { ...doc, defaultResponder: { kind: "member" as const, memberKey: "in-carol" } };
        expect(resolveResponders("大家好", state, 0, ["in-carol"])).toEqual({ kind: "skip", reason: "已应答（spoken 去重）" });
    });

    it("everyone 模式 → 全员（spoken 剔除后剩者）", () => {
        const state = { ...doc, defaultResponder: { kind: "everyone" as const } };
        expect(resolveResponders("大家好", state, 0)).toEqual({
            kind: "dispatch",
            picks: ["in-alice", "in-bob", "in-carol"],
        });
        expect(resolveResponders("大家好", state, 0, ["in-bob"])).toEqual({
            kind: "dispatch",
            picks: ["in-alice", "in-carol"],
        });
    });

    it("auto 模式（P2 decider 未就绪）→ 降级 member=members[0]（纯数组位置，无特权）", () => {
        const state = { ...doc, defaultResponder: { kind: "auto" as const } };
        expect(resolveResponders("大家好", state, 0)).toEqual({ kind: "dispatch", picks: ["in-alice"] });
    });

    it("@everyone 显式群发 → 全员（spoken 剔除）", () => {
        expect(resolveResponders("@everyone 上线", doc, 0)).toEqual({
            kind: "dispatch",
            picks: ["in-alice", "in-bob", "in-carol"],
        });
    });

    it("接力松绑：maxSpokenCount=2 允许回报群主一次，excludeKeys 禁止自指", () => {
        // Alice 派活给 Bob 后，Bob 回报 @Alice：Alice 仅说过 1 次且不在 excludeKeys → 放行
        expect(
            resolveResponders("@Alice 任务完成了，请验收", doc, 1, ["in-alice", "in-bob"], {
                excludeKeys: ["in-bob"],
                maxSpokenCount: 2,
            }),
        ).toEqual({ kind: "dispatch", picks: ["in-alice"] });
        // Bob 自己 @Bob → 被 excludeKeys 拦截
        expect(
            resolveResponders("@Bob 我再说一句", doc, 1, ["in-alice", "in-bob"], {
                excludeKeys: ["in-bob"],
                maxSpokenCount: 2,
            }),
        ).toEqual({ kind: "skip", reason: "已应答（spoken 去重）" });
        // Alice 已说过 2 次 → 达到上限拦截
        expect(
            resolveResponders("@Alice 再次汇报", doc, 2, ["in-alice", "in-bob", "in-alice"], {
                excludeKeys: ["in-bob"],
                maxSpokenCount: 2,
            }),
        ).toEqual({ kind: "skip", reason: "已应答（spoken 去重）" });
        // 接力链（relayDepth > 0）禁止 bot 触发 @everyone 风暴
        expect(
            resolveResponders("@everyone 都来看看", doc, 1, ["in-alice"], {
                excludeKeys: ["in-alice"],
                maxSpokenCount: 2,
            }),
        ).toEqual({ kind: "skip", reason: "接力链无显式 @" });
    });
});
