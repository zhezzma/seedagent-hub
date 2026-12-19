/**
 * acp-sdk-runtime.ts — ACP SDK（@agentclientprotocol/sdk）的运行时解析链 + 本扩展消费面的类型。
 *
 * SDK（@agentclientprotocol/sdk + zod）已直接随扩展打包进 index.cjs，开箱即用：
 * - 协议 v1：默认入口 `@agentclientprotocol/sdk`
 * - 协议 v2：子路径 `@agentclientprotocol/sdk/experimental/v2`
 *
 * 仍保留 `setAcpSdkForTests` 供单元测试注入桩对象。
 *
 * 类型：按「本扩展实际消费的面」声明结构类型——取 v1 与 v2 共有的面；
 * 与真实 SDK 的兼容由 tests/extensions/acp-agents/acp-sdk-compat.ts 类型哨兵校验。
 */
import {
    client as v1Client,
    ndJsonStream as v1NdJsonStream,
    RequestError as v1RequestError,
} from "@agentclientprotocol/sdk";
import {
    client as v2Client,
    ndJsonStream as v2NdJsonStream,
    RequestError as v2RequestError,
} from "@agentclientprotocol/sdk/experimental/v2";

// ─── 结构类型（v1 与 v2 真实 SDK 的公共子集；字段名与判别值照抄 d.ts）─────────

/**
 * StopReason：v1 五种 + v2 新增的 "error"，以及两版都允许的自定义值（v2 以 `_` 前缀预留）。
 * `(string & {})` 保留字面量补全的同时接受任意字符串——工具结果里原样打印。
 */
export type AcpStopReason = "end_turn" | "max_tokens" | "max_turn_requests" | "refusal" | "cancelled" | "error" | (string & {});

/** PermissionOption：本扩展只读 optionId / kind（kind 的完整枚举由 agent 给出，按字符串比较）。 */
export interface AcpPermissionOption {
    optionId: string;
    name: string;
    kind: string;
}

/** RequestPermissionRequest：sessionId + 选项清单（其余字段原样带着，不读）。 */
export interface AcpRequestPermissionRequest {
    sessionId: string;
    options: AcpPermissionOption[];
    [field: string]: unknown;
}

/** RequestPermissionResponse["outcome"]：本扩展只会产出这两种形态。 */
export type AcpPermissionOutcome = { outcome: "selected"; optionId: string } | { outcome: "cancelled" };

/**
 * 会话更新（schema.SessionUpdate 的各变体，v1 / v2 清单不同）：只声明读到的字段。content 的形状随
 * 变体而异（文本块是对象、工具调用是数组），类型上保持 unknown，读取前运行时判别。
 */
export interface AcpSessionUpdate {
    sessionUpdate: string;
    /** agent_message / agent_message_chunk 的消息号：文本按它聚合（整条替换、分块追加）。user_message_chunk 里可为 null。 */
    messageId?: string | null;
    /** content 的形状随变体而异：文本块是 { type: "text", text }，整条消息是块数组。 */
    content?: unknown;
    title?: string | null;
    /** tool_call_update（v2）：部分 agent 的回退名称字段。 */
    name?: string | null;
    status?: string | null;
    rawInput?: unknown;
    /** tool_call / tool_call_update：调用 id 与工具种类（kind）。 */
    toolCallId?: string;
    /** 工具种类（SDK 里可为 null）。 */
    kind?: string | null;
    /** current_mode_update：当前模式 id。 */
    currentModeId?: string;
    /** usage_update：已用 token 数（v2 可为 null）。 */
    used?: number | null;
    /** usage_update 是上下文窗口大小（数值）；v2 的 terminal_update 是终端尺寸对象。两处同名，读取时按 usage_update 分支判类型。 */
    size?: number | object | null;
    /** notice：严重级别（info / warning / error / 自定义）。 */
    severity?: string;
    /** notice：正文说明。 */
    description?: string | null;
    /** compaction_update / compaction_summary_chunk：压缩 id。 */
    compactionId?: string;
    /** compaction_update：压缩进度（in_progress / completed / failed / cancelled）。复用 status 字段（与 tool_call 同名不同分支）。 */
    /** compaction_update：压缩摘要（文本块数组）。 */
    summary?: unknown;
    /** compaction_update：失败原因（string）；v2 的 state_update 同名字段是 Error 对象——读取处按类型判别。 */
    error?: unknown;
    /** config_option_update：新的选项清单（与 session/new 应答里的 configOptions 同构）。 */
    configOptions?: unknown;
    /** plan（v1 初始）/ plan_update / plan_removed：计划的载体与 id。 */
    plan?: unknown;
    planId?: string | null;
    /** tool_call_update 的结构化内容（Diff / 文本块 / 终端 / 会话引用；数组形态）。 */
    /** 终端引用（terminal 型 tool content 与 terminal 事件共用）。 */
    terminalId?: string;
    /** plan_update：计划条目。 */
    entries?: unknown[];
}

