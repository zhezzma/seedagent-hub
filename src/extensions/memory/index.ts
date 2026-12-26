/**
 * index.ts — 唯一记忆扩展入口（pi-durable defineExtension 形态）。
 *
 * 底座：按需安装的开源 TencentDB Agent Memory（@tencentdb-agent-memory/memory-tencentdb），
 * 搭配人机分离双目录存储：
 * - 白盒 Markdown（persona.md / scene_blocks/*.md）→ <agentDir>/memory/
 * - 机器索引与流水（vectors.db / conversations / records / .metadata）→ <DATA_DIR>/extension-data/memory/agents/<agentId>/
 *
 * 能力面：
 * - section("memory")：会话级冻结快照注入 L3 画像与 L2 场景导航（保护 KV 前缀缓存）；
 * - 工具 ×4：memory_search（L1 记忆检索）、memory_conversations（L0 原文下钻）、
 *   memory_read（白盒读取）、memory_remember（显式记住）；
 * - CompactionTask.beforeCompact：压缩前刷新会话记忆缓冲（并注册 sharedCompactPreHooks("memory")）；
 * - sessionObserver：run_end 旁路捕获对话轮次（L0 → L1 → L2 → L3）并记录当前会话模型；
 * - sessionTeardown / host-hooks：会话关闭刷新、清理冻结快照、删除 agent 时回收运行态与机器目录。
 */
import {
    CompactionTask,
    defineExtension,
    hook,
    section,
    type ConversationId,
    type DocumentReader,
    type EntryRecord,
    type Extension,
    type ToolExecutionApi,
    type ToolRegistration,
} from "@earendil-works/pi-durable";
import type { Context } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import { Type } from "typebox";
import {
    definePlugin,
    encodeSessionId,
    type ExtensionActivation,
    type ExtensionContext,
    type SessionObserverHandle,
} from "@seedagent/sdk";
import { getMemoryContext, setMemoryContext } from "./ctx.js";
import { readMemoryConfig } from "./config.js";
import {
    captureSessionTurn,
    clearSessionSectionSnapshot,
    fallbackSearchWhiteboxMarkdown,
    flushSessionMemory,
    getOrCreateAgentCore,
    purgeAgentMemoryRuntime,
    readWhiteboxMemory,
    recordAgentSessionModel,
    rememberExplicitFact,
    renderFrozenMemorySection,
    shutdownAllMemoryRuntimes,
    trackSessionCapture,
    withManagedCoreOp,
} from "./runtime.js";
import { createMemorySettingsRoutes } from "./settings-routes.js";

async function encodeSessionIdFromConversationId(
    read: DocumentReader,
    conversationId: ConversationId,
    context: Context,
): Promise<string | undefined> {
    const ctx = getMemoryContext();
    const owner = await ctx.sessions.readAgentId(read, context);
    if (!owner) return undefined;
    const scopeId = await ctx.sessions.resolveSessionScopeId(read, conversationId, context);
    return encodeSessionId(owner, scopeId);
}

/** 单条送入记忆捕获的文本长度上限（避免粘贴大段构建日志污染记忆提取）。 */
const MAX_CAPTURE_MESSAGE_CHARS = 6000;

/** 疑似敏感凭证守卫：命中则跳过自动捕获（不送记忆提取模型）。 */
// PEM 分支不加 \b：`-` 属于 \W，与词边界互斥（加 \b 会导致整条匹配恒 false）
const LIKELY_SECRET_RE = /\b(?:sk-[a-zA-Z0-9_-]{20,}|ghp_[a-zA-Z0-9]{20,}|AKIA[0-9A-Z]{16})|-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/;

function extractTextContent(content: unknown): string {
    // 显式守卫：消息 content 来自外部，畸形块（null/非对象）不能因上游 contentText
    // 直读 block.type 而抛 TypeError（agy 验收 P1）。
    if (typeof content === "string") return content.trim();
    if (!Array.isArray(content)) return "";
    return content
        .map((block) => (block as { type?: unknown; text?: unknown }))
        .filter((block) => block?.type === "text" && typeof block.text === "string")
        .map((block) => (block as { text: string }).text)
        .join("\n")
        .trim();
}

function clipCaptureText(text: string): string {
    if (text.length <= MAX_CAPTURE_MESSAGE_CHARS) return text;
    return `${text.slice(0, MAX_CAPTURE_MESSAGE_CHARS)}\n...[truncated]`;
}

