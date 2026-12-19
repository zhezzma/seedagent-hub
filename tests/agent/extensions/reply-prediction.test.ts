/**
 * reply-prediction 扩展的核心单元：
 * - parseSuggestion：模型输出 → 一条建议（反 AI 味清洗）
 * - 会话开关三层覆盖（sessions > agents > default；缺省开启）
 * - predictOnRunEnd 门槛与投递（aborted / stopReason / 交互等待 / 模型缺失跳过；
 *   命中时缓存 + WS 广播）
 * - voice 画像蒸馏落盘与重蒸馏门槛
 *
 * LLM 链（resolveModel/directCall）、sessionOps、interactive 挂起判定全部 mock——
 * 观察点在扩展自身的状态机与清洗逻辑，不在模型调用。
 */
import { describe, expect, it, vi, beforeEach } from "vitest";
import type { EntryRecord } from "@earendil-works/pi-durable";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import type { ExtensionContext } from "@seedagent/sdk";

const mockStore: { config: Record<string, Record<string, unknown>> } = { config: {} };
const dataRoot = mkdtempSync(join(tmpdir(), `reply-prediction-test-${randomUUID()}-`));

const directCallMock = vi.fn(async () => ({ text: "继续，把错误处理也加上" }));
const isInteractiveHangMock = vi.fn(() => false);
const broadcastMock = vi.fn();

const configApi = {
    get: <T>() => mockStore.config["reply-prediction"] as T,
    update: (updater: (current: Record<string, unknown>) => Record<string, unknown>) => {
        mockStore.config["reply-prediction"] = updater(mockStore.config["reply-prediction"] ?? {});
    },
};
const logApi = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };

const mockCtx = {
    id: "reply-prediction",
    config: configApi,
    log: logApi,
    paths: { dataDir: dataRoot },
    models: {
        resolveModel: vi.fn(async ({ provider, model }: { provider: string; model: string }) => ({ provider, model, type: "llm" })),
        directCall: (...args: unknown[]) => directCallMock(...args),
    },
    sessions: {
        ensure: vi.fn(async () => ({ postCustomMessage: vi.fn() })),
        info: vi.fn(async () => ({ agentId: "a1" })),
        isInteractiveHang: (...args: unknown[]) => isInteractiveHangMock(...args),
        emit: vi.fn(),
        trackRunEndWork: () => {},
    },
    events: {
        broadcast: broadcastMock,
        emit: vi.fn(),
    },
    host: {
        contracts: {
            getInteractiveTools: async () => ({}),
        },
    },
} as unknown as ExtensionContext;

import { parseSuggestion, predictOnRunEnd as _predictOnRunEnd, snapshotSuggestion, clearSuggestion, REPLY_SUGGESTION_EVENT, dialogWindow, edgeTruncate, buildUserPrompt, buildSystemPrompt } from "@/extensions/reply-prediction/predictor.js";
import { activate } from "@/extensions/reply-prediction/index.js";
import { createReplyPredictionConfig } from "@/extensions/reply-prediction/config.js";
import { distillVoiceProfile as _distillVoiceProfile, readVoiceProfile as _readVoiceProfile, shouldDistillVoice as _shouldDistillVoice } from "@/extensions/reply-prediction/voice.js";

const cfg = createReplyPredictionConfig({ config: configApi, log: logApi });
const sessionObserver = activate(mockCtx).sessionObserver!;
const readEnabledConfig = () => cfg.readEnabledConfig();
const shouldPredictForTarget = (sid?: string | null, aid?: string | null) => cfg.shouldPredictForTarget(sid, aid);
const enableSessionPrediction = (sid: string) => cfg.enableSessionPrediction(sid);
const disableSessionPrediction = (sid: string) => cfg.disableSessionPrediction(sid);
const removeSessionFromPrediction = (sid: string) => cfg.removeSessionFromPrediction(sid);
const readTailTurns = () => cfg.readTailTurns();
const predictOnRunEnd = (sessionId: string, agentId: string, entries: readonly EntryRecord[], aborted: boolean, sessionModel?: { provider: string; modelId: string }) =>
    _predictOnRunEnd(mockCtx, cfg, sessionId, agentId, entries, aborted, sessionModel);
const distillVoiceProfile = (agentId: string, msgs: string[], call: (s: string, p: string) => Promise<string>, existing?: string | null) =>
    _distillVoiceProfile(dataRoot, agentId, msgs, call, existing, logApi);
