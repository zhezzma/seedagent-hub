/**
 * team-chat 扩展共享类型（v6 起：群=hub 共享库内会话，成员双 source，群主=members[0] 无特权）。
 */

/** 成员来源：agent 引用（外部实体，生命随其 agent 库；配置随其 agent 本体）
 *  或 inline（群自有定义，生命随群；子代理级配置面见 InlineMemberConfig）。 */
export type GroupMemberSource =
    | { type: "agent"; agentId: string }
    | ({ type: "inline"; systemPrompt: string } & InlineMemberConfig);

/** inline 成员的子代理级配置（全部可选，缺省逐项回退 hub agent 配置——v7.4 统一配置源）：
 *  形态对齐 subagents 的 SubagentConfig（模型/思考/工具黑名单/技能策略/扩展白名单）。
 *  type alias 而非 interface：defineDoc 的 JsonObject 索引约束对 alias 友好（同文件先例）。 */
export type InlineMemberConfig = {
    /** 模型覆盖（与 model 成对；缺省=hub agent 配置模型——v7.4 统一配置源）。 */
    provider?: string;
    /** 模型 id（见 provider）。 */
    model?: string;
    /** 思考档位覆盖（off/minimal/low/medium/high/xhigh/max）；缺省=hub agent 配置思考。 */
    thinkingLevel?: string;
    /** 工具黑名单（全集−排除；名字对应 registry 工具名，与 subagents disabledTools 同语义）。 */
    disabledTools?: string[];
    /** 技能策略：缺省/inherit=hub 技能目录全量；none=零技能；custom=排除项。 */
    skills?: { type: "inherit" } | { type: "none" } | { type: "custom"; disabledSkills?: string[] };
    /** 扩展白名单（基线 coding-tools+custom-tools+白名单；subagents 恒剔防嵌套，
     *  与 subagents 扩展同语义：白名单是“列出的才挂”，不是黑名单）。 */
    extensions?: string[];
}

/** 建群输入形态（API 面）。 */
export interface GroupMemberInput {
    name: string;
    /** 可选：成员一句职责简介（给群主派活、auto 路由及群名册参考；≤MEMBER_DESCRIPTION_MAX_CHARS）。 */
    description?: string;
    source: GroupMemberSource;
    /** true=持续会话（成员所有回合共用同一长活会话，登记键 per-(groupId,memberKey)）；false=每回合新会话。 */
    persistent: boolean;
    /** 可选：沿用现有成员 key（编辑成员场景）。key 是 persistent 会话登记的寻址键
     *  （inline 默认按 name 哈希派生）——不传时重算：改名即换 key，旧 key 的
     *  持续会话登记被清（上下文断档）。编辑表单回传原 key → 改名/改配置后持续会话连续。 */
    key?: string;
}

/** group-doc 持久化形态（key 为群内稳定寻址键，见 group-space.ts 归一化）。
 *  type alias 而非 interface：defineDoc 的 JsonObject 索引约束对 alias 友好（seed-docs 先例）。 */
export type GroupMemberDoc = {
    key: string;
    name: string;
    /** 可选：成员一句职责简介（缺省则回退人格首段 / agentId）。 */
    description?: string;
    source: GroupMemberSource;
    persistent: boolean;
}

/** 多成员同回合的执行模式：sequential=串行依次发言（后续成员可见前一位回复）；parallel=并行同时响应。 */
export type GroupExecutionMode = "sequential" | "parallel";

/** 群聊名称字符上限。 */
export const GROUP_NAME_MAX_CHARS = 64;

/** 成员群内称呼字符上限。 */
export const MEMBER_NAME_MAX_CHARS = 40;

/** 成员职责简介字符上限。 */
export const MEMBER_DESCRIPTION_MAX_CHARS = 200;

/** 群聊排队项精简投影（供 ext.team_state 实时下发）。 */
export interface TeamQueueProjectionItem {
    taskId: string;
    message: string;
    picks: string[];
    enqueuedAt?: number;
}

/** ext.team_state WS 广播数据面（向后兼容 { busy }，可选附带在飞进度与实时队列投影）。 */
export interface TeamStateEventData {
    busy: boolean;
    taskId?: string;
    queueLength?: number;
    headTaskId?: string;
    queue?: TeamQueueProjectionItem[];
    activeMemberKeys?: string[];
    activeMemberNames?: string[];
    completedMemberKeys?: string[];
    picks?: string[];
    statusText?: string;
    refreshMessages?: boolean | "always";
}

/** 默认应答模式（OMB 四模式，store.ts:185-211 归一化同构）。 */
export type DefaultResponder =
    | { kind: "member"; memberKey: string }
    | { kind: "everyone" }
    | { kind: "mentions" }
    | { kind: "auto" };

/** 群公告（群级常设指令，每回合注入所有成员 prompt；≤12000 字符）。 */
export const BULLETIN_MAX_CHARS = 12_000;

/** 群头像 dataURL 字符上限（客户端 canvas 压缩后远小于此；上限拦异常大图）。 */
export const GROUP_ICON_MAX_CHARS = 700_000;

/** 群会话消息 custom entry 的 data 形态（team.user_message / team.bot_message 共用）。 */
export interface TeamMessageData {
    /** 显示名：人消息=发送者名；bot 消息=成员名；中止对账行=null。 */
    speaker: string | null;
    /** 成员寻址键（bot 消息；人消息无）。 */
    memberKey?: string;
    text: string;
    /** Unix ms（data 自带 ts，投影层不再补）。 */
    ts: number;
    /** 本条消息来源回合任务（bot 消息；轨迹/去重用）。 */
    taskId?: string;
    /** abort 对账行标记。 */
    aborted?: boolean;
}

export interface TurnInput {
    /** 壳会话 conversation id（number 形态 ConversationId）。 */
    shellConversationId: number;
    /** 本回合消息发起者显示名。 */
    speakerName: string;
    /** 原始消息文本（含 @；拼 prompt 时 provenance 包裹）。 */
    message: string;
    /** 本回合应答成员 key 列表（router 决出，保序）。 */
    picks: string[];
    /** @ 回环深度（0=人消息直发；1..MAX_RELAY_DEPTH=bot 接力）。 */
    relayDepth: number;
    /** waiting 链前驱任务 id（字符串化 TaskId；群串行的持久语义）。 */
    prevTaskId?: string;
    /** 本接力链此前已完成发言的成员 key 记录（允许同成员出现多次以计数）。 */
    answered: string[];
}