/**
 * 从分支条目抽取最后一轮有效的 user(s) + assistant(s) 纯文本对话：
 * 1. 先保留全部 user/assistant 消息（含纯图片等空文本消息作为轮边界占位）并按角色边界完整切出「最后一轮」（含连发多条 user / steer）；
 * 2. 再对整轮统一执行疑似密钥守卫——任一条命中即整轮放弃，避免跳删导致跨轮错位串话；
 * 3. 过滤空文本与斜杠命令（/xxx），若过滤后无有效 user 提问或无有效 assistant 文本则放弃本轮。
 */
export function extractLatestTurnForCapture(entries: readonly EntryRecord[]): {
    userText: string;
    messages: Array<{ role: "user" | "assistant"; content: string; timestamp: number }>;
} | undefined {
    const rawMessages: Array<{ role: "user" | "assistant"; text: string; timestamp: number }> = [];
    for (const entry of entries) {
        const msg = entry.model?.[0] as { role?: unknown; content?: unknown; timestamp?: unknown } | undefined;
        if (!msg || (msg.role !== "user" && msg.role !== "assistant")) continue;
        const text = extractTextContent(msg.content);
        rawMessages.push({
            role: msg.role,
            text,
            timestamp: typeof msg.timestamp === "number" ? msg.timestamp : Date.now(),
        });
    }

    if (rawMessages.length < 2) return undefined;

    // 末尾必须是 assistant 回复：本轮若因 API 报错/中断没有产出（末尾为 user），
    // 直接放弃本轮，严禁回跳——回跳会把上一轮 assistant 再次捕获（重复采集成假记忆）
    if (rawMessages[rawMessages.length - 1]!.role !== "assistant") return undefined;
    let assistantEnd = rawMessages.length - 1;
    if (assistantEnd <= 0) return undefined;

    let assistantStart = assistantEnd;
    while (assistantStart > 0 && rawMessages[assistantStart - 1]!.role === "assistant") {
        assistantStart -= 1;
    }

    // 紧邻其前的连续 user 提问（支持连发多条 / steer / followUp）
    const userEnd = assistantStart - 1;
    if (userEnd < 0 || rawMessages[userEnd]!.role !== "user") return undefined;
    let userStart = userEnd;
    while (userStart > 0 && rawMessages[userStart - 1]!.role === "user") {
        userStart -= 1;
    }

    const turnRaw = rawMessages.slice(userStart, assistantEnd + 1);
    // 整轮密钥守卫：本轮任意消息疑似含密钥即整轮跳过，防止错位拼接上一轮提问
    if (turnRaw.some((m) => LIKELY_SECRET_RE.test(m.text))) {
        return undefined;
    }

    const turnUsers = turnRaw
        .filter((m) => m.role === "user" && m.text.length > 0 && !m.text.startsWith("/"))
        .map((m) => ({
            role: m.role,
            content: clipCaptureText(m.text),
            timestamp: m.timestamp,
        }));
    if (turnUsers.length === 0) return undefined;

    const turnAssistants = turnRaw
        .filter((m) => m.role === "assistant" && m.text.length > 0)
        .map((m) => ({
            role: m.role,
            content: clipCaptureText(m.text),
            timestamp: m.timestamp,
        }));
    if (turnAssistants.length === 0) return undefined;

    return {
        userText: turnUsers.map((m) => m.content).join("\n"),
        messages: [...turnUsers, ...turnAssistants],
    };
}

// ─── 工具定义（4 个职责清晰的工具） ──────────────────────────────────────────

function missingAgentIdResult() {
    return {
        output: [{ type: "text" as const, text: "无法识别当前 agent 身份，记忆操作已取消。" }],
        details: { ok: false, error: "missing_agent_id" } as Record<string, JsonValue>,
    };
}