const readVoiceProfile = (agentId: string) => _readVoiceProfile(dataRoot, agentId);
const shouldDistillVoice = (agentId: string, count: number) => _shouldDistillVoice(dataRoot, agentId, count);

function entry(id: string, role: "user" | "assistant", text: string, extra: Record<string, unknown> = {}): EntryRecord {
    return {
        id,
        conversationId: "c1",
        kind: "message",
        model: [{ role, content: [{ type: "text", text }] } as never],
        ...extra,
    } as EntryRecord;
}

function setModelConfig(provider?: string, model?: string, injectText?: string): void {
    mockStore.config["reply-prediction"] = {
        ...(mockStore.config["reply-prediction"] ?? {}),
        ...(provider === undefined ? {} : { defaultProvider: provider }),
        ...(model === undefined ? {} : { defaultModel: model }),
        ...(injectText === undefined ? {} : { injectText }),
    };
}

beforeEach(() => {
    mockStore.config = {};
    broadcastMock.mockClear();
    directCallMock.mockClear();
    isInteractiveHangMock.mockClear();
    isInteractiveHangMock.mockReturnValue(false);
    directCallMock.mockResolvedValue({ text: "继续，把错误处理也加上" } as never);
    clearSuggestion("s1");
    clearSuggestion("s2");
});

