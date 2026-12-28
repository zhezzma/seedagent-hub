import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ToolExecutionApi } from "@earendil-works/pi-durable";
import { describe, expect, it, vi } from "vitest";
import { BackgroundReporter, hasPendingBackgroundReport } from "@/extensions/subagents/background.js";
import { subagentWaitTool } from "@/extensions/subagents/index.js";

const parentId = 1;
const childId = 2;
const now = 1_000_000;
const input = { name: "worker", conversationId: String(childId), action: "send", requestId: "bg-ui:fixture" };
const reportCheckpoint = (phase = "report", attempt = 0, lastAttemptAt = 0) => ({
    phase, requestId: "report-request", attempt, lastAttemptAt,
});

function fixture(
    checkpoint: { phase: string },
    receipt?: Record<string, unknown>,
    options: { status?: string; abortRequested?: boolean; parent?: number; childExists?: boolean; reported?: string[] } = {},
) {
    const task = {
        id: 10, kind: BackgroundReporter.definition.name, conversationId: options.parent ?? parentId,
        background: true, abortRequested: options.abortRequested ?? false, input,
        state: { status: options.status ?? "running", checkpoint },
    };
    const tx = {
        scanTasks: vi.fn(async (query: Record<string, unknown>) => ({
            items: task.kind === query.kind && task.conversationId === query.conversationId &&
                task.state.status === query.status && task.background === query.background &&
                task.abortRequested === query.abortRequested ? [task] : [],
        })),
        doc: vi.fn(async () => ({ agents: { worker: { conversationId: String(childId), reported: options.reported ?? [] } }, reporters: {} })),
        conversation: vi.fn(async () => options.childExists === false ? undefined : { id: childId }),
        submissionByRequest: vi.fn(async () => receipt),
    };
    const api = {
        conversationId: parentId,
        caller: "model",
        now: () => now,
        snapshot: vi.fn(async () => ({ tools: [{}] })),
        commit: async (read: (tx: unknown) => Promise<unknown>) => read(tx),
    } as unknown as ToolExecutionApi;
    return { api, tx };
}

describe("subagent_wait report availability", () => {
    it.each([
        ["not yet admitted", { phase: "deliver" }, undefined, {}, true],
        ["missing child before admission", { phase: "deliver" }, undefined, { childExists: false }, false],
        ["child working", { phase: "drive" }, { type: "input", status: "placed", entry: 3 }, {}, true],
        ["child completed, report not yet built", { phase: "drive" }, { type: "input", status: "done", answer: 4 }, {}, true],
        ["already reported shared child answer", { phase: "drive" }, { type: "input", status: "done", answer: 4 }, { reported: ["4"] }, false],
        ["stopped input", { phase: "drive" }, { type: "input", status: "unanswered", reason: "aborted" }, {}, false],
        ["child failure to be reported", { phase: "drive" }, { type: "input", status: "unanswered", reason: "error" }, {}, true],
        ["not yet admitted report", reportCheckpoint(), undefined, {}, true],
        ["delivery window exhausted", reportCheckpoint("report", 0, now - 120_000), undefined, {}, false],
        ["queued native report", reportCheckpoint("report-settled"), { type: "input", status: "queued" }, { status: "sleeping" }, true],
        ["report currently placed", reportCheckpoint("report-settled"), { type: "input", status: "placed", entry: 9 }, { status: "sleeping" }, false],
        ["report answered already", reportCheckpoint("report-settled"), { type: "input", status: "done", entry: 9, answer: 10 }, {}, false],
        ["report withdrawn retryable", reportCheckpoint("report-settled"), { type: "input", status: "unanswered", reason: "aborted" }, {}, true],
        ["report withdrawn exhausted", reportCheckpoint("report-settled", 15), { type: "input", status: "unanswered", reason: "aborted" }, {}, false],
        ["non-retryable report failure", reportCheckpoint(), { type: "input", status: "unanswered", reason: "error" }, {}, false],
        ["missing native report receipt", reportCheckpoint("report-settled"), undefined, {}, false],
        ["marked abort", { phase: "deliver" }, undefined, { abortRequested: true }, false],
        ["terminal reporter", { phase: "deliver" }, undefined, { status: "terminal" }, false],
        ["completing reporter", { phase: "deliver" }, undefined, { status: "completing" }, false],
        ["other conversation", { phase: "deliver" }, undefined, { parent: 99 }, false],
    ] as const)("%s", async (_name, checkpoint, receipt, options, expected) => {
        const { api } = fixture(checkpoint, receipt, options);
        expect(await hasPendingBackgroundReport(api, BACKGROUND_CONTEXT)).toBe(expected);
    });

    it("uses the actual UI-send request id, not the truncated registration index", async () => {
        const { api, tx } = fixture({ phase: "drive" });
        expect(await hasPendingBackgroundReport(api, BACKGROUND_CONTEXT)).toBe(true);
        expect(tx.submissionByRequest).toHaveBeenCalledWith(childId, input.requestId);
    });

    it("does not claim a nested or parallel call can yield the model round", async () => {
        const { api } = fixture({ phase: "deliver" });
        const nested = { ...api, caller: "tools" } as ToolExecutionApi;
        const parallel = { ...api, snapshot: vi.fn(async () => ({ tools: [{}, {}] })) } as unknown as ToolExecutionApi;
        for (const call of [nested, parallel]) {
            const result = await subagentWaitTool.execute({}, call, BACKGROUND_CONTEXT);
            expect(result).toMatchObject({ isError: true });
            expect(result.control).toBeUndefined();
        }
    });
});
