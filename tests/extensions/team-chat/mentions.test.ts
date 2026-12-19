/**
 * mentions.ts 单测：@ 词边界解析、同名歧义拒收、@everyone、出现序去重。
 */
import { describe, expect, it } from "vitest";

import { parseMentions } from "@/extensions/team-chat/mentions.js";
import type { GroupMemberDoc } from "@/extensions/team-chat/types.js";

function member(key: string, name: string): GroupMemberDoc {
    return { key, name, source: { type: "inline", systemPrompt: "" }, persistent: false };
}

const members: GroupMemberDoc[] = [
    member("in-alice", "Alice"),
    member("in-bob", "Bob"),
    member("in-carol", "Carol"),
    // 同名成员（歧义面）
    member("in-alice2", "Alice"),
];

describe("parseMentions", () => {
    it("词边界：@Bob 命中；foo@bar 不触发（邮箱式粘连）", () => {
        expect(parseMentions("@Bob 查一下日历", members)).toEqual({ picks: ["in-bob"], everyone: false });
        expect(parseMentions("foo@bar 是邮箱", members)).toEqual({ picks: [], everyone: false });
    });

    it("同名成员歧义拒收（该名不进 picks，不猜）", () => {
        const r = parseMentions("@Alice 干活", members);
        expect(r.picks).toEqual([]);
    });

    it("多处 @ 按出现顺序去重；粘连标点截断", () => {
        const r = parseMentions("@Bob 先，然后 @Carol，再 @Bob", members);
        expect(r.picks).toEqual(["in-bob", "in-carol"]);
    });

    it("紧贴否定词的提及不触发（否定句提及≠派活）", () => {
        expect(parseMentions("不用惊动 @Bob，我自己来", members).picks).toEqual([]);
        expect(parseMentions("这个问题无需 @Bob 处理", members).picks).toEqual([]);
        expect(parseMentions("别 @Bob 了，先这样", members).picks).toEqual([]);
        // 行首否定同样剥除
        expect(parseMentions("不用 @Bob 了", members).picks).toEqual([]);
        // 非否定的同段其它提及不受影响
        expect(parseMentions("不用 @Bob，改由 @Carol 上", members).picks).toEqual(["in-carol"]);
    });

    it("单字「别」带左边界：作为他词尾字（特别/个别/分别/告别/差别）不剥除", () => {
        // 无边界时「别」中缀命中会把合法 @ 误剥成静默无人应答（误剥除比误触发危害大）
        expect(parseMentions("特别 @Bob 看一下", members).picks).toEqual(["in-bob"]);
        expect(parseMentions("个别 @Bob 有问题", members).picks).toEqual(["in-bob"]);
        expect(parseMentions("分别 @Bob @Carol 处理", members).picks).toEqual(["in-bob", "in-carol"]);
        expect(parseMentions("告别 @Bob", members).picks).toEqual(["in-bob"]);
        expect(parseMentions("差别 @Bob", members).picks).toEqual(["in-bob"]);
        // 双字否定词组前接动词连写（无边界）仍是真否定句：照常剥除
        expect(parseMentions("这个问题无需 @Bob 处理", members).picks).toEqual([]);
    });

    it("否定词与 @ 隔开（其它动词/标点间隔）仍正常触发", () => {
        // 中间插其它动词：不是叫唤类动词，不剥除
        expect(parseMentions("先不用改 @Bob 的代码", members).picks).toEqual(["in-bob"]);
        // 逗号+空格隔开：否定的是前半句，@ 仍是指令
        expect(parseMentions("这个不用改，交 @Bob 上吧", members).picks).toEqual(["in-bob"]);
    });

    it("@everyone 群发标记（不进 picks）", () => {
        const r = parseMentions("@everyone 都看看", members);
        expect(r.everyone).toBe(true);
        expect(r.picks).toEqual([]);
    });

    it("mention token=连续非空白（名字含空格不支持，取首个词）", () => {
        const r = parseMentions("@Bob 你和 @Carol 都来", members);
        expect(r.picks).toEqual(["in-bob", "in-carol"]);
    });

    it("未匹配的 @ 词不产生 picks", () => {
        expect(parseMentions("@nobody 在吗", members).picks).toEqual([]);
    });

    it("中英文冒号、Markdown 加粗、括号与中文贴边均正常识别", () => {
        const cnMembers: GroupMemberDoc[] = [
            member("in-dev", "开发"),
            member("in-arch", "架构师"),
            member("in-bob", "Bob"),
        ];
        expect(parseMentions("@开发：帮我修个 bug", cnMembers).picks).toEqual(["in-dev"]);
        expect(parseMentions("@Bob: please review", cnMembers).picks).toEqual(["in-bob"]);
        expect(parseMentions("请@开发看下这个问题", cnMembers).picks).toEqual([]);
        expect(parseMentions("请@开发 看下这个问题", cnMembers).picks).toEqual(["in-dev"]);
        expect(parseMentions("请@开发：看下这个问题", cnMembers).picks).toEqual(["in-dev"]);
        expect(parseMentions("**@架构师** 请评估一下", cnMembers).picks).toEqual(["in-arch"]);
        expect(parseMentions("【@开发】跑一下测试", cnMembers).picks).toEqual(["in-dev"]);
    });

    it("大小写不敏感 + 含空格成员名（最长匹配）+ 代码块内 @ 忽略", () => {
        const extra: GroupMemberDoc[] = [
            member("in-bob", "Bob"),
            member("in-cr", "Code Reviewer"),
            member("in-code", "Code"),
        ];
        expect(parseMentions("@bob 检查一下", extra).picks).toEqual(["in-bob"]);
        expect(parseMentions("@Code Reviewer: 请看下 PR", extra).picks).toEqual(["in-cr"]);
        expect(parseMentions("@code 跑一下", extra).picks).toEqual(["in-code"]);
        // 行内代码与围栏代码块里的 @ 不触发；代码块替换不串扰否定句
        expect(parseMentions("用 `@Bob` 可以提及人\n```\n@Code Reviewer\n```\n~~~\n@Bob\n~~~", extra).picks).toEqual([]);
        expect(parseMentions("不用`foo`@Bob 检查", extra).picks).toEqual(["in-bob"]);
        // 中文引号、ASCII 名后紧跟中文、高频中文否定（先别/不要）
        expect(parseMentions("“@Bob”来看一下", extra).picks).toEqual(["in-bob"]);
        expect(parseMentions("@Bob看下这个问题", extra).picks).toEqual(["in-bob"]);
        expect(parseMentions("先别 @Bob 了，也不要 @Code", extra).picks).toEqual([]);
        // 连字符后缀不误匹配短名
        expect(parseMentions("@Bob-2 你好", extra).picks).toEqual([]);
    });
});
