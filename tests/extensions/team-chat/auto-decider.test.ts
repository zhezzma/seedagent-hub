/**
 * auto decider（auto-decider.ts）：决选契约面——
 *   - 单成员短路 / 未配置降级
 *   - 配置与解析期 fail-fast：显式 deciderModel 非法格式/非字符串/不存在/非 classifier|chat → 直接抛清晰错误（引导设置或 @成员）
 *   - hub 默认模型回落（fromExplicit=false）：解析缺失/不支持类型仍 warn + 降级 members[0]
 *   - 运行期推理故障（低置信 <0.6 / 错误结果 / 超时 / 选中项不在名册 / 异常 / chat 无法解析）→ warn + 降级 auto 原语义（members[0]）
 *   - 显式 @ / 非 auto 模式不经 decider
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ExtensionContext } from "@seedagent/sdk";
import { setTeamChatContext } from "@/extensions/team-chat/ctx.js";

const state = {
    resolveModel: vi.fn(),
    classify: vi.fn(),
    directCall: vi.fn(),
    extensionConfig: {} as Record<string, unknown>,
    hubConfig: null as { defaultProvider?: string; defaultModel?: string } | null,
    warn: vi.fn(),
    info: vi.fn(),
};

vi.mock("@/extensions/team-chat/group-space.js", () => ({ HUB_AGENT_ID: "team-chat-hub" }));

import {
    DECIDER_MIN_PROBABILITY,
    DECIDER_TIMEOUT_MS,
    DeciderConfigError,
    decideAutoResponders,
    parseChatDeciderPicks,
    resolvePostResponders,
} from "@/extensions/team-chat/auto-decider.js";
import type { GroupMemberDoc } from "@/extensions/team-chat/types.js";

beforeEach(() => {
    setTeamChatContext({
        id: "team-chat",
        log: { warn: state.warn, error: vi.fn(), info: state.info, debug: vi.fn() },
        config: { get: () => state.extensionConfig, update: vi.fn() },
        models: {
            resolveModel: (...args: unknown[]) => state.resolveModel(...args),
            directCall: (...args: unknown[]) => state.directCall(...args),
        },
        agents: {
            has: (id: string) => id === "team-chat-hub" && state.hubConfig !== null,
            load: () => state.hubConfig ?? {},
            list: () => [],
        },
        paths: { agentDir: (id: string) => `/agents/${id}` },
    } as unknown as ExtensionContext);
});

/** classifier ResolvedModel（goal judge-classifier.test 同构夹具）。 */
function classifierResolved() {
    return {
        type: "classifier",
        model: { type: "classifier", provider: "opencode", id: "jev-1.13-free" },
        models: { classify: state.classify },
    } as any;
}

function member(key: string, name: string): GroupMemberDoc {
    return { key, name, source: { type: "inline", systemPrompt: "" }, persistent: false };
}

const MEMBERS = [member("m1", "甲"), member("m2", "乙"), member("m3", "丙")];

function autoDoc(members: GroupMemberDoc[] = MEMBERS) {
    return {
        members,
        defaultResponder: { kind: "auto" as const },
        bulletin: "",
    };
}

function choiceAnswer(choice: string, probability: number) {
    return {
        answers: {
            pick: {
                type: "choice" as const,
                choice,
                probabilities: { [choice]: probability },
                confidence: probability,
            },
        },
        stopReason: "stop" as const,
    };
}

beforeEach(() => {
    vi.clearAllMocks();
    state.extensionConfig = { deciderModel: "opencode/jev-1.13-free" };
    state.hubConfig = null;
    state.resolveModel.mockResolvedValue(classifierResolved());
});