/**
 * ActiveSession.nextUpdate() 的消息：判别值照抄 d.ts——更新是 "session_update"，不是 "update"。
 * stop 的形状两版不同：v1 带 response（stopReason 在里面），v2 直接带 stopReason（由
 * state_update: idle 触发；可为 null）。读取处两种都认。
 */
export type AcpActiveSessionMessage =
    | { kind: "session_update"; update: AcpSessionUpdate }
    | { kind: "stop"; stopReason?: string | null; response?: { stopReason?: AcpStopReason } };

/** prompt 的内容块：本扩展只发文本与图片（SDK 的 ContentBlock 还有音频 / 资源链接等，用不到就不声明）。 */
export type AcpContentBlock = { type: "text"; text: string } | { type: "image"; data: string; mimeType: string };

export interface AcpActiveSession {
    readonly sessionId: string;
    /** session/new 的完整应答：modes / configOptions / availableCommands 都在里面（agent 没给的字段缺失）。 */
    readonly newSessionResponse?: unknown;
    /** 发一轮 prompt（v1 的应答带 stopReason，v2 只带 messageId，停止原因走 stop 消息）。 */
    prompt(prompt: string | AcpContentBlock | AcpContentBlock[]): Promise<{ stopReason?: AcpStopReason; messageId?: string }>;
    /** 读下一条更新或 stop；v2 原生支持传 AbortSignal 中止挂起的读取而不影响队列（v1 忽略多余形参）。 */
    nextUpdate(signal?: AbortSignal): Promise<AcpActiveSessionMessage>;
    /** 只停本地路由，不关 agent 侧会话（关会话发 session/close）。 */
    dispose(): void;
}

export interface AcpSessionStarter {
    /** 附加工作区目录（扩大 session 的文件系统范围，不改 cwd）；start 之前调用。 */
    withAdditionalDirectories(dirs: string[]): AcpSessionStarter;
    start(): Promise<AcpActiveSession>;
}

export interface AcpClientContext {
    /** 发请求到 agent（session/close 等可选能力：-32002 由 SDK 当成功处理，其余拒绝原样抛出）。 */
    request(method: string, params?: unknown): Promise<unknown>;
    /** 发通知到 agent（session/cancel 是通知，无应答）。 */
    notify(method: string, params?: unknown): Promise<void>;
    /** 建 ACP 会话；start() 即发 session/new。 */
    buildSession(cwd: string): AcpSessionStarter;
}

export interface AcpClientConnection {
    readonly agent: AcpClientContext;
    /** 关连接（不发 session/close）；pending 请求被拒。 */
    close(): void;
}

/** client 侧 handler 的入参：本扩展只读 method / params。 */
export interface AcpRequestContext<Params = unknown> {
    method: string;
    params: Params;
    /** 本次请求的中止信号（连接关闭时触发）；长操作（等终端退出）要监听它。 */
    signal?: AbortSignal;
    [field: string]: unknown;
}

/** agent 自述：v2 的 initialize 应答必填 info，v1 是可空的 agentInfo；归一化成一个形状。 */
export interface AcpAgentInfo {
    name?: string;
    version?: string;
}

/**
 * 归一化后的登录方式（字段形状以 SDK 2.12.1 的 schema 为准，两版不同）：
 * - v1 用 id、agent 型不带 type、终端型带 type:"terminal"、env 是对象；
 * - v2 一律 methodId + type（"terminal" | "agent" | 自定义）、env 是 [{name, value}] 数组。
 * 终端型没有也不需要 command：client 用**该 agent 的启动配置**（命令 / 参数 / 环境 / cwd）加上这里的
 * args / env 另起一个交互进程，退出码 0 即登录成功，规范明确不要把它回传给 authenticate / auth/login。
 * agent 只有在 client 声明了 clientCapabilities.auth.terminal 时才会报终端型方式。
 */
export interface AcpAuthMethod {
    type: string;
    id: string;
    name?: string;
    description?: string;
    /** 终端型：追加到 agent 启动命令后面的参数。 */
    args?: string[];
    /** 终端型：覆盖到 agent 启动环境上的变量。 */
    env?: Record<string, string>;
}

/** 归一化后的 agent 输入能力（连接层从两版 initialize 应答采集）。未声明 = 不支持。 */
export interface AcpPromptCapabilities {
    image: boolean;
    audio: boolean;
}

