/**
 * llm-runner.ts — 将 seedagent 的 pi-ai 模型体系桥接为 TdaiCore 的 LLMRunnerFactory。
 *
 * 模型解析优先级（与 context-compressor / reply-prediction / open-code-review 对齐）：
 * 1. 设置表单显式指定的 memoryModel（"provider/model"）——取消勾选「使用当前 session 模型」时生效；
 * 2. 否则使用当前 agent 最近活跃会话的模型快照（sessionModelRef）；
 * 3. 若无会话模型（如冷启动/后台任务）则交由 resolveModel({}) 自动解析已授权默认模型。
 *
 * 双模式执行：
 * - enableTools=false（L1 记忆提取与去重）：走 directCall（纯文本直连，复用 key-rotator 与统一通道）；
 * - enableTools=true（L2 场景整理与 L3 画像合成）：走 pi-ai completeSimple + 沙箱 read/write/edit 工具循环，
 *   文件操作直接通过 params.storage（SplitLocalStorageBackend）落盘到 <agentDir>/memory/。
 */
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import {
    clampThinkingLevel,
    contentText,
    type Api,
    type AssistantMessage,
    type Context as AiContext,
    type Message,
    type Model,
    type ThinkingLevel,
    type Tool,
    type ToolCall,
    type ToolResultMessage,
} from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { getMemoryContext } from "./ctx.js";
import { parseModelRef } from "../../shared/model-ref.js";
import { readMemoryConfig } from "./config.js";
import { resolveSafeSubpath } from "./paths.js";
import type {
    TdaiLLMRunParams,
    TdaiLLMRunner,
    TdaiLLMRunnerCreateOptions,
    TdaiLLMRunnerFactory,
    TdaiStorageAdapter,
} from "./tdai-types.js";

export interface ResolvedModel {
    type: string;
    model: Model<Api>;
    models: {
        completeSimple(model: Model<Api>, context: AiContext, options?: Record<string, unknown>): Promise<AssistantMessage>;
    };
    [key: string]: unknown;
}

type DirectCallFn = (resolved: ResolvedModel, input: Record<string, unknown>) => Promise<{ text: string }>;

/** L2/L3 沙箱工具循环最大轮次（防弱模型死循环）。 */
const MAX_TOOL_STEPS = 16;
/** 单次记忆 LLM 调用默认超时（2 分钟）。 */
const DEFAULT_LLM_TIMEOUT_MS = 120_000;
/** L2/L3 工具模式默认输出上限。 */
const DEFAULT_MAX_TOKENS = 4096;

export interface SessionModelRef {
    readonly provider: string;
    readonly modelId: string;
}

export interface MemoryRunnerDeps {
    /** 读取当前 agent 最近活跃会话的模型快照（勾选「使用当前 session 模型」时使用）。 */
    readonly getSessionModel: () => SessionModelRef | undefined;
    /** 覆盖模型解析实现（测试注入）。 */
    readonly resolveModelImpl?: (input: Record<string, unknown>) => Promise<ResolvedModel | undefined>;
    /** 覆盖纯文本直连调用（测试注入）。 */
    readonly directCallImpl?: DirectCallFn;
    /** 读取显式配置的 memoryModel（默认读 config.ts；测试可覆盖）。 */
    readonly getConfiguredMemoryModel?: () => string;
}

// ─── 沙箱路径与工具定义（对齐 TencentDB StandaloneLLMRunner 工具名与参数） ──

