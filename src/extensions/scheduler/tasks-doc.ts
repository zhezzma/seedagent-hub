import { decodeSessionId } from "@seedagent/sdk";
import { getSchedulerContext } from "./ctx.js";
import { defineDoc } from "@earendil-works/pi-durable";
import type { JsonValue } from "@earendil-works/chord/json";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ScheduledTask } from "./types.js";
import { canonicalizeDeliveryTargets } from "./delivery-targets.js";
import { normalizePersistedTask } from "./execution-targets.js";

/**
 * scheduler 任务存储（会话层重构 Step 9/10）：durable `scheduler.tasks` doc
 * （session 级单例，每 agent 库一份），取代 tasks.json。
 *
 * 分片规则（FINAL §3.1）：任务落其 executionTarget 所属 agent 的库
 * （newSession → agentId；existingSession → sessionId 编码自带归属）。
 * 内存 Map 仍是运行时权威快照（同旧实现）；每次持久化按分片全量重写
 * （doc 内 tasks = 该 agent 全部任务，executionTarget 变更自动跨库搬家）。
 */
export const SchedulerTasks = defineDoc<{ tasks: Record<string, JsonValue> }>({
    kind: "scheduler.tasks",
    version: 1,
    scope: "session",
    initial: () => ({ tasks: {} }),
    // 上游 1.4.0 起 checkpointWhen 必填：任务增删改反复重写的会话级文档，每 64 个
    // delta 写一次完整基线，链长有界（上游 codemode store 同款策略）。
    checkpointWhen: (_value, _ops, { deltasSinceBase }) => deltasSinceBase >= 64,
});

/** 任务 → 分片 agent（executionTarget 归属；无法解析出有效 agentId 时返回 undefined）。
 *  existingSession 的归属解析走 decodeSessionId 单点（贪婪正则取最后一个 `-`，
 *  agentId 可含 `-`——wechat agent id 即 `wx-<hash>` 形态；取首个 `-` 会错分片）。 */
export function taskShardAgent(task: ScheduledTask): string | undefined {
    if (task.executionTarget.type === "newSession") {
        const agentId = task.executionTarget.agentId.trim();
        return agentId || undefined;
    }
    return decodeSessionId(task.executionTarget.sessionId.trim())?.agentId.trim() || undefined;
}

function fromPersisted(raw: JsonValue): ScheduledTask[] {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return [];
    const record = raw as Record<string, JsonValue>;
    const tasks: ScheduledTask[] = [];
    for (const [id, value] of Object.entries(record)) {
        if (!value || typeof value !== "object") continue;
        const persisted = value as unknown as ScheduledTask & { deliveryTargets?: unknown };
        try {
            const normalized = normalizePersistedTask({
                ...persisted,
                deliveryTargets: persisted.deliveryTargets === undefined
                    ? [{ type: "none" }]
                    : canonicalizeDeliveryTargets(persisted.deliveryTargets),
            }) as ScheduledTask;
            if (!taskShardAgent(normalized)) {
                throw new Error(`Cannot determine shard agent for task ${id}`);
            }
            tasks.push(normalized);
        } catch (err) {
            if (err instanceof Error) {
                getSchedulerContext().log.error(`[scheduler] Skipping damaged task ${id}: ${err.message}`);
            }
        }
    }
    return tasks;
}

/** 读某 agent 分片的全部任务（无 doc / 无该 agent → 空表）。 */
export async function readAgentTasks(agentId: string): Promise<ScheduledTask[]> {
    const result = await getSchedulerContext().sessions.withAgentDocs(agentId, async (harness) => {
        const doc = await harness.snapshot(SchedulerTasks, BACKGROUND_CONTEXT);
        return doc ? fromPersisted(doc.tasks as JsonValue) : [];
    });
    return result ?? [];
}

/** 全库任务（扫所有 agent 分片；启动加载与列表对账用）。 */
export async function readAllTasks(listAgents: () => string[]): Promise<ScheduledTask[]> {
    const out: ScheduledTask[] = [];
    for (const agentId of listAgents()) {
        try {
            out.push(...(await readAgentTasks(agentId)));
        } catch (error) {
            getSchedulerContext().log.warn(`[scheduler] Failed to read tasks shard of agent ${agentId}: ${error}`);
        }
    }
    return out;
}

/** 按分片全量写（fire-and-forget 调用方自行串行化；单分片失败不阻断其他分片）。 */
export async function writeAgentTasks(agentId: string, tasks: ScheduledTask[]): Promise<void> {
    // Capture a deep immutable snapshot before waiting for the host/harness lease.
    const snapshot = Object.fromEntries(tasks.map((task) => [task.id, structuredClone(task) as unknown as JsonValue]));
    const written = await getSchedulerContext().sessions.withAgentDocs(agentId, async (harness) => {
        await harness.commit(async (tx) => {
            const doc = await tx.doc(SchedulerTasks);
            doc.tasks = snapshot;
        }, BACKGROUND_CONTEXT);
        return true;
    });
    if (!written) throw new Error(`Scheduler task shard unavailable: ${agentId}`);
}
