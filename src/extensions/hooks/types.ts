/**
 * hooks 扩展词汇表：事件、钩子配置、stdin JSON payload（spec 2026-11-14 §5.1/§5.3）。
 * 纯类型模块，无运行时副作用。
 */

/** 服务端生命周期事件，7 个（spec §3）。 */
export const HOOK_EVENTS = ["SessionStart", "UserPromptSubmit", "PreToolUse", "PostToolUse",
    "PostToolUseFailure", "ServerStart", "ServerStop"] as const;

export type HookEvent = typeof HOOK_EVENTS[number];

/** 工具事件：用 matcher 按工具名过滤，PreToolUse 退出码 2 或脚本返回 { block } 可拦截。 */
export const TOOL_EVENTS: ReadonlySet<HookEvent> = new Set<HookEvent>([
    "PreToolUse",
    "PostToolUse",
    "PostToolUseFailure",
]);

/** 服务器事件：不用 matcher；ServerStart 一律后台，ServerStop 一律等待。 */
export const SERVER_EVENTS: ReadonlySet<HookEvent> = new Set<HookEvent>([
    "ServerStart",
    "ServerStop",
]);

/** 运行方式：shell = Shell 命令；process = 进程（spawn argv）；script = JS/TS 脚本。 */
export type HookRunMode = "shell" | "process" | "script";

/**
 * 单条钩子配置，存在 application.json 的 extensions.hooks 节点
 * （spec §5.1，字段形状逐字）。
 */
export interface HookConfig {
    /** 服务端生成 */
    id: string;
    /** 默认 true */
    enabled: boolean;
    event: HookEvent;
    runMode: HookRunMode;
    /** 必填（script 模式为绝对路径或 ~/ 开头的 .js/.cjs/.mjs/.ts/.cts/.mts 文件路径） */
    command: string;
    /** 只在 process 模式使用 */
    args: string[];
    /** 只在 shell 模式使用；"" 表示默认 shell */
    shell: string;
    /** 只对工具事件生效；"" 表示所有工具 */
    matcher: string;
    /** 默认 false；只在 shell 模式生效（spec §5.3） */
    background: boolean;
    /** 整数 1–600，默认 60；ServerStop 最大 30 */
    timeoutSec: number;
    /** 最多 200 字，只写进服务端日志 */
    statusMessage: string;
    /** 表单「自定义字段 JSON」，必须是对象 */
    custom?: Record<string, unknown>;
    /** 作用域，形状同 MCP 服务器配置；服务器事件只能是 "*" */
    agents: "*" | string[];
    /** ISO 时间 */
    createdAt: string;
    /** ISO 时间 */
    updatedAt: string;
}

/**
 * 子进程 stdin 收到的 JSON payload（snake_case，字段名对齐 Claude Code，spec §5.3）。
 * undefined 字段序列化时自动省略。
 */
export interface HookInput {
    /** 全部事件 */
    hook_event_name: HookEvent;
    /** 全部事件 */
    hook_id: string;
    /** 全部事件 */
    cwd: string;
    /** 填了自定义字段 JSON 时 */
    custom?: Record<string, unknown>;
    /** 会话、消息、工具事件 */
    session_id?: string;
    /** 会话、消息、工具事件 */
    agent_id?: string;
    /** 工具事件 */
    tool_name?: string;
    /** 工具事件 */
    tool_input?: unknown;
    /** 工具事件 */
    tool_use_id?: string;
    /** 结果文本，略去图片，截断到 32KB（PostToolUse） */
    tool_response?: string;
    /** 错误文本，截断到 8KB（PostToolUseFailure） */
    error?: string;
    /** 诊断码，如 blocked / invalid_arguments / aborted（PostToolUseFailure） */
    error_code?: string;
    /** UserPromptSubmit */
    prompt?: string;
    /** 取值 prompt / steer / followUp（UserPromptSubmit） */
    mode?: string;
    /** ServerStart */
    port?: number;
    /** ServerStop */
    signal?: string;
}
