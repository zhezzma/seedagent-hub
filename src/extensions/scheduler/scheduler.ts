import { decodeSessionId, type ConversationId } from "@seedagent/sdk";
import { getSchedulerContext } from "./ctx.js";
import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import cron, { type ScheduledTask as CronScheduledTask } from "node-cron";

import type { CreateCronJobRequest, HeartbeatConfig, ScheduledTask, TaskExecutionTarget } from "./types.js";
import { readSchedulerConfig, resolveCronTimezone } from "./config.js";
import { taskLogger } from "./task-logger.js";
import { formatTimestamp } from "../../shared/date-format.js";
import { canonicalizeDeliveryTargets } from "./delivery-targets.js";
import { schedulerOriginOf } from "./origin-doc.js";
import { readAllTasks, writeAgentTasks, taskShardAgent } from "./tasks-doc.js";
import {
    validateExecutionTarget,
    runtimeExecutionTargetDeps,
    normalizePersistedTask,
} from "./execution-targets.js";
import { deliveryDispatcher } from "./delivery-dispatcher.js";

/**
 * 将人类可读的时间间隔字符串解析为毫秒数。
 * 支持格式："30m"、"1h"、"2h30m"、"90m"、"0m"（已禁用）。
 * 如果间隔无效或已禁用则返回 0。
 */
function parseIntervalMs(every: string): number {
    if (!every || every === "0" || every === "0m") return 0;

    let totalMs = 0;
    const hourMatch = every.match(/(\d+)h/);
    const minMatch = every.match(/(\d+)m/);

    if (hourMatch) totalMs += parseInt(hourMatch[1], 10) * 60 * 60 * 1000;
    if (minMatch) totalMs += parseInt(minMatch[1], 10) * 60 * 1000;

    // 如果未匹配到时/分，尝试将纯数字解析为分钟数
    if (totalMs === 0) {
        const num = parseInt(every, 10);
        if (!isNaN(num) && num > 0) totalMs = num * 60 * 1000;
    }

    return totalMs;
}

/**
 * 基于 Cron 的任务调度器。
 * 将任务持久化到 JSON 文件，使用 node-cron 进行调度。
 * 事件通过全局 systemEvents 总线发出。
 */
export class TaskScheduler {
    private tasks = new Map<string, ScheduledTask>();
    private cronJobs = new Map<string, CronScheduledTask>();
    private readonly deferredAtTimers = new Map<string, ReturnType<typeof setTimeout>>();
    private readonly claimingAt = new Map<string, { cancelled: boolean }>();
    /** 心跳定时器，以 agentId 为键 */
    private heartbeatTimers = new Map<string, ReturnType<typeof setInterval>>();
    /** singleSession 模式下的心跳专用 session 缓存，提升复用命中率 */
    private heartbeatSessionIds = new Map<string, string>();
    /** scheduler 对 existingSession 的本地占用，避免定时任务之间并发写同一 session */
    private occupiedSessionIds = new Set<string>();

    /** 持久化串行链（分片 doc 写；fire-and-forget，失败记日志不阻断）。 */
    private persistChain: Promise<void> = Promise.resolve();
    /** 脏分片：被删/搬家后必须显式回写（含空表）的 agent 库 → 标脏世代。
     *  世代而非布尔：persistNow 的 await 窗口内新标脏（如串行链执行中收到删除）
     *  不得被上一轮写入无条件消费（M1 竞态），世代变了就留给下一轮。 */
    private dirtyShards = new Map<string, number>();
    /** durable 分片加载门：agent 注册前推迟（下次 ready 重试）。 */
    private loadedOnce = false;
    private readyPromise: Promise<void> | null = null;

    /**
     * 任务加载门（Step 9/10：durable scheduler.tasks 分片 doc 取代 tasks.json）。
     * server 路由读/写任务前 await；agent 尚未注册时本次跳过、下次重试。
     */
    async ready(): Promise<void> {
        if (this.loadedOnce) return;
        this.readyPromise ??= this.loadFromDocs();
        await this.readyPromise;
        if (!this.loadedOnce) this.readyPromise = null;
    }

    private async loadFromDocs(): Promise<void> {
        const agents = getSchedulerContext().agents.list();
        if (agents.length === 0) {
            getSchedulerContext().log.info(`[scheduler] no agents registered yet; deferring task load`);
            return;
        }
        try {
            const persisted = await readAllTasks(() => agents);
            for (const task of persisted) {
                if (this.tasks.has(task.id)) {
                    getSchedulerContext().log.error(`[scheduler] Duplicate task id ${task.id} (${task.name}) found across shards; skipping duplicate without modifying shards`);
                    continue;
                }
                this.tasks.set(task.id, task);
            }
        } catch (err) {
            getSchedulerContext().log.error(`Failed to load scheduled tasks: ${err}`);
        }
        for (const task of this.tasks.values()) {
            if (!task.enabled) continue;
            // 单任务排程失败（如持久化数据带非法 cronTz/cron）只跳过该任务：
            // 中断整轮会让坏任务之后的作业不加载，违背「尽量全恢复」语义。
            try {
                this.startCronJob(task);
                this.retryOverdueAt(task, 0);
            } catch (error) {
                getSchedulerContext().log.warn(`[scheduler] 加载任务排程失败（已跳过）: ${task.id}（${error instanceof Error ? error.message : String(error)}）`);
            }
        }
        this.loadedOnce = true;
        getSchedulerContext().log.info(`Scheduler initialized with ${this.tasks.size} task(s)`);
    }

