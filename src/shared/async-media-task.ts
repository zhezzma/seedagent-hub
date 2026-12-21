/**
 * 异步媒体生成任务共享基座（audio-gen / video-gen 共用；D-01）。
 *
 * 承载两类 durable 后台轮询任务（seed.audio.music-gen / seed.video.video-gen）
 * 完全同构的非领域基础设施，零 callback 地狱、不改变各自 task kind / version /
 * checkpoint 持久化结构 / 事件契约：
 *   - 状态面双线推送（快线 SSE emitExtensionEvent + 慢线核心广播契约 broadcastExtensionEvent）；
 *   - tasks 表只读扫描、状态映射与工作置顶排序快照（collectStatusFromTx / readFinalStatus）；
 *   - 回执注入（followUp + requestId 幂等 + WS ext.*_report 广播）；
 *   - deliver 相投递确认与重投状态机（2 分钟非排队窗口 / 16 次上限 / 撤回 :re<N> 升位）；
 *   - 停止控制面（stopTask；HTTP 路由工厂位于 server/extension-routes/media-stop-routes.ts）；
 *   - attach 快照线注册（sharedExtensionEvents().register）。
 */
import type {
    ConversationId,
    SubmissionRecord,
    TaskRecord,
    TaskRuntime,
    Tx,
} from "@earendil-works/pi-durable";
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import type { ExtensionContext, ExtensionEventSource } from "@seedagent/sdk";

/** deliver 相投递确认的短睡间隔（主会话 busy 期回执在队，下一边界自会放置）。 */
export const MEDIA_DELIVER_INTERVAL_MS = 5_000;
/** 投递窗口上限（自最近一次锚点起算）：只兑底连续无法推进——queued 排队重锚不烧窗口。 */
export const MEDIA_DELIVER_WINDOW_MS = 2 * 60_000;
/** 投递尝试上限（含重投）：防反复撤回+保忙模式下无限重投与无限 submissions 记录。 */
export const MEDIA_DELIVER_MAX_ATTEMPTS = 16;

/** 状态快照限量：working 置顶 + 活动时间倒序，寻址 stop 不受限量影响。 */
const MEDIA_SNAPSHOT_LIMIT = 50;
/** 单次任务表扫描页大小。 */
const MEDIA_SCAN_PAGE = 1000;

/** 异步媒体任务的公共输入最小形状。 */
export interface MediaTaskBaseInput {
    provider: string;
    taskId: string;
    sessionId: string;
    caption: string;
}

/** 任务终态回执（outcome.result）：durable outcome.status 恒 completed，成功/失败落 disposition。 */
export interface MediaTaskResult {
    disposition: "completed" | "error";
}

export type MediaTaskStatusKind = "working" | "completed" | "error" | "aborted";

/** 媒体任务状态条目的公共形状。 */
export interface MediaTaskBaseStatus {
    taskId: string;
    caption: string;
    status: MediaTaskStatusKind;
    lastActivityAt?: number;
}

/** deliver 相持久化 checkpoint（audio-gen / video-gen 逐字段同构）。 */
export interface MediaDeliverCheckpoint<TReportData> {
    phase: "deliver";
    report: string;
    reportData: TReportData;
    status: "completed" | "error";
    requestId: string;
    attempt: number;
    lastAttemptAt: number;
}

export interface AsyncMediaTaskSpec<
    TInput extends MediaTaskBaseInput,
    TStatus extends MediaTaskBaseStatus,
    TListKey extends string,
