import { scheduledInputFixture } from "./scheduled-input-fixture.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExtensionContext, PromptReceipt } from "@seedagent/sdk";
import { getSchedulerContext, setSchedulerContext } from "@/extensions/scheduler/ctx.js";

vi.mock("@/extensions/scheduler/delivery-dispatcher.js", () => ({
    deliveryDispatcher: {
        dispatch: vi.fn(async () => []),
    },
}));

vi.mock("@/extensions/scheduler/task-logger.js", () => ({
    taskLogger: {
        log: vi.fn(),
        delete: vi.fn(),
    },
}));

import { TaskScheduler } from "@/extensions/scheduler/scheduler.js";
import { deliveryDispatcher } from "@/extensions/scheduler/delivery-dispatcher.js";
import { taskLogger } from "@/extensions/scheduler/task-logger.js";
import type { ConversationId, EntryId, EntryRecord, SubmissionId } from "@earendil-works/pi-durable";

const mockAgentHas = vi.fn(() => true);
const mockGetSessionInfo = vi.fn();
const mockEnsure = vi.fn();
const mockResetSession = vi.fn();
const mockPrompt = vi.fn<(sessionId: string, prompt: string) => Promise<PromptReceipt>>();
function answeredReceipt(sessionId: string, answerText = "本轮回复"): PromptReceipt {
    return {
        sessionId,
        submission: {
            type: "input", status: "done",
            id: 1 as SubmissionId, conversationId: 1 as ConversationId,
            entry: 2 as EntryId, answer: 3 as EntryId,
        },
        answerText,
    };
}
const mockGetMessages = vi.fn();

beforeEach(() => {
    mockAgentHas.mockReset().mockReturnValue(true);
    mockGetSessionInfo.mockReset();
    mockEnsure.mockReset();
    mockResetSession.mockReset();
    mockPrompt.mockReset().mockImplementation(async sessionId => answeredReceipt(sessionId));
    mockGetMessages.mockReset().mockResolvedValue([]);
    setSchedulerContext({
        id: "scheduler",
        log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), task: vi.fn() },
        paths: { logsDir: "/tmp/sched-logs" },
        config: { get: () => ({}), update: vi.fn() },
        agents: { has: mockAgentHas, list: () => ["coder"], load: (id: string) => ({ id, name: id }), getDisplayName: (id: string) => id, isExtensionDisabled: () => false },
        sessions: {
            info: mockGetSessionInfo,
            ensure: mockEnsure,
            reset: vi.fn(async () => { throw Error("Unsafe ordinary reset invoked"); }),
            resetScheduledInput: async (sid: string, identity: import("@seedagent/sdk").ScheduledInputIdentity, guard?: () => boolean) => {
                if (guard && !guard()) throw Error("Authorization withdrawn");
                await mockResetSession(sid);
                return { ...identity, expectedHeadMarkerId: 22, expectedTailEntryId: 22 };
            },
            ...scheduledInputFixture(mockPrompt),
            messages: mockGetMessages,
            withDockedBranchDocs: async (_sid: string, fn: (h: unknown, bid: number) => Promise<unknown>) => fn({}, 1),
            branchEntries: async () => (await mockEnsure()).getBranchEntries(),
            branchDisplayEntries: async () => [],
            isInteractiveHang: (branch: EntryRecord[]) => branch.some((e) => e.kind === "question:panel"),
        },
        host: {
            contracts: {
                getInteractiveTools: async () => ({ ask_question: "问题", show_questionnaire: "问卷" }),
            },
        },
        events: { broadcast: vi.fn() },
    } as unknown as ExtensionContext);
});

/** 构造 idle 的 ActiveSession 假件：snapshot().busy=false，分支条目可注入挂起形态。 */
function createIdleSessionMock(branch: EntryRecord[]) {
    return {
        id: "session-1",
        snapshot: () => ({ busy: false, queue: [], queueRev: 0, runningTools: [], streamingText: "", config: { provider: "p", modelId: "m", thinkingLevel: "off", activeTools: [] } }),
        getBranchEntries: vi.fn(async () => branch),
        postCustomMessage: vi.fn(async () => {}),
        setName: vi.fn(async () => {}),
    } as any;
}