    /**
     * 添加新的定时任务。
     */
    add(input: CreateCronJobRequest): ScheduledTask {
        const finalCron = this.deriveCron(input);

        const task = normalizePersistedTask({
            id: randomUUID(),
            ...input,
            deliveryTargets: this.normalizeTaskDeliveryTargets(input),
            cron: finalCron,
            createdAt: formatTimestamp(),
        }) as ScheduledTask;

        // cronTz 写入路径校验：无效时区名直接拒绝（不静默回退 local）。
        resolveCronTimezone(task.cronTz);
        const shard = this.shardOf(task);

        // 先启动 cron 作业，成功后再写入内存表与标脏落盘，确保抛错时零内存污染、零脏分片。
        if (task.enabled) {
            this.startCronJob(task);
        }
        this.tasks.set(task.id, task);
        this.markShardDirty(shard);

        this.persist();
        getSchedulerContext().log.info(`Task created: ${task.id} (cron: ${task.cron})`, task.executionTarget.type === "newSession" ? task.executionTarget.agentId : undefined);
        return task;
    }

    /**
     * 删除任务。
     */
    remove(taskId: string): boolean {
        const task = this.tasks.get(taskId);
        if (!task) return false;

        this.stopCronJob(taskId);
        this.tasks.delete(taskId);
        // 原分片标脏：该 agent 可能再无任务，persistNow 不会经 byAgent 触达它。
        this.markShardDirty(this.shardOf(task));
        this.persist();

        taskLogger.delete(taskId);

        getSchedulerContext().log.info(`Task removed: ${taskId}`, task.executionTarget.type === "newSession" ? task.executionTarget.agentId : undefined);
        return true;
    }

    /**
     * 移除绑定指定 agent 的所有 cron 任务（newSession 与 existingSession 两类目标）。
     *
     * agent destroy 前调用：existingSession 目标的归属 = decodeSessionId 纯函数
     * （sessionId 编码自带归属），注销后依然可识别。
     */
    removeTasksForAgent(agentId: string): number {
        const doomed: string[] = [];
        for (const task of this.tasks.values()) {
            const target = task.executionTarget;
            if (target.type === "newSession") {
                if (target.agentId === agentId) doomed.push(task.id);
            } else if (target.type === "existingSession") {
                if (decodeSessionId(target.sessionId)?.agentId === agentId) doomed.push(task.id);
            }
        }
        for (const id of doomed) {
            this.remove(id);
        }
        return doomed.length;
    }

    /**
     * 启用任务。
     */
    enable(taskId: string): boolean {
        const task = this.tasks.get(taskId);
        if (!task) return false;

        // 校验前置（审计 C.2）：先走 startCronJob（非法 cronTz/cron 会在此抛错）
        // 成功后才置 enabled 落盘；失败时内存状态不变，错误上抛由路由转 400。
        // 扩展全局禁用时 startCronJob 静默不排（作业由 restartCronJobs 恢复），
        // 与旧行为一致，不视为失败。
        this.startCronJob(task);
        const claim = this.claimingAt.get(taskId);
        if (claim) claim.cancelled = true;
        task.enabled = true;
        this.markShardDirty(this.shardOf(task));
        this.persist();

        getSchedulerContext().log.info(`Task enabled: ${taskId}`, task.executionTarget.type === "newSession" ? task.executionTarget.agentId : undefined);
        return true;
    }

    /**
     * 禁用任务。
     */
    disable(taskId: string): boolean {
        const task = this.tasks.get(taskId);
        if (!task) return false;

        const claim = this.claimingAt.get(taskId);
        if (claim) claim.cancelled = true;
        task.enabled = false;
        this.stopCronJob(taskId);
        this.markShardDirty(this.shardOf(task));
        this.persist();

        getSchedulerContext().log.info(`Task disabled: ${taskId}`, task.executionTarget.type === "newSession" ? task.executionTarget.agentId : undefined);
        return true;
    }

