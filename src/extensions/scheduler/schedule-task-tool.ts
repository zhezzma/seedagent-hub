import { Type } from "typebox";
import type { Context } from "@earendil-works/chord/context";
import type { ToolExecutionApi, ToolRegistration } from "@earendil-works/pi-durable";

import { SeedAgentIdentity } from "@seedagent/sdk";

const DEFAULT_DELIVERY_TARGETS = [{ type: "notification" as const }];

/**
 * 构建 schedule_task 工具（1.0.0 官方 defineTool 形态，Task 10.5 ⑪）：
 * execute(args, api, context) 三参；agentId 经 api.snapshot 自 session 级
 * 身份文档延迟读取（扩展保持模块级 const 零闭包，见 06 号笔记 §3.1）。
 */
export function createScheduleTaskTool(): ToolRegistration {
    return {
        name: "schedule_task",
        deferred: true,
        description: "安排在未来或定期自动运行的任务。当用户要求做某事“稍后”、“每天”、“5分钟后”等时使用此功能。",
        parameters: Type.Object({
            name: Type.String({ description: "任务的简短描述性名称（例如，“检查服务器日志”，“每日摘要”）。" }),
            scheduleKind: Type.Union([Type.Literal("cron"), Type.Literal("every"), Type.Literal("at")], {
                description: "调度类型。'cron' 用于精确计时（例如 '0 9 * * *'），'every' 用于简单间隔（例如每5分钟），'at' 用于一次性未来执行。",
            }),
            cronExpr: Type.Optional(Type.String({ description: "标准的5部分 cron 表达式（例如 '0 9 * * *'）。如果 scheduleKind 为 'cron'，则必填。" })),
            everyAmount: Type.Optional(Type.Number({ description: "间隔数量（例如 5）。如果 scheduleKind 为 'every'，则必填。" })),
            everyUnit: Type.Optional(Type.Union([Type.Literal("minutes"), Type.Literal("hours"), Type.Literal("days")], { description: "间隔单位。如果 scheduleKind 为 'every'，则必填。" })),
            scheduleAt: Type.Optional(Type.String({ description: "ISO 日期字符串（例如 '2023-12-25T08:00:00Z'）用于一次性执行。如果 scheduleKind 为 'at'，则必填。" })),
            payloadText: Type.String({ description: "AI 运行时执行的确切指令/提示。具体说明并包括上下文（例如，“读取 error.log 的最后100行并总结”）。" }),
            sessionId: Type.Optional(Type.String({ description: "可选。若提供，则复用该已有会话执行任务；适用于“在当前 session 添加定时任务”。" })),
            newBranchEachRun: Type.Optional(Type.Boolean({ description: "可选。复用会话时每次执行前是否清空上下文（同会话 id，从新分支开始）。默认 true；仅复用会话时生效。" })),
        }),
        // 1.11.0 subject 声明：codemode 嵌套调用 details.calls 显示作用对象（任务名 + 调度类型）
        subject: (args: { name: string; scheduleKind: string }) => ({
            name: args.name,
            scheduleKind: args.scheduleKind,
        }),
        async execute(args: any, api: ToolExecutionApi, context: Context) {
            // 惰性 import（Task 9）：scheduler 模块顶层实例化 TaskScheduler（读磁盘配置）
            // 且引 agent-host；registry-assembly 装配链静态引入会在 import 期成环 +
            // 触发副作用，推迟到首次真实执行。
            const { scheduler } = await import("./scheduler.js");
            try {
                // agentId 经 session 级身份文档延迟读取（Task 10.5 解耦令）
                const effectiveAgentId = (await api.snapshot(SeedAgentIdentity, context))?.agentId ?? "";

                // Prepare the task object
                const executionTarget = typeof args.sessionId === "string" && args.sessionId.trim()
                    ? { type: "existingSession", sessionId: args.sessionId.trim() } as const
                    : { type: "newSession", agentId: effectiveAgentId } as const;

                const taskInput = {
                    name: args.name,
                    description: `由 agent ${effectiveAgentId} 通过工具创建`,
                    executionTarget,
                    enabled: true,
                    scheduleKind: args.scheduleKind,
                    // Optional fields based on kind
                    scheduleAt: args.scheduleAt || "",
                    everyAmount: args.everyAmount ? String(args.everyAmount) : "1",
                    everyUnit: args.everyUnit || "hours",
                    cronExpr: args.cronExpr || "",
                    cronTz: "local",
                    payloadText: args.payloadText,
                    newBranchEachRun: typeof args.newBranchEachRun === "boolean" ? args.newBranchEachRun : undefined,
                    deliveryTargets: DEFAULT_DELIVERY_TARGETS.map((target) => ({ ...target }))
                };

                // Add to scheduler（先过 durable 加载门，避免未加载前 persist 覆写已有任务）
                await scheduler.ready();
                const task = scheduler.add(taskInput);

                return {
                    output: [{
                        type: "text" as const,
                        text: `任务 '${task.name}' 已成功调度（ID: ${task.id}）。\n下次运行模式: ${task.cron}`
                    }],
                    isError: false,
                    details: undefined
                };
            } catch (err) {
                return {
                    output: [{
                        type: "text" as const,
                        text: `调度任务时出错: ${err instanceof Error ? err.message : String(err)}`
                    }],
                    isError: true,
                    details: undefined
                };
            }
        }
    };
}
