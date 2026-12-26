/**
 * hooks 扩展装配：ToolTask beforeTool/afterTool + Pass A 宿主钩子
 * （session.start / prompt.submit / server.start / server.stop）+ HTTP CRUD。
 */
import type { Context } from "@earendil-works/chord/context";
import { characterEnd } from "@earendil-works/chord/output";
import {
    AgentDoc,
    defineExtension,
    hook,
    ToolTask,
    type HookApi,
    type ToolExecutionResult,
    type ToolHookCall,
} from "@earendil-works/pi-durable";
import { encodeSessionId, type ExtensionActivation, type ExtensionContext } from "@seedagent/sdk";
import { warmDetectedShells } from "../../shared/shell-detect.js";
import { dispatchHooks } from "./dispatch.js";
import { configureHookRunner, killAllRunning } from "./runner.js";
import { createHookRoutes } from "./server-routes.js";
import type { HookInput } from "./types.js";

/** tool_response 截断上限（PostToolUse，spec §5.3）。 */
const RESPONSE_MAX_BYTES = 32 * 1024;
/** error 截断上限（PostToolUseFailure）。 */
const ERROR_MAX_BYTES = 8 * 1024;

/** harness 自写错误结果的诊断码（pi-durable ToolHooks.afterTool 文档）：会话已被中止/放弃。 */
const ABORT_CODES = new Set(["aborted", "abandoned", "interrupted", "restart_limit"]);

function errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

/** output 里 type 为 text 的文本块换行拼接，图片块丢弃。
 *  保留显式守卫：structuredOutput 来源不可信，上游 contentText 直读 block.type，
 *  畸形块（null/非对象）会抛 TypeError（agy 验收 P1）。 */
function joinTextBlocks(output: readonly unknown[] | undefined): string {
    if (!output) return "";
    return output
        .filter((block): block is { type: "text"; text: string } =>
            (block as { type?: unknown })?.type === "text" && typeof (block as { text?: unknown }).text === "string")
        .map((block) => block.text)
        .join("\n");
}

/** 按 UTF-8 字节截断（不切碎多字节字符，复用上游 characterEnd）。 */
function truncateUtf8(text: string, maxBytes: number): string {
    const buf = Buffer.from(text, "utf8");
    return buf.length <= maxBytes ? text : buf.subarray(0, characterEnd(buf, maxBytes)).toString("utf8");
}

/** resolve 的返回形状（dispatch.DispatchContext.resolve 的值域）。 */
interface ResolvedDispatch {
    agentId?: string;
    sessionId?: string;
    cwd: string;
    fields: Partial<HookInput>;
}

/**
 * 构造惰性 resolve：身份/会话/目录读取缓存为单 Promise（首次调用后固定）。
 */
function makeResolve(
    ctx: ExtensionContext,
    api: HookApi,
    context: Context,
    call: ToolHookCall,
    extraFields: () => Partial<HookInput>,
): () => Promise<ResolvedDispatch> {
    let cached: Promise<ResolvedDispatch> | undefined;
    return () => cached ??= (async () => {
        const agentId = await ctx.sessions.readAgentId(api, context);
        const sessionId = agentId
            ? encodeSessionId(agentId, await ctx.sessions.resolveSessionScopeId(api, api.conversationId, context))
            : undefined;
        let cwd = (await api.snapshot(AgentDoc, api.conversationId, context) as { cwd?: string } | undefined)?.cwd?.trim();
        if (!cwd && agentId !== undefined) {
            try {
                cwd = ctx.paths.resolveExecutionCwd(ctx.agents.load(agentId)).trim();
            } catch (error) {
                throw new Error(
                    `Cannot resolve hook cwd for agent "${agentId}": ${errorMessage(error)}`,
                    { cause: error },
                );
            }
        }
        if (!cwd) {
            throw new Error(
                `Cannot resolve hook cwd for conversation ${String(api.conversationId)} (agentId=${agentId ?? "unknown"})`,
            );
        }
        return {
            agentId,
            sessionId,
            cwd,
            fields: {
                tool_name: call.name,
                tool_input: call.arguments,
                tool_use_id: call.id,
                ...extraFields(),
            },
        };
    })();
}