describe("parseSuggestion（模型输出清洗）", () => {
    it("原文直通", () => {
        expect(parseSuggestion("帮我改下那个 bug")).toBe("帮我改下那个 bug");
    });

    it("剥前后引号", () => {
        expect(parseSuggestion("「好的，继续」")).toBe("好的，继续");
        expect(parseSuggestion("\"重构一下吧\"")).toBe("重构一下吧");
    });

    it("剥标签前缀", () => {
        expect(parseSuggestion("用户：再跑一次测试")).toBe("再跑一次测试");
        expect(parseSuggestion("预测：这个思路可以")).toBe("这个思路可以");
    });

    it("取首个非空行", () => {
        expect(parseSuggestion("\n\n第一行\n第二行")).toBe("第一行");
    });

    it("代码围栏剥离", () => {
        expect(parseSuggestion("```\n就这样吧\n```")).toBe("就这样吧");
    });

    it("空输出放弃", () => {
        expect(parseSuggestion("")).toBeUndefined();
        expect(parseSuggestion("   \n \n")).toBeUndefined();
        expect(parseSuggestion("「」")).toBeUndefined();
    });

    it("超长不截断（输出直通——半截建议比长建议更没用，砍尾加省略号只会坑用户）", () => {
        const long = "长".repeat(200);
        expect(parseSuggestion(long)).toBe(long);
    });

    it("提取 <message> 标签内容（两段式输出）", () => {
        const raw = "<thoughts>\n任务状态：改造闭环。\n</thoughts>\n<message>跑一遍全流程看看还有没有漏接的报错</message>";
        expect(parseSuggestion(raw)).toBe("跑一遍全流程看看还有没有漏接的报错");
    });

    it("标签内容仍走清洗链（剥引号）", () => {
        expect(parseSuggestion("<message>「就这样吧」</message>")).toBe("就这样吧");
    });

    it("多个 message 标签取最后一个", () => {
        expect(parseSuggestion("<message>第一条</message>\n<message>第二条</message>")).toBe("第二条");
    });

    it("标签空内容放弃（宁可无建议）", () => {
        expect(parseSuggestion("<thoughts>x</thoughts>\n<message></message>")).toBeUndefined();
    });

    it("S1：<message> 未闭合 → 剥标签残留后降级提取内容（不泄漏 thoughts）", () => {
        const raw = "<thoughts>\n任务：登录限流改造进行中\n</thoughts>\n<message>把限流也加到注册接口";
        expect(parseSuggestion(raw)).toBe("把限流也加到注册接口");
    });

    it("S2：只输出 thoughts 无 message → 放弃（宁无建议不泄漏推断）", () => {
        expect(parseSuggestion("<thoughts>任务状态：改了登录接口\n下一步：跑测试</thoughts>")).toBeUndefined();
    });

    it("S6：thoughts 内复述 <message> 字样不误触提取，真建议存活", () => {
        const raw = "<thoughts>x\n提到 <message> 标签\n</thoughts>\n<message>真正建议</message>";
        expect(parseSuggestion(raw)).toBe("真正建议");
    });

    it("C1：<thoughts> 与 <message> 双未闭合（超时截断形态）→ 放弃不泄漏", () => {
        const raw = "<thoughts>\n任务：登录限流改造\n\n<message>把限流加到注册接口";
        expect(parseSuggestion(raw)).toBeUndefined();
    });

    it("C2：只输出未闭合 <thoughts> → 放弃不泄漏", () => {
        expect(parseSuggestion("<thoughts>\n用户在改登录接口，下一步跑测试")).toBeUndefined();
    });

    it("C7：孤立 </thoughts>（多发的闭合标签）不残留言字号面量", () => {
        expect(parseSuggestion("<thoughts>a</thoughts>\n</thoughts>\n把限流加到注册接口")).toBe("把限流加到注册接口");
    });

    it("标签内多行内容不被首行折叠（标签已是精确边界）", () => {
        const raw = "<message>我看下这个报错\nconst x = 1;</message>";
        expect(parseSuggestion(raw)).toBe("我看下这个报错\nconst x = 1;");
    });

    it("B1：复数变体空标签对（<messages></messages>）→ 放弃，标签字面量绝不进输入框", () => {
        expect(parseSuggestion("<thoughts>分析中</thoughts>\n<messages></messages>")).toBeUndefined();
        expect(parseSuggestion("<messages></messages>")).toBeUndefined();
    });

    it("B2：开闭标签拼写不一致的变体空对（<messsages></messages> 实测形态）→ 放弃", () => {
        expect(parseSuggestion("<messsages></messages>")).toBeUndefined();
    });

    it("B3：任意纯标记输出无正文 → 放弃（契约外标签变体的兜底防线）", () => {
        expect(parseSuggestion("<reply></reply>")).toBeUndefined();
        expect(parseSuggestion("<foo/>")).toBeUndefined();
    });

    it("B4：复数变体标签含真内容 → 提取内容（不丢建议）", () => {
        const raw = "<thoughts>分析中</thoughts>\n<messages>再跑一遍测试</messages>";
        expect(parseSuggestion(raw)).toBe("再跑一遍测试");
    });

    it("B5：变体标签多行内容完整保留（与单数标签同待遇）", () => {
        const raw = "<messages>\n我看下这个报错\nconst x = 1;\n</messages>";
        expect(parseSuggestion(raw)).toBe("我看下这个报错\nconst x = 1;");
    });

    it("B6：生产日志实测泄漏形态回归（2026-10-26.log 04:54/06:38 两起）", () => {
        // 06:38:01 GYJClient-2414：text=<messages></messages> 空对原样入缓存
        expect(parseSuggestion("<messages></messages>")).toBeUndefined();
        // 04:54:27 GYJClient-1494：text=<memory> 孤立未闭合标签泄漏
        expect(parseSuggestion("<memory>")).toBeUndefined();
        expect(parseSuggestion("<thoughts>x</thoughts>\n<memory>")).toBeUndefined();
    });
});

describe("会话开关三层覆盖（sessions > agents > default，缺省开启）", () => {
    it("enabled 节点缺失 → 默认全开", () => {
        expect(shouldPredictForTarget("s1", "a1")).toBe(true);
        expect(readEnabledConfig()).toEqual({ default: true, agents: {}, sessions: {} });
    });

    it("default=false 关全局", () => {
        mockStore.config["reply-prediction"] = { enabled: { default: false, agents: {}, sessions: {} } };
        expect(shouldPredictForTarget("s1", "a1")).toBe(false);
    });

    it("agent 覆盖 default；session 覆盖 agent", () => {
        mockStore.config["reply-prediction"] = { enabled: { default: false, agents: { a1: true }, sessions: {} } };
        expect(shouldPredictForTarget("s1", "a1")).toBe(true);
        expect(shouldPredictForTarget("s1", "a2")).toBe(false);

        mockStore.config["reply-prediction"] = { enabled: { default: true, agents: { a1: true }, sessions: { s1: false } } };
        expect(shouldPredictForTarget("s1", "a1")).toBe(false);
        expect(shouldPredictForTarget("s2", "a1")).toBe(true);
    });

    it("非法节点 → 拒绝服务（返回 null，预测全关）", () => {
        mockStore.config["reply-prediction"] = { enabled: { default: "yes", agents: {}, sessions: {} } };
        expect(readEnabledConfig()).toBeNull();
        expect(shouldPredictForTarget("s1", "a1")).toBe(false);
    });

    it("/predict 会话开关写 sessions 层且幂等", () => {
        expect(enableSessionPrediction("s1")).toBe("updated");
        expect(shouldPredictForTarget("s1", "a1")).toBe(true);
        expect(enableSessionPrediction("s1")).toBe("unchanged");

        expect(disableSessionPrediction("s1")).toBe("updated");
        expect(shouldPredictForTarget("s1", "a1")).toBe(false);

        expect(removeSessionFromPrediction("s1")).toBe("updated");
        expect(shouldPredictForTarget("s1", "a1")).toBe(true); // 回落 default=true
        expect(removeSessionFromPrediction("s1")).toBe("unchanged");
    });
});

