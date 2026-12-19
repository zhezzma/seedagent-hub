/**
 * 群 conversation doc（team-chat 扩展自持状态，挂壳会话）。
 *
 * 形态对齐 durable doc 规范（conversation 级、history:"latest"、fork:"current"、
 * checkpointWhen 必填——上游 1.4.0 起缺省语义变化，群状态随回合/公告/队列/水位
 * 高频更新，每 64 个 delta 写一次完整快照以控回放成本）。成员/公告/默认应答/队列
 * 全部是群级状态，单 doc 收口。
 */
import { defineDoc } from "@earendil-works/pi-durable";

import type { DefaultResponder, GroupExecutionMode, GroupMemberDoc } from "./types.js";

/** 排队回合的登记项（含 waiting 链任务 id——供 busy 投影与解散对账）。 */
export type GroupQueueItem = {
    /** 本回合 durable 任务 id（字符串化 TaskId）。 */
    taskId: string;
    /** 原始人消息（busy 投影展示用；任务 input 里是权威副本）。 */
    message: string;
    /** 本回合应答成员 key 列表（快照；任务 input 是权威）。 */
    picks: string[];
    /** 入队 Unix ms。 */
    enqueuedAt: number;
}

export type TeamGroupState = {
    /** 成员清单（members[0]=群主，纯数组位置约定，无特权）。 */
    members: GroupMemberDoc[];
    /** 群公告（每回合注入所有成员 prompt；≤BULLETIN_MAX_CHARS）。 */
    bulletin: string;
    /** 无 @ 时的默认应答模式（member key 归一化在写入侧保证）。 */
    defaultResponder: DefaultResponder;
    /** 多成员同回合执行模式：sequential=串行依次发言；parallel=并行同时响应。 */
    executionMode?: GroupExecutionMode;
    /** persistent:true 成员的固定会话登记，per-(group,memberKey)：hub 库 convId 数字串
     *  （inline 与 agent 引用成员统一为 hub 库子会话，群 purge 时随死树连坐删）。 */
    persistentSessions: Record<string, string>;
    /** persistent:true 成员已读群消息水位时间戳（Unix ms）：下次参与时只注入
     *  ts > 水位的新增群消息，避免每回合重复塞入相同 30 条历史造成上下文膨胀。 */
    persistentWatermarks?: Record<string, number>;
    /** waiting 链队列登记（串行真相源是 durable 任务链本身，这里只做投影）。 */
    queue: GroupQueueItem[];
    /** HTTP 幂等账本（滚动，上限 SEEN_REQUEST_IDS_MAX）：queue 条目随回合终态
     *  摘除即失去判重能力，独立账本让「迟到重试」「skip 后重试」都能判重。 */
    seenRequestIds: string[];
    /** 群默认模型提供商（inline 成员「跟随群默认」的优先来源；不依赖暴露 hub agent） */
    defaultProvider?: string;
    /** 群默认模型 ID */
    defaultModel?: string;
    /** 群默认思考档位 */
    defaultThinkingLevel?: string;
    /** 群头像（dataURL；undefined=无头像）。存 doc 而非 SeedMeta：列表/侧栏
     *  不消费头像（无投影面），dataURL 大字符串不进热路径（SeedMeta 每次
     *  列表查询都读）。 */
    icon?: string;
}

export const TeamGroupDoc = defineDoc<TeamGroupState>({
    kind: "seed.team.group",
    version: 1,
    scope: "conversation",
    history: "latest",
    fork: "current",
    initial: () => ({
        members: [],
        bulletin: "",
        defaultResponder: { kind: "mentions" },
        executionMode: "sequential",
        persistentSessions: {},
        persistentWatermarks: {},
        queue: [],
        seenRequestIds: [],
    }),
    // 上游 1.4.0 起 checkpointWhen 必填：群状态随回合入队/出队、水位推进、公告与成员
    // 编辑高频更新，每 64 个 delta 写一次完整快照（tasklist/tasks-doc 同款），防止
    // delta 链无限拉长导致快照重建变慢。
    checkpointWhen: (_value, _ops, { deltasSinceBase }) => deltasSinceBase >= 64,
});

/** 幂等账本滚动上限（防无界增长；覆盖在飞回合+近期完成的全部键；
 *  消费点 server-routes 记账处 append+cap，另见其 S-I1 注释）。 */
export const SEEN_REQUEST_IDS_MAX = 200;

/** doc 状态浅层归一化（读侧防御：旧数据/外部写坏不炸消费方）。 */
export function normalizeGroupDoc(state: TeamGroupState): TeamGroupState {
    const members = Array.isArray(state.members) ? state.members : [];
    const keys = new Set(members.map((m) => m.key));
    let responder = state.defaultResponder ?? { kind: "mentions" };
    // member 模式指向不存在/歧义成员 → 回退 mentions（静默）
    if (
        responder.kind === "member" &&
        (!responder.memberKey || !keys.has(responder.memberKey))
    ) {
        responder = { kind: "mentions" };
    }
    // icon 透传（同款防御：非 string → undefined=无头像）
    const icon = typeof state.icon === "string" ? state.icon : undefined;
    // queue/persistentSessions 同面归一（外部写坏 doc 时 stop 端点 state.queue[0]
    // 等消费方不炸；persistentSessions 消费方均带 ?? 兜底，仍归一保持单一形态）
    const queue = Array.isArray(state.queue) ? state.queue : [];
    const persistentSessions = (
        state.persistentSessions && typeof state.persistentSessions === "object" && !Array.isArray(state.persistentSessions)
    ) ? state.persistentSessions : {};
    const executionMode: GroupExecutionMode = state.executionMode === "parallel" ? "parallel" : "sequential";
    const persistentWatermarks: Record<string, number> = {};
    if (state.persistentWatermarks && typeof state.persistentWatermarks === "object" && !Array.isArray(state.persistentWatermarks)) {
        for (const [k, v] of Object.entries(state.persistentWatermarks)) {
            if (typeof v === "number" && Number.isFinite(v) && v > 0) {
                persistentWatermarks[k] = v;
            }
        }
    }
    const defaultProvider = typeof state.defaultProvider === "string" && state.defaultProvider.trim()
        ? state.defaultProvider.trim()
        : undefined;
    const defaultModel = typeof state.defaultModel === "string" && state.defaultModel.trim()
        ? state.defaultModel.trim()
        : undefined;
    const defaultThinkingLevel = typeof state.defaultThinkingLevel === "string" && state.defaultThinkingLevel.trim()
        ? state.defaultThinkingLevel.trim()
        : undefined;
    return {
        ...state,
        defaultProvider,
        defaultModel,
        defaultThinkingLevel,
        icon,
        members,
        defaultResponder: responder,
        executionMode,
        queue,
        persistentSessions,
        persistentWatermarks,
        seenRequestIds: state.seenRequestIds ?? [],
    };
}
