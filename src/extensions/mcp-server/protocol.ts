/**
 * 无状态 Streamable HTTP MCP 服务端协议层（JSON-RPC 2.0）。
 *
 * 兼容：
 * - MCP 2026-07-28 / 2025-11-25（无状态直调）与 2025-06-18 / 2025-03-26（带 initialize 握手）
 * - 单条 JSON-RPC 对象与 JSON-RPC Batch 数组
 * - application/json 与 text/event-stream 响应协商
 * - initialize.instructions 自动注入授权根目录清单、AGENTS.md（若开启）与 codemode 签名提示
 */
import { closeSync, constants as fsConstants, fstatSync, lstatSync, openSync, readSync } from "node:fs";
import { join } from "node:path";
import type { Context } from "hono";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { getMcpServerContext } from "./ctx.js";
import type { McpServerConfig, ResolvedRoot } from "./config.js";
import { resolveEffectiveRoots } from "./config.js";
import { resolveAllowedPath } from "./path-guard.js";
import { GuardedExecutionEnv } from "./guarded-env.js";
import { buildMcpToolset, type BuiltToolset } from "./toolset.js";
import { renderCodemodeToolHints } from "./codemode-tool.js";
import { mcpAuditLog, redactSecrets, type McpAuditEntry } from "./audit.js";

const SERVER_NAME = "seedagent-mcp-server";
const SERVER_VERSION = "1.0.0";
const SUPPORTED_PROTOCOL_VERSIONS = [
    "2026-07-28",
    "2025-11-25",
    "2025-06-18",
    "2025-03-26",
    "2024-11-05",
] as const;
const DEFAULT_PROTOCOL_VERSION = "2025-11-25";
const MAX_AGENTS_MD_CHARS = 8_000;
const MAX_BATCH_SIZE = 50;
const MAX_BATCH_DEADLINE_MS = 5 * 60 * 1000; // 单次 HTTP batch 请求总预算上限 5 分钟
/** 禁止在 JSON-RPC batch 中批量堆叠长耗时跨 Agent 编排调用，避免单 HTTP 连接被长期占满。 */
const BATCH_DISALLOWED_TOOLS = new Set(["ask_agent"]);
/** 单次 batch 中重型执行工具（codemode / bash / powershell）的调用上限。 */
const BATCH_HEAVY_TOOLS = new Set(["codemode", "bash", "powershell"]);
const MAX_HEAVY_TOOLS_PER_BATCH = 5;

interface JsonRpcRequest {
    jsonrpc?: string;
    id?: string | number | null;
    method?: string;
    params?: Record<string, unknown>;
}

interface JsonRpcResponse {
    jsonrpc: "2.0";
    id: string | number | null;
    result?: unknown;
    error?: {
        code: number;
        message: string;
        data?: unknown;
    };
}

function okResponse(id: string | number | null, result: unknown): JsonRpcResponse {
    return { jsonrpc: "2.0", id, result };
}

function errResponse(id: string | number | null, code: number, message: string, data?: unknown): JsonRpcResponse {
    return {
        jsonrpc: "2.0",
        id,
        error: { code, message, ...(data !== undefined ? { data } : {}) },
    };
}

function negotiateProtocolVersion(requested: unknown): string {
    if (typeof requested === "string" && (SUPPORTED_PROTOCOL_VERSIONS as readonly string[]).includes(requested)) {
        return requested;
    }
    return DEFAULT_PROTOCOL_VERSION;
}

/** 安全读取单根目录下的 AGENTS.md：必须经过路径守卫 + 拒符号链接（POSIX O_NOFOLLOW）+ 字节封顶。 */
function readRootAgentsMdSafely(root: ResolvedRoot, maxChars: number): string | null {
    const candidate = join(root.path, "AGENTS.md");
    try {
        const checked = resolveAllowedPath(candidate, [root], {
            defaultRoot: root,
            allowRootSelf: false,
        });
        const lst = lstatSync(checked.absPath);
        if (lst.isSymbolicLink() || !lst.isFile()) return null;

        const flags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0);
        const fd = openSync(checked.absPath, flags);
        try {
            const fst = fstatSync(fd);
            if (!fst.isFile()) return null;
            const maxBytes = Math.min(fst.size, maxChars * 4 + 64);
            if (maxBytes <= 0) return null;
            const buf = Buffer.allocUnsafe(maxBytes);
            const bytesRead = readSync(fd, buf, 0, maxBytes, 0);
            const raw = buf.subarray(0, bytesRead).toString("utf8").trim();
            if (!raw) return null;
            return raw.length > maxChars ? `${raw.slice(0, maxChars)}\n...(truncated)` : raw;
        } finally {
            closeSync(fd);
        }
    } catch {
        return null;
    }
}