    /**
     * 更新任务。
     */
    update(taskId: string, updates: Partial<CreateCronJobRequest>): ScheduledTask {
        const task = this.tasks.get(taskId);
        if (!task) {
            throw new Error(`Task ${taskId} not found`);
        }

        const previousShard = this.shardOf(task);
        // 合并更新
        const updatedTask = normalizePersistedTask({
            ...task,
            ...updates,
            deliveryTargets: this.normalizeTaskDeliveryTargets({ ...task, ...updates }),
            // If schedule fields are updated, we need to re-derive cron
            // We'll handle that below
        }) as ScheduledTask;

        // 使用 deriveCron 确保 cron 字符串基于新/现有字段有效
        // 需传入完整对象（在 update() 中已包含更新）
        // 注意：deriveCron 需要 CreateCronJobRequest 的逻辑（检查 scheduleKind 等）
        // ScheduledTask 在结构上包含 CreateCronJobRequest 的所有字段及 id、createdAt 等
        // 但需注意 updates 可能只包含部分字段
        // 上方的展开 {...task, ...updates} 已创建完整对象

        // 如果调度类型发生变化则重新验证
        if (updates.scheduleKind || updates.cronExpr || updates.everyAmount || updates.everyUnit || updates.scheduleAt) {
            updatedTask.cron = this.deriveCron(updatedTask);
        }

        // cronTz 更新路径同样校验（含 schedule 字段未变、仅改时区的场景）。
        resolveCronTimezone(updatedTask.cronTz);
        // executionTarget 变更即跨库搬家：先校验目标分片合法再写内存，新旧分片均标脏。
        const nextShard = this.shardOf(updatedTask);

        // 先启动新 cron（或禁用时停旧 cron），成功后再更新内存与标脏落盘；
        // 若 startCronJob 抛错，旧内存任务、旧 cron 作业与脏分片均不受破坏。
        if (updatedTask.enabled) {
            this.startCronJob(updatedTask);
        } else {
            this.stopCronJob(taskId);
        }

        this.tasks.set(taskId, updatedTask);
        this.markShardDirty(previousShard);
        if (nextShard !== previousShard) {
            this.markShardDirty(nextShard);
        }

        this.persist();
        getSchedulerContext().log.info(`Task updated: ${taskId}`, updatedTask.executionTarget.type === "newSession" ? updatedTask.executionTarget.agentId : undefined);
        return updatedTask;
    }

    /**
     * 列出所有任务。
     */
    list(): ScheduledTask[] {
        return Array.from(this.tasks.values());
    }

    /**
     * 重启全部已启用任务的 cron 作业（扩展热启用恢复用：dispose 已停掉全部作业）。
     * 已处于调度中的作业不重复重建，避免启动期 ready() 已排程后再被 onStart 二次重建 cron。
     */
    restartCronJobs(): void {
        for (const task of this.tasks.values()) {
            if (!task.enabled || this.cronJobs.has(task.id)) continue;
            // 单任务重排失败（如 tasks.json 手改出非法 cron）只跳过该任务：
            // 中断整轮会让坏任务之后的作业不复活，违背「尽量全恢复」语义。
            try {
                this.startCronJob(task);
                this.retryOverdueAt(task, 0);
            } catch (error) {
                getSchedulerContext().log.warn(`[scheduler] 热启用重排任务失败（已跳过）: ${task.id}（${error instanceof Error ? error.message : String(error)}）`);
            }
        }
    }

    /**
     * 释放所有 cron 作业。
     */
    dispose(): void {
        for (const [id] of this.cronJobs) {
            this.stopCronJob(id);
        }
        // 停止所有心跳定时器
        for (const [agentId] of this.heartbeatTimers) {
            this.stopHeartbeat(agentId);
        }
    }

    /**
     * 释放所有 cron 作业与心跳定时器，并等待在途持久化链收尾。
     */
    async flushAndDispose(): Promise<void> {
        this.dispose();
        await this.persistChain.catch(() => undefined);
    }

    // ─── 心跳 ─────────────────────────────────────────────────

    /**
     * 解析心跳配置：全局扩展配置 extensions.scheduler（per-agent heartbeat 已删，spec 2026-10-01）。
     */
    private resolveHeartbeatConfig(): HeartbeatConfig {
        return readSchedulerConfig();
    }

    /**
     * 为所有已注册 agent 启动心跳定时器。
     * 应在 pool 初始化后调用。
     */
    startHeartbeats(): void {
        const agents = getSchedulerContext().agents.list();
        for (const agentId of agents) {
            this.startHeartbeat(agentId);
        }
        getSchedulerContext().log.info(`Heartbeat timers started for ${agents.length} agent(s)`);
    }

    /**
     * 启动/重启单个 agent 的心跳定时器。
     */
    startHeartbeat(agentId: string): void {
        // 停止已有的定时器
        this.stopHeartbeat(agentId);

        const hbConfig = this.resolveHeartbeatConfig();
        const intervalMs = parseIntervalMs(hbConfig.every);
        const deliveryTargetSummary = hbConfig.deliveryTargets.map(target => target.type).join(", ") || "none";
        const sessionMode = hbConfig.sessionMode;

        if (intervalMs <= 0) {
            getSchedulerContext().log.info(`Heartbeat disabled for agent (every=${hbConfig.every})`, agentId);
            return;
        }

        getSchedulerContext().log.info(`Heartbeat started: every ${hbConfig.every} (${intervalMs}ms), sessionMode=${sessionMode}, deliveryTargets=${deliveryTargetSummary}`, agentId);

        const timer = setInterval(() => {
            this.executeHeartbeat(agentId, hbConfig).catch(err => {
                getSchedulerContext().log.error(`Heartbeat failed: ${err}`, agentId);
            });
        }, intervalMs);

        // 防止定时器阻止进程退出
        if (timer.unref) timer.unref();

        this.heartbeatTimers.set(agentId, timer);
    }

