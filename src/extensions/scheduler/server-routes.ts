import { Hono, type Context } from "hono";

import { decodeSessionId, fail, reply } from "@seedagent/sdk";
import { getSchedulerContext } from "./ctx.js";
import { schedulerOriginOf } from "./origin-doc.js";
import { canonicalizeDeliveryTargets } from "./delivery-targets.js";
import {
    normalizePersistedTask,
    normalizeCreateCronJobRequest,
    validateExecutionTarget,
    runtimeExecutionTargetDeps,
} from "./execution-targets.js";
import { scheduler } from "./scheduler.js";
import { isValidTaskLogId, taskLogger } from "./task-logger.js";
import type { CreateCronJobRequest, DeliveryTarget, ScheduledTask } from "./types.js";

const WRITABLE_TASK_FIELDS = [
    "name",
    "description",
    "enabled",
    "scheduleKind",
    "scheduleAt",
    "everyAmount",
    "everyUnit",
    "cronExpr",
    "cronTz",
    "payloadText",
    "deliveryTargets",
    "executionTarget",
    "newBranchEachRun",
] as const satisfies readonly (keyof CreateCronJobRequest)[];

const RESPONSE_TASK_FIELDS = [
    "id",
    ...WRITABLE_TASK_FIELDS,
    "cron",
    "lastRun",
    "createdAt",
] as const satisfies readonly (keyof ScheduledTask)[];

function pickWritableTaskFields(body: Record<string, unknown>): Record<string, unknown> {
    const picked: Record<string, unknown> = {};
    for (const key of WRITABLE_TASK_FIELDS) {
        if (Object.prototype.hasOwnProperty.call(body, key) && body[key] !== undefined) {
            picked[key] = body[key];
        }
    }
    if (picked.everyAmount !== undefined && picked.everyAmount !== null) {
        picked.everyAmount = String(picked.everyAmount).trim();
    }
    if (picked.everyUnit !== undefined && picked.everyUnit !== null) {
        picked.everyUnit = String(picked.everyUnit).trim();
    }
    return picked;
}

function normalizeTaskForResponse(task: ScheduledTask): ScheduledTask {
    const normalizedTask = normalizePersistedTask(task) as ScheduledTask;
    const picked: Record<string, unknown> = {};
    for (const key of RESPONSE_TASK_FIELDS) {
        if (normalizedTask[key] !== undefined) {
            picked[key] = normalizedTask[key];
        }
    }
    picked.deliveryTargets = normalizedTask.deliveryTargets === undefined
        ? [{ type: "none" }]
        : canonicalizeDeliveryTargets(normalizedTask.deliveryTargets);
    return picked as unknown as ScheduledTask;
}

function validateScheduleFields(body: {
    scheduleKind: string;
    cronExpr?: unknown;
    everyAmount?: unknown;
    everyUnit?: unknown;
    scheduleAt?: unknown;
}) {
    if (!body.scheduleKind) throw new Error("scheduleKind is required");

    if (body.scheduleKind === "cron") {
        if (!String(body.cronExpr ?? "").trim()) throw new Error("cronExpr is required for cron schedule");
        return;
    }

    if (body.scheduleKind === "every") {
        if (!String(body.everyAmount ?? "").trim() || !String(body.everyUnit ?? "").trim()) {
            throw new Error("everyAmount and everyUnit required");
        }
        return;
    }

    if (body.scheduleKind === "at") {
        if (!String(body.scheduleAt ?? "").trim()) throw new Error("scheduleAt is required");
        return;
    }
}

function resolveTaskTargetAgentId(task: ScheduledTask): string | undefined {
    const target = task.executionTarget;
    if (!target) return undefined;
    if (target.type === "newSession") return target.agentId;
    if (target.type === "existingSession") return decodeSessionId(target.sessionId)?.agentId;
    return undefined;
}