/** 生成 MCP initialize.instructions：白名单根目录 + AGENTS.md + codemode 提示。 */
export function buildServerInstructions(
    config: McpServerConfig,
    roots: readonly ResolvedRoot[],
    toolset: BuiltToolset,
): string {
    const lines: string[] = [];
    lines.push("You are connected to a guarded SeedAgent Local MCP Server.");

    if (roots.length === 0) {
        lines.push("Currently NO local directories are authorized. Ask the user to add allowed directories or agent workspaces in SeedAgent mcp-server settings.");
    } else {
        lines.push(`Authorized local roots (default root is #1: ${roots[0]!.path}):`);
        for (const root of roots) {
            lines.push(`- [${root.id}] ${root.label}: ${root.path}`);
        }
        lines.push("All file tool paths are strictly confined to these roots (symlinks and path traversal are blocked). If shell execution is enabled, its initial cwd is confined to these roots with sensitive host env vars stripped, though OS commands are not container-sandboxed.");
    }

    const enabledPerms = Object.entries(config.permissions)
        .filter(([, enabled]) => enabled)
        .map(([key]) => key);
    lines.push(`Enabled capabilities: ${enabledPerms.length > 0 ? enabledPerms.join(", ") : "none"}.`);

    if (config.permissions.allowCodemode && toolset.codemodeCallable.length > 0) {
        const hints = renderCodemodeToolHints(toolset.codemodeCallable);
        if (hints) {
            lines.push("");
            lines.push("Tip: Use the `codemode` tool to batch multiple local tool calls in one round trip via QuickJS (`await tools.<name>(args)`):");
            lines.push(hints);
        }
    }

    // 仅在 allowRead 与 includeAgentsMd 同时开启时读取 AGENTS.md
    if (config.permissions.allowRead && config.includeAgentsMd && roots.length > 0) {
        let budget = MAX_AGENTS_MD_CHARS;
        for (const root of roots) {
            if (budget <= 0) break;
            const snippet = readRootAgentsMdSafely(root, budget);
            if (!snippet) continue;
            budget -= snippet.length;
            lines.push("");
            lines.push(`--- Project instructions (${root.label} / AGENTS.md) ---`);
            lines.push(snippet);
        }
    }

    return lines.join("\n");
}

/** 校验 JSON-RPC 2.0 id 合法性（允许 undefined 表示通知，或 string / 有限 number / null）。 */
function isValidRpcId(id: unknown): id is string | number | null | undefined {
    if (id === undefined || id === null || typeof id === "string") return true;
    return typeof id === "number" && Number.isFinite(id);
}

/** 单次 HTTP 请求（含最多 50 项的 JSON-RPC Batch）内共享的 roots / toolset 懒缓存。
 * 同一请求内 config 快照只读、任何工具均不可修改 roots 清单；首次按需计算并缓存，
 * 避免 Batch 中每条子请求重复执行多路同步 statSync/realpathSync 与工具集解析。
 */
export interface RpcExecutionCache {
    getRoots: () => ResolvedRoot[];
    getToolset: () => Promise<BuiltToolset>;
}

export function createRpcExecutionCache(config: McpServerConfig): RpcExecutionCache {
    let cachedRoots: ResolvedRoot[] | undefined;
    let cachedToolset: Promise<BuiltToolset> | undefined;
    const getRoots = (): ResolvedRoot[] => {
        if (cachedRoots === undefined) {
            cachedRoots = resolveEffectiveRoots(config);
        }
        return cachedRoots;
    };
    const getToolset = (): Promise<BuiltToolset> => {
        if (cachedToolset === undefined) {
            const pending = buildMcpToolset(config, getRoots()).catch((err) => {
                // 引用相等守卫：仅当缓存仍指向本次失败的 pending Promise 时才清空，
                // 避免滞后的旧拒绝覆盖已重建的新缓存。
                if (cachedToolset === pending) cachedToolset = undefined;
                throw err;
            });
            cachedToolset = pending;
        }
        return cachedToolset;
    };
    return { getRoots, getToolset };
}