describe("readTailTurns（上下文回合数）", () => {
    it("缺省 → 6", () => {
        expect(readTailTurns()).toBe(6);
    });

    it("合法整数直通", () => {
        mockStore.config["reply-prediction"] = { tailTurns: 10 };
        expect(readTailTurns()).toBe(10);
    });

    it("越界 clamp 到 2~20", () => {
        mockStore.config["reply-prediction"] = { tailTurns: 1 };
        expect(readTailTurns()).toBe(2);
        mockStore.config["reply-prediction"] = { tailTurns: 50 };
        expect(readTailTurns()).toBe(20);
    });

    it("非法值（字符串/小数/负数）回落默认 6", () => {
        for (const bad of ["8", 6.5, -3]) {
            mockStore.config["reply-prediction"] = { tailTurns: bad };
            expect(readTailTurns()).toBe(6);
        }
    });
});

describe("prompt 管线（单一对话流 + 两段式指令）", () => {
    it("edgeTruncate：短文直通，长文保头尾丢中间", () => {
        expect(edgeTruncate("短消息")).toBe("短消息");
        const long = "A".repeat(800);
        const cut = edgeTruncate(long);
        expect(cut.length).toBeLessThan(long.length);
        expect(cut.startsWith("A".repeat(150))).toBe(true);
        expect(cut.endsWith("A".repeat(150))).toBe(true);
        expect(cut).toContain("……");
    });

    it("dialogWindow：按回合数从尾部收集，连发 user 不挤掉 assistant", () => {
        const msgs = [
            { role: "user", text: "u1" },
            { role: "assistant", text: "a1" },
            { role: "user", text: "u2" },
            { role: "user", text: "u3（连发）" },
            { role: "assistant", text: "a2" },
        ];
        // 1 回合：a2 + 其前面连发 user 块（u2、u3 同属一次输入，不切半）
        expect(dialogWindow(msgs, 1).map((m) => m.text)).toEqual(["u2", "u3（连发）", "a2"]);
        // 2 回合：再加 a1 + 其前面的 u1 → 全量
        expect(dialogWindow(msgs, 2).map((m) => m.text)).toEqual(["u1", "a1", "u2", "u3（连发）", "a2"]);
        // 回合不足 → 全量（尽力给上下文）；0 回合 → 空
        expect(dialogWindow(msgs, 99)).toHaveLength(5);
        expect(dialogWindow(msgs, 0)).toHaveLength(0);
    });

    it("buildUserPrompt：单一对话流区块 + 用户原文锚点 + 统一截断", () => {
        const msgs = [
            { role: "user", text: "帮我把登录加上限流" },
            { role: "assistant", text: "已加上。滑动窗口 5 次/分钟。" },
            { role: "user", text: "错误提示也换成中文吧" },
        ];
        const prompt = buildUserPrompt(msgs, 6);
        expect(prompt).toContain("## 最近对话（从旧到新）");
        expect(prompt).toContain("用户：帮我把登录加上限流");
        expect(prompt).toContain("助手：已加上。滑动窗口 5 次/分钟。");
        expect(prompt).toContain("用户：错误提示也换成中文吧");
        // 单一对话流：不再有旧的分块标题
        expect(prompt).not.toContain("热层");
        expect(prompt).not.toContain("对话尾");
    });

    it("buildUserPrompt：超长消息统一头尾截断", () => {
        const long = "x".repeat(800);
        const prompt = buildUserPrompt([{ role: "user", text: long }], 2);
        expect(prompt).toContain("x".repeat(150));
        expect(prompt).not.toContain("x".repeat(300));
    });

    it("buildSystemPrompt：两段式输出契约 + 铁律禁空洞应答", () => {
        const prompt = buildSystemPrompt();
        expect(prompt).toContain("<thoughts>");
        expect(prompt).toContain("<message>");
        expect(prompt).not.toContain("热层");
        // 铁律点名禁止万能应付句（精确锁定铁律行，「推理要求」里的「继续推进」不算数）
        expect(prompt).toContain("「好的」「谢谢」「继续」");
    });
});