export function createCronRoutes(): Hono {
    const app = new Hono();

    app.get("/", async (_c: Context) => {
        await scheduler.ready();
        const ctx = getSchedulerContext();
        const crons = scheduler
            .list()
            .map(normalizeTaskForResponse)
            .filter((task) => {
                const agentId = resolveTaskTargetAgentId(task);
                return !agentId || !ctx.agents.isExtensionDisabled("scheduler", agentId);
            });
        return reply(_c, { crons });
    });

    app.post("/", async (c: Context) => {
        try {
            await scheduler.ready();
            const rawBody = await c.req.json<Record<string, unknown>>();
            const body = pickWritableTaskFields(rawBody);
            validateScheduleFields(body as any);

            const normalizedBody = await normalizeCreateCronJobRequest(body, runtimeExecutionTargetDeps());
            const deliveryTargets: DeliveryTarget[] = normalizedBody.deliveryTargets === undefined
                ? [{ type: "none" }]
                : canonicalizeDeliveryTargets(normalizedBody.deliveryTargets);
            const createInput: CreateCronJobRequest = {
                ...normalizedBody,
                deliveryTargets,
            };

            const task = scheduler.add(createInput);
            return reply(c, normalizeTaskForResponse(task), 201);
        } catch (err: unknown) {
            return fail(c, err instanceof Error ? err.message : String(err), 400);
        }
    });

    app.delete("/:id", async (c: Context) => {
        await scheduler.ready();
        const taskId = c.req.param("id")!;
        const removed = scheduler.remove(taskId);
        if (!removed) {
            return fail(c, "Task not found", 404);
        }
        return reply(c, { message: `Task "${taskId}" removed` });
    });

    app.patch("/:id", async (c: Context) => {
        const taskId = c.req.param("id")!;
        try {
            await scheduler.ready();
            const existing = scheduler.list().find(task => task.id === taskId);
            if (!existing) {
                return fail(c, "Task not found", 404);
            }

            const normalizedExisting = normalizePersistedTask(existing);
            const rawBody = await c.req.json<Record<string, unknown>>();
            const updates = pickWritableTaskFields(rawBody) as Partial<CreateCronJobRequest>;

            if (updates.executionTarget !== undefined) {
                const mergedTarget = await normalizeCreateCronJobRequest({
                    ...normalizedExisting,
                    ...updates,
                }, runtimeExecutionTargetDeps());
                updates.executionTarget = mergedTarget.executionTarget;
            } else {
                await validateExecutionTarget(normalizedExisting.executionTarget, runtimeExecutionTargetDeps());
            }

            if (updates.deliveryTargets !== undefined) {
                updates.deliveryTargets = canonicalizeDeliveryTargets(updates.deliveryTargets);
            }

            const mergedSchedule = {
                ...normalizedExisting,
                ...updates,
            } as ScheduledTask;
            validateScheduleFields(mergedSchedule as unknown as {
                scheduleKind: string;
                cronExpr?: string;
                everyAmount?: string;
                everyUnit?: string;
                scheduleAt?: string;
            });

            const updated = scheduler.update(taskId, updates);
            return reply(c, normalizeTaskForResponse(updated));
        } catch (err: unknown) {
            const msg = err instanceof Error ? err.message : String(err);
            if (msg.includes("not found")) {
                return fail(c, "Task not found", 404);
            }
            return fail(c, msg, 400);
        }
    });

    app.post("/:id/enable", async (c: Context) => {
        await scheduler.ready();
        const taskId = c.req.param("id")!;
        try {
            // enable 校验前置（同 TaskScheduler.enable）：排程失败（如非法 cronTz）
            // 时内存状态不变，此处在任务存在的前提下回 400 明确错误。
            const ok = scheduler.enable(taskId);
            if (!ok) return fail(c, "Task not found", 404);
            return reply(c, { message: "Task enabled" });
        } catch (err: unknown) {
            return fail(c, err instanceof Error ? err.message : String(err), 400);
        }
    });

    app.post("/:id/disable", async (c: Context) => {
        await scheduler.ready();
        const taskId = c.req.param("id")!;
        const ok = scheduler.disable(taskId);
        if (!ok) return fail(c, "Task not found", 404);
        return reply(c, { message: "Task disabled" });
    });

    app.post("/:id/run", async (c: Context) => {
        const taskId = c.req.param("id")!;
        try {
            await scheduler.ready();
            await scheduler.executeTask(taskId);
            return reply(c, { message: "Task triggered successfully" });
        } catch (err: unknown) {
            const msg = err instanceof Error ? err.message : String(err);
            if (msg.includes("not found")) {
                return fail(c, "Task not found", 404);
            }
            return fail(c, msg, 500);
        }
    });

    app.get("/:id/logs", (c: Context) => {
        const taskId = c.req.param("id")!;
        if (!isValidTaskLogId(taskId)) {
            return fail(c, "Invalid task id", 400);
        }
        const logs = taskLogger.read(taskId);
        return reply(c, { logs });
    });

    return app;
}

