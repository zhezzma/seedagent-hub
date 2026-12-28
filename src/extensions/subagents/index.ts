/**
 * Subagents Extension — 子代理委派工具集（pi-durable 官方前台模式，Task 11c 复活）
 *
 * 包含两个工具：
 *   - subagent:  委派任务给当前 agent 的子代理（replay:"safe"；子代理会话是
 *     durable conversation，见 executor.ts 头注与 example 22 对位说明）
 *   - subagent_wait:  让出当前 run，等待后台自动回报，无阻塞轮询。
 *
 * 1.0.0 官方形态（Task 10.5 解耦令）：模块级 `export const extension =
 * defineExtension({name, tools, sections})` 零闭包——agentId 经 api.snapshot
 * 自 session 级身份文档延迟读取（scheduler/file-memory 同形态）；工具描述为
 * 通用文案（可用列表以 execute 内校验为准——零闭包形态不再支持按 agent 定制
 * 描述，传错 id 时错误信息会列出全部可用预设子代理）。
 * 子代理身份提示词不经 section（2026-11 重构）：创建子会话时由 executor 以
 * AgentChange.instructions 直写三段（SYSTEM + 技能索引 + 运行时段，见
 * executor.ts buildSubagentInstructions），send/复用/resume 边界刷新——
 * 子会话恒剥离本扩展（黑名单），身份不依赖扩展在场。
 * `subagent-catalog` section：subagent 工具在场的会话每请求渲染可用预设子代理
 * 列表（Task 11c 零闭包化丢了旧版「工具描述携带列表」能力——pi-ai Tool.description
 * 为静态字符串，改由系统提示词注入面补齐）。
 * 扩展路由（子代理轨迹只读 API）见本目录 routes.ts / server-routes.ts。
 */

import { Type, type Static, type TSchema } from "typebox";
import { Value } from "typebox/value"; // 复用 schema 校验，避免手写元素判断（见 coerceTaskArray）
import { defineExtension, defineTool, section, LiveDoc, type Extension, type ToolExecutionApi, type ToolExecutionResult, type ToolRegistration } from "@earendil-works/pi-durable";
import type { Context } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import { ALL_THINKING_LEVELS, definePlugin, encodeSessionId, type ExtensionActivation, type ExtensionContext } from "@seedagent/sdk";
import { formatModelCatalog, getAvailablePool, readPoolSettings, resolvePoolModel } from "./model-pool.js";
import { getSubagentContext, setSubagentContext } from "./ctx.js";
import { loadSubagentsForAgent } from "./subagent-config-loader.js";
import { getSubagentDefaultExtensions } from "./extension-mounts.js";
import { getFinalOutput, aggregateResultUsage } from "./utils.js";
import { runSingleAgent, runResumedAgent, listResumableSubagents, SUBAGENT_TRACE_EVENT, type SubagentTracePushPayload, type ResumableSubagentInfo } from "./executor.js";
import {
    runBackgroundAction,
    hasPendingBackgroundReport,
    BackgroundAnchor,
    BackgroundReporter,
    BACKGROUND_STATE_EVENT,
    SUBAGENT_REPORT_EVENT,
    SUBAGENT_REPORT_KIND,
    subagentEventSource,
} from "./background.js";
import { BackgroundAgents } from "./subagent-docs.js";
import { createSubagentConfigRoutes } from "./config-routes.js";
import { createSubagentTraceRoutes } from "./server-routes.js";
import { createSubagentSettingsRoutes } from "./settings-routes.js";
import type { SingleResult, SubagentDetails, OnUpdateCallback } from "./types.js";
import { randomUUID } from "node:crypto";

// ALL_THINKING_LEVELS imported from @seedagent/sdk

/** 轨迹增量推送出口（ext.subagent_trace，两仓契约）：经父会话 SSE 扇出。 */
const emitSubagentTrace = (parentSessionId: string, payload: SubagentTracePushPayload): void => {
    getSubagentContext().events.emit(parentSessionId, SUBAGENT_TRACE_EVENT, payload);
};

async function encodeSessionIdFromConversationId(
    api: ToolExecutionApi,
    conversationId: number,
    context: Context,
    explicitAgentId?: string,
): Promise<string | undefined> {
    const ctx = getSubagentContext();
    const owner = explicitAgentId || (await ctx.sessions.readAgentId(api, context));
    if (!owner) return undefined;
    const scopeId = await ctx.sessions.resolveSessionScopeId(api, conversationId as never, context);
    return encodeSessionId(owner, scopeId);
}

/** 子代理工具结果输出上限（覆盖 harness 默认 50KB/2000 行）。 */
const OUTPUT_MAX_BYTES = 512 * 1024;
const OUTPUT_MAX_LINES = 20_000;

/** 后台报告排队文本前缀（两仓契约）。 */
const SUBAGENT_REPORT_QUEUE_PREFIX = "[bg-subagent-report]";

// ─── Tool parameter schemas ───────────────────────────────────────