describe("decideAutoResponders 决选契约", () => {
    it("单成员短路：无模型调用直接返回该成员", async () => {
        await expect(decideAutoResponders("hi", "主人", [MEMBERS[0]!])).resolves.toEqual(["m1"]);
        expect(state.resolveModel).not.toHaveBeenCalled();
        expect(state.classify).not.toHaveBeenCalled();
    });

    it("空名册：undefined 交还纯路由 skip", async () => {
        await expect(decideAutoResponders("hi", "主人", [])).resolves.toBeUndefined();
        expect(state.resolveModel).not.toHaveBeenCalled();
    });

    it("未配置 deciderModel：静默降级 undefined", async () => {
        state.extensionConfig = {};
        await expect(decideAutoResponders("hi", "主人", MEMBERS)).resolves.toBeUndefined();
        expect(state.classify).not.toHaveBeenCalled();
    });

    it("显式配置非法 deciderModel（无斜杠 / 非字符串）：fail-fast 抛 DeciderConfigError 并指向 application.json", async () => {
        state.extensionConfig = { deciderModel: "invalid" };
        await expect(decideAutoResponders("hi", "主人", MEMBERS)).rejects.toSatisfy(
            (err: unknown) =>
                err instanceof DeciderConfigError &&
                /格式非法/.test(err.message) &&
                err.message.includes('application.json') &&
                err.message.includes('extensions["team-chat"].deciderModel') &&
                err.message.includes("@成员"),
        );
        state.extensionConfig = { deciderModel: 12345 };
        await expect(decideAutoResponders("hi", "主人", MEMBERS)).rejects.toBeInstanceOf(DeciderConfigError);
        state.extensionConfig = { deciderModel: "only-slash/" };
        await expect(decideAutoResponders("hi", "主人", MEMBERS)).rejects.toBeInstanceOf(DeciderConfigError);
        expect(state.resolveModel).not.toHaveBeenCalled();
    });

    it("显式配置 deciderModel 不存在/已删（resolveModel null）：fail-fast 抛 DeciderConfigError", async () => {
        state.resolveModel.mockResolvedValue(null);
        await expect(decideAutoResponders("hi", "主人", MEMBERS)).rejects.toSatisfy(
            (err: unknown) => err instanceof DeciderConfigError && /不存在或已被删除.*@成员/.test(err.message),
        );
    });

    it("显式配置 deciderModel 类型不支持（image）：fail-fast 抛 DeciderConfigError", async () => {
        state.resolveModel.mockResolvedValue({ type: "image", model: {}, models: {} });
        await expect(decideAutoResponders("hi", "主人", MEMBERS)).rejects.toSatisfy(
            (err: unknown) => err instanceof DeciderConfigError && /不支持路由决选.*@成员/.test(err.message),
        );
    });

    it("hub 回落模型（未显式配 deciderModel）不存在或类型不支持：warn + 安全降级 undefined", async () => {
        state.extensionConfig = {};
        state.hubConfig = { defaultProvider: "openai", defaultModel: "dall-e-3" };
        state.resolveModel.mockResolvedValue({ type: "image", model: {}, models: {} });
        await expect(decideAutoResponders("hi", "主人", MEMBERS)).resolves.toBeUndefined();
        expect(state.warn).toHaveBeenCalledWith(expect.stringContaining("不支持路由决选"), undefined);

        state.warn.mockClear();
        state.resolveModel.mockResolvedValue(null);
        await expect(decideAutoResponders("hi", "主人", MEMBERS)).resolves.toBeUndefined();
        expect(state.warn).toHaveBeenCalledWith(expect.stringContaining("未找到"), undefined);
    });

    it("chat 模型运行期输出无法解析 / 超时：安全降级 undefined 并记 logger.warn", async () => {
        state.extensionConfig = { deciderModel: "openai/gpt-4o-mini" };
        state.resolveModel.mockResolvedValue({ type: "chat", model: { provider: "openai", id: "gpt-4o-mini" }, models: {} });
        state.directCall.mockResolvedValue({ text: "完全不是 JSON" });
        await expect(decideAutoResponders("hi", "主人", MEMBERS)).resolves.toBeUndefined();
        expect(state.warn).toHaveBeenCalledWith(expect.stringContaining("输出无法解析"), undefined);

        state.warn.mockClear();
        state.directCall.mockRejectedValue(new Error("request timeout"));
        await expect(decideAutoResponders("hi", "主人", MEMBERS)).resolves.toBeUndefined();
        expect(state.warn).toHaveBeenCalledWith(expect.stringContaining("request timeout"), undefined);
    });

    it("chat 模型路由：未配 deciderModel 时回落 hub 默认模型，支持返回 1~2 位成员", async () => {
        state.extensionConfig = {};
        state.hubConfig = { defaultProvider: "openai", defaultModel: "gpt-4o-mini" };
        state.resolveModel.mockResolvedValue({ type: "chat", model: { provider: "openai", id: "gpt-4o-mini" }, models: {} });
        state.directCall.mockResolvedValue({ text: '```json\n{"picks":["m2","m3"]}\n```' });
        const picks = await decideAutoResponders("需要前端和后端一起评估", "主人", MEMBERS, "s1", [
            { speaker: "主人", text: "之前聊过接口" },
        ]);
        expect(picks).toEqual(["m2", "m3"]);
        expect(state.resolveModel).toHaveBeenCalledWith({
            provider: "openai",
            model: "gpt-4o-mini",
        });
        const [, callOpts] = state.directCall.mock.calls[0] as [unknown, { prompt: string; thinkingLevel?: string }];
        expect(callOpts.thinkingLevel).toBeUndefined();
        expect(callOpts.prompt).toContain("之前聊过接口");
    });

    it("parseChatDeciderPicks：过滤幻觉 key、兼容多花括号说明文本与单字符串 picks，限最多 2 位", () => {
        const valid = new Set(["m1", "m2", "m3"]);
        expect(parseChatDeciderPicks('{"picks":["m2","ghost","m2","m3","m1"]}', valid)).toEqual(["m2", "m3"]);
        expect(parseChatDeciderPicks('分析 {context} 后选择 {"picks":"m2"}', valid)).toEqual(["m2"]);
        expect(parseChatDeciderPicks("无法解析的文本", valid)).toBeUndefined();
    });

    it("决出高置信：返回选中成员 key，问题表面含名册与消息", async () => {
        state.classify.mockResolvedValue(choiceAnswer("m2", 0.9));
        await expect(decideAutoResponders("帮忙看下乙", "主人", MEMBERS)).resolves.toEqual(["m2"]);
        const [, context, options] = state.classify.mock.calls[0] as any[];
        expect(String(context.state)).toContain("帮忙看下乙");
        expect(String(context.state)).toContain("乙");
        expect(context.questions.pick.type).toBe("choice");
        expect(Object.keys(context.questions.pick.criteria)).toEqual(["m1", "m2", "m3"]);
        // 1.5s 超时预算以 AbortSignal 下发
        expect(options?.signal).toBeInstanceOf(AbortSignal);
        expect(DECIDER_TIMEOUT_MS).toBe(1500);
    });

    it(`低置信（<${DECIDER_MIN_PROBABILITY}）：降级`, async () => {
        state.classify.mockResolvedValue(choiceAnswer("m2", 0.59));
        await expect(decideAutoResponders("hi", "主人", MEMBERS)).resolves.toBeUndefined();
    });

    it("选中项不在名册（幻觉 key）：降级", async () => {
        state.classify.mockResolvedValue(choiceAnswer("m999", 0.99));
        await expect(decideAutoResponders("hi", "主人", MEMBERS)).resolves.toBeUndefined();
    });

    it("stopReason=error：降级", async () => {
        state.classify.mockResolvedValue({ answers: {}, stopReason: "error", errorMessage: "boom" });
        await expect(decideAutoResponders("hi", "主人", MEMBERS)).resolves.toBeUndefined();
    });

    it("classify 抛异常（超时/网络）：吞掉降级，永不抛错", async () => {
        state.classify.mockRejectedValue(new Error("timeout"));
        await expect(decideAutoResponders("hi", "主人", MEMBERS)).resolves.toBeUndefined();
    });
});

