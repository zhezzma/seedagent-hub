/**
 * subagent-docs：subagents 扩展的 conversation 级文档（pi-durable 迁移 Task 11c）。
 *
 * durable 官方前台模式（example 22 对位）下，子代理会话是与父会话同 registry、
 * 同存储的 durable conversation（ownership = 发起调用的工具任务）。子代理身份面
 * （系统提示词/技能过滤/父会话归属/幂等槽位）没有 ConversationRecord 字段可放，
 * 按官方模式以扩展自有 conversation 文档承载（origin-doc 同形态；不进引擎层
 * SeedMetaState）：
 * - `seed.subagent.profile`：latest + fork:"initial"（分叉不继承子代理身份）。
 *   创建子会话的工具事务内落初始值；`subagent-preamble` systemPrompt section
 *   读取它渲染子代理提示词（非子代理会话无此文档 → section 返回 undefined）。
 */
import { defineDoc } from "@earendil-works/pi-durable";

/** 子代理技能策略（SubagentConfig.skills 的可序列化投影，语义同 subagent-config-loader）。 */
export type SubagentSkillsPolicy =
    | { type: "none" }
    | { type: "custom"; disabledSkills: string[] }
    | { type: "inherit" };

/** 子代理扩展挂载策略（持久化于 profile，供 send/reuse/resume 边界按最新扩展目录重算 AgentDoc.extensions.remove）。 */
export type SubagentExtensionsPolicy =
    | { mode: "config" }
    | { mode: "custom"; allowed: string[] };

/** seed.subagent.profile 文档状态形状。 */
export type SubagentProfileState = {
    /** 父会话（根会话身份编码；整棵分支树共享，用于跨主会话隔离与轨迹落盘目录）。 */
    parentSessionId: string;
    /** 创建时所属主会话分支（api.conversationId 字符串化）。
     *  用于按当前分支精准发现前台子代理（含尚未写回 tool_result 即中断的会话），
     *  严格排除兄弟分支干扰。 */
    parentConversationId?: string;
    /** 父 agent id（section 渲染时取父 ResourceLayer 技能快照）。 */
    parentAgentId: string;
    /** 子代理配置 id（展示/取证；幂等匹配以 slot 为准）。 */
    subagentId: string;
    /** 幂等槽位：一次工具调用内每个任务项唯一（rerun 经 scanConversations + slot
     *  找回已建子会话，避免重试时重复建会话）。 */
    slot: string;
    /** 子代理展示名。 */
    name: string;
    /** 子代理系统提示词（SYSTEM 段；空串 = 无 preamble）。 */
    systemPrompt: string;
    /** 技能策略（none/custom/inherit，语义同迁移前 resolveSubagentSkills）。 */
    skills: SubagentSkillsPolicy;
    /** 扩展白名单策略（spawn 时持久化，send/reuse/resume 时按最新目录重算 extensions.remove）。 */
    extensionsPolicy?: SubagentExtensionsPolicy;
    /** 续跑链：本会话 fork 自哪个子会话（id 字符串化）；首跑未写入（undefined）。
     *  旧文档/首跑均可能缺省，读取方必须容错（?? ""）——不新增 doc 版本迁移。 */
    resumedFrom?: string;
};

/** 子代理身份文档：latest + fork 从 initial（分叉出的新会话不再挂子代理身份）。 */
export const SubagentProfile = defineDoc<SubagentProfileState>({
    kind: "seed.subagent.profile",
    version: 1,
    scope: "conversation",
    history: "latest",
    fork: "initial",
    initial: () => ({
        parentSessionId: "",
        parentAgentId: "",
        subagentId: "",
        slot: "",
        name: "",
        systemPrompt: "",
        skills: { type: "inherit" },
    }),
    // 上游 1.4.0 起 checkpointWhen 必填：子代理生命周期内多次更新，每 64 个 delta
    // 写一次完整基线，链长有界（上游 codemode store 同款策略）。
    checkpointWhen: (_value, _ops, { deltasSinceBase }) => deltasSinceBase >= 64,
});

// ─── 后台子代理（mode:"background"，官方 example 23 对位）──────────────────

/** 后台子代理注册表条目（主会话 conversation 文档 seed.subagent.background 内）。 */
export type BackgroundAgentEntry = {
    /** 后台子代理会话 id（字符串化；轨迹/abort/快照线的寻址键）。 */
    conversationId: string;
    /** 子代理配置 id（展示/取证）。 */
    subagentId: string;
    /** 后台名（本主会话内唯一；spawn/send/stop/status 的寻址键，与 BackgroundAgentsState.agents 的键一致）。 */
    name: string;
    /** 创建时刻（ms）。 */
    createdAt: number;
    /** 已上报过的答案 entry id（字符串化）：多条消息经 steer 汇流到同一答案时
     *  只报一次（ex23 reported[] 对位）。 */
    reported: string[];
    /** 最近任务文本（spawn/send 时更新，截断 200；面板展示用）。 */
    lastTask?: string;
    /** 最近一次投递的终态（Reporter settle 时更新；快照线展示用）。 */
    lastStatus?: "completed" | "error" | "aborted";
    /** 最近一次活动时刻（ms；快照线展示用）。 */
    lastActivityAt?: number;
};

/** seed.subagent.background 文档状态形状：name → 条目（自动编号 bg-N 以 Object.keys(agents) 为准）+ 工具任务幂等登记。 */
export type BackgroundAgentsState = {
    agents: Record<string, BackgroundAgentEntry>;
    /** 工具任务 id（字符串化）→ Reporter 任务 id（字符串化）：spawn/send 的
     *  rerun 幂等锚（replay:"safe" 下 crash 后 rerun 发现已登记则不重复投递）。 */
    reporters: Record<string, string>;
};

/** 后台子代理注册表：latest + fork 从 initial（分支不继承后台代理——anchor/
 *  reporter/子会话归属原 conversation，报告仍提交回原 conversation，分叉后
 *  新分支看不到也不受管，语义与 ex23 一致）。 */
export const BackgroundAgents = defineDoc<BackgroundAgentsState>({
    kind: "seed.subagent.background",
    version: 1,
    scope: "conversation",
    history: "latest",
    fork: "initial",
    initial: () => ({ agents: {}, reporters: {} }),
    checkpointWhen: (_value, _ops, { deltasSinceBase }) => deltasSinceBase >= 64,
});