describe("predictOnRunEnd（门槛 + 投递）", () => {
    const entries = [
        entry("e1", "user", "帮我看下这个报错"),
        entry("e2", "assistant", "这是空指针，建议加判空。"),
    ];

    it("无可用模型（显式未配置且无 session 模型）→ 跳过（不调用不发射）", async () => {
        await predictOnRunEnd("s1", "a1", entries, false);
        expect(directCallMock).not.toHaveBeenCalled();
        expect(broadcastMock).not.toHaveBeenCalled();
    });

    it("session 模型模式（设置表单勾选态）：未配置显式模型 → 用会话当前模型预测", async () => {
        await predictOnRunEnd("s1", "a1", entries, false, { provider: "sess-p", modelId: "sess-m" });
        expect(directCallMock).toHaveBeenCalledTimes(1);
        expect(directCallMock.mock.calls[0]![0]).toMatchObject({ provider: "sess-p", model: "sess-m" });
        expect(broadcastMock).toHaveBeenCalledWith({ sessionId: "s1", event: REPLY_SUGGESTION_EVENT, data: { text: "继续，把错误处理也加上" } });
        expect(snapshotSuggestion("s1")?.text).toBe("继续，把错误处理也加上");
    });

    it("显式配置优先于 session 模型", async () => {
        setModelConfig("p", "m");
        await predictOnRunEnd("s1", "a1", entries, false, { provider: "sess-p", modelId: "sess-m" });
        expect(directCallMock).toHaveBeenCalledTimes(1);
        expect(directCallMock.mock.calls[0]![0]).toMatchObject({ provider: "p", model: "m" });
    });

    it("正常路径：预测 → 缓存 + 发射 ext.reply_suggestion", async () => {
        setModelConfig("p", "m");
        await predictOnRunEnd("s1", "a1", entries, false);
        expect(directCallMock).toHaveBeenCalledTimes(1);
        expect(broadcastMock).toHaveBeenCalledWith({ sessionId: "s1", event: REPLY_SUGGESTION_EVENT, data: { text: "继续，把错误处理也加上" } });
        expect(snapshotSuggestion("s1")?.text).toBe("继续，把错误处理也加上");
    });

    it("模型输出清洗后入缓存（剥引号）", async () => {
        setModelConfig("p", "m");
        directCallMock.mockResolvedValue({ text: "「换个思路试试」" } as never);
        await predictOnRunEnd("s1", "a1", entries, false);
        expect(broadcastMock).toHaveBeenCalledWith({ sessionId: "s1", event: REPLY_SUGGESTION_EVENT, data: { text: "换个思路试试" } });
    });

    it("aborted（abortPending 快照）→ 跳过", async () => {
        setModelConfig("p", "m");
        await predictOnRunEnd("s1", "a1", entries, true);
        expect(directCallMock).not.toHaveBeenCalled();
    });

    it("尾部 assistant stopReason=aborted → 跳过（abortPending 已复位的窄窗口）", async () => {
        setModelConfig("p", "m");
        const abortedTail = [...entries, entry("e3", "assistant", "中途打断", { model: [{ role: "assistant", content: [{ type: "text", text: "中途打断" }], stopReason: "aborted" } as never] })] as EntryRecord[];
        await predictOnRunEnd("s1", "a1", abortedTail, false);
        expect(directCallMock).not.toHaveBeenCalled();
    });

    it("交互等待回合（isInteractiveHang）→ 跳过：回复未完成预测必过期", async () => {
        setModelConfig("p", "m");
        isInteractiveHangMock.mockReturnValue(true);
        await predictOnRunEnd("s1", "a1", entries, false);
        expect(directCallMock).not.toHaveBeenCalled();
        expect(broadcastMock).not.toHaveBeenCalled();
    });

    it("会话开关关闭 → 跳过", async () => {
        setModelConfig("p", "m");
        disableSessionPrediction("s1");
        await predictOnRunEnd("s1", "a1", entries, false);
        expect(directCallMock).not.toHaveBeenCalled();
    });

    it("模型解析失败/调用抛错 → 静默（不发射不缓存）", async () => {
        setModelConfig("p", "m");
        directCallMock.mockRejectedValue(new Error("boom"));
        await expect(predictOnRunEnd("s1", "a1", entries, false)).resolves.toBeUndefined();
        expect(broadcastMock).not.toHaveBeenCalled();
        expect(snapshotSuggestion("s1")).toBeUndefined();
    });

    it("prompt 注入对话流（directCall 收到用户原文锚点 + 尾部回合窗口）", async () => {
        setModelConfig("p", "m");
        mockStore.config["reply-prediction"] = { ...mockStore.config["reply-prediction"], tailTurns: 2 };
        await predictOnRunEnd("s1", "a1", entries, false);
        const prompt = directCallMock.mock.calls[0]![1].prompt as string;
        expect(prompt).toContain("## 最近对话（从旧到新）");
        expect(prompt).toContain("用户：帮我看下这个报错");
        expect(prompt).toContain("这是空指针");
        expect(prompt).toContain("用户：");
        expect(prompt).toContain("助手：");
    });

    it("空分支（无消息）→ 跳过", async () => {
        setModelConfig("p", "m");
        await predictOnRunEnd("s1", "a1", [], false);
        expect(directCallMock).not.toHaveBeenCalled();
    });

    it("per-session epoch：迟到旧预测不覆盖新轮建议，也不重复广播", async () => {
        setModelConfig("p", "m");
        let resolveFirst!: (val: { text: string }) => void;
        let resolveSecond!: (val: { text: string }) => void;
        directCallMock
            .mockImplementationOnce(() => new Promise((r) => { resolveFirst = r as never; }) as never)
            .mockImplementationOnce(() => new Promise((r) => { resolveSecond = r as never; }) as never);

        const firstRun = predictOnRunEnd("s1", "a1", entries, false);
        await vi.waitFor(() => expect(resolveFirst).toBeDefined());

        const secondRun = predictOnRunEnd("s1", "a1", entries, false);
        await vi.waitFor(() => expect(resolveSecond).toBeDefined());

        // 第二轮先返回并写入缓存+广播
        resolveSecond({ text: "新轮建议" });
        await secondRun;
        expect(snapshotSuggestion("s1")?.text).toBe("新轮建议");
        expect(broadcastMock).toHaveBeenCalledTimes(1);

        // 第一轮迟到返回：epoch 已过期，直接丢弃，不覆盖缓存也不广播
        resolveFirst({ text: "过时旧建议" });
        await firstRun;
        expect(snapshotSuggestion("s1")?.text).toBe("新轮建议");
        expect(broadcastMock).toHaveBeenCalledTimes(1);
    });

    it("per-session epoch：在飞预测期间 clearSuggestion（会话删除/清除）→ 迟到结果不复活 ghost text", async () => {
        setModelConfig("p", "m");
        let resolveInFlight!: (val: { text: string }) => void;
        directCallMock.mockImplementationOnce(() => new Promise((r) => { resolveInFlight = r as never; }) as never);

        const run = predictOnRunEnd("s1", "a1", entries, false);
        await vi.waitFor(() => expect(resolveInFlight).toBeDefined());

        clearSuggestion("s1");
        resolveInFlight({ text: "已删会话的幽灵建议" });
        await run;

        expect(snapshotSuggestion("s1")).toBeUndefined();
        expect(broadcastMock).not.toHaveBeenCalled();
    });

    it("per-session epoch：新轮因 aborted 跳过时仍推进 epoch，使上一轮迟到预测失效", async () => {
        setModelConfig("p", "m");
        let resolveOld!: (val: { text: string }) => void;
        directCallMock.mockImplementationOnce(() => new Promise((r) => { resolveOld = r as never; }) as never);

        const oldRun = predictOnRunEnd("s1", "a1", entries, false);
        await vi.waitFor(() => expect(resolveOld).toBeDefined());

        await predictOnRunEnd("s1", "a1", entries, true);
        resolveOld({ text: "中断前的旧建议" });
        await oldRun;

        expect(snapshotSuggestion("s1")).toBeUndefined();
        expect(broadcastMock).not.toHaveBeenCalled();
    });
});