function resolveStorageKey(prefix: string, relativePath: string): string | null {
    const normalized = relativePath
        .replace(/\\/g, "/")
        .replace(/^\.\//, "")
        .replace(/\/+/g, "/");
    if (!normalized || normalized.startsWith("/") || /^[a-zA-Z]:/.test(normalized)) return null;
    if (normalized.split("/").includes("..")) return null;
    // prefix 规范化补尾斜杠：上游传 "scene_blocks" 时须拼成 "scene_blocks/work.md" 而非粘连
    const normalizedPrefix = prefix && !prefix.endsWith("/") ? `${prefix}/` : prefix;
    return `${normalizedPrefix}${normalized}`;
}

const SANDBOX_TOOLS: Tool[] = [
    {
        name: "read",
        description: "Read the contents of a file at the given relative path.",
        parameters: Type.Object({
            path: Type.String({ description: "Relative file path to read." }),
        }),
    },
    {
        name: "write",
        description: "Write content to a file at the given relative path. Creates or overwrites.",
        parameters: Type.Object({
            path: Type.String({ description: "Relative file path to write." }),
            content: Type.String({ description: "Content to write." }),
        }),
    },
    {
        name: "edit",
        description: "Apply one or more exact text replacements to a file.",
        parameters: Type.Object({
            path: Type.String({ description: "Relative file path." }),
            edits: Type.Array(
                Type.Object({
                    oldText: Type.String({ description: "Exact string to find." }),
                    newText: Type.String({ description: "Replacement string." }),
                }),
            ),
        }),
    },
];

interface SandboxFileIO {
    read(): Promise<string | null>;
    write(content: string): Promise<void>;
}

function resolveSandboxFileIO(
    ctx: { storage?: TdaiStorageAdapter; storagePrefix: string; workspaceDir: string },
    relPath: string,
): { ok: true; io: SandboxFileIO } | { ok: false; error: string } {
    if (ctx.storage) {
        const storage = ctx.storage;
        const key = resolveStorageKey(ctx.storagePrefix, relPath);
        if (!key) {
            return { ok: false, error: `Path "${relPath}" escapes sandbox boundary.` };
        }
        return {
            ok: true,
            io: {
                read: () => storage.readFile(key),
                write: (content) => storage.writeFile(key, content),
            },
        };
    }

    // 兜底：无 StorageAdapter 时使用 workspaceDir 本地沙箱
    const targetPath = resolveSafeSubpath(ctx.workspaceDir, relPath);
    if (!targetPath) {
        return { ok: false, error: `Path "${relPath}" escapes workspace boundary.` };
    }
    return {
        ok: true,
        io: {
            async read() {
                try {
                    return await readFile(targetPath, "utf-8");
                } catch (error) {
                    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return null;
                    throw error;
                }
            },
            async write(content) {
                await mkdir(dirname(targetPath), { recursive: true });
                await writeFile(targetPath, content, "utf-8");
            },
        },
    };
}

async function executeSandboxTool(
    call: ToolCall,
    ctx: { storage?: TdaiStorageAdapter; storagePrefix: string; workspaceDir: string },
): Promise<{ text: string; isError: boolean }> {
    const args = (call.arguments ?? {}) as Record<string, unknown>;
    const relPath = typeof args.path === "string" ? args.path : "";
    const resolved = resolveSandboxFileIO(ctx, relPath);
    if (!resolved.ok) {
        return { text: JSON.stringify({ error: resolved.error }), isError: true };
    }

    try {
        if (call.name === "read") {
            const content = await resolved.io.read();
            if (content === null) {
                return { text: JSON.stringify({ error: `File not found: ${relPath}` }), isError: true };
            }
            return { text: content, isError: false };
        }
        if (call.name === "write") {
            const content = typeof args.content === "string" ? args.content : "";
            await resolved.io.write(content);
            return { text: JSON.stringify({ success: true }), isError: false };
        }
        if (call.name === "edit") {
            const edits = Array.isArray(args.edits) ? (args.edits as Array<{ oldText?: unknown; newText?: unknown }>) : [];
            if (edits.length === 0) {
                return { text: JSON.stringify({ error: "edits array cannot be empty." }), isError: true };
            }
            const existing = await resolved.io.read();
            if (existing === null) {
                return { text: JSON.stringify({ error: `File not found: ${relPath}` }), isError: true };
            }
            let content = existing;
            for (const item of edits) {
                const oldText = typeof item?.oldText === "string" ? item.oldText : "";
                const newText = typeof item?.newText === "string" ? item.newText : "";
                if (!oldText) {
                    return { text: JSON.stringify({ error: "oldText cannot be empty." }), isError: true };
                }
                if (!content.includes(oldText)) {
                    return { text: JSON.stringify({ error: `oldText not found in "${relPath}"` }), isError: true };
                }
                content = content.replace(oldText, () => newText);
            }
            await resolved.io.write(content);
            return { text: JSON.stringify({ success: true }), isError: false };
        }
        return { text: JSON.stringify({ error: `Unknown tool: ${call.name}` }), isError: true };
    } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        return { text: JSON.stringify({ error: msg }), isError: true };
    }
}