/** 挂起尾部形态（EntryRecord 线性链）：assistant(toolCall:ask_question) → toolResult → custom。 */
function hangingBranch(): EntryRecord[] {
    let seq = 0;
    const rec = (kind: string, model?: unknown): EntryRecord =>
        ({ id: ++seq as EntryId, conversationId: 1, kind, ...(model === undefined ? {} : { model: [model] }) }) as EntryRecord;
    return [
        rec("pi.user", { role: "user", content: [{ type: "text", text: "继续画" }], timestamp: 1 }),
        rec("pi.assistant", {
            role: "assistant",
            content: [
                { type: "text", text: "请确认方案" },
                { type: "toolCall", id: "call_ask", name: "ask_question", arguments: { question: "选 A 还是 B？" } },
            ],
        }),
        rec("pi.tool-result", { role: "toolResult", toolCallId: "call_ask", toolName: "ask_question", content: [{ type: "text", text: "queued" }], isError: false }),
        rec("question:panel"),
    ];
}

const RUN_JOB_PARAMS = {
    source: "task" as const,
    sourceId: "task-1",
    sourceName: "每日汇报",
    executionTarget: { type: "existingSession", sessionId: "session-1" } as any,
    prompt: "执行定时任务",
    sessionName: "定时任务",
    scheduleKind: "interval" as const,
    deliveryTargets: [{ type: "none" }] as any,
    // 本套用例验证「延续上下文追加注入」；默认新分支行为另有覆盖
    newBranchEachRun: false,
};