function buildMemorySearchTool(): ToolRegistration {
    return {
        name: "memory_search",
        description:
            "检索当前 agent 的长期结构化记忆（L1 原子事实、偏好、约束与结论）。回答依赖历史上下文的问题前或不确定某约定是否记录过时优先调用；不要用于搜索代码库或网页。",
        parameters: Type.Object({
            query: Type.String({ description: "要召回的关键词、短语或事实线索" }),
            limit: Type.Optional(Type.Number({ description: "最大返回条数，默认 5" })),
            type: Type.Optional(Type.String({ description: "可选按记忆类型过滤（如 preference / fact / rule / episodic）" })),
            scene: Type.Optional(Type.String({ description: "可选按场景主题过滤" })),
        }),
        async execute(args: any, api: ToolExecutionApi, context: Context) {
            const agentId = (await getMemoryContext().sessions.readAgentId(api, context)) ?? "";
            if (!agentId) return missingAgentIdResult();
            const { query = "", limit = 5, type, scene } = args as {
                query?: string;
                limit?: number;
                type?: string;
                scene?: string;
            };
            const trimmed = query.trim();
            if (!trimmed) {
                return {
                    output: [{ type: "text", text: "query 不能为空。" }],
                    details: { total: 0, strategy: "none" } as Record<string, JsonValue>,
                };
            }

            const managed = await getOrCreateAgentCore(agentId);
            let engineEmptyResult: { text: string; strategy: string } | undefined;
            if (managed) {
                try {
                    const res = await withManagedCoreOp(managed, (core) =>
                        core.searchMemories({
                            query: trimmed,
                            limit: Math.max(1, Math.min(20, Math.floor(limit))),
                            type,
                            scene,
                        }),
                    );
                    if (res.total > 0) {
                        return {
                            output: [{ type: "text", text: res.text || "未找到相关结构化记忆。" }],
                            details: {
                                total: res.total,
                                strategy: res.strategy,
                                engine: "tencentdb",
                            } as Record<string, JsonValue>,
                        };
                    }
                    // 上游 searchMemories 只查 SQLite l1_records（不扫描白盒 scene_blocks/*.md）；
                    // 0 命中时顺路检索白盒（保证 memory_remember 显式写入与手工编辑立即可搜，同时兜底 strategy="none" 降级态）
                    if (res.strategy !== "none") {
                        engineEmptyResult = { text: res.text || "未找到相关结构化记忆。", strategy: res.strategy };
                    }
                } catch (error) {
                    getMemoryContext().log.warn(`[memory] memory_search 引擎调用失败，回退白盒检索: ${error instanceof Error ? error.message : String(error)}`);
                }
            }

            // 降级或补搜：检索 <agentDir>/memory/ 白盒 Markdown
            const hits = await fallbackSearchWhiteboxMarkdown(agentId, trimmed, limit);
            if (hits.length === 0) {
                if (engineEmptyResult) {
                    return {
                        output: [{ type: "text", text: engineEmptyResult.text }],
                        details: { total: 0, strategy: engineEmptyResult.strategy, engine: "tencentdb" } as Record<string, JsonValue>,
                    };
                }
                return {
                    output: [{
                        type: "text",
                        text: "未在白盒记忆文件中找到相关内容。（提示：在「扩展管理 → 记忆系统 → 设置」安装记忆引擎后可开启全自动 L0/L1/L2/L3 沉淀与 FTS5/向量检索）",
                    }],
                    details: { total: 0, strategy: "whitebox-fallback" } as Record<string, JsonValue>,
                };
            }
            const formatted = hits
                .map((hit, idx) => `${idx + 1}. [${hit.file}]\n${hit.snippet}`)
                .join("\n\n");
            return {
                output: [{ type: "text", text: `找到 ${hits.length} 条白盒记忆匹配：\n\n${formatted}` }],
                details: { total: hits.length, strategy: "whitebox-fallback" } as Record<string, JsonValue>,
            };
        },
    };
}

function buildMemoryConversationsTool(): ToolRegistration {
    return {
        name: "memory_conversations",
        deferred: true,
        description:
            "检索历史原始对话记录（L0 原文下钻）。当 memory_search 的摘要不够详细，需要核对具体原话、日期、参数或上下文细节时调用。",
        parameters: Type.Object({
            query: Type.String({ description: "检索原始对话的关键词或短语" }),
            limit: Type.Optional(Type.Number({ description: "最大返回条数，默认 5" })),
            session_key: Type.Optional(Type.String({ description: "可选限制在某个历史会话内搜索" })),
        }),
        async execute(args: any, api: ToolExecutionApi, context: Context) {
            const agentId = (await getMemoryContext().sessions.readAgentId(api, context)) ?? "";
            if (!agentId) return missingAgentIdResult();
            const { query = "", limit = 5, session_key } = args as {
                query?: string;
                limit?: number;
                session_key?: string;
            };
            const trimmed = query.trim();
            if (!trimmed) {
                return {
                    output: [{ type: "text", text: "query 不能为空。" }],
                    details: { total: 0 } as Record<string, JsonValue>,
                };
            }

            const managed = await getOrCreateAgentCore(agentId);
            if (!managed) {
                return {
                    output: [{
                        type: "text",
                        text: "记忆引擎尚未安装，暂无法检索 L0 原始对话。请在「扩展管理 → 记忆系统 → 设置」中点击「安装 / 更新依赖」。",
                    }],
                    details: { total: 0, engineReady: false } as Record<string, JsonValue>,
                };
            }

            try {
                const res = await withManagedCoreOp(managed, (core) =>
                    core.searchConversations({
                        query: trimmed,
                        limit: Math.max(1, Math.min(20, Math.floor(limit))),
                        sessionKey: session_key,
                    }),
                );
                return {
                    output: [{ type: "text", text: res.text || "未找到匹配的历史对话原文。" }],
                    details: { total: res.total } as Record<string, JsonValue>,
                };
            } catch (error) {
                const msg = error instanceof Error ? error.message : String(error);
                getMemoryContext().log.warn(`[memory] memory_conversations 检索失败: ${msg}`);
                return {
                    output: [{ type: "text", text: `历史对话检索失败：${msg}` }],
                    details: { total: 0, error: msg } as Record<string, JsonValue>,
                };
            }
        },
    };
}

