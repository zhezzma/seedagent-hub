/**
 * goal 扩展的控制 HTTP 路由（扩展路由机制挂载）。
 *
 * 挂载点：/api/extensions/goal/:sessionId/stop | /resume | /restart | /clear
 * 注册入口见本目录 index.ts。
 *
 * 用途：客户端 GoalBar 工具条的停止/恢复/重新开始/清除按钮走此路由，绕过 /chat 命令路径的
 * busy 门禁（busy 时 /goal 全系一律 409）。停止端点 busy 期可用（停止
 * 运行中的 goal 是 busy 期的正当操作）；恢复/重新开始/清除端点 idle 期可用（busy 时 409——
 * 恢复/重开/清除会覆写 store，在途 run 的 onYield 会读到错误配置）。
 *
 * 逻辑复用 index.ts 的 goalOff/goalResume（与 /goal 命令路径同源）；
 * 响应带回变更后的状态条载荷（idle 无流时是客户端到达新状态的唯一通道）。
 */
import { Hono, type Context } from "hono";
import { fail, reply, type ExtensionSessionsDomain } from "@seedagent/sdk";
import type { GoalControlResult } from "./types.js";

type GoalControl = (sessionId: string) => Promise<GoalControlResult>;

export function createGoalControlRoutes(
    { goalOff, goalResume, goalRestart, goalClear }: Record<"goalOff" | "goalResume" | "goalRestart" | "goalClear", GoalControl>,
    sessions?: Pick<ExtensionSessionsDomain, "ensure">,
): Hono {
    const app = new Hono();
    const isBusy = async (sessionId: string): Promise<boolean> => {
        if (!sessions) return false;
        const session = (await sessions.ensure(sessionId)) as { snapshot?: () => { busy?: boolean } };
        return Boolean(session?.snapshot?.().busy);
    };

    /**
     * POST /:sessionId/stop — 停止运行中的 goal（busy 期可用）。
     * 停止唯一入口（/goal off 命令已移除）：清 active、保留 resume、
     * emitExtensionEvent 推送 ext.goal_state(enabled=false)。
     */
    app.post("/:sessionId/stop", async (c: Context) => {
        const sessionId = c.req.param("sessionId")!;
        try {
            const result = await goalOff(sessionId);
            if (!result.ok) return fail(c, result.message || "Failed to stop goal", 400);
            // state：变更后的状态条载荷——idle 无流时（emitExtensionEvent no-op）它是客户端
            // 到达新状态的唯一通道；busy 流开时推送线已到，此处幂等
            return reply(c, { ok: true, state: result.state ?? null });
        } catch (error) {
            return fail(c, error instanceof Error ? error.message : String(error), 500);
        }
    });

    /**
     * POST /:sessionId/resume — 恢复已停止的 goal（idle 期可用；busy → 409）。
     * 等价 /goal resume：从 store.resume 重建 active（新 startedAt）、followUp 续跑、
     * emitExtensionEvent 推送 ext.goal_state(enabled=true)。
     * busy 时拒绝：恢复会覆写 active，在途 run 的 onYield 会读到错误配置。
     */
    app.post("/:sessionId/resume", async (c: Context) => {
        const sessionId = c.req.param("sessionId")!;
        try {
            if (await isBusy(sessionId)) {
                return fail(c, "Session is busy; wait for it to finish before resuming goal", 409);
            }
            const result = await goalResume(sessionId);
            if (!result.ok) return fail(c, result.message || "No goal to resume", 400);
            return reply(c, { ok: true, state: result.state ?? null });
        } catch (error) {
            return fail(c, error instanceof Error ? error.message : String(error), 500);
        }
    });

    /**
     * POST /:sessionId/restart — 重新开始 goal（idle 期可用；busy → 409）。
     * 等价 /goal restart：从 store.lastConfig 重建全新运行（turnCount=0、新 startedAt、
     * active/resume 一并覆盖）、followUp 重发起始消息、推送 ext.goal_state(enabled=true)。
     * busy 时拒绝：同 resume，重开会覆写 active，在途 run 的 onYield 会读到错误配置。
     */
    app.post("/:sessionId/restart", async (c: Context) => {
        const sessionId = c.req.param("sessionId")!;
        try {
            if (await isBusy(sessionId)) {
                return fail(c, "Session is busy; wait for it to finish before restarting goal", 409);
            }
            const result = await goalRestart(sessionId);
            if (!result.ok) return fail(c, result.message || "No goal to restart", 400);
            return reply(c, { ok: true, state: result.state ?? null });
        } catch (error) {
            return fail(c, error instanceof Error ? error.message : String(error), 500);
        }
    });

    /**
     * POST /:sessionId/clear — 清除 goal（idle 期可用；busy → 409）。
     * 全清 seed.goal（active/resume/lastConfig）：恢复/重新开始的依据一并删除，
     * GoalBar 由 ext.goal_state ({ cleared: true }) 推送 + 客户端按钮线响应闭合。幂等：无 goal 照常 200。
     * busy 时拒绝：清除会覆写 store，在途 run 的 onYield 会读到被清的配置。
     */
    app.post("/:sessionId/clear", async (c: Context) => {
        const sessionId = c.req.param("sessionId")!;
        try {
            if (await isBusy(sessionId)) {
                return fail(c, "Session is busy; wait for it to finish before clearing goal", 409);
            }
            const result = await goalClear(sessionId);
            return reply(c, { ok: true, state: result.state ?? null });
        } catch (error) {
            return fail(c, error instanceof Error ? error.message : String(error), 500);
        }
    });

    return app;
}
