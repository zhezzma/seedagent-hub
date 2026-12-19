/**
 * 异步音乐生成的 durable 轮询任务（pi-durable defineTask 状态机；provider 无关）。
 *
 * 状态面推送、tasks 表快照、deliver 相投递确认/撤回重投、HTTP 停止入口与 attach
 * 快照线共享自 `../_shared/async-media-task.js`；本文件承载音乐领域专属
 * 契约与 poll 相（5s 轮询 / 10 分钟硬顶 / provider.query / saveSessionAudio）。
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
import { saveSessionAudio } from "./audio-storage.js";
import { getProviderSettings } from "./types.js";
import { findMusicTaskProvider } from "./providers/index.js";

/** 音乐生成完成/失败回执的队列前缀（两处注入文本共用；受保护队列凭据） */
export const MUSIC_REPORT_QUEUE_PREFIX = "[音乐生成";

/** 轮询间隔（官方建议每 5 秒）与硬上限（超 10 分钟注入超时回执并终态） */
export const MUSIC_POLL_INTERVAL_MS = 5_000;
export const MUSIC_POLL_TIMEOUT_MS = 10 * 60_000;

// ─── 事件契约（两仓：改名须与 seedcode 同步）──────────────────────────

export const MUSIC_STATE_EVENT = "ext.music_state";
export const MUSIC_REPORT_EVENT = "ext.music_report";

/** 双面 InputEntry 的 kind：主模型读文本，前端 message-block 槽按 kind 渲染音频回执卡。 */
export const MUSIC_REPORT_KIND = "audio-gen:music-report";

/** durable 任务名（TaskRecord.kind；tasks 表扫描的事实源过滤键） */
const MUSIC_TASK_KIND = "seed.audio.music-gen";

/** 音乐任务状态快照条目（ext.music_state 载荷 / stop 响应共用形状；两仓契约）。 */
export interface MusicTaskStatus extends MediaTaskBaseStatus {
    /** 异步音乐 provider id（面板徽标区分，如 stepmusic / 未来的 doubao-music）。 */
    provider: string;
}

/** 任务输入（创建时一次性落盘，resume 后仍可读） */
export type MusicGenTaskInput = MediaTaskBaseInput;

/** 任务终态回执（outcome.result）：durable outcome.status 恒 completed，成功/失败落 disposition。 */
export type MusicGenTaskResult = MediaTaskResult;

export type MusicReportData = {
    status: "completed" | "error";
    provider: string;
    providerLabel?: string;
    caption: string;
    url?: string;
    reason?: string;
    taskId: string;
    placement: "standalone";
    queuePreview: string;
};

type MusicPollCheckpoint = { phase: "poll"; startedAt?: number };
type MusicGenTaskState = MusicPollCheckpoint | MediaDeliverCheckpoint<MusicReportData>;