async function handleSingleRpc(
    req: JsonRpcRequest,
    config: McpServerConfig,
    authKind: McpAuditEntry["authKind"],
    cache: RpcExecutionCache,
    signal?: AbortSignal,
    batchState?: { heavyToolCalls: number },
): Promise<JsonRpcResponse | null> {
    if (!req || typeof req !== "object" || Array.isArray(req)) {
        return errResponse(null, -32600, "Invalid Request: expected JSON-RPC object");
    }
    if (!isValidRpcId(req.id)) {
        return errResponse(null, -32600, "Invalid Request: id must be string, finite number, or null");
    }
    if (req.jsonrpc !== "2.0") {
        return errResponse(req.id ?? null, -32600, 'Invalid Request: jsonrpc must be "2.0"');
    }
    if (typeof req.method !== "string" || req.method.trim() === "") {
        return errResponse(req.id ?? null, -32600, "Invalid Request: missing method");
    }

    const isNotification = req.id === undefined;
    const id = req.id ?? null;
    const method = req.method;
    const params = req.params && typeof req.params === "object" ? req.params : {};

    // Notifications（无 id）按 JSON-RPC 2.0 不返回响应体
    if (isNotification) {
        return null;
    }

    switch (method) {
        case "initialize": {
            const protocolVersion = negotiateProtocolVersion(params.protocolVersion);
            const roots = cache.getRoots();
            const toolset = await cache.getToolset();
            const instructions = buildServerInstructions(config, roots, toolset);
            return okResponse(id, {
                protocolVersion,
                capabilities: {
                    tools: { listChanged: false },
                },
                serverInfo: {
                    name: SERVER_NAME,
                    version: SERVER_VERSION,
                },
                instructions,
            });
        }

        case "ping": {
            return okResponse(id, {});
        }

        case "tools/list": {
            const toolset = await cache.getToolset();
            return okResponse(id, {
                tools: toolset.tools.map((t) => ({
                    name: t.name,
                    description: t.description,
                    inputSchema: t.inputSchema,
                    ...(t.annotations ? { annotations: t.annotations } : {}),
                })),
            });
        }

        case "tools/call": {
            const toolName = typeof params.name === "string" ? params.name : "";
            const rawArgs =
                params.arguments && typeof params.arguments === "object" && !Array.isArray(params.arguments)
                    ? (params.arguments as Record<string, unknown>)
                    : {};
            if (!toolName) {
                return errResponse(id, -32602, "Invalid params: tools/call requires string `name`");
            }
            if (batchState) {
                if (BATCH_DISALLOWED_TOOLS.has(toolName)) {
                    return errResponse(
                        id,
                        -32600,
                        `Tool "${toolName}" is not allowed inside a JSON-RPC batch; invoke it as a single request`,
                    );
                }
                if (BATCH_HEAVY_TOOLS.has(toolName)) {
                    batchState.heavyToolCalls += 1;
                    if (batchState.heavyToolCalls > MAX_HEAVY_TOOLS_PER_BATCH) {
                        return errResponse(
                            id,
                            -32600,
                            `Batch exceeds maximum heavy tool calls (${MAX_HEAVY_TOOLS_PER_BATCH} per batch for codemode/bash/powershell)`,
                        );
                    }
                }
            }

            const roots = cache.getRoots();
            const toolset = await cache.getToolset();
            const tool = toolset.tools.find((t) => t.name === toolName);
            if (!tool) {
                mcpAuditLog.record({
                    tool: toolName,
                    args: rawArgs,
                    ok: false,
                    durationMs: 0,
                    error: "Tool not found or disabled",
                    authKind,
                });
                return errResponse(id, -32602, `Unknown or disabled tool: ${toolName}`);
            }

            const defaultRoot = roots[0];
            const env = defaultRoot
                ? new GuardedExecutionEnv({
                      roots,
                      defaultRoot,
                      permissions: config.permissions,
                      defaultShellTimeoutSec: config.defaultShellTimeoutSec,
                  })
                : undefined;

            const started = Date.now();
            try {
                const res = await tool.execute(rawArgs, {
                    config,
                    roots,
                    defaultRoot,
                    env,
                    signal,
                    authKind,
                });
                const durationMs = Date.now() - started;
                const errorText = res.isError
                    ? res.content
                          .filter((b): b is { type: "text"; text: string } => b.type === "text")
                          .map((b) => b.text)
                          .join("\n")
                    : undefined;
                mcpAuditLog.record({
                    tool: toolName,
                    args: rawArgs,
                    ok: !res.isError,
                    durationMs,
                    ...(errorText ? { error: errorText } : {}),
                    authKind,
                });
                getMcpServerContext().log.info(
                    `[mcp-server] tools/call ${toolName} (${authKind}) ${res.isError ? "ERROR" : "OK"} in ${durationMs}ms`,
                );
                return okResponse(id, {
                    content: res.content,
                    ...(res.isError ? { isError: true } : {}),
                });
            } catch (error) {
                const durationMs = Date.now() - started;
                const message = error instanceof Error ? error.message : String(error);
                mcpAuditLog.record({
                    tool: toolName,
                    args: rawArgs,
                    ok: false,
                    durationMs,
                    error: message,
                    authKind,
                });
                getMcpServerContext().log.warn(`[mcp-server] tools/call ${toolName} threw in ${durationMs}ms: ${redactSecrets(message, 300)}`);
                return okResponse(id, {
                    content: [{ type: "text", text: message }],
                    isError: true,
                });
            } finally {
                if (env) {
                    await env.cleanup(BACKGROUND_CONTEXT).catch(() => {});
                }
            }
        }

        // 部分客户端即使未声明 resources/prompts 能力位也会探测，返回空集避免误报错
        case "resources/list":
            return okResponse(id, { resources: [] });
        case "resources/templates/list":
            return okResponse(id, { resourceTemplates: [] });
        case "prompts/list":
            return okResponse(id, { prompts: [] });

        default:
            return errResponse(id, -32601, `Method not found: ${method}`);
    }
}

