import type { ScheduledInputIdentity } from "@seedagent/sdk";

// scheduler 扩展词汇表，自 @/types.js 迁入（spec 2026-10-01）

export type DeliveryTarget =
    | { type: "none" }
    | { type: "notification" }
    | { type: "email"; to: string[] };

export type HeartbeatSessionMode = "singleSession" | "newSession";

export interface HeartbeatConfig {
    /** 心跳间隔字符串，如 "30m", "1h", "0m" (禁用)。默认值：继承自 GlobalConfig */
    every: string;
    /** 心跳执行的会话策略：复用单个专用 session，或每次创建新 session */
    sessionMode: HeartbeatSessionMode;
    /** 心跳执行结果的交付目标 */
    deliveryTargets: DeliveryTarget[];
    /** 复用会话时每次执行前是否清空上下文（同会话 id，从新分支开始）。默认 true；仅 singleSession 复用路径生效 */
    newBranchEachRun?: boolean;
}

export type TaskExecutionTarget =
    | { type: "newSession"; agentId: string }
    | { type: "existingSession"; sessionId: string };

export interface ScheduledTask {
    id: string;
    name: string;
    description: string;
    enabled: boolean;
    scheduleKind: "at" | "every" | "cron";
    scheduleAt: string;
    everyAmount: string;
    everyUnit: "minutes" | "hours" | "days";
    cron: string; // 由 scheduleKind/cronExpr/every* 派生出来
    cronExpr: string;
    cronTz: string;
    payloadText: string;
    deliveryTargets: DeliveryTarget[];
    executionTarget: TaskExecutionTarget;
    /** 复用会话时每次执行前是否清空上下文（同会话 id，从新分支开始）。默认 true；仅 executionTarget 为 existingSession 时生效 */
    newBranchEachRun?: boolean;
    lastRun?: string;
    /** Persisted before admission; consumed before non-idempotent external delivery. */
    occurrence?: { id: string; state: "claimed" | "consumed"; preparing?: true; sessionId?: string; identity?: ScheduledInputIdentity };
    createdAt: string;
}

export interface CreateCronJobRequest {
    name: string;
    description: string;
    enabled: boolean;
    scheduleKind: "at" | "every" | "cron";
    scheduleAt: string;
    everyAmount: string;
    everyUnit: "minutes" | "hours" | "days";
    cronExpr: string;
    cronTz: string;
    payloadText: string;
    deliveryTargets: DeliveryTarget[];
    executionTarget: TaskExecutionTarget;
    /** 复用会话时每次执行前是否清空上下文（同会话 id，从新分支开始）。默认 true；仅 executionTarget 为 existingSession 时生效 */
    newBranchEachRun?: boolean;
}