function buildMemoryReadTool(): ToolRegistration {
    return {
        name: "memory_read",
        deferred: true,
        description:
            "白盒读取当前 agent 目录（memory/）下的持久化记忆文件：查看用户画像（persona）、列出全部场景文件（list）或读取指定场景块（scene）。",
        parameters: Type.Object({
            target: Type.Union([
                Type.Literal("persona"),
                Type.Literal("scene"),
                Type.Literal("list"),
            ], { description: "读取目标：persona（L3 画像）/ scene（L2 场景文件）/ list（列出全部白盒文件）" }),
            scene: Type.Optional(Type.String({ description: "target=scene 时必填，场景文件名（可省略 .md 后缀）" })),
        }),
        async execute(args: any, api: ToolExecutionApi, context: Context) {
            const agentId = (await getMemoryContext().sessions.readAgentId(api, context)) ?? "";
            if (!agentId) return missingAgentIdResult();
            const { target, scene } = args as { target: "persona" | "scene" | "list"; scene?: string };
            const result = await readWhiteboxMemory(agentId, target, scene);
            if (!result.ok) {
                return {
                    output: [{ type: "text", text: result.error }],
                    details: { ok: false, target, error: result.error } as Record<string, JsonValue>,
                };
            }
            return {
                output: [{ type: "text", text: result.text }],
                details: { ok: true, target, path: result.path ?? "" } as Record<string, JsonValue>,
            };
        },
    };
}

function buildMemoryRememberTool(): ToolRegistration {
    return {
        name: "memory_remember",
        description:
            "显式记录用户明确要求记住的长期事实、偏好、工作流规范或项目约束。立即落盘到当前 agent 的白盒记忆目录。",
        parameters: Type.Object({
            content: Type.String({ description: "需要长期记住的清晰事实或约定" }),
            topic: Type.Optional(Type.String({ description: "可选主题分类（如 preferences / workflow / project），默认 notes" })),
        }),
        async execute(args: any, api: ToolExecutionApi, context: Context) {
            const agentId = (await getMemoryContext().sessions.readAgentId(api, context)) ?? "";
            if (!agentId) return missingAgentIdResult();
            const { content = "", topic } = args as { content?: string; topic?: string };
            const trimmed = content.trim();
            if (!trimmed) {
                return {
                    output: [{ type: "text", text: "content 不能为空。" }],
                    details: { ok: false } as Record<string, JsonValue>,
                };
            }

            const res = await rememberExplicitFact({
                agentId,
                content: trimmed,
                topic,
            });
            return {
                output: [{ type: "text", text: `已记住并写入 ${res.filePath}。` }],
                details: {
                    ok: true,
                    path: res.filePath,
                } as Record<string, JsonValue>,
            };
        },
    };
}

// ─── 生命周期与扩展装配 ──────────────────────────────────────────────────────

/**
 * watch 侧观察者自声明（ExtensionHost.attachSession 发现式收集）：
 * - 每轮 run_end 记录当前会话模型（供「使用当前 session 模型」配置复用）；
 * - 抽取本轮纯文本对话并异步推送给 TencentDB Agent Memory 管线（fire-and-forget，不阻塞主链路）。
 */
