/** explicit 裁判配置（--judge-model 或配置默认值注入时启用） */
export type ExplicitJudgeConfig = {
    enabled: true;
    mode: "explicit";
    provider: string;
    model: string;
    judgePrompt?: string;
};

export type LlmJudgeConfig =
    | { enabled: false }
    | { enabled: true; mode: "session"; judgePrompt?: string }
    | ExplicitJudgeConfig;

export type GoalDefaults = {
    /** 未显式传 --turns 时的默认轮数（正整数） */
    turns?: number;
    /** 未显式传 --turn-prompt 时的默认续跑消息 */
    turnPrompt?: string;
    /** 未显式传 --judge-model 时的默认裁判模型（provider/model） */
    judgeModel?: string;
}

export type GoalStoredConfig = {
    startMessage: string;
    turnMessage: string;
    maxTurns: number;
    llmJudge: LlmJudgeConfig;
}

export type GoalState = GoalStoredConfig & {
    enabled: boolean;
    turnCount: number;
    startedAt: number;
}

export type SessionModelRef = {
    provider: string;
    model: string;
}

/** seed.goal 文档的存储形状（全部 JSON 值；type alias 而非 interface——defineDoc 的 JsonObject 索引约束对 alias 的可选字段友好，同 SeedMetaState）。 */
export type GoalStore = {
    active?: GoalState;
    lastConfig?: GoalStoredConfig;
    resume?: GoalState;
}

export type JudgeDecision = {
    continue: boolean;
    continueMessage?: string;
}

/** goal_state 事件载荷：客户端状态条数据源（服务端 GoalState 的 JSON 投影）。
 *  经 extension-events 通道瞬态扇出（事件名 ext.goal_state，前缀契约见
 *  contracts/extension-events.ts；emitExtensionEvent 推送线 + attach 快照线），
 *  零落盘、不进 transcript/消息流。
 *  结构与 GoalState 对位但扁平化（llmJudge → judgeEnabled/judgeModel 两个标量），
 *  客户端无需了解裁判配置全貌即可渲染状态条。 */
export type GoalStatePayload = {
    enabled: boolean;
    turnCount: number;
    maxTurns: number;
    startMessage: string;
    turnMessage: string;
    judgeEnabled: boolean;
    /** "provider/model"（explicit 模式）；session 模式时 undefined */
    judgeModel?: string;
    /** 自定义裁判业务规则（--judge-prompt）；裁判未启用或未自定义时 undefined */
    judgePrompt?: string;
    startedAt: number;
    /** 停止后是否可 resume（off/judge-error=true；max/judge-stop=false）；
     *  运行中（enabled=true）恒 true——客户端仅在停止态据此决定是否显示恢复按钮 */
    resumable: boolean;
};

export type ParseCommandResult =
    | { kind: "help" }
    | { kind: "restart" }
    | { kind: "resume" }
    | ({ kind: "start" } & GoalStoredConfig);

export interface GoalControlResult {
    ok: boolean;
    message?: string;
    state?: GoalStatePayload;
}
