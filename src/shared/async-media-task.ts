/**
 * Shared durable reporting for audio/video provider tasks. Provider polling
 * and generation are separate from native typed report admission and receipt.
 * Once a provider result is checkpointed for delivery it is never regenerated
 * because reporting fails. Only definite withdrawal before placement permits
 * a new delivery request; queued input waits on Pi's settlement signal.
 */
import {
    InboxDoc,
    SubmissionSettled,
    type ConversationId,
    type SubmissionRecord,
    type TaskRecord,
    type TaskRuntime,
    type Tx,
} from "@earendil-works/pi-durable";
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import { isDeepStrictEqual } from "node:util";
import type { ExtensionContext, ExtensionEventSource } from "@seedagent/sdk";

/** Retry a not-yet-admitted report when the conversation handle is unavailable. */
export const MEDIA_DELIVER_INTERVAL_MS = 5_000;
/** Bounds unavailable-conversation retries, not healthy durable queue latency. */
export const MEDIA_DELIVER_WINDOW_MS = 2 * 60_000;
/** Maximum distinct native requests after confirmed pre-placement withdrawal. */
export const MEDIA_DELIVER_MAX_ATTEMPTS = 16;

/** Limit status snapshots; live tasks are prioritized. */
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
export type MediaDeliveryReceipt = {
    status: "delivered";
    requestId: string;
    conversationId: number;
    submissionId: number;
    entryId: number;
    answerStatus: "placed" | "done" | "unanswered";
    answerEntryId?: number;
} | {
    status: "undelivered" | "unverified";
    requestId: string;
    reason: "conversation-unavailable" | "attempts-exhausted" | "delivery-window-expired" | "not-placed" | "receipt-unverified";
};

/** Generation and report delivery have independent outcomes. A media result is
 * never regenerated because its transcript report failed. */
export interface MediaTaskResult {
    disposition: "completed" | "error";
    delivery: MediaDeliveryReceipt;
}

export type MediaTaskStatusKind = "working" | "completed" | "error" | "aborted";

/** 媒体任务状态条目的公共形状。 */
export interface MediaTaskBaseStatus {
    taskId: string;
    caption: string;
    status: MediaTaskStatusKind;
    lastActivityAt?: number;
    delivery?: MediaDeliveryReceipt;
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
    /** The atomic admission transaction attached a native settlement signal. */
    awaitingSettlement?: true;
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

    function emitReport(input: TInput, status: "completed" | "error"): void {
        try {
            spec.ctx?.events.broadcast({ sessionId: input.sessionId, event: spec.reportEvent, data: { taskId: input.taskId, status }, refreshMessages: "when-idle" });
        } catch { /* Best effort; native receipt remains the authority. */ }
    }

    function reportSignalKey(attempt: number): string {
        return `media-report-settled:${attempt}`;
    }