> {
    /** 扩展 id（日志前缀、事件归属、快照 ownerExtensionId，如 "audio-gen" / "video-gen"）。 */
    readonly extensionId: string;
    /** 媒体中文名（日志与 404 文案用，如 "音乐" / "视频"）。 */
    readonly label: string;
    /** durable 任务名（TaskRecord.kind，tasks 表事实源过滤键）。 */
    readonly taskKind: string;
    /** 状态事件名（如 "ext.music_state" / "ext.video_state"）。 */
    readonly stateEvent: string;
    /** 回执事件名（如 "ext.music_report" / "ext.video_report"）。 */
    readonly reportEvent: string;
    /** 双面 InputEntry 的 kind（如 "audio-gen:music-report" / "video-gen:video-report"）。 */
    readonly reportKind: string;
    /** 投递幂等键前缀（如 "music-report" / "video-report"）。 */
    readonly requestIdPrefix: string;
    readonly ctx?: Pick<ExtensionContext, "log" | "events" | "sessions">;
    /** 状态载荷与 stop 响应的列表字段名（如 "musics" / "videos"）。 */
    readonly listKey: TListKey;
    /** 单条任务记录转状态条目（status 与 lastActivityAt 已按统一规则算出；损坏记录返回 undefined）。 */
    toStatus(
        record: TaskRecord<JsonValue, JsonValue, JsonValue>,
        status: MediaTaskStatusKind,
        lastActivityAt: number | undefined,
    ): TStatus | undefined;
}

/** 任务记录状态统一映射：aborted → aborted；completed → disposition；异常终态 → error；live → working。 */
function mapTaskRecordStatus(record: TaskRecord<JsonValue, JsonValue, JsonValue>): MediaTaskStatusKind {
    const state = record.state;
    if (state.status !== "terminal") return "working";
    if (state.outcome.status === "aborted") return "aborted";
    if (state.outcome.status === "completed") {
        const disposition = (state.outcome.result as MediaTaskResult | null)?.disposition;
        return disposition === "error" ? "error" : "completed";
    }
    return "error";
}

export function createAsyncMediaTaskSupport<
    TInput extends MediaTaskBaseInput,
    TPollCheckpoint extends { phase: "poll" },
    TReportData,
    TStatus extends MediaTaskBaseStatus,
    TListKey extends string,