/** ndJsonStream 的返回（Stream = { writable, readable }），对上一层不透明。 */
export interface AcpNdJsonStream {
    writable: WritableStream<unknown>;
    readable: ReadableStream<unknown>;
}

/**
 * 注册给 SDK 的 handler 类型（调用点按它们受检）。与真实重载的兼容由类型哨兵
 * 「拿它们去调真实 ClientApp 的对应重载」来验证——不能用 satisfies 比重载本身：
 * onRequest 返回递归的 this，那种比较的结果是不确定，注错也不报。
 */
/** 通配兜底 handler：未声明 capability 的 client 方法到达即回错。 */
export type AcpWildcardHandler = (context: AcpRequestContext) => unknown;
/** 权限请求 handler：返回值即 RequestPermissionResponse（outcome 包在里面）。 */
export type AcpPermissionHandler = (context: AcpRequestContext<AcpRequestPermissionRequest>) => Promise<{ outcome: AcpPermissionOutcome }>;

/**
 * 本扩展会应答的 client 方法（agent → client 的请求）。fs/* 与 terminal/* 是 v1 的 client 能力：
 * 声明了对应能力（initialize 的 clientCapabilities）就必须实现，agent 会把读文件 / 跑命令交给 client。
 */
export type AcpKnownClientMethod =
    | "session/request_permission"
    | "fs/read_text_file"
    | "fs/write_text_file"
    | "terminal/create"
    | "terminal/output"
    | "terminal/wait_for_exit"
    | "terminal/release"
    | "terminal/kill";

/** ClientApp（两版通用）：兜底 handler、权限请求 handler 与 connect。 */
export interface AcpClientApp {
    onRequest(method: "*", handler: AcpWildcardHandler): this;
    onRequest(method: "session/request_permission", handler: AcpPermissionHandler): this;
    connect(stream: AcpNdJsonStream): AcpClientConnection;
}

/**
 * v1 专有的 fs / terminal 方法（见 AcpKnownClientMethod）。只在 ACP v1 的 ClientApp 上存在——
 * v2 的方法表里没有它们，在 v2 连接上注册会直接抛错，所以不能并进通用的 AcpClientApp。
 * 处理器的请求 / 应答形状由 SDK schema 定，处理器内部判别（见 client-capabilities.ts）。
 */
export type AcpV1ClientMethod = Exclude<AcpKnownClientMethod, "session/request_permission">;
export interface AcpV1ClientApp extends AcpClientApp {
    onRequest<M extends AcpV1ClientMethod>(method: M, handler: (context: AcpRequestContext<any>) => any): this;
}

/** SDK 根入口的本扩展消费面。 */
export interface AcpSdk {
    client(options?: { name?: string }): AcpClientApp;
    ndJsonStream(output: WritableStream<Uint8Array>, input: ReadableStream<Uint8Array>): AcpNdJsonStream;
    /** 真实 SDK v1/v2 均导出 RequestError：client handler 抛它的实例才能让自定义错误码（如 -32601）原样过线。 */
    RequestError?: new (code: number, message: string, data?: unknown) => Error;
}

/** ACP 协议版本：对应 SDK 的两个入口子路径。 */
export type AcpProtocol = "v1" | "v2";

// ─── 解析链 ─────────────────────────────────────────────────────────────

let injected: AcpSdk | undefined;

/** 测试注入（undefined = 清除，恢复内置打包的真实 SDK）。 */
export function setAcpSdkForTests(mod: Partial<AcpSdk> | undefined): void {
    injected = mod as AcpSdk | undefined;
}

export interface ResolveAcpSdkDeps {
    /** 协议版本；缺省 v1（默认入口）。 */
    readonly protocol?: AcpProtocol;
}

const builtinV1: AcpSdk = {
    client: v1Client as unknown as AcpSdk["client"],
    ndJsonStream: v1NdJsonStream as unknown as AcpSdk["ndJsonStream"],
    RequestError: v1RequestError,
};
const builtinV2: AcpSdk = {
    client: v2Client as unknown as AcpSdk["client"],
    ndJsonStream: v2NdJsonStream as unknown as AcpSdk["ndJsonStream"],
    RequestError: v2RequestError,
};

/** 解析某个协议版本的内置 SDK 入口：测试注入 → 随扩展打包的 @agentclientprotocol/sdk。 */
export function resolveAcpSdk(deps: ResolveAcpSdkDeps = {}): AcpSdk {
    if (injected) return injected;
    return (deps.protocol ?? "v1") === "v2" ? builtinV2 : builtinV1;
}