function prefersSseOnly(acceptHeader: string | undefined): boolean {
    if (!acceptHeader) return false;
    const lower = acceptHeader.toLowerCase();
    return lower.includes("text/event-stream") && !lower.includes("application/json") && !lower.includes("*/*");
}

function serializeProtocolResponse(
    c: Context,
    payload: JsonRpcResponse | JsonRpcResponse[],
    protocolVersionHeader?: string,
    status: 200 | 503 = 200,
): Response {
    // 仅回显白名单协议版本，避免把未校验的任意请求头反射进响应头
    const version = negotiateProtocolVersion(protocolVersionHeader);
    // 必须走 c.newResponse(...) 保留上游 c.header(...) 写入的 CORS 等响应头
    if (status === 200 && prefersSseOnly(c.req.header("accept"))) {
        const sse = `event: message\ndata: ${JSON.stringify(payload)}\n\n`;
        return c.newResponse(sse, 200, {
            "content-type": "text/event-stream; charset=utf-8",
            "cache-control": "no-store",
            "mcp-protocol-version": version,
        });
    }
    return c.newResponse(JSON.stringify(payload), status, {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store",
        "mcp-protocol-version": version,
    });
}

/** 处理单次 Streamable HTTP POST JSON-RPC 请求。 */
export async function handleMcpPostRequest(
    c: Context,
    config: McpServerConfig,
    authKind: McpAuditEntry["authKind"],
    options: { batchDeadlineMs?: number; shutdownSignal?: AbortSignal } = {},
): Promise<Response> {
    const reqProtoHeader = c.req.header("mcp-protocol-version");
    let body: unknown;
    try {
        body = await c.req.json();
    } catch {
        if (options.shutdownSignal?.aborted) {
            return serializeProtocolResponse(
                c,
                errResponse(null, -32000, "Server is shutting down"),
                reqProtoHeader,
                503,
            );
        }
        return serializeProtocolResponse(c, errResponse(null, -32700, "Parse error: invalid JSON body"));
    }

    if (options.shutdownSignal?.aborted) {
        const singleId =
            !Array.isArray(body) &&
            body &&
            typeof body === "object" &&
            "id" in body &&
            (body as JsonRpcRequest).id !== undefined &&
            isValidRpcId((body as JsonRpcRequest).id)
                ? ((body as JsonRpcRequest).id ?? null)
                : null;
        return serializeProtocolResponse(
            c,
            errResponse(singleId, -32000, "Server is shutting down"),
            reqProtoHeader,
            503,
        );
    }

    const reqSignal = c.req.raw.signal;
    const signal =
        reqSignal && options.shutdownSignal
            ? AbortSignal.any([reqSignal, options.shutdownSignal])
            : (options.shutdownSignal ?? reqSignal);

    const cache = createRpcExecutionCache(config);

    if (Array.isArray(body)) {
        if (body.length === 0) {
            return serializeProtocolResponse(c, errResponse(null, -32600, "Invalid Request: empty batch"));
        }
        if (body.length > MAX_BATCH_SIZE) {
            return serializeProtocolResponse(
                c,
                errResponse(null, -32600, `Invalid Request: batch size exceeds limit (${MAX_BATCH_SIZE})`),
            );
        }
        const responses: JsonRpcResponse[] = [];
        const batchDeadlineAt = Date.now() + (options.batchDeadlineMs ?? MAX_BATCH_DEADLINE_MS);
        const batchState = { heavyToolCalls: 0 };
        let deadlineExceeded = false;
        const hasNonNotification = body.some(
            (item) =>
                !item ||
                typeof item !== "object" ||
                Array.isArray(item) ||
                (item as JsonRpcRequest).id !== undefined,
        );
        for (const item of body) {
            const isNotification =
                Boolean(item && typeof item === "object" && !Array.isArray(item)) &&
                (item as JsonRpcRequest).id === undefined;
            if (signal?.aborted) {
                if (options.shutdownSignal?.aborted) {
                    if (!item || typeof item !== "object" || Array.isArray(item)) {
                        responses.push(errResponse(null, -32600, "Invalid Request: expected JSON-RPC object"));
                    } else if (!isNotification) {
                        const rawId = (item as JsonRpcRequest).id;
                        responses.push(
                            errResponse(
                                isValidRpcId(rawId) ? (rawId ?? null) : null,
                                -32000,
                                "Server is shutting down",
                            ),
                        );
                    }
                    continue;
                }
                break;
            }
            if (deadlineExceeded || Date.now() > batchDeadlineAt) {
                deadlineExceeded = true;
                // JSON-RPC 2.0 批量响应需与带 id 的请求一一对应：跳过 notification（id === undefined），为其余全部补齐超时错误
                if (!item || typeof item !== "object" || Array.isArray(item)) {
                    responses.push(errResponse(null, -32600, "Invalid Request: missing method"));
                } else if (!isNotification) {
                    const rawId = (item as JsonRpcRequest).id;
                    responses.push(
                        errResponse(
                            isValidRpcId(rawId) ? (rawId ?? null) : null,
                            -32000,
                            "Batch request exceeded maximum total execution deadline",
                        ),
                    );
                }
                continue;
            }
            const res = await handleSingleRpc(item as JsonRpcRequest, config, authKind, cache, signal, batchState);
            if (res !== null) responses.push(res);
        }
        if (responses.length === 0) {
            if (!hasNonNotification) {
                return c.body(null, 202);
            }
            if (options.shutdownSignal?.aborted) {
                return serializeProtocolResponse(
                    c,
                    errResponse(null, -32000, "Server is shutting down"),
                    reqProtoHeader,
                    503,
                );
            }
            return serializeProtocolResponse(
                c,
                errResponse(null, -32000, "Request aborted"),
                reqProtoHeader,
            );
        }
        return serializeProtocolResponse(c, responses, reqProtoHeader);
    }

    const res = await handleSingleRpc(body as JsonRpcRequest, config, authKind, cache, signal);
    if (res === null) {
        return c.body(null, 202);
    }
    const negotiated =
        (body as JsonRpcRequest)?.method === "initialize" &&
        res.result &&
        typeof (res.result as { protocolVersion?: unknown }).protocolVersion === "string"
            ? ((res.result as { protocolVersion: string }).protocolVersion)
            : reqProtoHeader;
    return serializeProtocolResponse(c, res, negotiated);
}
