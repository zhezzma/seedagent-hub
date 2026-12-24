import type { Context } from "@earendil-works/chord/context";
import { defineTool, type ToolExecutionApi, type ToolRegistration } from "@earendil-works/pi-durable";
import { Type } from "typebox";
import { manageFamiliarWake, refreshActivityTaskObservations } from "./activity-integration.js";
import { readFamiliarConfig } from "./config.js";
import { getFamiliarContext } from "./ctx.js";
import { resolveCurrentSessionId, broadcastFamiliarState } from "./session-manager.js";
import { isFamiliarWakeRunning, type FamiliarWakeInput } from "./wake.js";
export function buildFamiliarWakeTool(): ToolRegistration {
    return defineTool({
        name: "familiar_wake",
        description: "管理陪伴精灵的主动唤醒。仅按用户明确授权创建计划（单次或重复），可查询、暂停、恢复、取消。主动唤醒的任务不得自建新计划。重复最短5分钟；换绑后需显式恢复计划。",
        parameters: Type.Object({
            action: Type.Union([Type.Literal("list"), Type.Literal("create"), Type.Literal("pause"), Type.Literal("resume"), Type.Literal("cancel")]),
            id: Type.Optional(Type.String()),
            title: Type.Optional(Type.String()),
            prompt: Type.Optional(Type.String({ description: "执行范围、何时通知、何时停止的明确授权指令" })),
            runAt: Type.Optional(Type.String({ description: "带时区的 ISO 8601 日期时间，例如 2026-12-24T09:00:00+08:00" })),
            everyMinutes: Type.Optional(Type.Integer({ minimum: 5, maximum: 525600 })),
            activityId: Type.Optional(Type.String()),
        }),
        async execute(args: FamiliarWakeInput, api: ToolExecutionApi, context: Context) {
            const ctx = getFamiliarContext();
            const sessionId = await resolveCurrentSessionId(api, context, ctx);
            try {
                if (!sessionId || readFamiliarConfig(ctx).sessionId !== sessionId) throw new Error("当前会话不是陪伴精灵会话");
                if (isFamiliarWakeRunning(sessionId, ctx) && (args.action === "create" || args.action === "resume")) throw new Error("主动唤醒不能创建或恢复计划");
                const plans = await manageFamiliarWake(args, ctx);
                if (args.action !== "list") await refreshActivityTaskObservations(ctx, true);
                if (args.action !== "list") await broadcastFamiliarState(ctx).catch(err => ctx.log.warn(String(err)));
                return { output: [{ type: "text" as const, text: JSON.stringify(plans) }] };
            } catch (err) {
                return { output: [{ type: "text" as const, text: String(err) }], isError: true };
            }
        },
    });
}