const EphemeralSubagentDef = Type.Object({
    name: Type.String({ description: "被创建的临时子代理名称/代号。仅在本次工具调用中生效，不会写入磁盘。" }),
    systemPrompt: Type.String({ description: "临时子代理的系统提示词。必须清楚写出它的角色、边界、产出格式；这是动态子代理最关键的字段。" }),
    description: Type.Optional(Type.String({ description: "可选的一句话用途说明，帮助模型理解这个临时子代理为什么存在。" })),
    model: Type.Optional(Type.String({ description: "仅新建动态子代理：池内别名或完整 provider/modelId。省略时继承主会话当前模型。" })),
    thinkingLevel: Type.Optional(Type.String({ enum: [...ALL_THINKING_LEVELS], description: "可选思考程度（off/minimal/low/medium/high/xhigh/max）；未提供时按 父 session → 父 agent → 系统默认 顺序回退。" })),
}, { additionalProperties: false });

const AgentTarget = Type.Union([
    Type.String({ description: "要调用的本地【预设子代理】的名称或 ID (通常是在可用列表中返回的)" }),
    EphemeralSubagentDef
], { description: "二选一：1) 预设子代理传字符串 ID/名称；2) 一次性临时子代理直接传对象 {name, systemPrompt, description?, model?, thinkingLevel?}。" });

// NOTE: 不能用 Type.Union 做参数 schema（顶层 anyOf 会被 function calling API 拒绝），
// 用 Type.Object + 运行时按 mode/action 校验字段组合。
//
// 参数面 v3（破坏性重构，砍调度包装）：
// - mode: foreground（缺省）| background —— 两个正交语义：同步等结果 / 异步自动回传
// - action: 缺省 = "spawn"（两模式同规则：执行/派活）；resume = 前台恢复中断任务；
//   send/stop/status = 后台工人管理
// - 并行 = 一轮发多个前台调用（模型原生多 toolCall）；串行 = 依次调用自行传递上一步结果
// - message 统一字段（旧 task 已废）
const SubagentParams = Type.Object({
    mode: Type.Optional(Type.String({
        enum: ["foreground", "background"],
        description: "执行模式，缺省 foreground（前台，同步等待结果）。background = 后台：工具立即返回，结果完成后自动回传一条 [bg-subagent-report] 消息。",
    })),
    action: Type.Optional(Type.String({
        enum: ["spawn", "resume", "send", "stop", "status"],
        description: "动作，缺省 spawn（= 执行/派活）。resume（仅前台）：列出当前分支运行过的前台子代理及状态，或向指定前台子代理发消息继续（不限中断态，已完成/无输出/报错/中止均可 fork 承接历史继续）。send/stop/status（仅后台）：向已有后台工人追加消息 / 停止其当前工作 / 列出状态。",
    })),
    agent: Type.Optional(AgentTarget),
    message: Type.Optional(Type.String({ description: "任务或消息文本：前台 spawn 的任务 / 前台 resume 要发送的追问或补充指令 / 后台 spawn 的首条任务 / 后台 send 要追加的消息。" })),
    // ─── 前台 resume 字段 ───
    session: Type.Optional(Type.String({ description: "resume：要恢复或继续对话的子会话 id（返回末尾的 session= 值，或清单里的 session= 值）。仅限当前主会话名下的非运行中前台子代理；缺省按 agent 名匹配；两者都缺省则列出当前分支全部前台子代理及状态。" })),
    // ─── 后台工人管理字段 ───
    name: Type.Optional(Type.String({ description: "后台工人名。spawn 可选——缺省自动编号 bg-1/bg-2…（任务优先，重复 spawn 各自新任务）；显式传且已存在则幂等复用那个工人（有记忆，本次 agent 配置被忽略）。send/stop 的寻址键（取自 spawn 返回文案/报告署名/status 清单）。status 带 name 则只查该工人（用户问某个工人状态时务必带上，不要拉全量清单）；缺省列出全部。" })),
    followUp: Type.Optional(Type.Boolean({ description: "后台 send：true = 消息排在工人当前回答之后；缺省（false）= steer，加入其正在进行的工作。" })),
}, { additionalProperties: false });

// ─── Description builders ─────────────────────────────────────────

/**
 * 为 subagent tool 构建通用描述（模块级 const 零闭包形态）。
 * execute 时会重新加载并校验（传错 id 时错误信息列出全部可用预设子代理），
 * 描述让 LLM 初始就知道调用形态与动态子代理选项。
 */
function formatRuntimeModel(model?: string): string {
    return `运行模型: ${model || "未知"}`;
}

function appendRuntimeModelNote(text: string, model?: string, subagentSessionId?: string): string {
    const meta: string[] = [];
    if (subagentSessionId) meta.push(`session=${subagentSessionId}`);
    meta.push(formatRuntimeModel(model));
    return `${text || "(无输出)"}\n\n[${meta.join(" | ")}]`;
}