export function activate(ctx: ExtensionContext): ExtensionActivation {
    configureHookRunner({ getShellPath: () => ctx.config.host().shellPath });

    const extension = defineExtension({
        name: "hooks",
        hooks: [
            hook(ToolTask, {
                beforeTool: async (call: ToolHookCall, api: HookApi, context: Context) => {
                    try {
                        const reason = await dispatchHooks(ctx, {
                            event: "PreToolUse",
                            toolName: call.name,
                            resolve: makeResolve(ctx, api, context, call, () => ({})),
                            signal: context.abortSignal,
                        });
                        return reason !== undefined ? { block: reason } : undefined;
                    } catch (error) {
                        ctx.log.warn(`[hooks] PreToolUse 分发失败，放行: ${errorMessage(error)}`);
                        return undefined;
                    }
                },

                afterTool: async (call: ToolHookCall, result: ToolExecutionResult, api: HookApi, context: Context) => {
                    try {
                        const diagnostics = result.diagnostics ?? [];
                        const forceBackground = diagnostics.some((d) => d.code !== undefined && ABORT_CODES.has(d.code));
                        const isFailure = result.isError === true;

                        const extraFields = (): Partial<HookInput> => {
                            const limit = isFailure ? ERROR_MAX_BYTES : RESPONSE_MAX_BYTES;
                            let text = truncateUtf8(joinTextBlocks(result.output), limit);
                            if (isFailure && text === "") {
                                text = truncateUtf8(
                                    diagnostics.filter((d) => d.severity === "error").map((d) => d.message).join("\n"),
                                    limit,
                                );
                            }
                            if (!isFailure) {
                                return { tool_response: text };
                            }
                            let errorCode: string | undefined;
                            for (let i = diagnostics.length - 1; i >= 0; i--) {
                                if (diagnostics[i]!.code !== undefined) {
                                    errorCode = diagnostics[i]!.code;
                                    break;
                                }
                            }
                            return { error: text, ...(errorCode !== undefined ? { error_code: errorCode } : {}) };
                        };

                        await dispatchHooks(ctx, {
                            event: isFailure ? "PostToolUseFailure" : "PostToolUse",
                            toolName: call.name,
                            resolve: makeResolve(ctx, api, context, call, extraFields),
                            forceBackground,
                            signal: context.abortSignal,
                        });
                        return undefined;
                    } catch (error) {
                        ctx.log.warn(`[hooks] afterTool 分发失败: ${errorMessage(error)}`);
                        return undefined;
                    }
                },
            }),
        ],
    });

    return {
        extension,
        hooks: {
            "session.start": async (payload) => {
                await dispatchHooks(ctx, {
                    event: "SessionStart",
                    resolve: async () => ({
                        agentId: payload.agentId,
                        sessionId: payload.sessionId,
                        cwd: payload.cwd,
                        fields: {},
                    }),
                });
            },
            "prompt.submit": async (payload) => {
                await dispatchHooks(ctx, {
                    event: "UserPromptSubmit",
                    resolve: async () => {
                        let cwd: string;
                        try {
                            cwd = ctx.paths.resolveExecutionCwd(ctx.agents.load(payload.agentId)).trim();
                        } catch (error) {
                            const msg = errorMessage(error);
                            throw new Error(
                                `Cannot resolve UserPromptSubmit hook cwd for agent "${payload.agentId}": ${msg}`,
                                { cause: error },
                            );
                        }
                        if (!cwd) {
                            throw new Error(
                                `Cannot resolve UserPromptSubmit hook cwd for agent "${payload.agentId}": empty cwd`,
                            );
                        }
                        return {
                            agentId: payload.agentId,
                            sessionId: payload.sessionId,
                            cwd,
                            fields: { prompt: payload.prompt, mode: payload.mode },
                        };
                    },
                });
            },
            "server.start": async (payload) => {
                await dispatchHooks(ctx, {
                    event: "ServerStart",
                    forceBackground: true,
                    resolve: async () => ({
                        cwd: ctx.paths.rootDir,
                        fields: { port: payload.port },
                    }),
                });
            },
            "server.stop": async (payload) => {
                await dispatchHooks(ctx, {
                    event: "ServerStop",
                    forceWait: true,
                    resolve: async () => ({
                        cwd: ctx.paths.rootDir,
                        fields: { signal: payload.signal },
                    }),
                });
            },
        },
        server: {
            mountRoutes: (app, basePath) => {
                app.route(basePath, createHookRoutes(ctx));
            },
            onStart: async () => {
                await warmDetectedShells();
            },
            onStop: async () => {
                await killAllRunning();
            },
        },
    };
}