describe("sessionObserver 接线（run_end → run-end-work 排空 → 送达）", () => {
    const entries = [
        entry("e1", "user", "帮我看下这个报错"),
        entry("e2", "assistant", "这是空指针，建议加判空。"),
    ];

    /** ActiveSession 假件：observe 捕获派发器；getBranchEntries 可控；
     *  snapshot 返回会话当前模型（session 模型模式的观察者入参）。 */
    function makeActive(id: string, abortPending: boolean, config: { provider: string; modelId: string } = { provider: "p", modelId: "m" }) {
        let listener: ((event: { type: string }) => void) | null = null;
        const active = {
            id,
            abortPending,
            observe: (fn: (event: { type: string }) => void) => {
                listener = fn;
                return () => { listener = null; };
            },
            getBranchEntries: () => Promise.resolve(entries),
            snapshot: () => ({ busy: false, config: { ...config, thinkingLevel: "off", activeTools: [] } }),
        };
        return {
            active,
            dispatch: (type: string) => listener?.({ type }),
        };
    }

    it("run_end 派发后 fire-and-forget 完成预测并广播（WS 线，SSE 快线已删）", async () => {
        setModelConfig("p", "m");
        const { active, dispatch } = makeActive("s1", false);
        const detach = sessionObserver("a1", active as never);

        dispatch("run_end");
        // fire-and-forget：不占 done 排空，等微任务链自然完成
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(broadcastMock).toHaveBeenCalledWith({ sessionId: "s1", event: REPLY_SUGGESTION_EVENT, data: { text: "继续，把错误处理也加上" } });
        expect(broadcastMock).toHaveBeenCalledWith({
            sessionId: "s1",
            event: REPLY_SUGGESTION_EVENT,
            data: { text: "继续，把错误处理也加上" },
        });

        detach();
    });

    it("session 模型模式：无显式配置时用 active.snapshot().config 的模型", async () => {
        // 不 setModelConfig——观察者从假件 config 拿 {provider: "sess-p", modelId: "sess-m"}
        const { active, dispatch } = makeActive("s1", false, { provider: "sess-p", modelId: "sess-m" });
        const detach = sessionObserver("a1", active as never);

        dispatch("run_end");
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(directCallMock).toHaveBeenCalledTimes(1);
        expect(directCallMock.mock.calls[0]![0]).toMatchObject({ provider: "sess-p", model: "sess-m" });
        expect(broadcastMock).toHaveBeenCalledWith({ sessionId: "s1", event: REPLY_SUGGESTION_EVENT, data: { text: "继续，把错误处理也加上" } });

        detach();
    });

    it("非 run_end 事件不触发；abortPending 会话不发射", async () => {
        setModelConfig("p", "m");
        const { active, dispatch } = makeActive("s1", true);
        const detach = sessionObserver("a1", active as never);

        dispatch("message_start");
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(directCallMock).not.toHaveBeenCalled();

        dispatch("run_end");
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(broadcastMock).not.toHaveBeenCalled();

        detach();
    });
});