function buildSubagentDescription(): string {
    return [
        "将任务委派给具有独立上下文的专属子代理。两种模式：前台（缺省，同步等待结果）/ 后台（mode:\"background\"，立即返回，完成后自动回传 [bg-subagent-report] 消息）。",
        "最简形态：{\"agent\":\"<子代理ID>\",\"message\":\"任务...\"}（mode/action 全省，前台执行）。",
        "动态子代理（无预设时内联配置）：{\"agent\":{\"name\":\"temp_worker\",\"systemPrompt\":\"...\"},\"message\":\"...\"}。",
        "仅新建动态子代理可指定 agent.model。用户点名优先，按模型池说明选择；指定项不可用时报告并暂停该委派，未经同意不得替换或改用继承。",
        "并行 = 同一轮发多个前台调用（无需特殊参数）；串行 = 依次调用，自行把上一步结果写进下一个 message。",
        "恢复或继续前台子代理（action:\"resume\"，仅前台，fork 承接完整历史）：{\"action\":\"resume\"} 列出当前分支运行过的全部前台子代理及状态（running/completed/error/aborted/interrupted、是否无输出、续跑链）；{\"action\":\"resume\",\"session\":\"<子会话id>\",\"message\":\"...\"} 按 id 精确续跑或追问（每次前台返回末尾均附 session=<id>）；{\"action\":\"resume\",\"agent\":\"<标识>\",\"message\":\"...\"} 按名续跑（多候选时列出要求传 session）。不仅限错误/中止，已完成但未完整汇报或需要追问的前台子代理均可继续；沿用该子代理当前的模型/思考档，用量只统计续跑新增。",
        "后台模式（mode:\"background\"，长任务不阻塞当前对话）：{\"mode\":\"background\",\"agent\":\"<子代理ID>\",\"message\":\"任务...\"} 启动后台任务（action:\"spawn\" 可省）；name 可选——缺省自动编号 bg-1/bg-2…（返回文案与报告署名可见），每次 spawn 一个新任务（重复执行同一 prompt 互不干扰）；显式传 name（如 \"reader\"）= 长期持有一个工人：同 name 再次 spawn 幂等复用（消息投给它，有之前记忆，本次 agent 配置被忽略）。",
        "后台任务已派完、没有其他工作可做而只需等报告时，单独调用 subagent_wait（{}），不要用 shell sleep、status 轮询或反复查询。",
        "后台工人管理：{\"mode\":\"background\",\"action\":\"send\",\"name\":\"bg-1\",\"message\":\"追加消息\",\"followUp\":false} 追加消息（缺省 steer 加入当前工作；followUp:true 排在其当前回答之后——工人出错的续跑也用 send，它有完整记忆）；{\"action\":\"stop\",\"name\":\"bg-1\"} 停止其当前工作（会话保留，仍可 send）；{\"action\":\"status\"} 列出全部后台工人及状态。",
        "选择建议：需要结果才能继续当前推理用前台；任务耗时长、可并行、想继续对话用后台。收到 [bg-subagent-report] 输入时：若你正处于多步主线任务中途，先吸收报告内容并据此继续完成当前主线任务，最后统一向用户汇报；若当前已无其他待办则直接消化并告知用户。报告首行附（本轮输入：…）标注该报告回应的是哪条消息——若你最近 send 过消息而报告标注里没有它，说明这是更早轮次的产出，新消息的回答仍在途中，不要重复派活。",
        "可用子代理以调用时校验为准：传错 id 时错误信息会列出全部可用预设子代理；也可在 agent 传 {name, systemPrompt, model?, thinkingLevel?} 对象创建动态子代理。",
    ].join(" ");
}

// ─── Tool Definitions ───────────────────────────────────────────────

type AgentTargetValue = Static<typeof AgentTarget>;

function parseJsonString(value: string, field: string, example: string): { parsed?: unknown; error?: string } {
    try {
        return { parsed: JSON.parse(value) };
    } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        return {
            error: `${field} 是字符串但不是合法 JSON（${msg}）。请直接传对象/字符串，或提供合法 JSON。\n正确写法示例: ${example}。`,
        };
    }
}

function coerceAgentTarget(value: AgentTargetValue, field: string): { value?: AgentTargetValue; error?: string } {
    if (typeof value !== "string") return { value };

    const trimmed = value.trim();
    // 普通预设子代理 ID 也是 string；只对明显的 JSON 字符串尝试解码，避免误伤 ID。
    if (!trimmed.startsWith("{") && !trimmed.startsWith('"')) return { value };

    const parsed = parseJsonString(trimmed, field, '{"name":"...","systemPrompt":"..."}（动态子代理）或 "预设子代理ID"（字符串）');
    if (parsed.error) return { error: parsed.error };
    if (!Value.Check(AgentTarget, parsed.parsed)) {
        return { error: `${field} 解析后不是合法 agent。预设子代理应为字符串 ID；动态子代理应为 {name, systemPrompt, description?, model?, thinkingLevel?}。` };
    }
    return { value: parsed.parsed as AgentTargetValue };
}