describe("resolvePostResponders 路由装饰", () => {
    it("决出：注入 member 模式（picks=决选成员）", async () => {
        state.classify.mockResolvedValue(choiceAnswer("m3", 0.8));
        await expect(resolvePostResponders("随便聊聊", autoDoc(), "主人")).resolves.toEqual({
            kind: "dispatch",
            picks: ["m3"],
        });
    });

    it("未决出：保持 auto 原语义（members[0]）", async () => {
        state.classify.mockResolvedValue(choiceAnswer("m2", 0.3));
        await expect(resolvePostResponders("随便聊聊", autoDoc(), "主人")).resolves.toEqual({
            kind: "dispatch",
            picks: ["m1"],
        });
    });

    it("显式 @：不经 decider（classify 零调用），@ 路由优先", async () => {
        await expect(resolvePostResponders("@乙 来看看", autoDoc(), "主人")).resolves.toEqual({
            kind: "dispatch",
            picks: ["m2"],
        });
        expect(state.classify).not.toHaveBeenCalled();
    });

    it("@everyone：不经 decider，全员派发", async () => {
        await expect(resolvePostResponders("@everyone 开会", autoDoc(), "主人")).resolves.toEqual({
            kind: "dispatch",
            picks: ["m1", "m2", "m3"],
        });
        expect(state.classify).not.toHaveBeenCalled();
    });

    it("非 auto 模式直通纯路由（decider 零调用）", async () => {
        const doc = { ...autoDoc(), defaultResponder: { kind: "mentions" as const } };
        await expect(resolvePostResponders("随便聊聊", doc, "主人")).resolves.toEqual({
            kind: "skip",
            reason: "mentions 模式：无 @ 不接话",
        });
        expect(state.classify).not.toHaveBeenCalled();
    });

    it("显式 @ 绕过显式配置损坏的 deciderModel：不抛错并按 @ 路由", async () => {
        state.extensionConfig = { deciderModel: "broken-no-slash" };
        await expect(resolvePostResponders("@乙 来看看", autoDoc(), "主人")).resolves.toEqual({
            kind: "dispatch",
            picks: ["m2"],
        });
        expect(state.resolveModel).not.toHaveBeenCalled();
    });

    it("auto 无 @ 且显式 deciderModel 配置损坏：resolvePostResponders 透传 fail-fast 错误", async () => {
        state.extensionConfig = { deciderModel: "broken-no-slash" };
        await expect(resolvePostResponders("随便聊聊", autoDoc(), "主人")).rejects.toThrow(/格式非法.*@成员/);
    });

    it("决选成员注入后仍过纯路由存活校验：dead key → skip 原语义", async () => {
        // 名册中途被换（决选时在场、派发时已移除）不会绕过 router 校验
        state.classify.mockResolvedValue(choiceAnswer("m2", 0.9));
        const doc = autoDoc([MEMBERS[0]!, MEMBERS[2]!]); // 名册无 m2，但 classify 返回 m2
        // criteria 由名册生成——m2 不在 criteria，classify mock 仍返回 m2（幻觉路径）
        await expect(resolvePostResponders("hi", doc, "主人")).resolves.toEqual({
            kind: "dispatch",
            picks: ["m1"],
        });
    });
});