/** 任务会话列表（原 GET /api/sessions/tasks，收束进本扩展）：全 agent 遍历 →
 *  直接从 SessionSummary.origin 纯内存读取本扩展溯源收录 → executedAt 排序 desc → 分页。
 *  零逐会话 withSessionDocs 锁竞争与重复 SeedMeta 快照；收录与排序键归扩展自有。 */
export function createTaskSessionRoutes(): Hono {
    const app = new Hono();

    app.get("/tasks", async (c: Context) => {
        try {
            const ctx = getSchedulerContext();
            const rawPage = parseInt(c.req.query("page") || "1", 10);
            const rawSize = parseInt(c.req.query("pageSize") || "50", 10);
            const page = Math.max(1, Number.isFinite(rawPage) ? rawPage : 1);
            const pageSize = Math.min(200, Math.max(1, Number.isFinite(rawSize) ? rawSize : 50));

            const eligibleAgents = ctx.agents
                .list()
                .filter((agentId) => !ctx.agents.isExtensionDisabled("scheduler", agentId));
            const agentResults = await Promise.all(
                eligibleAgents.map(async (agentId) => ({
                    agentId,
                    sessions: (await ctx.sessions.list(agentId)) as Array<{
                        id: string;
                        deleted?: boolean;
                        origin?: Readonly<Record<string, unknown>>;
                    }>,
                })),
            );

            const allExecutions: Array<{
                reg: (typeof agentResults)[number]["sessions"][number];
                timestamp: number;
            }> = [];
            const seenSessionIds = new Set<string>();

            for (const { sessions } of agentResults) {
                for (const reg of sessions) {
                    if (seenSessionIds.has(reg.id) || reg.deleted) continue;

                    const origin = schedulerOriginOf(reg.origin);
                    if (origin === undefined) continue;

                    seenSessionIds.add(reg.id);
                    allExecutions.push({
                        reg,
                        // executedAt 空串排最后（与原 provider 声明 taskSortTimestamp 的缺省 0 同行为）
                        timestamp: origin.executedAt ? new Date(origin.executedAt).getTime() : 0,
                    });
                }
            }

            // Sort by timestamp desc（epoch ms）
            allExecutions.sort((a, b) => b.timestamp - a.timestamp);

            // Paginate first, then materialize getSessionDetail only for the current page
            const total = allExecutions.length;
            const start = (page - 1) * pageSize;
            const pageSlice = allExecutions.slice(start, start + pageSize);
            const paginated = await Promise.all(
                pageSlice.map(async ({ reg, timestamp }) => {
                    const detail = (await ctx.sessions.getSessionDetail(reg.id)) ?? { id: reg.id };
                    return {
                        ...detail,
                        sessionId: reg.id,
                        timestamp,
                    };
                }),
            );

            return reply(c, {
                sessions: paginated,
                total,
                page,
                pageSize,
            });
        } catch (err: unknown) {
            return fail(c, err instanceof Error ? err.message : String(err), 500);
        }
    });

    return app;
}
