import { scheduledInputFixture } from "./scheduled-input-fixture.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExtensionContext, PromptReceipt } from "@seedagent/sdk";
import type { ConversationId, EntryId, SubmissionId } from "@earendil-works/pi-durable";
import { setSchedulerContext } from "@/extensions/scheduler/ctx.js";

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

const mockAgentHas = vi.fn(() => true);
const mockDisabled = vi.fn((_extension: string, _agentId?: string) => false);
const mockNewSession = vi.fn();
const mockEnsure = vi.fn();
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
const mockGetSessionInfo = vi.fn();
const mockUpdateMeta = vi.fn();
const mockSetOrigin = vi.fn();

beforeEach(() => {
    mockAgentHas.mockReset().mockReturnValue(true);
    mockDisabled.mockReset().mockReturnValue(false);
    vi.mocked(deliveryDispatcher.dispatch).mockClear();
    vi.mocked(taskLogger.log).mockClear();
    mockNewSession.mockReset();
    mockEnsure.mockReset();
    mockPrompt.mockReset().mockImplementation(async sessionId => answeredReceipt(sessionId));
    mockGetMessages.mockReset().mockResolvedValue([{ role: "assistant", content: [{ type: "text", text: "完成" }] }]);
    mockGetSessionInfo.mockReset().mockResolvedValue(undefined);
    mockUpdateMeta.mockReset().mockResolvedValue(undefined);
    mockSetOrigin.mockReset().mockResolvedValue(undefined);
    setSchedulerContext({
        id: "scheduler",
        log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), task: vi.fn() },
        paths: { logsDir: "/tmp/sched-logs" },
        config: { get: () => ({}), update: vi.fn() },
        agents: { has: mockAgentHas, list: () => ["coder"], load: (id: string) => ({ id, name: id }), getDisplayName: (id: string) => id, isExtensionDisabled: mockDisabled },
        sessions: {
            new: mockNewSession,
            ensure: mockEnsure,
            ...scheduledInputFixture(mockPrompt),
            messages: mockGetMessages,
            info: mockGetSessionInfo,
            updateMeta: mockUpdateMeta,
            setOrigin: mockSetOrigin,
            withDockedBranchDocs: async (_sid: string, fn: (h: unknown, bid: number) => Promise<unknown>) => fn({}, 1),
            branchEntries: async () => [],
            isInteractiveHang: () => false,
        },
        host: {
            contracts: {
                getInteractiveTools: async () => ({}),
            },
        },
        events: { broadcast: vi.fn() },
    } as unknown as ExtensionContext);
});

function createNewSessionMock() {
    return {
        id: "session-42",
        conversationId: 42,
        sessionDocId: 42,
        snapshot: () => ({ busy: false, queue: [], queueRev: 0, runningTools: [], streamingText: "", config: { provider: "p", modelId: "m", thinkingLevel: "off", activeTools: [] } }),
        getBranchEntries: vi.fn(async () => []),
        postCustomMessage: vi.fn(async () => {}),
        setName: vi.fn(async () => {}),
        commit: vi.fn(async () => {}),
    } as any;
}

const RUN_JOB_BASE = {
    sourceId: "task-9",
    sourceName: "每日汇报",
    prompt: "执行定时任务",
    sessionName: "每日汇报",
    deliveryTargets: [{ type: "none" }] as any,
};