    function collectStatus(records: readonly TaskRecord<JsonValue, JsonValue, JsonValue>[]): TStatus[] {
        const out: TStatus[] = [];
        for (const record of records) {
            const item = spec.toStatus(record, mapTaskRecordStatus(record), record.endedAt ?? record.startedAt);
            if (item) {
                const state = record.state;
                const delivery = state.status === "terminal" && state.outcome.status === "completed"
                    ? (state.outcome.result as unknown as MediaTaskResult | undefined)?.delivery : undefined;
                out.push(delivery ? { ...item, delivery } : item);
            }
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
        let retained: MediaTaskResult | undefined;
        await runtime.commit(async (tx, current) => {
            const checkpoint = current.state.checkpoint;
            if (checkpoint.phase === "deliver") {
                const receipt = await tx.submissionByRequest(runtime.conversationId, checkpoint.requestId);
                const retain = (delivery:MediaDeliveryReceipt) => {
                    retained = { disposition: checkpoint.status, delivery };
                    return { status:"terminal", outcome:{status:"completed",result:retained} } as const;
                };
                const unverified = () => retain({
                    status:"unverified",requestId:checkpoint.requestId,reason:"receipt-unverified",
                });
                if (receipt) {
                    if (receipt.type !== "input" || receipt.conversationId !== runtime.conversationId ||
                        receipt.requestId !== checkpoint.requestId ||
                        (checkpoint.awaitingSettlement && (receipt.notify?.taskId !== runtime.taskId ||
                            receipt.notify?.key !== reportSignalKey(checkpoint.attempt)))) return unverified();
                    if (receipt.entry !== undefined) {
                        // Placement won the race; a stop may not undo the report
                        // or abort its receiving run.
                        const entry = await tx.entry(receipt.entry);
                        if (entry?.conversationId !== runtime.conversationId || entry.kind !== spec.reportKind ||
                            !isDeepStrictEqual(entry.data,checkpoint.reportData)) return unverified();
                        return retain({
                            status:"delivered",requestId:checkpoint.requestId,conversationId:runtime.conversationId,
                            submissionId:receipt.id,entryId:receipt.entry,answerStatus:receipt.status,
                            ...(receipt.status==="done"?{answerEntryId:receipt.answer}:{}),
                        });
                    }
                    if(receipt.status === "queued") {
                        // An old unnotified admission does not identify its
                        // owning task. Refuse rather than withdraw a different
                        // task's report with the same upstream media id.
                        if(receipt.notify?.taskId!==runtime.taskId||
                            receipt.notify?.key!==reportSignalKey(checkpoint.attempt))return unverified();
                        // Equivalent to pinned Pi's Submission.abort(): remove
                        // just this inbox item and settle its exact submission.
                        // Doing it inside the abort task commit also prevents
                        // the withdrawal signal from re-admitting the report.
                        const inbox=await tx.doc(InboxDoc,runtime.conversationId);
                        const index=inbox.items.findIndex(item=>item.id===receipt.id);
                        const item=inbox.items[index];
                        if(!item||item.mode==="write"||item.entry?.kind!==spec.reportKind||item.entry.data===undefined||
                            !isDeepStrictEqual(JSON.parse(JSON.stringify(item.entry.data)),checkpoint.reportData))return unverified();
                        inbox.items.splice(index,1);
                        tx.settleSubmission(receipt.id,{status:"unanswered",reason:"aborted"});
                    } else if(receipt.status !== "unanswered")return unverified();
                } else if(checkpoint.awaitingSettlement)return unverified();
            }
            return { status:"terminal", outcome:{status:"aborted"} };
        },ctx);
        if(retained){
            const result=retained as MediaTaskResult;
            emitState(input.sessionId,items.map(item=>item.taskId===input.taskId?{...item,status:result.disposition,delivery:result.delivery}:item));
            if(result.delivery.status==="delivered")emitReport(input,result.disposition);
        }else emitState(input.sessionId, items);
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

    async function finishDeliver(
        runtime: MediaRuntime, ctx: Context, input: TInput,
        checkpoint: MediaDeliverCheckpoint<TReportData>, delivery: MediaDeliveryReceipt,
    ): Promise<void> {
        const result: MediaTaskResult = { disposition: checkpoint.status, delivery };
        const items = (await readFinalStatus(runtime, ctx, input.taskId, checkpoint.status))
            .map(item => item.taskId === input.taskId ? { ...item, delivery } : item);
        await runtime.commit(
            () => ({ status: "terminal", outcome: { status: "completed", result } }),
            ctx,
        );
        if (delivery.status !== "delivered") (spec.ctx?.log.warn ?? console.warn)(
            `[${spec.extensionId}] Media report ${delivery.status} (${delivery.reason}); generation result retained`,
        );
        emitState(input.sessionId, items);
        if (delivery.status === "delivered") emitReport(input, checkpoint.status);
    }

    async function failDelivery(runtime: MediaRuntime, ctx: Context, input: TInput,
        checkpoint: MediaDeliverCheckpoint<TReportData>, status: "undelivered" | "unverified",
        reason: Extract<MediaDeliveryReceipt, {status:"undelivered"|"unverified"}>["reason"],
    ): Promise<void> {
        await finishDeliver(runtime, ctx, input, checkpoint, { status, reason, requestId: checkpoint.requestId });
    }

    /** Native placement proves delivery even if the receiving model subsequently
     * aborts/fails. Never retry a placed input or an uncertain receipt. */
    async function finishReceipt(runtime: MediaRuntime, ctx: Context, input: TInput,
        checkpoint: MediaDeliverCheckpoint<TReportData>, receipt: SubmissionRecord | undefined,
    ): Promise<void> {
        if (!receipt || receipt.type !== "input" || receipt.conversationId !== runtime.conversationId ||
            receipt.requestId !== checkpoint.requestId ||
            (checkpoint.awaitingSettlement && (receipt.notify?.taskId !== runtime.taskId ||
                receipt.notify?.key !== reportSignalKey(checkpoint.attempt)))) {
            await failDelivery(runtime, ctx, input, checkpoint, "unverified", "receipt-unverified");
            return;
        }
        if (receipt.entry !== undefined) {
            let verified = false;
            await runtime.commit(async tx => {
                const entry = await tx.entry(receipt.entry!);
                verified = entry?.conversationId === runtime.conversationId && entry.kind === spec.reportKind &&
                    isDeepStrictEqual(entry.data, checkpoint.reportData);
                return undefined;
            }, ctx);
            if (!verified) {
                await failDelivery(runtime, ctx, input, checkpoint, "unverified", "receipt-unverified");
                return;
            }
            await finishDeliver(runtime, ctx, input, checkpoint, {
                status: "delivered", requestId: checkpoint.requestId,
                conversationId: runtime.conversationId, submissionId: receipt.id, entryId: receipt.entry,
                answerStatus: receipt.status,
                ...(receipt.status === "done" ? { answerEntryId: receipt.answer } : {}),
            });
            return;
        }
        // Only a definite native withdrawal before placement permits a new
        // attempt with a different request id. A healthy queued input consumes
        // neither attempts nor the unavailable-conversation time budget.
        if (receipt.status === "unanswered" && receipt.reason === "aborted" &&
            checkpoint.attempt + 1 < MEDIA_DELIVER_MAX_ATTEMPTS) {
            const attempt = checkpoint.attempt + 1;
            const { awaitingSettlement: _awaiting, ...previous } = checkpoint;
            await runtime.commit(() => ({
                status: "running",
                checkpoint: { ...previous, requestId: `${reportRequestId(input)}:re${attempt}`, attempt, lastAttemptAt: runtime.now() },
            }), ctx);
            return;
        }
        await failDelivery(runtime, ctx, input, checkpoint,
            receipt.status === "unanswered" ? "undelivered" : "unverified",
            receipt.status === "unanswered"
                ? receipt.reason === "aborted" ? "attempts-exhausted" : "not-placed"
                : "receipt-unverified");
    }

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

        if (checkpoint.awaitingSettlement) {
            const signal = await runtime.readSignal(SubmissionSettled, reportSignalKey(checkpoint.attempt), ctx);
            await finishReceipt(runtime, ctx, input, checkpoint, signal?.kind === "value" ? signal.value : undefined);
            return;
        }

        const windowAnchor = !Number.isFinite(checkpoint.lastAttemptAt)
            ? checkpoint.lastAttemptAt
            : checkpoint.lastAttemptAt > 0 ? checkpoint.lastAttemptAt : runtime.now();

        let existing: SubmissionRecord | undefined;
        await runtime.commit(async tx => {
            existing = await tx.submissionByRequest(runtime.conversationId, checkpoint.requestId);
            return undefined;
        }, ctx);
        if (existing && (existing.entry !== undefined || existing.status === "unanswered")) {
            await finishReceipt(runtime, ctx, input, checkpoint, existing);
            return;
        }
        // Previously admitted requests may be queued without a signal across
        // an upgrade. Reobtain exactly that native handle, never a new request.
        if (existing && (existing.type !== "input" || existing.conversationId !== runtime.conversationId ||
            existing.requestId !== checkpoint.requestId || existing.status !== "queued")) {
            await failDelivery(runtime, ctx, input, checkpoint, "unverified", "receipt-unverified");
            return;
        }
        if (!existing && checkpoint.attempt >= MEDIA_DELIVER_MAX_ATTEMPTS) {
            await failDelivery(runtime, ctx, input, checkpoint, "undelivered", "attempts-exhausted");
            return;
        }
        if (!existing && (!Number.isFinite(windowAnchor) || runtime.now() - windowAnchor >= MEDIA_DELIVER_WINDOW_MS)) {
            await failDelivery(runtime, ctx, input, checkpoint, "undelivered", "delivery-window-expired");
            return;
        }
        const main = await runtime.conversation(runtime.conversationId, ctx).catch(() => undefined);
        if (!main) {
            if (existing) {
                await failDelivery(runtime, ctx, input, checkpoint, "unverified", "conversation-unavailable");
                return;
            }
            // No admission yet. Retry only the same request, bounded by the
            // first unavailable-conversation observation.
            await runtime.commit(() => ({
                status: "sleeping", until: runtime.now() + MEDIA_DELIVER_INTERVAL_MS,
                checkpoint: { ...checkpoint, lastAttemptAt: windowAnchor },
            }), ctx);
            return;
        }
        // Reestablish the host session observer before the durable submission,
        // so notification/memory/deliverable hooks receive the native run end.
        if (input.sessionId) {
            try { await spec.ctx?.sessions?.ensure?.(input.sessionId); } catch { /* best effort */ }
        }
        const draft = {
            type: "input" as const, content: checkpoint.report,
            entry: { kind: spec.reportKind, data: checkpoint.reportData as unknown as JsonValue },
            whenBusy: "followUp" as const, requestId: checkpoint.requestId,
            notify: { taskId: runtime.taskId, key: reportSignalKey(checkpoint.attempt) },
        };
        if (existing?.status === "queued") {
            let receipt: SubmissionRecord | undefined;
            try {
                const submission = await main.submit(draft, ctx);
                receipt = await submission.wait(ctx);
            } catch {
                // Native acceptance was already recorded; an interrupted wait
                // is uncertain, not proof that another request may be admitted.
            }
            await finishReceipt(runtime, ctx, input, checkpoint, receipt);
            return;
        }
        // Pi admits the typed report and registers its settlement notification
        // in the same durable transaction as the task checkpoint. No crash
        // gap can cause duplicate admission or lose the report's receipt.
        try {
            await runtime.commit(async tx => {
                await main.admit(tx, draft);
                return {
                    status: "sleeping",
                    signals: [SubmissionSettled.key(reportSignalKey(checkpoint.attempt))],
                    checkpoint: { ...checkpoint, awaitingSettlement: true, lastAttemptAt: windowAnchor },
                };
            }, ctx);
        } catch (error) {
            if (runtime.signal.aborted) throw error;
            // Never invent a fresh request id or fall back to generation after
            // an uncertain commit. Retain the generation result and report the
            // delivery as unverified if the task still owns a writable lease.
            await failDelivery(runtime, ctx, input, checkpoint, "unverified", "receipt-unverified");
        }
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
                const settled = await harness.waitForTask(target.id,BACKGROUND_CONTEXT);
                if(settled.state.outcome.status!=="aborted")return {
                    ok:false as const,
                    message:"媒体回执已进入会话或无法安全撤回，不能停止。",
                };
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