/** 解析本次记忆任务使用的模型（显式配置 memoryModel > 当前会话模型 > runnerModelRef > 系统默认）。 */
export async function resolveTargetMemoryModel(
    deps: MemoryRunnerDeps,
    runnerModelRef?: string,
): Promise<ResolvedModel> {
    const resolveImpl = deps.resolveModelImpl ?? (async (input: Record<string, unknown>) => (await getMemoryContext().models.resolveModel(input)) as ResolvedModel | undefined);
    const configuredRaw = deps.getConfiguredMemoryModel ? deps.getConfiguredMemoryModel() : readMemoryConfig().memoryModel;
    const explicit = parseModelRef(configuredRaw);

    if (explicit) {
        const resolved = await resolveImpl({ provider: explicit.provider, model: explicit.model });
        if (!resolved) {
            throw new Error(`指定的记忆模型不可用或缺少凭据：${explicit.provider}/${explicit.model}`);
        }
        if (resolved.type !== "chat") {
            throw new Error(`指定的记忆模型不是对话模型：${explicit.provider}/${explicit.model}`);
        }
        return resolved;
    }

    const sessionRef = deps.getSessionModel();
    if (sessionRef?.provider && sessionRef?.modelId) {
        const fromSession = await resolveImpl({ provider: sessionRef.provider, model: sessionRef.modelId });
        if (fromSession && fromSession.type === "chat") {
            return fromSession;
        }
    }

    const runnerRef = parseModelRef(runnerModelRef);
    if (runnerRef) {
        const fromRunner = await resolveImpl({ provider: runnerRef.provider, model: runnerRef.model });
        if (fromRunner && fromRunner.type === "chat") {
            return fromRunner;
        }
    }

    const fallback = await resolveImpl({});
    if (!fallback || fallback.type !== "chat") {
        throw new Error("未找到可用的记忆提取模型（请检查模型凭据或在记忆扩展设置中指定模型）");
    }
    return fallback;
}

function resolveLightThinkingLevel(model: Model<Api>): string {
    if (!model.reasoning) return "off";
    try {
        return clampThinkingLevel(model, "low");
    } catch {
        return getMemoryContext().models.resolveDefaultThinkingLevel(model.provider, model.id);
    }
}

function buildCombinedSignal(timeoutMs: number, external?: AbortSignal): AbortSignal {
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    return external ? AbortSignal.any([timeoutSignal, external]) : timeoutSignal;
}

/**
 * 硬超时包装：底层流静默挂死时 AbortSignal 软超时可能永不 settle（实证教训见 direct-call.ts），
 * L2/L3 后台任务必须用 Promise.race 强制落定，防止管线任务永久悬挂。
 */