describe("TaskScheduler runJob existingSession 挂起拒绝", () => {
    afterEach(() => {
        vi.restoreAllMocks();
        setSchedulerContext(undefined);
    });

    it("session 挂起等待用户输入时拒绝注入并抛出明确错误", async () => {
        mockAgentHas.mockReturnValue(true);
        mockGetSessionInfo.mockResolvedValue({ id: "session-1", agentId: "coder" });

        const session = createIdleSessionMock(hangingBranch());
        mockEnsure.mockResolvedValue(session);

        const scheduler = new TaskScheduler();

        await expect((scheduler as any).runJob({ ...RUN_JOB_PARAMS })).rejects.toThrow(/等待用户输入/);
        expect(mockEnsure).toHaveBeenCalledWith("session-1");
        expect(mockPrompt).not.toHaveBeenCalled();
        expect((scheduler as any).occupiedSessionIds.has("session-1")).toBe(false);
    });

    it("普通空闲 session（assistant 文本尾）正常注入不受影响", async () => {
        mockAgentHas.mockReturnValue(true);
        mockGetSessionInfo.mockResolvedValue({ id: "session-1", agentId: "coder" });

        const session = createIdleSessionMock([
            {
                id: "e1", parentId: null, seq: 1, timestamp: 1, type: "message",
                message: { role: "user", content: [{ type: "text", text: "hi" }], timestamp: 1 } as never,
            },
            {
                id: "e2", parentId: "e1", seq: 2, timestamp: 2, type: "message",
                message: { role: "assistant", content: [{ type: "text", text: "完成" }] } as never,
            },
        ]);
        mockEnsure.mockResolvedValue(session);
        mockGetMessages.mockResolvedValue([
            { role: "assistant", content: [{ type: "text", text: "完成" }] },
        ]);

        const scheduler = new TaskScheduler();

        await expect((scheduler as any).runJob({ ...RUN_JOB_PARAMS })).resolves.toEqual({ sessionId: "session-1" });
        expect(mockPrompt).toHaveBeenCalledWith("session-1", "执行定时任务");
        expect(deliveryDispatcher.dispatch).toHaveBeenCalled();
    });

    it("缺省 newBranchEachRun（默认 true）时注入前先 reset 同一会话", async () => {
        mockAgentHas.mockReturnValue(true);
        mockGetSessionInfo.mockResolvedValue({ id: "session-1", agentId: "coder" });
        const session = createIdleSessionMock([
            {
                id: "e1", parentId: null, seq: 1, timestamp: 1, type: "message",
                message: { role: "user", content: [{ type: "text", text: "hi" }], timestamp: 1 } as never,
            },
            {
                id: "e2", parentId: "e1", seq: 2, timestamp: 2, type: "message",
                message: { role: "assistant", content: [{ type: "text", text: "完成" }] } as never,
            },
        ]);
        mockEnsure.mockResolvedValue(session);
        mockResetSession.mockResolvedValue(session);
        mockGetMessages.mockResolvedValue([
            { role: "assistant", content: [{ type: "text", text: "完成" }] },
        ]);

        const scheduler = new TaskScheduler();

        const { newBranchEachRun: _omit, ...params } = RUN_JOB_PARAMS;
        await expect((scheduler as any).runJob(params)).resolves.toEqual({ sessionId: "session-1" });
        expect(mockResetSession).toHaveBeenCalledWith("session-1");
        expect(mockPrompt).toHaveBeenCalledWith("session-1", "执行定时任务");
    });

    it("reset 后不补写任何流内标记", async () => {
        mockAgentHas.mockReturnValue(true);
        mockGetSessionInfo.mockResolvedValue({ id: "session-1", agentId: "coder" });
        const session = createIdleSessionMock([]);
        const commitSpy = vi.fn(async () => {});
        (session as any).commit = commitSpy;
        mockEnsure.mockResolvedValue(session);
        mockResetSession.mockResolvedValue(session);
        mockGetMessages.mockResolvedValue([]);

        const scheduler = new TaskScheduler();

        await expect((scheduler as any).runJob({ ...RUN_JOB_PARAMS, newBranchEachRun: true })).resolves.toEqual({ sessionId: "session-1" });
        expect(commitSpy).not.toHaveBeenCalled();
        expect(session.postCustomMessage).not.toHaveBeenCalled();
    });

    it("连续会话只使用本次原生提交绑定的确切答案，不扫描历史", async () => {
        mockAgentHas.mockReturnValue(true);
        mockGetSessionInfo.mockResolvedValue({ id: "session-1", agentId: "coder" });
        const session = createIdleSessionMock([]);
        mockEnsure.mockResolvedValue(session);
        const oldReply = "第1轮旧回复-".repeat(80);
        mockGetMessages.mockResolvedValue([
            { role: "user", content: "第1轮任务" },
            { role: "assistant", content: [{ type: "text", text: oldReply }] },
            { role: "user", content: "执行定时任务" },
            { role: "assistant", content: [{ type: "text", text: "第2轮步骤一" }] },
            { role: "assistant", content: [{ type: "text", text: "第2轮最终结论" }] },
        ]);

        mockPrompt.mockImplementationOnce(async sessionId => answeredReceipt(sessionId, "本次提交绑定的确切答案"));
        const dispatchMock = vi.mocked(deliveryDispatcher.dispatch);
        const logMock = vi.mocked(taskLogger.log);
        dispatchMock.mockClear();
        logMock.mockClear();

        const scheduler = new TaskScheduler();
        await expect((scheduler as any).runJob({ ...RUN_JOB_PARAMS, newBranchEachRun: false })).resolves.toEqual({ sessionId: "session-1" });

        expect(dispatchMock).toHaveBeenCalledWith(
            RUN_JOB_PARAMS.deliveryTargets,
            expect.objectContaining({
                resultSnippet: "本次提交绑定的确切答案",
            }),
        );
        expect(mockGetMessages).not.toHaveBeenCalled();
        expect(logMock).toHaveBeenCalledWith(
            RUN_JOB_PARAMS.sourceId,
            expect.objectContaining({
                result: "本次提交绑定的确切答案",
            }),
        );
    });
    it("native unanswered receipt rejects and logs failure without delivering previous text", async () => {
        mockGetSessionInfo.mockResolvedValue({ id: "session-1", agentId: "coder" });
        mockEnsure.mockResolvedValue(createIdleSessionMock([]));
        mockGetMessages.mockResolvedValue([{role: "assistant", content: [{type:"text",text:"旧答案"}]}]);
        mockPrompt.mockImplementationOnce(async sessionId => ({
            sessionId, submission: {
                type: "input", status: "unanswered", reason: "aborted",
                id: 2 as SubmissionId, conversationId: 1 as ConversationId,
            },
        }));
        const scheduler = new TaskScheduler();
        await expect((scheduler as any).runJob({...RUN_JOB_PARAMS})).rejects.toThrow("aborted");
        expect((scheduler as any).occupiedSessionIds.has("session-1")).toBe(false);
        expect(deliveryDispatcher.dispatch).toHaveBeenLastCalledWith(RUN_JOB_PARAMS.deliveryTargets,
            expect.objectContaining({executionStatus: "FAIL", resultSnippet: "(empty)", error: "aborted"}));
        expect(taskLogger.log).toHaveBeenLastCalledWith(RUN_JOB_PARAMS.sourceId, expect.objectContaining({error: "aborted"}));
        expect(mockGetMessages).not.toHaveBeenCalled();
    });


    it.each([true, false])("pins transcript before interactive scan; a newer same-branch tail cannot be reset or submitted (reset=%s)", async newBranchEachRun => {
        mockGetSessionInfo.mockResolvedValue({ id: "session-1", agentId: "coder" });
        const session = createIdleSessionMock([]);
        mockEnsure.mockResolvedValue(session);
        const ctx = getSchedulerContext();
        let tail = 5;
        const order: string[] = [];
        ctx.sessions.getScheduledInputIdentity = async (_sid, requestId) => {
            order.push("identity");
            return { requestId, expectedBranchId: 1 as ConversationId, expectedAgentCreatedAt: "fixture",
                expectedSessionCreatedAt: 1, expectedHeadMarkerId: null, expectedTailEntryId: tail };
        };
        ctx.sessions.branchEntries = async () => {
            order.push("inspect");
            // The inspected response is older; a question finishes on the same
            // branch after the snapshot, leaving the run idle and marker unchanged.
            tail = 6;
            return [];
        };
        const assertTail = (identity: import("@seedagent/sdk").ScheduledInputIdentity) => {
            expect(identity.expectedTailEntryId).toBe(5);
            if (identity.expectedTailEntryId !== tail) throw new Error("Scheduled input transcript changed");
        };
        const reset = vi.fn(async (_sid, identity: import("@seedagent/sdk").ScheduledInputIdentity) => {
            assertTail(identity);
            return identity;
        });
        const submit = vi.fn(async (_sid, input: import("@seedagent/sdk").ScheduledInput) => {
            assertTail(input);
            throw new Error("Unsafe admission");
        });
        ctx.sessions.resetScheduledInput = reset;
        ctx.sessions.submitScheduledInput = submit;
        const scheduler = new TaskScheduler();
        await expect((scheduler as any).runJob({ ...RUN_JOB_PARAMS, newBranchEachRun })).rejects.toThrow("Scheduled input transcript changed");
        expect(order).toEqual(["identity", "inspect"]);
        expect(reset).toHaveBeenCalledTimes(newBranchEachRun ? 1 : 0);
        expect(submit).toHaveBeenCalledTimes(newBranchEachRun ? 0 : 1);
        expect(mockPrompt).not.toHaveBeenCalled();
    });

    it("does not reset or submit when the interactive transcript could not be inspected", async () => {
        mockGetSessionInfo.mockResolvedValue({ id: "session-1", agentId: "coder" });
        mockEnsure.mockResolvedValue(createIdleSessionMock([]));
        getSchedulerContext().sessions.branchEntries = async () => undefined;
        await expect((new TaskScheduler() as any).runJob({ ...RUN_JOB_PARAMS, newBranchEachRun: true })).rejects.toThrow("Scheduled input transcript unavailable");
        expect(mockResetSession).not.toHaveBeenCalled();
        expect(mockPrompt).not.toHaveBeenCalled();
    });

});