/**
 * 构建 subagent 工具（1.0.0 官方 defineTool 形态）：
 * execute(args, api, context) 三参；agentId 经 api.snapshot(SeedAgentIdentity)
 * 延迟读取；signal = context.abortSignal；replay:"safe"（rerun 经
 * scanConversations({ownerTaskId}) 幂等找子会话 + requestId 派生重提，见
 * executor.ts）。返回 ToolExecutionResult 形状（content/details/isError/usage）。
 */
export function createSubagentTool(): ToolRegistration<typeof SubagentParams> {
    return defineTool({
        name: "subagent",
        description: buildSubagentDescription(),
        parameters: SubagentParams,
        // 1.11.0 subject 声明：codemode 嵌套调用 details.calls 显示作用对象（动作 + 目标子代理标识）。
        // AgentTarget 对象只取 name：临时子代理的 systemPrompt 可能超 1024 字符上限，
        // 整体透传会被 subject_dropped 丢弃
        subject: (args: { action?: string; agent?: string | { name?: unknown } }) => ({
            action: args.action ?? "spawn",
            ...(args.agent !== undefined
                ? { agent: typeof args.agent === "string" ? args.agent : String(args.agent.name ?? "") }
                : {}),
        }),
        // Safe to rerun after a crash: a rerun finds the child it already created
        // (scanConversations by ownerTaskId + profile.slot) and the submission it
        // already made (requestId derived from the tool task id). example 22 对位。
        replay: "safe",
        // 覆盖 harness 默认输出上限（50KB/2000 行），防长结果被截（见 OUTPUT_MAX_* 注释）
        outputLimits: { maxBytes: OUTPUT_MAX_BYTES, maxLines: OUTPUT_MAX_LINES, retain: "head" },

        async execute(params: Static<typeof SubagentParams>, api: ToolExecutionApi, context: Context): Promise<ToolExecutionResult<JsonValue>> {
            const signal = context.abortSignal;
            // agentId 经 session 级身份文档延迟读取（零闭包；管理面探测永不 execute）
            const parentAgentId = (await getSubagentContext().sessions.readAgentId(api, context)) ?? "";
            // 父会话 id 与当前偏好：以本会话 durable agent（pi.agent 文档解析产物）为
            // 权威（含运行中 /model 切换）；无 model 时 undefined（buildSubagentConfig
            // 回退父 agent 默认）。
            const parentAgent = await api.agent(context);
            const parentSession = parentAgent.model
                ? { provider: parentAgent.model.provider, model: parentAgent.model.modelId, thinkingLevel: parentAgent.model === undefined ? undefined : parentAgent.thinkingLevel }
                : undefined;
            // 对外 sessionId = 会话身份（归属章解析到根 + 编码一步到位，见
            // seed-docs.ts encodeSessionIdFromConversationId；parentAgentId 显式传，
            // 跳过身份文档读）；调试目录不共享；delete hook 拿同名 id 级联清理
            const parentSessionId = (await encodeSessionIdFromConversationId(api, api.conversationId, context, parentAgentId)) ?? "";

            // 流式进度（旧 onUpdate 面）：details 事件直达前端 tool_execution_update。
            // 补注入 sessionId（会话身份编码，与 profile/轨迹目录同源锚定根——切分支
            // 后仍恒定，见 seed-docs.ts encodeSessionIdFromConversationId）
            const onUpdate: OnUpdateCallback | undefined = (partial) => {
                void api.details({ agentTrace: true, ...(partial.details as object), sessionId: parentSessionId } as never, context).catch(() => { /* best effort */ });
            };

            // 加载当前 agent 的所有子代理
            const subagents = loadSubagentsForAgent(parentAgentId);

            async function prepareModel(target?: AgentTargetValue) {
                if (!target || typeof target === "string" || target.model === undefined) return undefined;
                return resolvePoolModel(target.model, await getAvailablePool());
            }

            function resolveAgentId(agentTarget: Static<typeof AgentTarget>): string {
                if (typeof agentTarget === "string") {
                    return agentTarget;
                }
                const safeName = agentTarget.name.replace(/[^a-zA-Z0-9_-]/g, "_") || "temp";
                const ephemeralId = `ephemeral_${safeName}_${randomUUID().substring(0, 8)}`;
                subagents.push({
                    id: ephemeralId,
                    name: agentTarget.name,
                    description: agentTarget.description || `临时子代理: ${agentTarget.name}`,
                    systemPrompt: agentTarget.systemPrompt,
                    thinkingLevel: agentTarget.thinkingLevel,
                    tools: { type: "inherit" }, // 临时代理继承父级工具权限
                    skills: { type: "inherit" }, // 临时代理继承父级技能
                    // 动态子代理：挂载主人配置的全局默认扩展集（白名单，extension-mounts）。
                    // AgentTarget 参数不提供 extensions 字段——扩展挂载是主人的决策，LLM 无权自选。
                    extensions: getSubagentDefaultExtensions(),
                    filePath: "", // 说明是内存临时代理
                });
                return ephemeralId;
            }

            const makeDetails =
                (mode: "foreground" | "background", action: "spawn" | "resume" | "send" | "stop" | "status") =>
                    ((results: any[]) => ({
                        agentTrace: true,
                        mode,
                        action,
                        // 真实落盘归属（轨迹目录键）：流式/终态同源，见 onUpdate 处注释
                        sessionId: parentSessionId,
                        // 显式剔除零消费的 messages（轨迹走独立 SQLite 只读 API，不向父会话持久化死重量）
                        results: results.map(({ messages: _messages, ...rest }) => rest),
                    })) as unknown as (results: any[]) => ToolExecutionResult<JsonValue>["details"];

            // ─── resume action（前台：列出当前分支子代理 / fork 续跑或追问）──────────
            if (params.action === "resume") {
                if (params.mode === "background") {
                    // resume 仅前台（README/工具描述声明）：后台工人续跑的正确入口是
                    // send（有记忆），静默走前台 fork 会产生无注册表登记的副本
                    return {
                        output: [{ type: "text", text: "resume 仅支持前台模式；后台工人的续跑用 send（同一工人有完整记忆）。" }],
                        details: makeDetails("foreground", "resume")([]),
                        isError: true,
                    };
                }
                if (params.name !== undefined || params.followUp !== undefined) {
                    return {
                        output: [{ type: "text", text: "resume 只接受 session / agent / message 字段（session 与 agent 二选一）。" }],
                        details: makeDetails("foreground", "resume")([]),
                        isError: true,
                    };
                }
                if (params.session !== undefined && params.agent !== undefined) {
                    return {
                        output: [{ type: "text", text: "resume 的 session 与 agent 只能二选一：精确恢复传 session；按名恢复传 agent。" }],
                        details: makeDetails("foreground", "resume")([]),
                        isError: true,
                    };
                }

                const resumeMessage = typeof params.message === "string" && params.message.trim() !== ""
                    ? params.message.trim()
                    : undefined;

                const MAX_RESUME_LIST_ITEMS = 20;
                const formatResumableList = (list: ResumableSubagentInfo[], bgCount = 0): string => {
                    const bgHint = bgCount > 0
                        ? `\n\n注：当前分支另有 ${bgCount} 个后台工人，请用 {"mode":"background","action":"status"} 查看、用 send 发消息。`
                        : "";
                    if (list.length === 0) {
                        return `当前分支没有可恢复的子代理（尚未运行过前台子代理）。${bgHint}`;
                    }
                    const shown = list.slice(0, MAX_RESUME_LIST_ITEMS);
                    const lines = [
                        "当前分支的前台子代理（可恢复的子代理，用 {\"action\":\"resume\",\"session\":\"<子会话id>\",\"message\":\"...\"} 恢复中断或继续发消息）：",
                        ...shown.map((c) => {
                            const lineage: string[] = [];
                            if (c.resumedFrom) lineage.push(`续跑自=${c.resumedFrom}`);
                            if (c.resumedBy && c.resumedBy.length > 0) lineage.push(`已被续跑=${c.resumedBy.join(",")}`);
                            const lineageText = lineage.length > 0 ? `，${lineage.join("，")}` : "";
                            const inputText = c.lastInputExcerpt ? `，最近追问=${c.lastInputExcerpt}` : "";
                            return `- session=${c.conversationId}（agent="${c.agentId}"，名=${c.name}）：状态=${c.status}（${c.detail}），轮数=${c.turns}${lineageText}，任务=${c.taskExcerpt}${inputText}`;
                        }),
                    ];
                    if (list.length > MAX_RESUME_LIST_ITEMS) {
                        lines.push(`（共 ${list.length} 个，已显示最近 ${MAX_RESUME_LIST_ITEMS} 个；更早的仍可直接传 session 恢复）`);
                    }
                    return `${lines.join("\n")}${bgHint}`;
                };
                const finalizeResume = (result: SingleResult): ToolExecutionResult<JsonValue> => {
                    const isError = result.exitCode !== 0 || result.stopReason === "error" || result.stopReason === "aborted";
                    if (isError) {
                        return {
                            output: [{ type: "text", text: `恢复失败 (${result.agent}): ${appendRuntimeModelNote(errorMsg(result), result.actualModelRef, result.subagentSessionId)}` }],
                            details: makeDetails("foreground", "resume")([result]),
                            isError: true,
                            usage: aggregateResultUsage([result]),
                        };
                    }
                    return {
                        output: [{ type: "text", text: `已从 ${result.resumedFrom} 恢复续跑 (${result.agent})：\n${appendRuntimeModelNote(getFinalOutput(result.messages) || "(无输出)", result.actualModelRef, result.subagentSessionId)}` }],
                        details: makeDetails("foreground", "resume")([result]),
                        usage: aggregateResultUsage([result]),
                    };
                };

                // 精确 session：直接交给执行器校验（不存在/跨主会话/后台工人/在运行/无历史 → 明确报错）。
                // 注意：typebox Static 的延迟条件类型会令 CFA 失效（!== undefined 后仍报
                // possibly-undefined），显式标注局部类型绕开
                const sessionParam = params.session as string | undefined;
                if (typeof sessionParam === "string") {
                    const sourceId = (sessionParam as string).trim();
                    if (sourceId === "") {
                        // 显式报错而非静默落清单：模型拿到明确信号（旧版行为）
                        return {
                            output: [{ type: "text", text: "session 不能为空字符串；精确恢复传子会话 id，按名恢复传 agent，不传则列出当前分支子代理清单。" }],
                            details: makeDetails("foreground", "resume")([]),
                            isError: true,
                        };
                    }
                    const result = await runResumedAgent(
                        parentAgentId,
                        sourceId,
                        resumeMessage,
                        signal,
                        onUpdate,
                        parentSessionId,
                        { api, context, emitTrace: (payload) => emitSubagentTrace(parentSessionId, payload) },
                    );
                    return finalizeResume(result);
                }

                // 一次读取 BackgroundAgents：既用于清单排除后台工人，也用于末尾提示数量
                const bgSnap = await api.snapshot(BackgroundAgents, api.conversationId, context);
                const bgEntries = Object.values(bgSnap?.agents ?? {});
                const bgCount = bgEntries.length;
                const bgRegistered = new Set(bgEntries.map((entry) => entry.conversationId));
                const candidates = await listResumableSubagents({ api, context }, parentAgentId, parentSessionId, bgRegistered);

                // 无 session 且无 agent：若带了 message 须显式报错（避免静默吞掉消息）
                if (params.agent === undefined) {
                    if (resumeMessage !== undefined) {
                        return {
                            output: [{ type: "text", text: `提供了 message 但未指定 session 或 agent，请指明要发送消息的目标子代理。\n\n${formatResumableList(candidates, bgCount)}` }],
                            details: makeDetails("foreground", "resume")([]),
                            isError: true,
                        };
                    }
                    return {
                        output: [{ type: "text", text: formatResumableList(candidates, bgCount) }],
                        details: makeDetails("foreground", "resume")([]),
                    };
                }

                // 按名恢复（仅预设子代理名字符串；动态子代理按 session 精确恢复）
                if (typeof params.agent !== "string") {
                    return {
                        output: [{ type: "text", text: "resume 的 agent 只支持预设子代理名/ID 字符串（动态子代理按 session 精确恢复）。" }],
                        details: makeDetails("foreground", "resume")([]),
                        isError: true,
                    };
                }
                const name = (params.agent as string).trim();
                if (name === "") {
                    return {
                        output: [{ type: "text", text: "agent 不能为空字符串；精确恢复传 session，按名恢复传非空 agent，不传则列出当前分支子代理清单。" }],
                        details: makeDetails("foreground", "resume")([]),
                        isError: true,
                    };
                }
                const allNamed = candidates.filter((c) => c.agentId === name || c.name === name);
                const matched = allNamed.filter((c) => c.status !== "running");
                if (matched.length === 0) {
                    if (allNamed.length > 0) {
                        return {
                            output: [{ type: "text", text: `名为 "${name}" 的子代理正在运行中，暂不可恢复。\n\n${formatResumableList(candidates, bgCount)}` }],
                            details: makeDetails("foreground", "resume")([]),
                            isError: true,
                        };
                    }
                    return {
                        output: [{ type: "text", text: `找不到名为 "${name}" 的可恢复子代理。\n\n${formatResumableList(candidates, bgCount)}` }],
                        details: makeDetails("foreground", "resume")([]),
                        isError: true,
                    };
                }
                if (matched.length > 1) {
                    return {
                        output: [{ type: "text", text: `存在 ${matched.length} 个名为 "${name}" 的可恢复子代理，请用 session 精确指定。\n\n${formatResumableList(matched, 0)}` }],
                        details: makeDetails("foreground", "resume")([]),
                        isError: true,
                    };
                }
                const result = await runResumedAgent(
                    parentAgentId,
                    matched[0].conversationId,
                    resumeMessage,
                    signal,
                    onUpdate,
                    parentSessionId,
                    { api, context, emitTrace: (payload) => emitSubagentTrace(parentSessionId, payload) },
                );
                return finalizeResume(result);
            }

            // ─── background mode（后台：spawn/send/stop/status）───
            if (params.mode === "background") {
                // action 缺省 = spawn（两模式同规则）；纯 status 查询需显式传 action:"status"
                const action = (params.action ?? "spawn") as "spawn" | "send" | "stop" | "status";
                if (params.session !== undefined) {
                    return {
                        output: [{ type: "text", text: "background 模式只接受 action / agent / name / message / followUp 字段（agent 仅 spawn 用）。" }],
                        details: makeDetails("background", action)([]),
                        isError: true,
                    };
                }
                // spawn 需要 agent（预设 id 或动态对象），其余动作不用；name 可选（缺省自动 bg-N）
                if (action === "spawn") {
                    const agentParam = params.agent as AgentTargetValue | undefined;
                    if (!agentParam) {
                        const available = subagents.map((a) => a.id).join(", ") || "none";
                        return {
                            output: [{ type: "text", text: `background 的 spawn 需要提供 agent（预设 id 或动态对象）与 message；name 可选（缺省自动编号 bg-1/bg-2…）\n可用子代理：${available}` }],
                            details: makeDetails("background", action)([]),
                            isError: true,
                        };
                    }
                    const agent = coerceAgentTarget(agentParam as AgentTargetValue, "agent");
                    if (agent.error) {
                        return {
                            output: [{ type: "text", text: agent.error ?? "参数解析失败" }],
                            details: makeDetails("background", action)([]),
                            isError: true,
                        };
                    }
                    const resolvedAgentId = resolveAgentId(agent.value as Static<typeof AgentTarget>);
                    const bg = await runBackgroundAction(api, context, {
                        parentAgentId,
                        parentSession,
                        subagents,
                        action,
                        agentId: resolvedAgentId,
                        modelOverride: await prepareModel(agent.value),
                        name: params.name,
                        message: params.message,
                        parentSessionId,
                    });
                    return {
                        output: [{ type: "text", text: bg.text }],
                        // satisfies 字段级检查（缺 action/错字面量即报错，不再
                        // as never 失明）；末尾两跳断言沿 makeDetails 同款惯例
                        //（JsonValue 契约对 interface 无索引签名，运行时纯 JSON）
                        details: (({
                            agentTrace: true,
                            mode: "background",
                            action: "spawn",
                            sessionId: parentSessionId,
                            results: bg.traceResults ?? [],
                            ...(bg.agents ? { agents: bg.agents } : {}),
                        }) satisfies SubagentDetails) as unknown as ToolExecutionResult<JsonValue>["details"],
                        ...(bg.isError ? { isError: true } : {}),
                    };
                }
                // send/stop/status：不带 agent
                const bg = await runBackgroundAction(api, context, {
                    parentAgentId,
                    parentSession,
                    subagents,
                    action,
                    name: params.name,
                    message: params.message,
                    followUp: params.followUp,
                    parentSessionId,
                });
                return {
                    output: [{ type: "text", text: bg.text }],
                    details: (({
                        agentTrace: true,
                        mode: "background",
                        action,
                        sessionId: parentSessionId,
                        results: bg.traceResults ?? [],
                        ...(bg.agents ? { agents: bg.agents } : {}),
                    }) satisfies SubagentDetails) as unknown as ToolExecutionResult<JsonValue>["details"],
                    ...(bg.isError ? { isError: true } : {}),
                };
            }

            // ─── 前台缺省路径（mode 省略/foreground + action 省略/spawn）───
            // 同步执行：等结果回来才返回工具调用（与后台的本质区别）。
            // 并行 = 一轮发多个本调用（模型原生多 toolCall）；串行 = 依次调用，
            // 上一步结果自行写进下一个 message。
            if (params.mode === undefined || params.mode === "foreground") {
                if (!params.agent || !params.message) {
                    const available = subagents.map((a) => a.id).join(", ") || "none";
                    return {
                        output: [{ type: "text", text: `前台执行需要同时提供 agent 和 message。\n可用子代理：${available}` }],
                        details: makeDetails("foreground", "spawn")([]),
                        isError: true,
                    };
                }
                const agentParam = params.agent;
                const agent = coerceAgentTarget(agentParam!, "agent");
                if (agent.error) {
                    return {
                        output: [{ type: "text", text: agent.error ?? "参数解析失败" }],
                        details: makeDetails("foreground", "spawn")([]),
                        isError: true,
                    };
                }
                const resolvedAgentId = resolveAgentId(agent.value as Static<typeof AgentTarget>);
                const result = await runSingleAgent(
                    parentAgentId,
                    parentSession,
                    subagents,
                    resolvedAgentId,
                    params.message,
                    undefined,
                    signal,
                    onUpdate,
                    parentSessionId,
                    { api, context, slot: "single", modelOverride: await prepareModel(agent.value), emitTrace: (payload) => emitSubagentTrace(parentSessionId, payload) },
                );
                const isError = result.exitCode !== 0 || result.stopReason === "error" || result.stopReason === "aborted";
                if (isError) {
                    return {
                        output: [{ type: "text", text: `前台执行失败 (${resolvedAgentId}): ${appendRuntimeModelNote(errorMsg(result), result.actualModelRef, result.subagentSessionId)}` }],
                        details: makeDetails("foreground", "spawn")([result]),
                        isError: true,
                        usage: aggregateResultUsage([result]),
                    };
                }
                return {
                    output: [{ type: "text", text: appendRuntimeModelNote(getFinalOutput(result.messages) || "(无输出)", result.actualModelRef, result.subagentSessionId) }],
                    details: makeDetails("foreground", "spawn")([result]),
                    usage: aggregateResultUsage([result]),
                };
            }

            const available = subagents.map((a) => a.id).join(", ") || "none";
            return {
                output: [{ type: "text", text: `参数无效。mode 只接受 foreground（缺省）/background；action 只接受 spawn（缺省）/resume/send/stop/status。\n可用子代理：${available}` }],
                details: makeDetails("foreground", "spawn")([]),
                isError: true,
            };
        },
    });
}