describe("voice 画像（蒸馏落盘 + 门槛）", () => {
    it("消息不足 20 条不蒸馏；满 20 条首次蒸馏", () => {
        expect(shouldDistillVoice("a1", 5)).toBe(false);
        expect(shouldDistillVoice("a1", 20)).toBe(true);
    });

    it("蒸馏落盘可回读，frontmatter 计数驱动重蒸馏门槛", async () => {
        expect(readVoiceProfile("a1")).toBeUndefined();

        const messages = Array.from({ length: 25 }, (_, i) => `第 ${i} 条消息`);
        await distillVoiceProfile("a1", messages, async () => "- 短句为主\n- 爱用波浪号～");

        const body = readVoiceProfile("a1");
        expect(body).toContain("短句为主");
        expect(shouldDistillVoice("a1", 40)).toBe(false); // 40 < 25 + 20
        expect(shouldDistillVoice("a1", 45)).toBe(true); // 45 >= 25 + 20
    });

    it("空蒸馏输出不落盘", async () => {
        await distillVoiceProfile("a2", ["msg"], async () => "  \n ");
        expect(readVoiceProfile("a2")).toBeUndefined();
    });

    it("预测 prompt 注入画像与自我说明", async () => {
        mockStore.config["reply-prediction"] = {
            defaultProvider: "p",
            defaultModel: "m",
            injectText: "我是中文用户，说话简短",
        };
        await distillVoiceProfile("a3", Array.from({ length: 20 }, (_, i) => `msg ${i}`), async () => "- 口头禅：emm");

        await predictOnRunEnd("s2", "a3", [entry("e1", "user", "继续"), entry("e2", "assistant", "好")], false);
        const options = directCallMock.mock.calls[0]![1] as { systemPrompt: string };
        expect(options.systemPrompt).toContain("我是中文用户，说话简短");
        expect(options.systemPrompt).toContain("口头禅：emm");
    });

    it("增量蒸馏：已有旧画像时注入蒸馏 prompt（新样本 + 旧画像合并）", async () => {
        await distillVoiceProfile("a4", Array.from({ length: 20 }, (_, i) => `msg ${i}`), async () => "- 旧画像要点：短句为主");

        let seenPrompt = "";
        await distillVoiceProfile("a4", Array.from({ length: 45 }, (_, i) => `新消息 ${i}`), async (_sys, prompt) => {
            seenPrompt = prompt;
            return "- 合并后的画像";
        });
        expect(seenPrompt).toContain("现有画像");
        expect(seenPrompt).toContain("旧画像要点：短句为主");
        expect(seenPrompt).toContain("新消息 44");
        expect(readVoiceProfile("a4")).toBe("- 合并后的画像");
    });

    it("蒸馏 system prompt 要求例句 few-shot", async () => {
        let seenSystem = "";
        await distillVoiceProfile("a5", ["例句样本"], async (system) => {
            seenSystem = system;
            return "- 要点";
        });
        expect(seenSystem).toContain("例：");
    });

    it("dialogWindow：回合不足回全量但有消息数硬上限（assistant 稀疏长会话防擑爆）", () => {
        const msgs = [
            { role: "assistant", text: "r0" },
            ...Array.from({ length: 60 }, (_, i) => ({ role: "user" as const, text: `u${i}` })),
        ];
        const window = dialogWindow(msgs, 6);
        expect(window.length).toBe(40); // 上限 40，取尾
        expect(window.at(-1)!.text).toBe("u59");
    });

    it("超长蒸馏结果截断对齐最后完整行（不留半行残句）", async () => {
        const bloated = Array.from({ length: 40 }, () => `- ${"字".repeat(98)}`).join("\n"); // 每行恰 100 字符
        await distillVoiceProfile("a7", Array.from({ length: 20 }, (_, i) => `msg ${i}`), async () => bloated);
        const body = readVoiceProfile("a7");
        expect(body!.length).toBeLessThanOrEqual(2000);
        const lastLine = body!.split("\n").at(-1)!;
        expect(lastLine.length).toBe(100); // 完整行：硬切会落在行中间（81 字符处）
    });

    it("per-agent 单飞锁：同 agent 并发触发蒸馏仅调用一次模型，结束后自动释放（含抛错场景）", async () => {
        let release!: (val: string) => void;
        const callModel = vi.fn(() => new Promise<string>((r) => { release = r; }));
        const msgs = Array.from({ length: 20 }, (_, i) => `msg ${i}`);

        const first = distillVoiceProfile("a-singleflight", msgs, callModel);
        const second = distillVoiceProfile("a-singleflight", msgs, callModel);
        const otherAgent = distillVoiceProfile("a-other", msgs, async () => "- 另一 agent 不被阻塞");

        await otherAgent;
        expect(readVoiceProfile("a-other")).toBe("- 另一 agent 不被阻塞");
        expect(callModel).toHaveBeenCalledTimes(1);

        release("- 首次蒸馏完成");
        await Promise.all([first, second]);
        expect(readVoiceProfile("a-singleflight")).toBe("- 首次蒸馏完成");

        // 抛错后 finally 释放锁，后续调用可正常执行
        const failingCall = vi.fn(async () => { throw new Error("llm error"); });
        await expect(distillVoiceProfile("a-singleflight", msgs, failingCall)).rejects.toThrow("llm error");

        const retryCall = vi.fn(async () => "- 恢复后成功");
        await distillVoiceProfile("a-singleflight", msgs, retryCall);
        expect(retryCall).toHaveBeenCalledTimes(1);
        expect(readVoiceProfile("a-singleflight")).toBe("- 恢复后成功");
    });
});
