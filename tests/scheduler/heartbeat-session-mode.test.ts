import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExtensionContext } from "@seedagent/sdk";
import { setSchedulerContext } from "@/extensions/scheduler/ctx.js";
import { TaskScheduler } from "@/extensions/scheduler/scheduler.js";

const getMock = vi.fn();
const listSessionsMock = vi.fn();
const getSessionInfoMock = vi.fn();
const withSessionDocsMock = vi.fn();
const agentDirMock = vi.fn((id: string) => `/tmp/agents/${id}`);

beforeEach(() => {
    getMock.mockReset();
    listSessionsMock.mockReset().mockResolvedValue([]);
    getSessionInfoMock.mockReset().mockResolvedValue(undefined);
    withSessionDocsMock.mockReset().mockResolvedValue(undefined);
    agentDirMock.mockReset().mockImplementation((id: string) => `/tmp/agents/${id}`);
    setSchedulerContext({
        id: "scheduler",
        host: { runMaintenanceWork: async (job: () => unknown) => job() },
        config: { get: getMock, update: vi.fn() },
        log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), task: vi.fn() },
        paths: { agentDir: agentDirMock, logsDir: "/tmp/sched-logs" },
        agents: { list: () => ["alpha"], has: () => true, load: (id: string) => ({ id, name: id }), getDisplayName: (id: string) => id, isExtensionDisabled: () => false },
        sessions: {
            list: listSessionsMock,
            info: getSessionInfoMock,
            withSessionDocs: withSessionDocsMock,
            withAgentDocs: vi.fn(),
        },
        events: { broadcast: vi.fn() },
    } as unknown as ExtensionContext);
});

describe("TaskScheduler heartbeat session mode", () => {
    afterEach(() => {
        vi.restoreAllMocks();
        setSchedulerContext(undefined);
    });

    it("defaults heartbeat sessionMode to singleSession", () => {
        const scheduler = new TaskScheduler();

        getMock.mockReturnValue({
            every: "15m",
            deliveryTargets: [{ type: "none" }],
        });

        const config = (scheduler as any).resolveHeartbeatConfig();

        expect(config).toEqual({
            every: "15m",
            sessionMode: "singleSession",
            deliveryTargets: [{ type: "none" }],
            newBranchEachRun: true,
        });
    });

    it("reuses the cached heartbeat session in singleSession mode", async () => {
        const scheduler = new TaskScheduler();

        (scheduler as any).heartbeatSessionIds.set("alpha", "session-1");
        getSessionInfoMock.mockResolvedValue({ id: "session-1" });

        const target = await (scheduler as any).resolveHeartbeatExecutionTarget("alpha");

        expect(target).toEqual({ type: "existingSession", sessionId: "session-1" });
    });

    it("falls back to the latest persisted heartbeat session when cache is empty", async () => {
        const scheduler = new TaskScheduler();

        listSessionsMock.mockResolvedValue([
            { id: "heartbeat-session", origin: { scheduler: { source: "heartbeat", sourceId: "hb-1", sourceName: "HB", scheduleKind: "heartbeat", payloadText: "", executedAt: "" } } },
            { id: "normal-session", origin: { scheduler: { source: "task", sourceId: "task-1", sourceName: "T", scheduleKind: "cron", payloadText: "", executedAt: "" } } },
        ]);

        const target = await (scheduler as any).resolveHeartbeatExecutionTarget("alpha");

        expect(target).toEqual({ type: "existingSession", sessionId: "heartbeat-session" });
        expect((scheduler as any).heartbeatSessionIds.get("alpha")).toBe("heartbeat-session");
        expect(withSessionDocsMock).not.toHaveBeenCalled();
    });

    it("creates a new session when no reusable heartbeat session exists", async () => {
        const scheduler = new TaskScheduler();

        listSessionsMock.mockResolvedValue([]);

        const target = await (scheduler as any).resolveHeartbeatExecutionTarget("alpha");

        expect(target).toEqual({ type: "newSession", agentId: "alpha" });
    });

    it("uses stable per-agent sourceId (heartbeat-<agentId>) across heartbeat ticks instead of orphan UUIDs", async () => {
        const { mkdtempSync, writeFileSync, rmSync } = await import("node:fs");
        const { tmpdir } = await import("node:os");
        const { join } = await import("node:path");
        const dir = mkdtempSync(join(tmpdir(), "hb-stable-id-"));
        try {
            writeFileSync(join(dir, "HEARTBEAT.md"), "check status\n", "utf-8");
            agentDirMock.mockReturnValue(dir);
            const scheduler = new TaskScheduler();
            const runJobSpy = vi.spyOn(scheduler as any, "runJob").mockResolvedValue({ sessionId: "s-1" });

            const hbConfig = { every: "5m", sessionMode: "newSession" as const, deliveryTargets: [{ type: "none" as const }], newBranchEachRun: true };
            await (scheduler as any).executeHeartbeat("alpha", hbConfig);
            await (scheduler as any).executeHeartbeat("alpha", hbConfig);

            expect(runJobSpy).toHaveBeenCalledTimes(2);
            expect(runJobSpy.mock.calls[0][0].sourceId).toBe("heartbeat-alpha");
            expect(runJobSpy.mock.calls[1][0].sourceId).toBe("heartbeat-alpha");
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });

    it("appends 8-char sha256 suffix when safeAgentId differs from agentId to prevent collisions (e.g. agent.1 vs agent_1)", async () => {
        const { createHash } = await import("node:crypto");
        const { mkdtempSync, writeFileSync, rmSync } = await import("node:fs");
        const { tmpdir } = await import("node:os");
        const { join } = await import("node:path");
        const { isValidTaskLogId } = await import("@/extensions/scheduler/task-logger.js");
        const dir = mkdtempSync(join(tmpdir(), "hb-collision-id-"));
        try {
            writeFileSync(join(dir, "HEARTBEAT.md"), "check status\n", "utf-8");
            agentDirMock.mockReturnValue(dir);
            const scheduler = new TaskScheduler();
            const runJobSpy = vi.spyOn(scheduler as any, "runJob").mockResolvedValue({ sessionId: "s-1" });

            const hbConfig = { every: "5m", sessionMode: "newSession" as const, deliveryTargets: [{ type: "none" as const }], newBranchEachRun: true };
            await (scheduler as any).executeHeartbeat("agent_1", hbConfig);
            await (scheduler as any).executeHeartbeat("agent.1", hbConfig);
            await (scheduler as any).executeHeartbeat("agent:1", hbConfig);

            expect(runJobSpy).toHaveBeenCalledTimes(3);
            const idUnderscore = runJobSpy.mock.calls[0][0].sourceId as string;
            const idDot = runJobSpy.mock.calls[1][0].sourceId as string;
            const idColon = runJobSpy.mock.calls[2][0].sourceId as string;

            const dotHash = createHash("sha256").update("agent.1").digest("hex").slice(0, 8);
            const colonHash = createHash("sha256").update("agent:1").digest("hex").slice(0, 8);

            expect(idUnderscore).toBe("heartbeat-agent_1");
            expect(idDot).toBe(`heartbeat-agent_1-${dotHash}`);
            expect(idColon).toBe(`heartbeat-agent_1-${colonHash}`);
            expect(new Set([idUnderscore, idDot, idColon]).size).toBe(3);
            expect(isValidTaskLogId(idUnderscore)).toBe(true);
            expect(isValidTaskLogId(idDot)).toBe(true);
            expect(isValidTaskLogId(idColon)).toBe(true);
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });
});