    /**
     * 停止单个 agent 的心跳定时器。
     */
    stopHeartbeat(agentId: string): void {
        const timer = this.heartbeatTimers.get(agentId);
        if (timer) {
            clearInterval(timer);
            this.heartbeatTimers.delete(agentId);
        }
        this.heartbeatSessionIds.delete(agentId);
    }

    /**
     * 执行单个 agent 的心跳 tick。
     */
    private async executeHeartbeat(agentId: string, hbConfig: HeartbeatConfig): Promise<void> {
        try {
            await getSchedulerContext().host.runMaintenanceWork(() => this.executeAdmittedHeartbeat(agentId, hbConfig));
        } catch (error) {
            if ((error as {code?: string})?.code !== "credential_maintenance") throw error;
        }
    }

    private async executeAdmittedHeartbeat(agentId: string, hbConfig: HeartbeatConfig): Promise<void> {
        const heartbeatMdPath = join(getSchedulerContext().paths.agentDir(agentId), "HEARTBEAT.md");

        let content: string;
        try {
            content = (await readFile(heartbeatMdPath, "utf-8")).trim();
        } catch (err) {
            if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
                getSchedulerContext().log.info(`Skipping heartbeat for ${agentId}: No HEARTBEAT.md found`, agentId);
                return;
            }
            throw err;
        }

        // 注入当前系统时间上下文
        const now = new Date();
        const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
        const timeStr = now.toLocaleString("sv-SE", { timeZone: tz });
        const prompt = `Current time: ${timeStr} (${tz})\n\n${content}`;

        // 1. 检查是否为空或仅包含注释行（以 # 开头或空行）
        const effectiveContent = content.split('\n')
            .map(l => l.trim())
            .filter(l => l && !l.startsWith('#'))
            .join('');

        if (!effectiveContent) {
            getSchedulerContext().log.info(`Skipping heartbeat for ${agentId}: HEARTBEAT.md is empty or comments only`, agentId);
            return;
        }

        const agentName = getSchedulerContext().agents.getDisplayName(agentId);
        const executionTarget = hbConfig.sessionMode === "singleSession"
            ? await this.resolveHeartbeatExecutionTarget(agentId)
            : { type: "newSession", agentId } satisfies TaskExecutionTarget;

        const safeAgentId = agentId.replace(/[^A-Za-z0-9_-]/g, "_");
        const sourceId = safeAgentId === agentId
            ? `heartbeat-${safeAgentId}`
            : `heartbeat-${safeAgentId}-${createHash("sha256").update(agentId).digest("hex").slice(0, 8)}`;
        const result = await this.runJob({
            source: "heartbeat",
            sourceId,
            sourceName: agentName,
            executionTarget,
            prompt,
            sessionName: `${agentName} - heartbeat`,
            scheduleKind: "heartbeat",
            newBranchEachRun: hbConfig.newBranchEachRun,
            deliveryTargets: canonicalizeDeliveryTargets(hbConfig.deliveryTargets),
        });

