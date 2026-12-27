import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
    activate,
    buildNotifyRuntimeContext,
    getLastAssistantText,
    resolveNotifyApiUrl,
} from "@/extensions/notify/index.js";
import { createMockExtensionContext } from "../../helpers/mock-ctx.js";

function setup() {
    let cfg: Record<string, unknown> | undefined = {
        autoNotifyOnAssistantEnd: { default: true, agents: {}, sessions: {} },
    };
    const warn = vi.fn();
    const broadcastNotification = vi.fn();
    const emit = vi.fn();
    const postCustomMessage = vi.fn(async () => {});
    const sessionInfo = vi.fn(async (_sid: string) => ({ agentId: "coder", name: "修复登录 bug" }) as unknown);
    const sessionDetail = vi.fn(async (_sid: string):Promise<Record<string,unknown>|undefined> => ({ agentId: "coder", name: "修复登录 bug" }));
    const getDisplayName = vi.fn(() => "墨渊");

    const ctx = createMockExtensionContext({
        id: "notify",
        overrides: {
            log: { info: vi.fn(), warn, error: vi.fn(), debug: vi.fn(), agent: vi.fn(), task: vi.fn() },
            config: {
                get: () => cfg,
                update: (updater: (cur: Record<string, unknown>) => Record<string, unknown>) => {
                    cfg = updater(cfg ?? {});
                    return cfg;
                },
                host: () => ({ serverPort: 3000 }),
            },
            agents: {
                list: () => ["coder"],
                getDisplayName,
            },
            sessions: {
                info: sessionInfo,
                getSessionDetail: sessionDetail,
                postCustomMessage,
                isInteractiveHang: (entries: Array<{ kind?: string }>) =>
                    entries.some((e) => e.kind === "question-render" || e.kind === "questionnaire-render"),
            },
            events: {
                broadcastNotification,
                emit,
            },
            host: {
                contracts: {
                    getInteractiveTools: async () => ({
                        ask_question: "问题",
                        show_questionnaire: "问卷",
                    }),
                },
            },
        },
    });

    const activation = activate(ctx);
    return {
        activation,
        warn,
        broadcastNotification,
        emit,
        postCustomMessage,
        sessionInfo,
        sessionDetail,
        getDisplayName,
        setConfig: (next: Record<string, unknown> | undefined) => { cfg = next; },
        getConfig: () => cfg,
    };
}

let entrySeq = 0;
const messageEntry = (message: Record<string, unknown>) => ({ id: ++entrySeq, conversationId: 1, kind: "pi.assistant", model: [message] });
const customEntry = (customType: string) => ({ id: ++entrySeq, conversationId: 1, kind: customType, data: [] });
const settledRun = (lastMessage: Record<string, unknown>) => [
    messageEntry({ role: "user", content: "hi" }),
    messageEntry(lastMessage),
];

function makeObserverHarness(activation: ReturnType<typeof activate>, overrides: Record<string, unknown> = {}) {
    const observers = new Set<(event: { type: string }) => void>();
    const branch: Array<Record<string, unknown>> = [];
    const active = {
        id: "session-1",
        abortPending: false,
        observe: (listener: (event: { type: string }) => void) => {
            observers.add(listener);
            return () => observers.delete(listener);
        },
        getBranchEntries: async () => branch,
        ...overrides,
    };
    const dispose = activation.sessionObserver!("coder", active as never);
    const emitEvent = (event: { type: string }) => {
        for (const observer of observers) void observer(event);
    };
    return { observers, branch, dispose, emitEvent };
}

const flushQuiet = () => new Promise((resolve) => setTimeout(resolve, 15));