function errorMsg(result: SingleResult): string {
    return result.errorMessage || getFinalOutput(result.messages) || "(无输出)";
}

// ─── subagent-catalog section（父会话可用子代理列表）──────────────
// 零闭包形态的列表注入面：仅在 subagent 工具在场的会话渲染——子会话恒剥离
// subagents 扩展（黑名单，2026-11 重构），无 subagent 工具，fork 自子代理的
// 会话同，列表没有工具配合时纯属误导。agentId 经 seed.agentIdentity 文档延迟读取
// （与工具 execute 同源，零闭包）；列表按 agent 每请求加载（与 execute 校验
// 同源，配置变更即时生效）。tag:false，项目内 section 惯例原文直出。
const subagentCatalog = section(
    "subagent-catalog",
    async (input, context) => {
        if (!input.agent.tools.some((tool) => tool.name === "subagent")) return undefined;
        const agentId = await getSubagentContext().sessions.readAgentId(input.read, context);
        if (!agentId) return undefined;
        const subagents = loadSubagentsForAgent(agentId);
        const settings = readPoolSettings();
        const models = formatModelCatalog(settings, await getAvailablePool(settings));
        if (subagents.length === 0) return models || undefined;
        // description 单行化：手编 YAML block scalar 可能带换行，会打断列表格式
        const lines = subagents.map((a) => `- "${a.id}"（${a.name}）：${String(a.description).replace(/\s*\n\s*/g, " ")}`);
        // 标题风格与 secret-vault 系统块对齐（tag:false，标题作为内容首行直出）
        return [
            "## 🤖 Subagent Catalog",
            "",
            "当前可用的预设子代理（subagent 工具的 agent 字段传 id 委派）：",
            ...lines,
            ...(models ? ["", models] : []),
        ].join("\n");
    },
    { tag: false },
);