export function createMusicTaskSupport(ctx: ExtensionContext) {
    const media = createAsyncMediaTaskSupport<
        MusicGenTaskInput,
        MusicPollCheckpoint,
        MusicReportData,
        MusicTaskStatus,
        "musics"
    >({
        extensionId: "audio-gen",
        label: "音乐",
        taskKind: MUSIC_TASK_KIND,
        stateEvent: MUSIC_STATE_EVENT,
        reportEvent: MUSIC_REPORT_EVENT,
        reportKind: MUSIC_REPORT_KIND,
        requestIdPrefix: "music-report",
        listKey: "musics",
        ctx,
        toStatus(record, status, lastActivityAt) {
            const input = record.input as Partial<MusicGenTaskInput> | null;
            if (
                !input ||
                typeof input.taskId !== "string" ||
                typeof input.caption !== "string" ||
                typeof input.provider !== "string" ||
                !input.provider
            ) {
                return undefined;
            }
            return {
                taskId: input.taskId,
                caption: input.caption,
                provider: input.provider,
                status,
                ...(lastActivityAt !== undefined ? { lastActivityAt } : {}),
            };
        },
    });

    function transitionMusicToDeliver(
        runtime: TaskRuntime<MusicGenTaskInput, MusicGenTaskState, MusicGenTaskResult, object>,
        callCtx: Context,
        input: MusicGenTaskInput,
        now: number,
        report: string,
        status: "completed" | "error",
        extra?: { providerLabel?: string; url?: string; reason?: string },
    ): Promise<void> {
        const reportData: MusicReportData = {
            status,
            provider: input.provider,
            ...(extra?.providerLabel ? { providerLabel: extra.providerLabel } : {}),
            caption: input.caption,
            ...(extra?.url ? { url: extra.url } : {}),
            ...(extra?.reason ? { reason: extra.reason } : status === "error" ? { reason: report } : {}),
            taskId: input.taskId,
            placement: "standalone",
            queuePreview: `[音乐生成${status === "completed" ? "完成" : "失败"}] ${input.caption}`,
        };
        return media.transitionToDeliver(runtime, callCtx, input, now, report, status, reportData);
    }

    /** 音乐生成后台轮询任务：poll（轮询上游）→ deliver（投递确认 + 重投）两相，
     *  sleeping 间隔驱动（durable，可跨重启续跑） */
    const MusicGenTask = defineTask<MusicGenTaskInput, MusicGenTaskState, MusicGenTaskResult>({
        name: MUSIC_TASK_KIND,
        version: 2,
        initial: () => ({ phase: "poll" }),
        phases: {
            poll: async (task, runtime, callCtx) => {
                if (task.abortRequested) {
                    await media.abortToTerminal(runtime, callCtx, task.input);
                    return;
                }
                const input = task.input;
                const now = runtime.now();
                const startedAt = task.state.checkpoint.startedAt ?? now;
                const elapsed = now - startedAt;

                // ── 10 分钟硬顶：注入超时回执（带 taskId；任务在上游可能仍在进行）──
                if (elapsed >= MUSIC_POLL_TIMEOUT_MS) {
                    const waitedSeconds = Math.round(elapsed / 1000);
                    await transitionMusicToDeliver(
                        runtime,
                        callCtx,
                        input,
                        now,
                        `${MUSIC_REPORT_QUEUE_PREFIX}失败] 原因：生成超时（已等待 ${waitedSeconds} 秒，上限 10 分钟；任务可能仍在进行，可用 task_id 向上游排查）（taskId: ${input.taskId}）`,
                        "error",
                    );
                    return;
                }

                // ── 查询上游任务状态（只读，可安全重放）──
                const musicProvider = findMusicTaskProvider(input.provider);
                if (!musicProvider) {
                    await transitionMusicToDeliver(
                        runtime,
                        callCtx,
                        input,
                        now,
                        `${MUSIC_REPORT_QUEUE_PREFIX}失败] 原因：音乐提供商 "${input.provider}" 的适配器不可用（注册表未注册）（taskId: ${input.taskId}）`,
                        "error",
                    );
                    return;
                }
                let result;
                try {
                    result = await musicProvider.query(
                        getProviderSettings(ctx.config, input.provider),
                        input.taskId,
                        runtime.signal,
                    );
                } catch (error) {
                    ctx.log.warn(
                        `[audio-gen] 音乐任务查询失败（将重试）: ${error instanceof Error ? error.message : String(error)}`,
                    );
                    await runtime.commit(
                        () => ({
                            status: "sleeping",
                            until: now + MUSIC_POLL_INTERVAL_MS,
                            checkpoint: { phase: "poll", startedAt },
                        }),
                        callCtx,
                    );
                    return;
                }

                if (result.status === "SUCCESS") {
                    let url: string | undefined;
                    let saveError = "";
                    try {
                        url = (await saveSessionAudio(ctx.paths, result.data, result.ext, input.sessionId)).url;
                    } catch (error) {
                        saveError = error instanceof Error ? error.message : String(error);
                        ctx.log.warn(`[audio-gen] 音乐音频保存失败: ${saveError}`);
                    }
                    const disposition: MusicGenTaskResult["disposition"] = url ? "completed" : "error";
                    const report = !url
                        ? `${MUSIC_REPORT_QUEUE_PREFIX}失败] 原因：音频保存失败（${saveError}）（taskId: ${input.taskId}）`
                        : [
                              `${MUSIC_REPORT_QUEUE_PREFIX}完成] ${musicProvider.label} 已生成：${input.caption}`,
                              `[🔊 播放](${url})`,
                          ].join("\n");
                    await transitionMusicToDeliver(
                        runtime,
                        callCtx,
                        input,
                        now,
                        report,
                        disposition,
                        url
                            ? { providerLabel: musicProvider.label, url }
                            : { providerLabel: musicProvider.label, reason: `音频保存失败（${saveError}）` },
                    );
                    return;
                }

                if (result.status === "FAILED") {
                    const reason = result.stage ? `${result.stage}：${result.message}` : result.message;
                    await transitionMusicToDeliver(
                        runtime,
                        callCtx,
                        input,
                        now,
                        `${MUSIC_REPORT_QUEUE_PREFIX}失败] 原因：${reason}（taskId: ${input.taskId}）`,
                        "error",
                    );
                    return;
                }

                // ── PENDING / RUNNING：durable sleep 5 秒后重进 poll ──
                await runtime.commit(
                    () => ({
                        status: "sleeping",
                        until: now + MUSIC_POLL_INTERVAL_MS,
                        checkpoint: { phase: "poll", startedAt },
                    }),
                    callCtx,
                );
            },

            deliver: (task, runtime, callCtx) => media.runDeliverPhase(task, runtime, callCtx),
        },
        abort: (task, runtime, callCtx) => media.abortToTerminal(runtime, callCtx, task.input),
    });

    return {
        MusicGenTask,
        emitMusicState: media.emitState,
        collectMusicStatusFromTx: media.collectStatusFromTx,
        stopMusicTask: media.stopTask,
        snapshotSource: media.createSnapshotSource(),
    };
}
