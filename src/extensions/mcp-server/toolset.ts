/**
 * 实时装配当前权限允许的 MCP 工具集。
 *
 * 直接复用：
 * - pi-durable 官方工具：read（含 sharedImagesProcessor）、write、edit、bash、powershell
 * - seedagent 自研工具：ls、find、grep
 * - 补充工具：list_roots、move_path、delete_path、list_agents、ask_agent
 * - 本地批量脚本工具：codemode（包装上述已启用的子集工具）
 *
 * 所有文件/命令类工具均受 GuardedExecutionEnv + 调用前路径守卫双重约束。
 */
import {
    createBashTool,
    createEditTool,
    createPowerShellTool,
    createReadTool,
    createWriteTool,
} from "@earendil-works/pi-durable/tools";
import { getMcpServerContext } from "./ctx.js";
import { MAX_SHELL_TIMEOUT_SEC, type McpServerConfig, type ResolvedRoot } from "./config.js";
import { adaptPiTool, type McpToolCallContext, type McpToolDefinition } from "./tool-adapter.js";
import {
    createAskAgentTool,
    createDeletePathTool,
    createListAgentsTool,
    createListRootsTool,
    createMovePathTool,
} from "./extra-tools.js";
import { createMcpCodemodeTool } from "./codemode-tool.js";
import { wrapGuardedFind, wrapGuardedGrep, wrapGuardedLs } from "./guarded-search.js";

/** 给 shell schema 在校验前补充可选 cwd 字段，让 validateToolArguments 同步校验 cwd 类型。 */
function withOptionalCwdSchema(schema: Record<string, unknown>): Record<string, unknown> {
    const properties = {
        ...((schema.properties as Record<string, unknown> | undefined) ?? {}),
        cwd: {
            type: "string",
            description: "Optional working directory within authorized roots (defaults to the first authorized root)",
        },
    };
    return {
        ...schema,
        properties,
    };
}

/** 补齐并钳位 shell 工具 timeout，避免未传 timeout 时 pi-durable 超时报错出现 "undefined seconds"。 */
function normalizeShellArgs(args: Record<string, unknown>, ctx: McpToolCallContext): Record<string, unknown> {
    const rawTimeout = typeof args.timeout === "number" && Number.isFinite(args.timeout)
        ? args.timeout
        : ctx.config.defaultShellTimeoutSec;
    const clampedTimeout = Math.min(MAX_SHELL_TIMEOUT_SEC, Math.max(1, Math.round(rawTimeout)));
    return { ...args, timeout: clampedTimeout };
}

/** 为本次 shell 调用派生隔离 cwd 与私有可信 spill 身份的 GuardedExecutionEnv（不变异共享 ctx.env，防并发竞态）。 */
function deriveShellEnv(args: Record<string, unknown>, ctx: McpToolCallContext) {
    if (!ctx.env) return undefined;
    const requestedCwd =
        typeof args.cwd === "string" && args.cwd.trim() !== "" ? args.cwd : ctx.env.cwd;
    return ctx.env.withCwd(requestedCwd);
}

export interface BuiltToolset {
    /** 暴露给 MCP 客户端的全部工具（含 codemode）。 */
    readonly tools: McpToolDefinition[];
    /** codemode 脚本内可调用的工具子集（排除 codemode 自身防递归）。 */
    readonly codemodeCallable: McpToolDefinition[];
}

/**
 * 按 6 个权限位签名缓存 BuiltToolset（最多 2^6 = 64 项）：
 * 工具定义不持有单次请求的 roots/config 引用（均在 execute(args, ctx) 时动态传入），
 * 缓存后避免每次 tools/list 与 tools/call 重复 await sharedImagesProcessor() 及深拷贝 schema。
 */
const toolsetCache = new Map<string, Promise<BuiltToolset>>();

function permissionCacheKey(perms: McpServerConfig["permissions"]): string {
    return [
        perms.allowRead ? "1" : "0",
        perms.allowWrite ? "1" : "0",
        perms.allowDelete ? "1" : "0",
        perms.allowShell ? "1" : "0",
        perms.allowCodemode ? "1" : "0",
        perms.allowAgents ? "1" : "0",
    ].join("");
}

export async function buildMcpToolset(config: McpServerConfig, _roots: readonly ResolvedRoot[]): Promise<BuiltToolset> {
    const key = permissionCacheKey(config.permissions);
    const cached = toolsetCache.get(key);
    if (cached) return cached;

    const pending = buildMcpToolsetUncached(config).catch((err) => {
        toolsetCache.delete(key);
        throw err;
    });
    toolsetCache.set(key, pending);
    return pending;
}