// ─── 1.0.0 官方形态装配（registry-assembly 经 `export const extension` 发现）──
export const subagentWaitTool = defineTool({
    name: "subagent_wait",
    description: "仅当当前会话已有后台子代理待回报、且无其他可继续的工作时使用。直接单独调用 subagent_wait({})（不要与其他工具并发，也不要嵌套在脚本或其他工具内）。有待交付的报告时立即让出当前回答轮，后台原生回报会自动唤醒主会话；没有待回报时正常返回，不需要等待。不要使用 shell sleep、循环查询状态或重复催促代替等待。",
    parameters: Type.Object({}, { additionalProperties: false }),
    replay: "safe",
    async execute(_params, api, ctx): Promise<ToolExecutionResult> {
        if (api.caller !== "model" || ((await api.snapshot(LiveDoc, api.conversationId, ctx))?.tools?.length ?? 0) > 1) {
            return { output: [{ type: "text", text: "请直接单独调用 subagent_wait，不要与其他工具同时调用或嵌套。" }], isError: true };
        }
        if (!(await hasPendingBackgroundReport(api, ctx))) {
            return { output: [{ type: "text", text: "当前会话没有待交付的后台子代理报告，无需等待。" }] };
        }
        return {
            output: [{ type: "text", text: "已让出当前回答轮；后台子代理仍在工作或交付报告，报告到达后自动继续。" }],
            control: { terminate: true },
        };
    },
});