describe("TaskScheduler runJob newSession 归属标记（setOrigin 镜像）", () => {
    afterEach(() => {
        vi.restoreAllMocks();
        setSchedulerContext(undefined);
    });

    it("newSession 分支经 ctx.sessions.setOrigin 写 scheduler 镜像，并设会话标题", async () => {
        mockNewSession.mockResolvedValue("session-42");

        const scheduler = new TaskScheduler();
        await (scheduler as any).runJob({
            ...RUN_JOB_BASE,
            source: "task",
            executionTarget: { type: "newSession", agentId: "coder" },
            scheduleKind: "cron",
        });

        expect(mockUpdateMeta).toHaveBeenCalledWith("session-42", { title: "每日汇报", titleSet: true });
        expect(mockSetOrigin).toHaveBeenCalledWith("session-42", "scheduler", {
            source: "task",
            sourceId: "task-9",
            sourceName: "每日汇报",
            scheduleKind: "cron",
            payloadText: "执行定时任务",
            executedAt: expect.any(String),
        });
    });

    it("existingSession 注入不打标（会话属于用户）", async () => {
        const session = createNewSessionMock();
        mockGetSessionInfo.mockResolvedValue({ id: "session-42", agentId: "coder" });
        mockEnsure.mockResolvedValue(session);

        const scheduler = new TaskScheduler();
        await (scheduler as any).runJob({
            ...RUN_JOB_BASE,
            source: "task",
            executionTarget: { type: "existingSession", sessionId: "session-42" },
            scheduleKind: "cron",
            newBranchEachRun: false,
        });

        expect(mockSetOrigin).not.toHaveBeenCalled();
    });

    it("setOrigin 失败不阻断任务执行——fire-and-forget 降级", async () => {
        mockNewSession.mockResolvedValue("session-42");
        mockSetOrigin.mockRejectedValue(new Error("disk full"));

        const scheduler = new TaskScheduler();
        await expect((scheduler as any).runJob({
            ...RUN_JOB_BASE,
            source: "task",
            executionTarget: { type: "newSession", agentId: "coder" },
            scheduleKind: "every",
        })).resolves.toEqual({ sessionId: "session-42" });
        await new Promise((resolve) => setImmediate(resolve));
        expect(mockPrompt).toHaveBeenCalledWith("session-42", "执行定时任务");
    });

    it.each(["agent-disabled", "extension-disabled", "timer-replaced", "disposed"] as const)(
        "heartbeat revoked while preparing (%s) never submits or emits an empty success", async (kind) => {
            const scheduler = new TaskScheduler();
            let release!: () => void;
            let authorized = true;
            let entered!: () => void;
            const waiting = new Promise<void>(resolve => { entered = resolve; });
            mockNewSession.mockImplementationOnce(() => {
                entered();
                return new Promise<string>(resolve => { release = () => resolve("session-42"); });
            });
            const pending = (scheduler as any).runJob({
                ...RUN_JOB_BASE,
                source: "heartbeat",
                executionTarget: { type: "newSession", agentId: "coder" },
                scheduleKind: "heartbeat",
                heartbeatAuthorized: () => authorized,
            });
            await waiting;
            if (kind === "agent-disabled") mockDisabled.mockImplementation((_extension, agentId) => agentId === "coder");
            if (kind === "extension-disabled") mockDisabled.mockImplementation((_extension, agentId) => !agentId);
            if (kind === "timer-replaced") authorized = false;
            if (kind === "disposed") scheduler.dispose();
            release();
            await expect(pending).resolves.toEqual({});
            expect(mockPrompt).not.toHaveBeenCalled();
            expect(deliveryDispatcher.dispatch).not.toHaveBeenCalled();
            expect(taskLogger.log).not.toHaveBeenCalled();
        },
    );

    it("a still-authorized heartbeat submits and records success normally", async () => {
        mockNewSession.mockResolvedValue("session-42");
        const scheduler = new TaskScheduler();
        await expect((scheduler as any).runJob({
            ...RUN_JOB_BASE,
            source: "heartbeat", executionTarget: { type: "newSession", agentId: "coder" },
            scheduleKind: "heartbeat", heartbeatAuthorized: () => true,
        })).resolves.toEqual({ sessionId: "session-42" });
        expect(mockPrompt).toHaveBeenCalledOnce();
        expect(deliveryDispatcher.dispatch).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ executionStatus: "OK", agentId: "coder" }));
        expect(taskLogger.log).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ status: "OK" }));
    });

});