async function withHardTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} 硬超时（${Math.round(timeoutMs / 1000)}s，底层调用未响应中断）`)), timeoutMs);
    });
    try {
        return await Promise.race([promise, deadline]);
    } finally {
        clearTimeout(timer);
    }
}

/** 使用 pi-ai completeSimple 运行带沙箱 read/write/edit 的多步工具循环（供 L2/L3 使用）。 */
async function runWithSandboxTools(
    resolved: ResolvedModel,
    params: TdaiLLMRunParams,
): Promise<string> {
    const chatModel = resolved.model as Model<Api>;
    const thinkingLevel = resolveLightThinkingLevel(chatModel);
    const directModel = (await getMemoryContext().models.resolveDirectCallModel({ model: chatModel, thinkingLevel })) as Model<Api>;
    const timeoutMs = params.timeoutMs ?? DEFAULT_LLM_TIMEOUT_MS;
    const maxTokens = params.maxTokens ?? DEFAULT_MAX_TOKENS;
    const deadlineAt = Date.now() + timeoutMs;
    const signal = buildCombinedSignal(timeoutMs, params.abortSignal);

    const messages: Message[] = [
        {
            role: "user",
            content: params.prompt,
            timestamp: Date.now(),
        },
    ];

    const workspaceDir = params.workspaceDir ?? process.cwd();
    const storagePrefix = params.storagePrefix ?? "";
    let lastText = "";

    for (let step = 0; step < MAX_TOOL_STEPS; step += 1) {
        const remainingMs = deadlineAt - Date.now();
        if (remainingMs <= 0) {
            throw new Error(`Memory LLM 工具循环调用 (taskId=${params.taskId}) 硬超时（${Math.round(timeoutMs / 1000)}s，已超出总时限）`);
        }

        const aiContext: AiContext = {
            systemPrompt: params.systemPrompt || "You are a memory management assistant.",
            messages,
            tools: SANDBOX_TOOLS,
        };

        const assistant: AssistantMessage = await withHardTimeout(
            resolved.models.completeSimple(directModel, aiContext, {
                maxTokens,
                signal,
                reasoning: (thinkingLevel !== "off" ? thinkingLevel : undefined) as ThinkingLevel | undefined,
            }),
            remainingMs,
            `Memory LLM 工具循环调用 (taskId=${params.taskId})`,
        );

        if (assistant.stopReason === "error") {
            throw new Error(assistant.errorMessage || `Memory LLM tool call failed (taskId=${params.taskId})`);
        }
        if (assistant.stopReason === "aborted") {
            throw new Error(`Memory LLM call aborted (taskId=${params.taskId})`);
        }

        lastText = contentText(assistant.content).trim();
        const toolCalls = assistant.content.filter((block): block is ToolCall => block.type === "toolCall");
        if (toolCalls.length === 0) {
            return lastText;
        }

        messages.push(assistant);

        for (const call of toolCalls) {
            const outcome = await executeSandboxTool(call, {
                storage: params.storage,
                storagePrefix,
                workspaceDir,
            });
            const toolResult: ToolResultMessage = {
                role: "toolResult",
                toolCallId: call.id,
                toolName: call.name,
                content: [{ type: "text", text: outcome.text }],
                isError: outcome.isError,
                timestamp: Date.now(),
            };
            messages.push(toolResult);
        }
    }

    getMemoryContext().log.warn(`[memory][llm-runner] taskId=${params.taskId} 达到最大工具轮次上限（${MAX_TOOL_STEPS}）`);
    return lastText;
}

/** 创建适配 seedagent pi-ai 体系的 TdaiLLMRunnerFactory。 */
export function createSeedMemoryRunnerFactory(deps: MemoryRunnerDeps): TdaiLLMRunnerFactory {
    const directCallImpl: DirectCallFn = deps.directCallImpl ?? (async (resolved, input) => {
        return (await getMemoryContext().models.directCall(resolved, input as unknown as Record<string, unknown>)) as { text: string };
    });

    return {
        createRunner(opts?: TdaiLLMRunnerCreateOptions): TdaiLLMRunner {
            const enableTools = opts?.enableTools === true;
            const runnerModelRef = opts?.modelRef;

            return {
                async run(params: TdaiLLMRunParams): Promise<string> {
                    const resolved = await resolveTargetMemoryModel(deps, runnerModelRef);

                    if (!enableTools) {
                        const chatModel = resolved.model as Model<Api>;
                        const thinkingLevel = resolveLightThinkingLevel(chatModel);
                        const result = await directCallImpl(resolved, {
                            systemPrompt: params.systemPrompt,
                            prompt: params.prompt,
                            thinkingLevel,
                            timeoutMs: params.timeoutMs ?? DEFAULT_LLM_TIMEOUT_MS,
                            signal: params.abortSignal,
                        });
                        return result.text.trim();
                    }

                    return runWithSandboxTools(resolved, params);
                },
            };
        },
    };
}