async function buildMcpToolsetUncached(config: McpServerConfig): Promise<BuiltToolset> {
    const perms = config.permissions;
    const baseTools: McpToolDefinition[] = [];

    // 1. 读/列/搜索工具（allowRead）
    if (perms.allowRead) {
        baseTools.push(createListRootsTool());

        const { builtinTools, media } = getMcpServerContext().host;
        const images = (await media.getImagesProcessor()) as any;
        baseTools.push(
            adaptPiTool(builtinTools.withDocumentRead(createReadTool({ images })), {
                annotations: {
                    title: "Read File",
                    readOnlyHint: true,
                    destructiveHint: false,
                    idempotentHint: true,
                    openWorldHint: false,
                },
            }),
        );

        baseTools.push(
            wrapGuardedLs(
                adaptPiTool(builtinTools.ls.tool, {
                    annotations: {
                        title: "List Directory",
                        readOnlyHint: true,
                        destructiveHint: false,
                        idempotentHint: true,
                        openWorldHint: false,
                    },
                }),
            ),
        );

        baseTools.push(
            wrapGuardedFind(
                adaptPiTool(builtinTools.find.tool, {
                    annotations: {
                        title: "Find Files (Glob)",
                        readOnlyHint: true,
                        destructiveHint: false,
                        idempotentHint: true,
                        openWorldHint: false,
                    },
                }),
            ),
        );

        baseTools.push(
            wrapGuardedGrep(
                adaptPiTool(builtinTools.grep.tool, {
                    annotations: {
                        title: "Search File Contents (Ripgrep)",
                        readOnlyHint: true,
                        destructiveHint: false,
                        idempotentHint: true,
                        openWorldHint: false,
                    },
                }),
            ),
        );
    }

    // 2. 写/改工具（allowWrite；edit 需先读原文件，仅在 allowRead 同时开启时注册）
    if (perms.allowWrite) {
        baseTools.push(
            adaptPiTool(createWriteTool(), {
                annotations: {
                    title: "Write File",
                    readOnlyHint: false,
                    destructiveHint: true,
                    idempotentHint: true,
                    openWorldHint: false,
                },
            }),
        );

        if (perms.allowRead) {
            baseTools.push(
                adaptPiTool(createEditTool(), {
                    annotations: {
                        title: "Edit File",
                        readOnlyHint: false,
                        destructiveHint: true,
                        idempotentHint: false,
                        openWorldHint: false,
                    },
                }),
            );
        }

        baseTools.push(createMovePathTool());
    }

    // 3. 删除工具（allowDelete）
    if (perms.allowDelete) {
        baseTools.push(createDeletePathTool());
    }

    // 4. 命令执行工具（allowShell）
    if (perms.allowShell) {
        baseTools.push(
            adaptPiTool(createBashTool(), {
                retain: "tail",
                schemaTransform: withOptionalCwdSchema,
                preflight: normalizeShellArgs,
                envTransform: deriveShellEnv,
                annotations: {
                    title: "Execute Bash Command",
                    readOnlyHint: false,
                    destructiveHint: true,
                    idempotentHint: false,
                    openWorldHint: true,
                },
            }),
        );

        if (process.platform === "win32") {
            baseTools.push(
                adaptPiTool(createPowerShellTool(), {
                    retain: "tail",
                    schemaTransform: withOptionalCwdSchema,
                    preflight: normalizeShellArgs,
                    envTransform: deriveShellEnv,
                    annotations: {
                        title: "Execute PowerShell Command",
                        readOnlyHint: false,
                        destructiveHint: true,
                        idempotentHint: false,
                        openWorldHint: true,
                    },
                }),
            );
        }
    }

    // 5. 跨 Agent 编排工具（allowAgents）
    if (perms.allowAgents) {
        baseTools.push(createListAgentsTool());
        baseTools.push(createAskAgentTool());
    }

    const tools: McpToolDefinition[] = [...baseTools];

    // 6. 本地 QuickJS 批量脚本工具（allowCodemode）：仅在有至少 1 个底层工具可用时挂载
    if (perms.allowCodemode && baseTools.length > 0) {
        tools.push(createMcpCodemodeTool(baseTools));
    }

    return { tools, codemodeCallable: baseTools };
}
