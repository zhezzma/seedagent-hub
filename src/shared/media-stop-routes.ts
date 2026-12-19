import { Hono, type Context as HonoContext } from "hono";
import { fail, reply } from "@seedagent/sdk";

/** 异步媒体任务统一停止路由工厂（audio-gen / video-gen 共用）。 */
export function createMediaStopRoutes<TStatus, TListKey extends string>(options: {
    readonly segment: string;
    readonly listKey: TListKey;
    stop(
        sessionId: string,
        taskId: string,
    ): Promise<({ ok: true } & Record<TListKey, TStatus[]>) | { ok: false; message: string }>;
}): Hono {
    const app = new Hono();
    app.post(`/sessions/:sessionId/${options.segment}/:taskId/stop`, async (c: HonoContext) => {
        try {
            const sessionId = c.req.param("sessionId")!;
            const taskId = c.req.param("taskId")!;
            const result = await options.stop(sessionId, taskId);
            if (!result.ok) return fail(c, result.message, 404);
            return reply(c, { ok: true, [options.listKey]: result[options.listKey] });
        } catch (err: unknown) {
            return fail(c, err instanceof Error ? err.message : String(err), 500);
        }
    });
    return app;
}