function createMemorySessionObserver(): (agentId: string, active: SessionObserverHandle) => () => void {
    return (agentId: string, active: SessionObserverHandle): () => void => {
        const sessionId = active.id;
        const disposeObserve = active.observe((event) => {
            if (event.type !== "run_end") return;
            const snap = active.snapshot() as { config?: { provider?: string; modelId?: string } };
            const provider = snap.config?.provider;
            const modelId = snap.config?.modelId;
            if (provider && modelId) {
                recordAgentSessionModel(agentId, { provider, modelId });
            }
            if (active.abortPending) return;
            if (!readMemoryConfig().enabled) return;

            void trackSessionCapture(agentId, sessionId, async () => {
                const entries = await active.getBranchEntries();
                const extracted = extractLatestTurnForCapture(entries);
                if (!extracted) return;
                await captureSessionTurn(agentId, {
                    sessionKey: sessionId,
                    sessionId,
                    messages: extracted.messages,
                    startedAt: 0,
                });
            }).catch((error) => {
                getMemoryContext().log.warn(`[memory] run_end 捕获异常: ${error instanceof Error ? error.message : String(error)}`);
            });
        });

        return () => {
            disposeObserve();
            clearSessionSectionSnapshot(agentId, sessionId);
            void flushSessionMemory(agentId, sessionId).catch((error) => {
                getMemoryContext().log.warn(`[memory] observer dispose flush failed: ${error instanceof Error ? error.message : String(error)}`);
            });
        };
    };
}

export const sessionObserver = createMemorySessionObserver();

/** 会话关闭清理：释放冻结快照并刷新当前会话缓冲记忆。 */
export function sessionTeardown(agentId: string, sessionId: string): () => Promise<void> {
    return async () => {
        clearSessionSectionSnapshot(agentId, sessionId);
        await flushSessionMemory(agentId, sessionId);
    };
}

export const extension: Extension = defineExtension({
    name: "memory",
    sections: [
        section(
            "memory",
            async (input, context) => {
                const agentId = (await getMemoryContext().sessions.readAgentId(input.read, context)) ?? "";
                if (!agentId) return undefined;

                // 顺手同步当前会话模型，确保首次后台提取时即可拿到会话模型引用
                const activeModel = input.agent?.model;
                if (activeModel?.provider && activeModel?.modelId) {
                    recordAgentSessionModel(agentId, {
                        provider: activeModel.provider,
                        modelId: activeModel.modelId,
                    });
                }

                const sessionId =
                    (await encodeSessionIdFromConversationId(input.read, input.conversationId, context)) ??
                    String(input.conversationId);
                return renderFrozenMemorySection(agentId, sessionId);
            },
            { tag: false },
        ),
    ],
    hooks: [
        hook(CompactionTask, {
            beforeCompact: async (_compaction, api, context) => {
                const agentId = (await getMemoryContext().sessions.readAgentId(api, context)) ?? "";
                if (!agentId) return undefined;
                const sessionId =
                    (await encodeSessionIdFromConversationId(api, api.conversationId, context)) ??
                    String(api.conversationId);
                await flushSessionMemory(agentId, sessionId);
                // 压缩本身会重建前缀上下文，顺带清掉该会话的冻结快照，
                // 让长期会话在压缩后读取最新 L3 画像与 L2 场景导航
                clearSessionSectionSnapshot(agentId, sessionId);
                return undefined;
            },
        }),
    ],
    tools: [
        buildMemorySearchTool(),
        buildMemoryConversationsTool(),
        buildMemoryReadTool(),
        buildMemoryRememberTool(),
    ],
});

export const activate = definePlugin((ctx: ExtensionContext): ExtensionActivation => {
    setMemoryContext(ctx);
    const observer = createMemorySessionObserver();
    ctx.onDispose(async () => {
        await shutdownAllMemoryRuntimes();
    });

    return {
        extension,
        contributions: {
            compactPreHook: true,
        },
        hooks: {
            "agent.delete": async ({ agentId }) => {
                await purgeAgentMemoryRuntime(agentId);
            },
            "session.delete": ({ agentId, sessionId }) => {
                clearSessionSectionSnapshot(agentId, sessionId);
            },
            "session.purge": ({ agentId, sessionId }) => {
                clearSessionSectionSnapshot(agentId, sessionId);
            },
        },
        sessionObserver: observer,
        server: {
            mountRoutes: (app, basePath) => {
                app.route(
                    basePath,
                    createMemorySettingsRoutes({ models: ctx.models }),
                );
            },
            onStop: async () => {
                await shutdownAllMemoryRuntimes();
            },
        },
    };
});
