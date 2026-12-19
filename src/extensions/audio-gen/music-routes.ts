/**
 * 音乐生成后台任务的 HTTP 控制路由（扩展路由机制挂载）。
 *
 * 挂载点：/api/extensions/audio-gen/sessions/:sessionId/music/:taskId/stop
 * 注册入口见本目录 routes.ts（由 src/agent/extension/extension-facets.ts 扫描发现）。
 */
import type { Hono } from "hono";
import { createMediaStopRoutes } from "../../shared/media-stop-routes.js";
import type { MusicTaskStatus } from "./music-task.js";

export function createMusicStopRoutes(
    stopMusicTask: (
        sessionId: string,
        taskId: string,
    ) => Promise<{ ok: true; musics: MusicTaskStatus[] } | { ok: false; message: string }>,
): Hono {
    return createMediaStopRoutes({
        segment: "music",
        listKey: "musics",
        stop: stopMusicTask,
    });
}