// tasks：后台子代理的 Anchor/Reporter 任务定义必须随扩展装进 registry——重启后
// pending 的 Reporter 才能被 resume 续跑（harness 经 TaskRecord.kind 按名解析定义）。
export const extension: Extension = defineExtension({
    name: "subagents",
    tools: [createSubagentTool(), subagentWaitTool],
    sections: [subagentCatalog],
    tasks: [BackgroundAnchor, BackgroundReporter],
});

export const activate = definePlugin((ctx: ExtensionContext): ExtensionActivation => {
    setSubagentContext(ctx);
    return {
        extension,
        contributions: {
            displayableKinds: [SUBAGENT_REPORT_KIND],
            protectedQueuePrefixes: [SUBAGENT_REPORT_QUEUE_PREFIX],
            toolCapabilities: { delegation: ["subagent"] },
            noSubsession: true,
            eventNames: [SUBAGENT_TRACE_EVENT, BACKGROUND_STATE_EVENT, SUBAGENT_REPORT_EVENT],
            eventSources: [subagentEventSource],
        },
        server: {
            mountRoutes: (app, basePath) => {
                app.route(basePath, createSubagentSettingsRoutes());
                app.route(basePath, createSubagentConfigRoutes());
                app.route(basePath, createSubagentTraceRoutes());
            },
        },
    };
});