        if (hbConfig.sessionMode === "singleSession" && result.sessionId) {
            this.heartbeatSessionIds.set(agentId, result.sessionId);
        }
    }

    // ─── 内部方法 ──────────────────────────────────────────────────

    /**
     * 手动/定时触发立即执行任务。
     */
    async executeTask(taskId: string): Promise<void> {
        const task = this.tasks.get(taskId);
        if (!task) throw new Error(`Task ${taskId} not found`);
        try {
            await getSchedulerContext().host.runMaintenanceWork(async () => {
                try { await this.executeAdmittedTask(task); }
                finally { await this.persistChain; }
            });
        } catch (error) {
            if ((error as {code?: string})?.code !== "credential_maintenance") throw error;
            this.retryOverdueAt(task, 60_000);
        }
    }

    private async executeAdmittedTask(task: ScheduledTask): Promise<void> {
        const executionTarget = normalizePersistedTask(task).executionTarget;
        const deliveryTargets = canonicalizeDeliveryTargets(task.deliveryTargets);
        const logAgentId = executionTarget.type === "newSession"
            ? executionTarget.agentId
            : decodeSessionId(executionTarget.sessionId)?.agentId;

        getSchedulerContext().log.info(`Task triggered manually/scheduled: ${task.id}`, logAgentId);
        if (task.scheduleKind === 'at') {
            // An overdue one-shot will be recovered on startup. Commit its consumed
            // state before any prompt or external delivery so an uncertain run cannot replay.
            if (this.claimingAt.has(task.id)) return;
            const claim = { cancelled: false };
            this.claimingAt.set(task.id, claim);
            const previousRun = task.lastRun;
            const previousEnabled = task.enabled;
            const shard = this.shardOf(task);
            task.lastRun = formatTimestamp();
            task.enabled = false;
            this.stopCronJob(task.id);
            this.markShardDirty(shard);
            try {
                await this.persist(shard);
            } catch (error) {
                // No work has been admitted yet. Restore and retry the still-authorized
                // occurrence, without undoing an explicit concurrent edit/disable/remove.
                if (!claim.cancelled && this.tasks.get(task.id) === task) {
                    task.enabled = previousEnabled;
                    if (previousRun === undefined) delete task.lastRun;
                    else task.lastRun = previousRun;
                    this.markShardDirty(shard);
                    this.persist();
                    if (previousEnabled) {
                        this.startCronJob(task);
                        this.retryOverdueAt(task, 60_000);
                    }
                }
                throw error;
            } finally {
                this.claimingAt.delete(task.id);
            }
            if (claim.cancelled || this.tasks.get(task.id) !== task) return;
        } else {
            task.lastRun = formatTimestamp();
            this.markShardDirty(this.shardOf(task));
            this.persist();
        }

        await this.runJob({
            source: "task",
            sourceId: task.id,
            sourceName: task.name,
            executionTarget,
            prompt: task.payloadText,
            sessionName: task.name || (task.payloadText.length > 50 ? task.payloadText.slice(0, 50) + "..." : task.payloadText),
            scheduleKind: task.scheduleKind,
            newBranchEachRun: task.newBranchEachRun,
            cron: task.cron,
            deliveryTargets,
        });
    }

    // ─── 通用作业执行器 ────────────────────────────────────────

    private async resolveExecutionTarget(executionTarget: TaskExecutionTarget): Promise<{ mode: "newSession" | "existingSession"; agentId: string; sessionId?: string }> {
        // 与写路径共用 validateExecutionTarget，避免同一不变式两份实现漂移。
        await validateExecutionTarget(executionTarget, runtimeExecutionTargetDeps());
        if (executionTarget.type === "newSession") {
            return { mode: "newSession", agentId: executionTarget.agentId };
        }

        // 归属 = decodeSessionId 纯函数（sessionId 编码自带归属；存在性已由上面校验）
        const agentId = decodeSessionId(executionTarget.sessionId)?.agentId!;
        return { mode: "existingSession", agentId, sessionId: executionTarget.sessionId };
    }



    private async resolveHeartbeatExecutionTarget(agentId: string): Promise<TaskExecutionTarget> {
        const ctx = getSchedulerContext();
        const cachedSessionId = this.heartbeatSessionIds.get(agentId);
        if (cachedSessionId && (await ctx.sessions.info(cachedSessionId))) {
            return { type: "existingSession", sessionId: cachedSessionId };
        }

        // 直接从 SessionSummary.origin 纯内存判定心跳会话（零逐会话 withSessionDocs
        // 锁竞争与重复 SeedMeta 快照；保持 list 的修改时间顺序）
        const sessions = (await ctx.sessions.list(agentId)) as Array<{ id: string; origin?: Readonly<Record<string, unknown>> }>;
        const match = sessions.find((s) => schedulerOriginOf(s.origin)?.source === "heartbeat");
        if (match) {
            this.heartbeatSessionIds.set(agentId, match.id);
            return { type: "existingSession", sessionId: match.id };
        }

        return { type: "newSession", agentId };
    }

    private markSessionOrigin(sessionId: string, origin: {
        source: "task" | "heartbeat";
        sourceId: string;
        sourceName: string;
        scheduleKind: string | undefined;
        payloadText: string;
        executedAt: string;
    }) {
        // 类型锚：镜像形状与读侧（origin-doc schedulerOriginOf）共用——键名漂移即编译错
        const taskInfo: import("./origin-doc.js").SchedulerOriginMirror = {
            source: origin.source,
            sourceId: origin.sourceId,
            sourceName: origin.sourceName,
            scheduleKind: origin.scheduleKind ?? "",
            payloadText: origin.payloadText,
            executedAt: origin.executedAt ?? "",
        };
        const ctx = getSchedulerContext();
        void ctx.sessions.setOrigin(sessionId, "scheduler", { ...taskInfo }).catch((error) => {
            // 落盘失败不阻断任务执行
            ctx.log.warn(`Failed to persist scheduler origin mark for ${sessionId}: ${error}`);
        });
    }

    /**
     * 执行定时任务/心跳的核心逻辑。
     */
    private async runJob(params: {
        source: "task" | "heartbeat";
        sourceId: string;
        sourceName: string;
        executionTarget: TaskExecutionTarget;
        prompt: string;
        sessionName: string;
        scheduleKind: ScheduledTask["scheduleKind"] | "heartbeat";
        cron?: string;
        deliveryTargets: ScheduledTask["deliveryTargets"];
        /** 复用会话时是否先清空上下文（同会话 id，从新分支开始）；仅 existingSession 路径生效，缺省视为 true */
        newBranchEachRun?: boolean;
    }): Promise<{ sessionId?: string }> {
        const { source, sourceId, sourceName, prompt, sessionName, scheduleKind, cron, deliveryTargets } = params;

        const ctx = getSchedulerContext();
        const startTime = Date.now();
        let status: "OK" | "FAIL" = "OK";
        let sessionId = "";
        let resultSnippet = "";
        let errorMsg = "";
        let resolvedAgentId = "";

        try {
            const resolved = await this.resolveExecutionTarget(params.executionTarget);
            resolvedAgentId = resolved.agentId;

            if (resolved.mode === "newSession") {
                sessionId = await ctx.sessions.new(resolved.agentId);

                if (source === "heartbeat") {
                    this.heartbeatSessionIds.set(resolved.agentId, sessionId);
                }

                await ctx.sessions.updateMeta(sessionId, { title: sessionName, titleSet: true });
            } else {
                sessionId = resolved.sessionId!;
                if (this.occupiedSessionIds.has(sessionId)) {
                    throw new Error("Session is currently busy");
                }
                this.occupiedSessionIds.add(sessionId);
                try {
                    const sessionObj = await ctx.sessions.ensure(sessionId);
                    const info = (await ctx.sessions.info(sessionId)) as Record<string, unknown> | undefined;
                    const snap = typeof sessionObj.snapshot === "function" ? (sessionObj.snapshot() as Record<string, unknown>) : undefined;
                    if (snap?.busy || info?.busy || info?.isStreaming) {
                        throw new Error("Session is currently busy");
                    }
                    const interactiveMap = await ctx.host.contracts.getInteractiveTools(resolved.agentId);
                    const interactiveNames = new Set(Object.keys(interactiveMap));
                    const branch = await ctx.sessions.withDockedBranchDocs(sessionId, async (_harness, branchConvId) => branchConvId);
                    const entries = branch === undefined ? undefined : await ctx.sessions.branchEntries(resolved.agentId, branch as ConversationId);
                    if (entries && ctx.sessions.isInteractiveHang(entries, interactiveNames)) {
                        throw new Error("Session 正在等待用户输入，已拒绝注入定时任务");
                    }
                    if (params.newBranchEachRun !== false) {
                        await ctx.sessions.reset(sessionId);
                    }
                } catch (err) {
                    this.occupiedSessionIds.delete(sessionId);
                    throw err;
                }
            }

            const originInfo = {
                source,
                sourceId,
                sourceName,
                scheduleKind,
                payloadText: prompt,
                executedAt: formatTimestamp(new Date(startTime)),
            };

            if (!sessionId) {
                throw new Error("Session initialization failed");
            }

            if (resolved.mode === "newSession" || source === "heartbeat") {
                this.markSessionOrigin(sessionId, originInfo);
            }
            const receipt = await ctx.sessions.prompt(sessionId, prompt);
            if (receipt.submission.status === "unanswered") throw new Error(receipt.submission.reason);
            resultSnippet = (receipt.answerText ?? "").slice(0, 500);
        } catch (err) {
            status = "FAIL";
            errorMsg = err instanceof Error ? err.message : String(err);
            ctx.log.error(`Job execution failed: ${err}`, resolvedAgentId);
            throw err;
        } finally {
            if (params.executionTarget?.type === "existingSession" && sessionId) {
                this.occupiedSessionIds.delete(sessionId);
            }
            const duration = Date.now() - startTime;
            const startStr = formatTimestamp(new Date(startTime));
            const deliverySource = source === "heartbeat" ? "heartbeat" : "job";
            const deliveryResults = await deliveryDispatcher.dispatch(deliveryTargets, {
                source: deliverySource,
                sourceId,
                sourceName,
                agentId: resolvedAgentId,
                sessionId: sessionId || undefined,
                executionStatus: status,
                resultSnippet: resultSnippet.slice(0, 500) || "(empty)",
                error: errorMsg || undefined,
            });

            const logData: any = {
                source: deliverySource,
                sourceId,
                sourceName,
                agentId: resolvedAgentId,
                executionTarget: params.executionTarget,
                status,
                executionStatus: status,
                deliveryTargets,
                deliveryResults,
                start: startStr,
                durationMs: duration,
                kind: scheduleKind,
                cron: cron || "",
                prompt,
            };

            if (sessionId) logData.sessionId = sessionId;
            if (status === "OK") logData.result = resultSnippet.slice(0, 500) || "(empty)";
            if (status === "FAIL") logData.error = errorMsg;

            taskLogger.log(sourceId, logData);
        }

        return sessionId ? { sessionId } : {};
    }


    private startCronJob(task: ScheduledTask): void {
        // 排程统一门禁（单点堵两条旁路）：① 构造器 init() 在启动即禁用时不再排程
        // （首排延到热启用的 restartCronJobs——此时门禁已放行）；② 热禁用窗口内
        // 运行中会话经 schedule_task 工具新建/更新的任务不排程（任务照常落盘，
        // 下次 enable 由 restartCronJobs 恢复）。任务 CRUD 与心跳不受影响。
        // cron 是进程级后台资源，无会话语境：全局视图门禁（extension-gating 双视图裁决），
        // agent 级禁用不感知。
        if (getSchedulerContext().agents.isExtensionDisabled("scheduler")) {
            getSchedulerContext().log.info(`[scheduler] 扩展已禁用，任务暂不排程（待启用恢复）: ${task.id}`);
            return;
        }

        // cronTz 真时区调度：只有显式 cron 任务消费 cronTz——"local"/缺省 = 服务器
        // 本地时区；IANA 时区名传给 node-cron（其 TimeMatcher 按该时区计算触发时间）。
        // at/every 任务不传 timezone（审计 C.1）：deriveCron 对这两类任务用服务器
        // 本地时间字段生成 cron（scheduleAt 解析成本地 Date 后取钟点字段），若再按
        // cronTz 传给 node-cron 会造成双重时区偏移；不传即用本地时区跑，语义 =
        // 「到那个本地时刻触发一次」，与旧行为一致。cronTz 的合法性仍在写入路径
        // （add/update 的 resolveCronTimezone）校验，不因排程时未消费而放松。
        const timezone = task.scheduleKind === "cron" ? resolveCronTimezone(task.cronTz) : undefined;
        const job = cron.schedule(
            task.cron,
            () => {
                if (!task.enabled || this.tasks.get(task.id) !== task) return;
                this.executeTask(task.id).catch(err => {
                    // 已在 executeTask 中记录日志
                });
            },
            timezone ? { timezone } : undefined,
        );

        this.stopCronJob(task.id); // 仅在新作业排程成功后替换旧作业，失败时不破坏旧调度
        this.cronJobs.set(task.id, job);
    }

    /** Only overdue, enabled one-shots are catch-up candidates. No recurring replay. */
    private retryOverdueAt(task: ScheduledTask, delayMs: number): void {
        const due = Math.floor(Date.parse(task.scheduleAt) / 60_000) * 60_000;
        const previous = task.lastRun === undefined ? -Infinity : Date.parse(task.lastRun);
        if (task.scheduleKind !== "at" || !task.enabled || !this.cronJobs.has(task.id) || this.tasks.get(task.id) !== task ||
            !Number.isFinite(due) || due > Date.now() || !(previous < due) || this.deferredAtTimers.has(task.id)) return;
        const timer = setTimeout(() => {
            this.deferredAtTimers.delete(task.id);
            if (task.enabled && this.tasks.get(task.id) === task) void this.executeTask(task.id).catch(() => {});
        }, delayMs);
        timer.unref?.();
        this.deferredAtTimers.set(task.id, timer);
    }

    private stopCronJob(taskId: string): void {
        const timer = this.deferredAtTimers.get(taskId);
        if (timer) clearTimeout(timer);
        this.deferredAtTimers.delete(taskId);
        const job = this.cronJobs.get(taskId);
        if (job) {
            job.stop();
            this.cronJobs.delete(taskId);
        }
    }

    /** 分片全量持久化（内存 Map 权威快照 → 各 executionTarget 归属 agent 的 doc）。 */
    private persist(requiredShard?: string): Promise<void> {
        const pending = this.persistChain.then(() => this.persistNow(requiredShard));
        this.persistChain = pending.catch((error) => {
            getSchedulerContext().log.error(`Failed to persist scheduled tasks: ${error}`);
        });
        return pending;
    }

    /** 任务 → 分片 agent（executionTarget 归属；非法归属 fail-fast 抛错）。 */
    private shardOf(task: ScheduledTask): string {
        const shard = taskShardAgent(task);
        if (!shard) {
            throw new Error(`Cannot determine shard agent for task ${task.id}`);
        }
        return shard;
    }

    /** 分片标脏（世代 +1）：同分片短窗口内多次标脏只累积不丢失。 */
    private markShardDirty(shard: string): void {
        this.dirtyShards.set(shard, (this.dirtyShards.get(shard) ?? 0) + 1);
    }

    private async persistNow(requiredShard?: string): Promise<void> {
        if (!this.loadedOnce) {
            if (requiredShard) throw new Error("Scheduler task claim cannot be persisted before loading");
            getSchedulerContext().log.warn("[scheduler] skip persistNow before initial task load completes");
            return;
        }
        if (requiredShard && !getSchedulerContext().agents.has(requiredShard)) throw new Error("Scheduled task agent unavailable");
        if (this.dirtyShards.size === 0) return;

        const byAgent = new Map<string, ScheduledTask[]>();
        for (const task of this.tasks.values()) {
            const shard = this.shardOf(task);
            const list = byAgent.get(shard) ?? [];
            list.push(task);
            byAgent.set(shard, list);
        }
        // 仅回写脏分片（含空表）：避免单任务增改触发全量 agent 分片写放大，
        // 同时删空/搬家后旧分片必被显式清空、重启不复活。
        const registered = new Set(getSchedulerContext().agents.list());
        const targets = Array.from(this.dirtyShards.keys());
        for (const agentId of targets) {
            if (!registered.has(agentId)) {
                if (agentId === requiredShard) throw new Error("Scheduled task agent unavailable");
                // 未注册 agent 的脏标记直接丢弃（避免无限重试）。取舍：destroy 主路径
                // 先发 agent.delete 钩子再物理删 agentDir，标记丢得其所；若目录仍在
                // 而仅配置损坏（list() 跳过），标记丢失后重新注册会读到残留——客外的
                // 边角，接受。
                this.dirtyShards.delete(agentId);
                continue;
            }
            const tasks = byAgent.get(agentId) ?? [];
            // 消费警戒线：await 窗口内可能同步插入新标脏（如 HTTP 删除任务）。
            // 本轮写入内容是窗口前的快照，若期间世代变了，无条件消费会吞掉新标脏
            // ——那正是「删了又复活」的概率性残留路径（M1 竞态），世代守卫把这类
            // 标记留给下一轮 persist 重写。
            const epoch = this.dirtyShards.get(agentId);
            const ok = await writeAgentTasks(agentId, tasks).then(
                () => true,
                (error) => {
                    getSchedulerContext().log.error(`Failed to persist tasks shard of agent ${agentId}: ${error}`);
                    return false;
                },
            );
            // 写成功且世代未变才消费脏标记；失败或窗口内新标脏均保留，下次 persist 重试。
            if (ok && this.dirtyShards.get(agentId) === epoch) this.dirtyShards.delete(agentId);
            if (!ok && agentId === requiredShard) throw new Error("Scheduled task claim could not be persisted");
        }
    }

    private normalizeTaskDeliveryTargets(input: { deliveryTargets?: unknown }): ScheduledTask["deliveryTargets"] {
        if (input.deliveryTargets === undefined) {
            return [{ type: "none" }];
        }

        return canonicalizeDeliveryTargets(input.deliveryTargets);
    }
    private deriveCron(input: Partial<CreateCronJobRequest> & Pick<CreateCronJobRequest, 'scheduleKind'>): string {
        let finalCron = "";
        if (input.scheduleKind === "cron") {
            finalCron = input.cronExpr || "";
        } else if (input.scheduleKind === "every") {
            if (!input.everyAmount || !input.everyUnit) {
                // 对于更新场景，可能依赖已有值？但 deriveCron 在 update() 中传入完整对象
                // 如果传入部分字段可能失败，应假设输入包含必要字段
                throw new Error("Missing everyAmount or everyUnit");
            }
            const rawAmount = String(input.everyAmount).trim();
            if (!/^\d+$/.test(rawAmount)) {
                throw new Error(`Invalid everyAmount: ${input.everyAmount}`);
            }
            const amt = Number(rawAmount);

            switch (input.everyUnit) {
                case "minutes":
                    if (amt < 1 || amt > 59) {
                        throw new Error(`Invalid everyAmount for minutes (expected 1..59): ${input.everyAmount}`);
                    }
                    finalCron = `*/${amt} * * * *`;
                    break;
                case "hours":
                    if (amt < 1 || amt > 23) {
                        throw new Error(`Invalid everyAmount for hours (expected 1..23): ${input.everyAmount}`);
                    }
                    finalCron = `0 */${amt} * * *`;
                    break;
                case "days":
                    if (amt < 1 || amt > 31) {
                        throw new Error(`Invalid everyAmount for days (expected 1..31): ${input.everyAmount}`);
                    }
                    finalCron = `0 0 */${amt} * *`;
                    break;
                default:
                    throw new Error(`Invalid everyUnit: ${String(input.everyUnit)}`);
            }
        } else if (input.scheduleKind === "at") {
            if (!input.scheduleAt) throw new Error("Missing scheduleAt");
            const date = new Date(input.scheduleAt);
            if (isNaN(date.getTime())) throw new Error(`Invalid scheduleAt: ${input.scheduleAt}`);
            finalCron = `${date.getMinutes()} ${date.getHours()} ${date.getDate()} ${date.getMonth() + 1} *`;
        }

        if (!finalCron) {
            throw new Error(`Could not derive cron for kind: ${input.scheduleKind}`);
        }
        if (!cron.validate(finalCron)) {
            throw new Error(`Invalid cron expression: ${finalCron}`);
        }
        return finalCron;
    }
}

export const scheduler = new TaskScheduler();