>(spec: AsyncMediaTaskSpec<TInput, TStatus, TListKey>) {
    type TState = TPollCheckpoint | MediaDeliverCheckpoint<TReportData>;
    type MediaRuntime = TaskRuntime<TInput, TState, MediaTaskResult, object>;
    type StopSuccess = { ok: true } & Record<TListKey, TStatus[]>;

    function reportRequestId(input: TInput): string {
        return `${spec.requestIdPrefix}:${input.provider}:${input.taskId}`;
    }

    function payloadOf(items: TStatus[]): Record<TListKey, TStatus[]> {
        return { [spec.listKey]: items } as Record<TListKey, TStatus[]>;
    }

    /** 双线状态推送（快线 SSE + 慢线核心 WS 广播契约），均为展示面增强。 */
    function emitState(sessionId: string, items: TStatus[]): void {
        if (!sessionId) return;
        const data = payloadOf(items);
        try {
            spec.ctx?.events.emit(sessionId, spec.stateEvent, data);
        } catch (error) {
            (spec.ctx?.log.warn ?? console.warn)(
                `[${spec.extensionId}] ${spec.label}状态快线推送失败: ${error instanceof Error ? error.message : String(error)}`,
            );
        }
        try {
            spec.ctx?.events.broadcast({ sessionId, event: spec.stateEvent, data });
        } catch { /* best effort：慢线失败由 attach 快照线兑底 */ }
    }

    /** 注入回执到主会话（followUp + requestId 幂等）并广播 ext.*_report。 */
    async function injectReport(
        runtime: MediaRuntime,
        ctx: Context,
        input: TInput,
        text: string,
        status: "completed" | "error",
        requestId: string,
        reportData: TReportData,
    ): Promise<SubmissionRecord | undefined> {
        const main = await runtime.conversation(runtime.conversationId, ctx);
        if (!main) {
            (spec.ctx?.log.warn ?? console.warn)(
                `[${spec.extensionId}] ${spec.label}回执注入失败：主会话 ${runtime.conversationId} 句柄不可达（task_id：${input.taskId}）`,
            );
            return undefined;
        }
        // 唤醒主会话回报轮前确保其在宿主 sessions 缓存中就绪（含 sessionObserver 挂接）：
        // >30 分钟的后台任务完成时主会话可能已被空闲驱逐，避免绕过 sessionObserver 导致
        // notify/memory/deliverables/image-gen 漏收 run_end。
        if (input.sessionId) {
            try {
                await spec.ctx?.sessions?.ensure?.(input.sessionId);
            } catch { /* best effort */ }
        }
        const submission = await main.submit(
            {
                type: "input",
                content: text,
                entry: { kind: spec.reportKind, data: reportData as unknown as JsonValue },
                whenBusy: "followUp",
                requestId,
            },
            ctx,
        );
        try {
            spec.ctx?.events.broadcast({ sessionId: input.sessionId, event: spec.reportEvent, data: { taskId: input.taskId, status }, refreshMessages: "when-idle" });
        } catch { /* best effort：刷新页面 attach 快照线兑底 */ }
        return submission.status(ctx);
    }

    function collectStatus(records: readonly TaskRecord<JsonValue, JsonValue, JsonValue>[]): TStatus[] {
        const out: TStatus[] = [];
        for (const record of records) {
            const item = spec.toStatus(record, mapTaskRecordStatus(record), record.endedAt ?? record.startedAt);
            if (item) out.push(item);
        }
        return out
            .sort((a, b) => {
                if ((a.status === "working") !== (b.status === "working")) {
                    return a.status === "working" ? -1 : 1;
                }
                return (b.lastActivityAt ?? 0) - (a.lastActivityAt ?? 0);
            })
            .slice(0, MEDIA_SNAPSHOT_LIMIT);
    }

    /** 读取型事务收集（TaskRuntime / 工具 / Harness 面共用）。 */
    async function collectStatusFromTx(
        tx: Pick<Tx, "scanTasks">,
        conversationId: ConversationId,
    ): Promise<TStatus[]> {
        const page = await tx.scanTasks({ conversationId, kind: spec.taskKind }, MEDIA_SCAN_PAGE);
        return collectStatus(page.items);
    }

    /** 终态快照：terminal commit 前扫 tasks 表并把本任务覆写为目标终态。 */
    async function readFinalStatus(
        runtime: MediaRuntime,
        ctx: Context,
        taskId: string,
        final: MediaTaskStatusKind,
    ): Promise<TStatus[]> {
        let items: TStatus[] = [];
        await runtime.commit(async (tx) => {
            items = await collectStatusFromTx(tx, runtime.conversationId);
            return undefined;
        }, ctx);
        return items.map((item) => (item.taskId === taskId ? { ...item, status: final } : item));
    }

    /** 显式中止收尾：读取终态清单 → terminal aborted → 双线推送。 */
    async function abortToTerminal(runtime: MediaRuntime, ctx: Context, input: TInput): Promise<void> {
        const items = await readFinalStatus(runtime, ctx, input.taskId, "aborted");
        await runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), ctx);
        emitState(input.sessionId, items);
    }

    /** poll 相终态分支共用：把回执落盘转入 deliver 相（running 立即驱动投递）。 */
    async function transitionToDeliver(
        runtime: MediaRuntime,
        ctx: Context,
        input: TInput,
        _now: number,
        report: string,
        status: "completed" | "error",
        reportData: TReportData,
    ): Promise<void> {
        await runtime.commit(
            () => ({
                status: "running",
                checkpoint: {
                    phase: "deliver",
                    report,
                    reportData,
                    status,
                    requestId: reportRequestId(input),
                    attempt: 0,
                    // 0 = 尚未尝试首次投递（哨兵）：防提交 deliver 后进程停机 ≥ 2 分钟恢复时跳过首投
                    lastAttemptAt: 0,
                },
            }),
            ctx,
        );
    }

    /** deliver 相收尾：terminal completed(disposition) + 状态面双线推送。 */
    async function finishDeliver(
        runtime: MediaRuntime,
        ctx: Context,
        input: TInput,
        disposition: MediaTaskResult["disposition"],
    ): Promise<void> {
        const items = await readFinalStatus(runtime, ctx, input.taskId, disposition);
        await runtime.commit(
            () => ({ status: "terminal", outcome: { status: "completed", result: { disposition } } }),
            ctx,
        );
        emitState(input.sessionId, items);
    }

    /**
     * deliver 相完整执行逻辑（投递确认 + 撤回 :re<N> 升位重投 + 2 分钟非排队窗口 + 16 次上限）。
     */
    async function runDeliverPhase(
        task: {
            input: TInput;
            abortRequested: boolean;
            state: { checkpoint: MediaDeliverCheckpoint<TReportData> };
        },
        runtime: MediaRuntime,
        ctx: Context,
    ): Promise<void> {
        const input = task.input;
        const checkpoint = task.state.checkpoint;

        if (task.abortRequested) {
            await abortToTerminal(runtime, ctx, input);
            return;
        }

        // lastAttemptAt === 0 为未尝试哨兵：以当前恢复时刻作为窗口锚点，确保停机 ≥ 2 分钟恢复时至少尝试首次投递；
        // 非有限坏值（NaN/Infinity）保持原值，交由下方超窗分支立即收尾，不死循环空转。
        const windowAnchor = !Number.isFinite(checkpoint.lastAttemptAt)
            ? checkpoint.lastAttemptAt
            : checkpoint.lastAttemptAt > 0
                ? checkpoint.lastAttemptAt
                : runtime.now();

        let record: SubmissionRecord | undefined;
        await runtime.commit(async (tx) => {
            record = await tx.submissionByRequest(runtime.conversationId, checkpoint.requestId);
            return undefined;
        }, ctx);

        // 已送达：entry 已进 transcript → 收尾
        if (record !== undefined && record.entry !== undefined) {
            await finishDeliver(runtime, ctx, input, checkpoint.status);
            return;
        }

        // 主会话忙：回执仍在队列，短睡再查；排队是健康等待——重锚投递窗口
        if (record !== undefined && record.status === "queued") {
            await runtime.commit(
                () => ({
                    status: "sleeping",
                    until: runtime.now() + MEDIA_DELIVER_INTERVAL_MS,
                    checkpoint: { ...checkpoint, lastAttemptAt: runtime.now() },
                }),
                ctx,
            );
            return;
        }

        // 触顶放弃：attempt 上限兜底
        if (checkpoint.attempt >= MEDIA_DELIVER_MAX_ATTEMPTS) {
            (spec.ctx?.log.warn ?? console.warn)(
                `[${spec.extensionId}] ${spec.label}回执投递重试触顶放弃（taskId: ${input.taskId}；requestId: ${checkpoint.requestId}；attempt: ${checkpoint.attempt}）`,
            );
            await finishDeliver(runtime, ctx, input, checkpoint.status);
            return;
        }

        // 超窗放弃：连续无法推进超窗口才放弃
        if (!Number.isFinite(windowAnchor) || runtime.now() - windowAnchor >= MEDIA_DELIVER_WINDOW_MS) {
            (spec.ctx?.log.warn ?? console.warn)(
                `[${spec.extensionId}] ${spec.label}回执投递超窗放弃（taskId: ${input.taskId}；requestId: ${checkpoint.requestId}；attempt: ${checkpoint.attempt}）`,
            );
            await finishDeliver(runtime, ctx, input, checkpoint.status);
            return;
        }

        // 首次投递前将 windowAnchor 落盘，确保句柄不可达或异常重入时窗口从首投起算而非无限重锚
        const anchoredCheckpoint = checkpoint.lastAttemptAt === windowAnchor
            ? checkpoint
            : { ...checkpoint, lastAttemptAt: windowAnchor };
        if (anchoredCheckpoint !== checkpoint) {
            await runtime.commit(
                () => ({
                    status: "running",
                    checkpoint: anchoredCheckpoint,
                }),
                ctx,
            );
        }

        // 无记录 → 按当前 requestId 投；unanswered 且无 entry（被撤回）→ 升位重投
        const isResubmit = record !== undefined;
        const nextRequest = isResubmit
            ? `${reportRequestId(input)}:re${checkpoint.attempt + 1}`
            : checkpoint.requestId;
        const submitted = await injectReport(
            runtime,
            ctx,
            input,
            checkpoint.report,
            checkpoint.status,
            nextRequest,
            checkpoint.reportData,
        );
        // 句柄不可达：短睡重试——不升位、不重锚
        if (submitted === undefined) {
            await runtime.commit(
                () => ({
                    status: "sleeping",
                    until: runtime.now() + MEDIA_DELIVER_INTERVAL_MS,
                    checkpoint: anchoredCheckpoint,
                }),
                ctx,
            );
            return;
        }
        // 投出即查：idle 落位当场终态
        if (submitted.entry !== undefined) {
            await finishDeliver(runtime, ctx, input, checkpoint.status);
            return;
        }
        // queued（主会话忙）：升位随 checkpoint 落盘，投出即新锚
        const nextCheckpoint = isResubmit
            ? { ...anchoredCheckpoint, requestId: nextRequest, attempt: checkpoint.attempt + 1, lastAttemptAt: runtime.now() }
            : { ...anchoredCheckpoint, lastAttemptAt: runtime.now() };
        await runtime.commit(
            () => ({
                status: "sleeping",
                until: runtime.now() + MEDIA_DELIVER_INTERVAL_MS,
                checkpoint: nextCheckpoint,
            }),
            ctx,
        );
    }

    /** HTTP 停止入口：扫 tasks 表按上游 taskId 寻址 abortTask，覆写 aborted 并推送新清单。 */
    async function stopTask(
        sessionId: string,
        taskId: string,
    ): Promise<StopSuccess | { ok: false; message: string }> {
        if (!spec.ctx) {
            throw new Error(`[${spec.extensionId}] ExtensionContext not configured in async-media-task stopTask`);
        }
        const result = await spec.ctx.sessions.withDockedBranchDocs(
            sessionId,
            async (harness, conversationId) => {
                const target = await harness.commit(async (tx) => {
                    const page = await tx.scanTasks({ conversationId, kind: spec.taskKind }, MEDIA_SCAN_PAGE);
                    return page.items.find(
                        (t) => t.state.status !== "terminal" && (t.input as { taskId?: unknown } | null)?.taskId === taskId,
                    );
                }, BACKGROUND_CONTEXT);
                if (!target) {
                    return {
                        ok: false as const,
                        message: `没有可停止的${spec.label}任务（taskId: ${taskId}；可能已完成或不存在）。`,
                    };
                }
                await harness.abortTask(target.id, BACKGROUND_CONTEXT);
                const items = (await harness.commit(
                    async (tx) => await collectStatusFromTx(tx, conversationId),
                    BACKGROUND_CONTEXT,
                )).map((item) => (item.taskId === taskId ? { ...item, status: "aborted" as const } : item));
                return { ok: true as const, ...payloadOf(items) } as StopSuccess;
            },
        );
        if (!result) return { ok: false, message: "会话不存在或已删除。" };
        if (result.ok) emitState(sessionId, result[spec.listKey]);
        return result;
    }

    /** 注册 attach 快照线：从停靠分支的 tasks 表重建状态清单。 */
    function createSnapshotSource(): ExtensionEventSource {
        return {
            ownerExtensionId: spec.extensionId,
            events: [spec.stateEvent, spec.reportEvent],
            snapshot: async (_agentId: string, sessionId: string) => {
                if (!sessionId) return undefined;
                if (!spec.ctx) {
                    throw new Error(`[${spec.extensionId}] ExtensionContext not configured in async-media-task snapshot`);
                }
                try {
                    const items = await spec.ctx.sessions.withDockedBranchDocs(
                        sessionId,
                        async (harness, conversationId) => {
                            return await harness.commit(
                                async (tx) => await collectStatusFromTx(tx, conversationId),
                                BACKGROUND_CONTEXT,
                            );
                        },
                    );
                    if (!items) return undefined;
                    return [{ event: spec.stateEvent, data: payloadOf(items) }];
                } catch (error) {
                    (spec.ctx?.log.warn ?? console.warn)(
                        `[${spec.extensionId}] ${spec.label}状态快照失败: ${error instanceof Error ? error.message : String(error)}`,
                    );
                    return undefined;
                }
            },
        };
    }

    return {
        reportRequestId,
        emitState,
        collectStatusFromTx,
        readFinalStatus,
        abortToTerminal,
        transitionToDeliver,
        runDeliverPhase,
        stopTask,
        createSnapshotSource,
    };
}
