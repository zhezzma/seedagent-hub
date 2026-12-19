import { getSchedulerContext } from "./ctx.js";
import type { CreateCronJobRequest, ScheduledTask, TaskExecutionTarget } from "./types.js";

export class DamagedTaskRecordError extends Error {
    constructor(message: string) {
        super(message);
        this.name = "DamagedTaskRecordError";
    }
}

export type ExecutionTargetValidationDeps = {
    hasAgent(agentId: string): boolean;
    getSession(sessionId: string): Promise<{ id: string; agentId?: string } | undefined>;
};

/** 运行时校验依赖：写路径（HTTP 路由）与执行路径（scheduler）共用同一份实现。
 * 单会话存在性 = agentConfigLoader.has；归属投影 = SessionDocReader（sessionOps.getSessionInfo）。 */
export function runtimeExecutionTargetDeps(): ExecutionTargetValidationDeps {
    return {
        hasAgent: (agentId: string) => getSchedulerContext().agents.has(agentId),
        getSession: async (sessionId: string) => {
            const info = await getSchedulerContext().sessions.info(sessionId);
            return info as { id: string; agentId?: string } | undefined;
        },
    };
}

export function canonicalizeExecutionTarget(input: unknown): TaskExecutionTarget {
    if (!input || typeof input !== "object") {
        throw new Error("executionTarget is required");
    }

    const candidate = input as Record<string, unknown>;
    if (candidate.type === "newSession") {
        const agentId = typeof candidate.agentId === "string" ? candidate.agentId.trim() : "";
        if (!agentId) {
            throw new Error("executionTarget.agentId is required");
        }
        return { type: "newSession", agentId };
    }

    if (candidate.type === "existingSession") {
        const sessionId = typeof candidate.sessionId === "string" ? candidate.sessionId.trim() : "";
        if (!sessionId) {
            throw new Error("executionTarget.sessionId is required");
        }
        return { type: "existingSession", sessionId };
    }

    throw new Error("Invalid executionTarget");
}

export async function validateExecutionTargetForWrite(
    body: Record<string, unknown>,
    deps: ExecutionTargetValidationDeps,
): Promise<TaskExecutionTarget> {
    const executionTarget = canonicalizeExecutionTarget(body.executionTarget);
    await validateExecutionTarget(executionTarget, deps);
    return executionTarget;
}

export async function validateExecutionTarget(
    executionTarget: TaskExecutionTarget,
    deps: ExecutionTargetValidationDeps,
): Promise<void> {
    if (executionTarget.type === "newSession") {
        if (!deps.hasAgent(executionTarget.agentId)) {
            throw new Error(`Agent \"${executionTarget.agentId}\" not found`);
        }
        return;
    }

    const session = await deps.getSession(executionTarget.sessionId);
    if (!session) {
        throw new Error("Session not found");
    }
    if (!session.agentId) {
        throw new Error("Session has no associated agentId");
    }
    if (!deps.hasAgent(session.agentId)) {
        throw new Error("Agent not found");
    }
}

export function normalizePersistedTask<T extends Partial<ScheduledTask> & { sessionId?: unknown }>(task: T): T & {
    executionTarget: TaskExecutionTarget;
} {
    const existingExecutionTarget = task.executionTarget;
    if (existingExecutionTarget !== undefined) {
        const canonicalExecutionTarget = canonicalizeExecutionTarget(existingExecutionTarget);
        return {
            ...task,
            executionTarget: canonicalExecutionTarget,
        };
    }

    const legacySessionId = typeof task.sessionId === "string" ? task.sessionId.trim() : "";
    if (legacySessionId) {
        throw new DamagedTaskRecordError(`Task ${String(task.id ?? "(unknown)")} uses unsupported legacy sessionId-only shape`);
    }

    throw new DamagedTaskRecordError(`Task ${String(task.id ?? "(unknown)")} is missing executionTarget`);
}

export async function normalizeCreateCronJobRequest(
    body: Record<string, unknown>,
    deps: ExecutionTargetValidationDeps,
): Promise<CreateCronJobRequest> {
    return {
        ...(body as unknown as CreateCronJobRequest),
        executionTarget: await validateExecutionTargetForWrite(body, deps),
    };
}