describe("notify 扩展（v16 activate 契约）", () => {
    beforeEach(() => {
        vi.clearAllMocks();
    });

    afterEach(async () => {
        await flushQuiet();
    });

    it("getLastAssistantText 只取尾部 assistant 文本", () => {
        expect(getLastAssistantText([{ role: "assistant", content: [{ type: "text", text: "failed" }], stopReason: "error" }] as any)).toBe("failed");
        expect(getLastAssistantText([{ role: "assistant", content: [{ type: "text", text: "done" }], stopReason: "stop" }] as any)).toBe("done");
    });

    it("resolveNotifyApiUrl 与 notify-runtime section 使用宿主端口", async () => {
        const { activation } = setup();
        expect(resolveNotifyApiUrl()).toBe("http://127.0.0.1:3000/api/extensions/notify");
        const sec = activation.extension.sections?.find((e) => e.key === "notify-runtime");
        expect(sec).toBeTruthy();
        expect(sec!.tag).toBe(false);
        const rendered = await sec!.render({ conversationId: 1, shown: {} } as never, {} as never);
        expect(rendered).toContain("## Notify Runtime Context");
        expect(rendered).toContain("- notify api: http://127.0.0.1:3000/api/extensions/notify");
        expect(buildNotifyRuntimeContext()).toContain("notify.sh");
    });

    it.each([["你好呀🙂", "你好呀🙂"], ["中🙂".repeat(40), "中🙂".repeat(40)], ["中🙂".repeat(40) + "尾", "中🙂".repeat(40) + "…"]])("session identity previews visible reply once: %s", async (reply, preview) => {
        const s = setup();
        s.sessionDetail.mockResolvedValue({ name: "小宋", identitySource: "session" });
        const h = makeObserverHarness(s.activation);
        h.branch.push(...settledRun({ role: "assistant", content: [{ type: "thinking", thinking: "synthetic-reasoning" }, { type: "toolCall", name: "fixture", arguments: { text: "synthetic-tool-argument" } }, { type: "text", text: reply }], stopReason: "stop" }));
        h.emitEvent({ type: "run_end" });
        await vi.waitFor(() => expect(s.broadcastNotification).toHaveBeenCalledTimes(1));
        expect(s.broadcastNotification).toHaveBeenCalledWith({ title: "小宋 回复完成", message: preview, sessionId: "session-1", type: "info" });
        expect(s.getDisplayName).not.toHaveBeenCalled();
        expect(s.sessionDetail).toHaveBeenCalledOnce();
    });

    it.each(["feed", "channel-wechat"])("hidden %s sessions without an identity source keep the ordinary format", async (sessionCategory) => {
        const s = setup();
        s.sessionDetail.mockResolvedValue({ name: "修复登录 bug", sessionCategory, hiddenFromListings: true, titleSet: true });
        const h = makeObserverHarness(s.activation);
        h.branch.push(...settledRun({ role: "assistant", content: [{ type: "text", text: "done" }], stopReason: "stop" }));
        h.emitEvent({ type: "run_end" });
        await vi.waitFor(() => expect(s.broadcastNotification).toHaveBeenCalledTimes(1));
        expect(s.broadcastNotification).toHaveBeenCalledWith({ title: "墨渊 回复完成", message: "任务: 修复登录 bug", sessionId: "session-1", type: "info" });
    });

    it("run_end：assistant 尾文本 → 回复完成通知", async () => {
        const { activation, broadcastNotification, getDisplayName } = setup();
        const h = makeObserverHarness(activation);
        h.branch.push(...settledRun({ role: "assistant", content: [{ type: "text", text: "done" }], stopReason: "stop" }));

        h.emitEvent({ type: "run_end" });
        await vi.waitFor(() => expect(broadcastNotification).toHaveBeenCalledTimes(1));

        expect(getDisplayName).toHaveBeenCalledWith("coder");
        expect(broadcastNotification).toHaveBeenCalledWith(
            expect.objectContaining({ title: "墨渊 回复完成", message: "任务: 修复登录 bug", sessionId: "session-1" }),
        );
    });

    it("run_end：交互挂起尾 → 等待你的回答", async () => {
        const { activation, broadcastNotification, sessionDetail } = setup();
        sessionDetail.mockResolvedValue({ name: "小宋", identitySource: "session" });
        const h = makeObserverHarness(activation);
        h.branch.push(
            messageEntry({ role: "user", content: "继续画" }),
            messageEntry({
                role: "assistant",
                stopReason: "toolUse",
                content: [{ type: "toolCall", id: "call_ask", name: "ask_question", arguments: { question: "采用哪个方案？" } }],
            }),
            messageEntry({ role: "toolResult", toolCallId: "call_ask", toolName: "ask_question", content: [{ type: "text", text: "Question queued." }], isError: false }),
            customEntry("question-render"),
        );

        h.emitEvent({ type: "run_end" });
        await vi.waitFor(() => expect(broadcastNotification).toHaveBeenCalledTimes(1));
        expect(broadcastNotification).toHaveBeenCalledWith(
            expect.objectContaining({ title: "墨渊 等待你的回答", message: "问题: 采用哪个方案？", sessionId: "session-1" }),
        );
    });

    it("run_end：aborted / abortPending / 未启用 → 不通知", async () => {
        const s = setup();
        const h1 = makeObserverHarness(s.activation, { abortPending: true });
        h1.branch.push(...settledRun({ role: "assistant", content: [{ type: "text", text: "done" }], stopReason: "stop" }));
        h1.emitEvent({ type: "run_end" });

        const h2 = makeObserverHarness(s.activation);
        h2.branch.push(...settledRun({ role: "assistant", content: [{ type: "text", text: "partial" }], stopReason: "aborted" }));
        h2.emitEvent({ type: "run_end" });

        s.setConfig({ autoNotifyOnAssistantEnd: { default: false, agents: {}, sessions: {} } });
        const h3 = makeObserverHarness(s.activation);
        h3.branch.push(...settledRun({ role: "assistant", content: [{ type: "text", text: "done" }], stopReason: "stop" }));
        h3.emitEvent({ type: "run_end" });

        await flushQuiet();
        expect(s.broadcastNotification).not.toHaveBeenCalled();
    });

    it("delivery 抛错时吞掉异常并记 warn", async () => {
        const s = setup();
        s.broadcastNotification.mockImplementationOnce(() => { throw new Error("boom"); });
        const h = makeObserverHarness(s.activation);
        h.branch.push(...settledRun({ role: "assistant", content: [{ type: "text", text: "done" }], stopReason: "stop" }));

        h.emitEvent({ type: "run_end" });
        await vi.waitFor(() => expect(s.warn).toHaveBeenCalledWith("[notify] auto notify failed: boom"));
    });

    it("/notify 命令：enable / disable / 非法参数 / 无会话 / invalid_config", async () => {
        const s = setup();
        const cmd = s.activation.commands!.find((e) => e.name === "notify")!;

        await cmd.handler("session-9", "true");
        expect(s.emit).toHaveBeenCalledWith("session-9", "ext.notify_state", { sessionId: "session-9", enabled: true });
        expect(s.postCustomMessage).toHaveBeenLastCalledWith("session-9", "notify-command", "当前 session 通知已开启。");

        await cmd.handler("session-10", "off");
        expect(s.emit).toHaveBeenCalledWith("session-10", "ext.notify_state", { sessionId: "session-10", enabled: false });
        expect(s.postCustomMessage).toHaveBeenLastCalledWith("session-10", "notify-command", "当前 session 通知已关闭。");

        await cmd.handler("session-9", "maybe");
        expect(s.postCustomMessage).toHaveBeenLastCalledWith("session-9", "notify-command", "用法：/notify true|false|on|off|1|0");

        s.sessionInfo.mockResolvedValueOnce(undefined);
        await cmd.handler("session-x", "true");
        expect(s.postCustomMessage).toHaveBeenLastCalledWith("session-x", "notify-command", "当前无活动 session，无法设置通知。");

        s.setConfig({ autoNotifyOnAssistantEnd: { default: "bad", agents: {}, sessions: {} } });
        await cmd.handler("session-bad", "true");
        expect(s.postCustomMessage).toHaveBeenLastCalledWith("session-bad", "notify-command", "notify 配置非法，无法为当前 session 设置通知。");
    });

    it("session.purge 钩子清理 session；invalid_config 记 warn", async () => {
        const s = setup();
        s.setConfig({ autoNotifyOnAssistantEnd: { default: true, agents: {}, sessions: { "session-cleanup": false } } });
        await s.activation.hooks!["session.purge"]!({ sessionId: "session-cleanup" } as never);
        expect(s.getConfig()).toEqual({ autoNotifyOnAssistantEnd: { default: true, agents: {}, sessions: {} } });

        s.setConfig({ autoNotifyOnAssistantEnd: { default: "bad", agents: {}, sessions: {} } });
        await s.activation.hooks!["session.purge"]!({ sessionId: "session-bad" } as never);
        expect(s.warn).toHaveBeenCalledWith("[notify] purged session cleanup skipped due to invalid auto-notify config: session-bad");
    });

    it("sessionObserver 撤销函数退订 run_end 观察", async () => {
        const s = setup();
        const h = makeObserverHarness(s.activation);
        h.dispose();
        expect(h.observers.size).toBe(0);
        h.branch.push(...settledRun({ role: "assistant", content: [{ type: "text", text: "done" }], stopReason: "stop" }));
        h.emitEvent({ type: "run_end" });
        await flushQuiet();
        expect(s.broadcastNotification).not.toHaveBeenCalled();
    });
});
