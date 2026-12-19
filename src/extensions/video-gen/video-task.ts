/**
 * 视频生成 durable 轮询任务（pi-durable defineTask 状态机；按 input.provider 路由
 * 到注册表渠道）。
 *
 * 状态面推送、tasks 表快照、deliver 相投递确认/撤回重投、HTTP 停止入口与 attach
 * 快照线共享自 `../_shared/async-media-task.js`；本文件承载视频领域专属
 * 契约、poll 相（10s 轮询 / 30 分钟硬顶 / 独立 10 次下载重试预算）与上游取消逻辑。
 */
import { defineTask, type TaskRuntime } from "@earendil-works/pi-durable";
import type { Context } from "@earendil-works/chord/context";
import type { ExtensionContext } from "@seedagent/sdk";
import {
    createAsyncMediaTaskSupport,
    type MediaDeliverCheckpoint,
    type MediaTaskBaseInput,
    type MediaTaskBaseStatus,
    type MediaTaskResult,
} from "../../shared/async-media-task.js";
import { getProviderSettings } from "./types.js";
import { findVideoProvider } from "./providers/index.js";
import { downloadSessionVideo, VideoSaveError } from "./video-storage.js";

/** 视频生成完成/失败回执的队列前缀（两处注入文本共用；受保护队列凭据） */
export const VIDEO_REPORT_QUEUE_PREFIX = "[视频生成";

/** 轮询间隔（官方建议每 10 秒）与硬上限（超 30 分钟注入超时回执并终态） */
export const VIDEO_POLL_INTERVAL_MS = 10_000;
export const VIDEO_MAX_WAIT_MS = 30 * 60_000;
/** 成片下载重试预算：独立于 30 分钟生成硬顶（视频已计费，多给下载机会） */
export const VIDEO_DOWNLOAD_MAX_ATTEMPTS = 10;

// ─── 事件契约（两仓：改名须与 seedcode 同步）──────────────────────────

export const VIDEO_STATE_EVENT = "ext.video_state";
export const VIDEO_REPORT_EVENT = "ext.video_report";

/** 双面 InputEntry 的 kind：主模型读文本，前端 message-block 槽按 kind 渲染视频回执卡。 */
export const VIDEO_REPORT_KIND = "video-gen:video-report";

/** durable 任务名（TaskRecord.kind；tasks 表扫描的事实源过滤键） */
const VIDEO_TASK_KIND = "seed.video.video-gen";

/** 视频任务状态快照条目（ext.video_state 载荷 / stop 响应共用形状；两仓契约）。 */
export interface VideoTaskStatus extends MediaTaskBaseStatus {
    /** 模型（面板徽标，如 MiniMax-H3 / MiniMax-H3-Max）。 */
    model: string;
}

/** 任务输入（创建时一次性落盘，resume 后仍可读） */
export interface VideoGenTaskInput extends MediaTaskBaseInput {
    /** 模型（完成回执署名 + 状态面徽标） */
    model: string;
}

/** 任务终态回执（outcome.result）：durable outcome.status 恒 completed，成功/失败落 disposition。 */
export type VideoGenTaskResult = MediaTaskResult;

export type VideoReportData = {
    status: "completed" | "error";
    model: string;
    caption: string;
    url?: string;
    reason?: string;
    taskId: string;
    placement: "standalone";
    queuePreview: string;
};

type VideoPollCheckpoint = {
    phase: "poll";
    startedAt?: number;
    lastStatus?: "queued" | "running" | "succeeded";
    lastError?: string;
    downloadAttempts?: number;
};

type VideoGenTaskState = VideoPollCheckpoint | MediaDeliverCheckpoint<VideoReportData>;

