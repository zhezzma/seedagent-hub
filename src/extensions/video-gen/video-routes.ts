/**
 * 视频生成后台任务的 HTTP 控制路由（扩展路由机制挂载）。
 *
 * 挂载点：/api/extensions/video-gen/sessions/:sessionId/video/:taskId/stop
 * 注册入口见本目录 routes.ts（由 src/agent/extension/extension-facets.ts 扫描发现）。
 */
import type { Hono } from "hono";
import { createMediaStopRoutes } from "../../shared/media-stop-routes.js";
import type { VideoTaskStatus } from "./video-task.js";

export function createVideoStopRoutes(
    stopVideoTask: (
        sessionId: string,
        taskId: string,
    ) => Promise<{ ok: true; videos: VideoTaskStatus[] } | { ok: false; message: string }>,
): Hono {
    return createMediaStopRoutes({
        segment: "video",
        listKey: "videos",
        stop: stopVideoTask,
    });
}