export function createVideoTaskSupport(ctx: ExtensionContext) {
    const media = createAsyncMediaTaskSupport<
        VideoGenTaskInput,
        VideoPollCheckpoint,
        VideoReportData,
        VideoTaskStatus,
        "videos"
    >({
        extensionId: "video-gen",
        label: "视频",
        taskKind: VIDEO_TASK_KIND,
        stateEvent: VIDEO_STATE_EVENT,
        reportEvent: VIDEO_REPORT_EVENT,
        reportKind: VIDEO_REPORT_KIND,
        requestIdPrefix: "video-report",
        listKey: "videos",
        ctx,
        toStatus(record, status, lastActivityAt) {
            const input = record.input as Partial<VideoGenTaskInput> | null;
            if (!input || typeof input.taskId !== "string" || typeof input.caption !== "string" || typeof input.model !== "string") {
                return undefined;
            }
            return {
                taskId: input.taskId,
                caption: input.caption,
                model: input.model,
                status,
                ...(lastActivityAt !== undefined ? { lastActivityAt } : {}),
            };
        },
    });

    function transitionVideoToDeliver(
        runtime: TaskRuntime<VideoGenTaskInput, VideoGenTaskState, VideoGenTaskResult, object>,
        callCtx: Context,
        input: VideoGenTaskInput,
        now: number,
        report: string,
        status: "completed" | "error",
        extra?: { url?: string; reason?: string },
    ): Promise<void> {
        const reportData: VideoReportData = {
            status,
            model: input.model,
            caption: input.caption,
            ...(extra?.url ? { url: extra.url } : {}),
            ...(extra?.reason ? { reason: extra.reason } : status === "error" ? { reason: report } : {}),
            taskId: input.taskId,
            placement: "standalone",
            queuePreview: `[视频生成${status === "completed" ? "完成" : "失败"}] ${input.caption}`,
        };
        return media.transitionToDeliver(runtime, callCtx, input, now, report, status, reportData);
    }

    /** 视频生成后台轮询任务：poll（轮询上游 + 下载存盘）→ deliver（投递确认 +
     *  重投）两相，sleeping 间隔驱动（durable，可跨重启续跑） */
    const VideoGenTask = defineTask<VideoGenTaskInput, VideoGenTaskState, VideoGenTaskResult>({
        name: VIDEO_TASK_KIND,
        version: 1,
        initial: () => ({ phase: "poll" }),
        phases: {
            poll: async (task, runtime, callCtx) => {
                if (task.abortRequested) {
                    await media.abortToTerminal(runtime, callCtx, task.input);
                    return;
                }
                const input = task.input;
                const now = runtime.now();
                const checkpoint = task.state.checkpoint;
                const startedAt = checkpoint.startedAt ?? now;
                const elapsed = now - startedAt;
                const downloadAttempts = checkpoint.downloadAttempts ?? 0;

                // ── 渠道路由：input.provider 必须已注册，否则直接投失败回执终态 ──
                const provider = findVideoProvider(input.provider);
                if (!provider) {
                    await transitionVideoToDeliver(
                        runtime,
                        callCtx,
                        input,
                        now,
                        `${VIDEO_REPORT_QUEUE_PREFIX}失败] 原因：视频提供商 ${input.provider} 未注册，无法查询任务状态（taskId: ${input.taskId}）`,
                        "error",
                    );
                    return;
                }

                // 下载重试相的预算消耗：一旦进入下载重试（downloadAttempts > 0），此后
                // 每一轮没能完成下载都消耗一次，保证任务必然终态。
                const consumeDownloadBudget = async (message: string): Promise<void> => {
                    const attempts = downloadAttempts + 1;
                    if (attempts >= VIDEO_DOWNLOAD_MAX_ATTEMPTS) {
                        await transitionVideoToDeliver(
                            runtime,
                            callCtx,
                            input,
                            now,
                            `${VIDEO_REPORT_QUEUE_PREFIX}失败] 原因：视频已生成但下载失败（已重试 ${attempts} 次；最近错误：${message}）（taskId: ${input.taskId}）`,
                            "error",
                        );
                        return;
                    }
                    ctx.log.warn(`[video-gen] 成片下载未完成（下一轮重新查询重试 ${attempts}/${VIDEO_DOWNLOAD_MAX_ATTEMPTS}）: ${message}`);
                    await runtime.commit(
                        () => ({
                            status: "sleeping",
                            until: now + VIDEO_POLL_INTERVAL_MS,
                            checkpoint: {
                                phase: "poll",
                                startedAt,
                                lastStatus: checkpoint.lastStatus,
                                lastError: message,
                                downloadAttempts: attempts,
                            },
                        }),
                        callCtx,
                    );
                };

                // ── 30 分钟硬顶：仅在 downloadAttempts 为 0 时生效 ──
                if (elapsed >= VIDEO_MAX_WAIT_MS && downloadAttempts === 0) {
                    const waitedSeconds = Math.round(elapsed / 1000);
                    await transitionVideoToDeliver(
                        runtime,
                        callCtx,
                        input,
                        now,
                        `${VIDEO_REPORT_QUEUE_PREFIX}失败] 原因：生成超时（已等待 ${waitedSeconds} 秒，上限 30 分钟；任务可能仍在进行，可用 taskId 向上游排查${checkpoint.lastError ? `；最近一次错误：${checkpoint.lastError}` : ""}）（taskId: ${input.taskId}）`,
                        "error",
                    );
                    return;
                }

                // ── 查询上游任务状态（渠道 query：只读，可安全重放）──
                let result;
                try {
                    result = await provider.query(
                        getProviderSettings(ctx.config, provider.id),
                        input.taskId,
                        runtime.signal,
                    );
                } catch (error) {
                    const message = error instanceof Error ? error.message : String(error);
                    if (downloadAttempts > 0) {
                        await consumeDownloadBudget(message);
                        return;
                    }
                    ctx.log.warn(`[video-gen] 视频任务查询失败（将重试）: ${message}`);
                    await runtime.commit(
                        () => ({
                            status: "sleeping",
                            until: now + VIDEO_POLL_INTERVAL_MS,
                            checkpoint: {
                                phase: "poll",
                                startedAt,
                                lastStatus: checkpoint.lastStatus,
                                lastError: message,
                                downloadAttempts: checkpoint.downloadAttempts,
                            },
                        }),
                        callCtx,
                    );
                    return;
                }

                if (result.status === "succeeded") {
                    // 下载前先落 lastStatus=succeeded（防停止时动到上游已完成任务的记录）
                    await runtime.commit(
                        () => ({
                            status: "running",
                            checkpoint: {
                                phase: "poll",
                                startedAt,
                                lastStatus: "succeeded",
                                lastError: checkpoint.lastError,
                                downloadAttempts: checkpoint.downloadAttempts,
                            },
                        }),
                        callCtx,
                    );
                    try {
                        const saved = await downloadSessionVideo(
                            ctx.paths,
                            result.url,
                            input.sessionId,
                            provider.id,
                            input.taskId,
                            runtime.signal,
                        );
                        await transitionVideoToDeliver(
                            runtime,
                            callCtx,
                            input,
                            now,
                            [
                                `${VIDEO_REPORT_QUEUE_PREFIX}完成] ${input.model} 已生成：${input.caption}`,
                                `[🎬 播放](${saved.url})`,
                            ].join("\n"),
                            "completed",
                            { url: saved.url },
                        );
                        return;
                    } catch (error) {
                        if (runtime.signal.aborted) throw error;
                        const message = error instanceof Error ? error.message : String(error);
                        if (error instanceof VideoSaveError && error.retryable) {
                            await consumeDownloadBudget(message);
                            return;
                        }
                        await transitionVideoToDeliver(
                            runtime,
                            callCtx,
                            input,
                            now,
                            `${VIDEO_REPORT_QUEUE_PREFIX}失败] 原因：视频保存失败（${message}）（taskId: ${input.taskId}）`,
                            "error",
                        );
                        return;
                    }
                }

                if (result.status === "failed" || result.status === "cancelled") {
                    const reason = result.status === "cancelled" ? "任务已在上游被取消" : result.message;
                    await transitionVideoToDeliver(
                        runtime,
                        callCtx,
                        input,
                        now,
                        `${VIDEO_REPORT_QUEUE_PREFIX}失败] 原因：${reason}（taskId: ${input.taskId}）`,
                        "error",
                    );
                    return;
                }

                if (downloadAttempts > 0) {
                    await consumeDownloadBudget(`上游状态回退为 ${result.status}`);
                    return;
                }
                const lastStatus: "queued" | "running" = result.status;
                await runtime.commit(
                    () => ({
                        status: "sleeping",
                        until: now + VIDEO_POLL_INTERVAL_MS,
                        checkpoint: {
                            phase: "poll",
                            startedAt,
                            lastStatus,
                            lastError: checkpoint.lastError,
                            downloadAttempts: checkpoint.downloadAttempts,
                        },
                    }),
                    callCtx,
                );
            },

            deliver: (task, runtime, callCtx) => media.runDeliverPhase(task, runtime, callCtx),
        },
        // 用户显式中止（stopVideoTask → abortTask）：poll 相、未进入下载重试、上游状态
        // 允许时尽力调渠道 cancel 上游取消；succeeded 恒不取消。
        abort: async (task, runtime, callCtx) => {
            const checkpoint = task.state.checkpoint;
            const cancel = findVideoProvider(task.input.provider)?.cancel;
            const cancellable = cancel !== undefined
                && checkpoint.phase === "poll"
                && !checkpoint.downloadAttempts
                && (checkpoint.lastStatus === undefined
                    || (checkpoint.lastStatus !== "succeeded" && cancel.whileStatus.includes(checkpoint.lastStatus)));
            if (cancellable) {
                try {
                    const action = await cancel.request(
                        getProviderSettings(ctx.config, task.input.provider),
                        task.input.taskId,
                        AbortSignal.any([runtime.signal, AbortSignal.timeout(10_000)]),
                    );
                    if (action) {
                        ctx.log.info(`[video-gen] 上游任务取消/删除完成（action: ${action}；taskId: ${task.input.taskId}）`);
                    }
                } catch (error) {
                    ctx.log.warn(
                        `[video-gen] 上游取消失败（忽略，任务本地终态；taskId: ${task.input.taskId}）: ${error instanceof Error ? error.message : String(error)}`,
                    );
                }
            }
            await media.abortToTerminal(runtime, callCtx, task.input);
        },
    });

    return {
        VideoGenTask,
        emitVideoState: media.emitState,
        collectVideoStatusFromTx: media.collectStatusFromTx,
        stopVideoTask: media.stopTask,
        snapshotSource: media.createSnapshotSource(),
    };
}
