/**
 * 补充工具集：
 * - list_roots：向外部模型声明已授权根目录、默认根与当前权限状态
 * - move_path：白名单内移动/重命名（allowWrite；覆写已有文件需同时开启 allowDelete，
 *   使用 lstatSync 禁符号链接、兼容 Windows 大小写重命名、禁止目录覆写文件、明确处理 EXDEV）
 * - delete_path：白名单内删除文件或目录，严禁删根目录自身或其祖先（allowDelete）
 * - list_agents / ask_agent：跨 Agent 编排（allowAgents，仅暴露已勾选在 allowedAgentWorkspaces 内的 Agent，
 *   强制 MCP 专属会话隔离防串话、同 Agent 并发互斥、超时中止无悬空 Promise 拒绝、兼容自动压缩）
 */
import { existsSync, lstatSync, readFileSync } from "node:fs";
import { link, mkdir, rename, rm, unlink } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { dirname, join, sep } from "node:path";
import { decodeSessionId } from "@seedagent/sdk";
import { writeFileAtomicSync } from "../../shared/atomic-write.js";
import { createSlotLimiter } from "./slot-limiter.js";
import { getMcpServerContext } from "./ctx.js";
import { isSafeAgentWorkspace, MCP_SERVER_EXTENSION_ID, normalizePathForCompare } from "./config.js";
import type { McpToolCallContext, McpToolDefinition, McpToolResult } from "./tool-adapter.js";
import { resolveAllowedPath } from "./path-guard.js";

const DEFAULT_AGENT_TIMEOUT_SEC = 120;
const MAX_AGENT_TIMEOUT_SEC = 300;
const MIN_AGENT_TIMEOUT_SEC = 5;
const MAX_TRACKED_MCP_SESSIONS = 200;
const ABORT_SETTLE_GRACE_MS = 1500;
const ABORT_LOCK_MAX_HOLD_MS = 15_000;
/** 全局并发 ask_agent 调用上限（防并发无 sessionId 请求同时拉起大量完整 Agent 会话）。 */
export const MAX_CONCURRENT_AGENT_CALLS = 3;
const AGENT_SLOT_WAIT_TIMEOUT_MS = 30_000;
const agentSlotLimiter = createSlotLimiter(MAX_CONCURRENT_AGENT_CALLS, AGENT_SLOT_WAIT_TIMEOUT_MS);

/** 正在通过 MCP ask_agent 执行中（或正在收尾中止）的 sessionId 集合（按会话粒度互斥，允许同一 Agent 的独立隔离会话并发执行）。 */
const inFlightSessions = new Set<string>();

/** 追踪由 MCP ask_agent 创建的会话 ID（仅允许续接 MCP 自身会话，防止向用户主 UI 会话注入提示词）。 */
class McpAgentSessionRegistry {
    private loaded = false;
    private sessionIds: string[] = [];

    private filePath(): string {
        return join(getMcpServerContext().paths.dataDir, "agent-sessions.json");
    }

    private ensureLoaded(): void {
        if (this.loaded) return;
        this.loaded = true;
        const fp = this.filePath();
        if (!existsSync(fp)) return;
        try {
            const parsed = JSON.parse(readFileSync(fp, "utf8")) as unknown;
            if (Array.isArray(parsed)) {
                this.sessionIds = parsed.filter((s): s is string => typeof s === "string");
            }
        } catch {
            this.sessionIds = [];
        }
    }

    private persist(): void {
        const fp = this.filePath();
        try {
            writeFileAtomicSync(fp, JSON.stringify(this.sessionIds.slice(-MAX_TRACKED_MCP_SESSIONS)), {
                dirMode: 0o700,
                mode: 0o600,
            });
        } catch {
            // 落盘失败不影响内存追踪
        }
    }

    record(sessionId: string): string[] {
        this.ensureLoaded();
        const evicted: string[] = [];
        if (!this.sessionIds.includes(sessionId)) {
            this.sessionIds.push(sessionId);
            if (this.sessionIds.length > MAX_TRACKED_MCP_SESSIONS) {
                const excess = this.sessionIds.length - MAX_TRACKED_MCP_SESSIONS;
                evicted.push(...this.sessionIds.splice(0, excess));
            }
            this.persist();
        }
        return evicted;
    }

    has(sessionId: string): boolean {
        this.ensureLoaded();
        return this.sessionIds.includes(sessionId);
    }

    clear(): void {
        this.loaded = true;
        this.sessionIds = [];
        this.persist();
    }
}

export const mcpAgentSessionRegistry = new McpAgentSessionRegistry();

function jsonText(value: unknown): string {
    return JSON.stringify(value, null, 2);
}

/** move_path 进程内路径互斥锁：按规范化键排序加锁，防止并发 move_path 竞态覆写同一目标路径。 */
const movePathLocks = new Map<string, Promise<void>>();

async function withMoveLock<T>(keys: readonly string[], fn: () => Promise<T>): Promise<T> {
    const uniqueSorted = Array.from(new Set(keys.filter(Boolean))).sort();
    const releases: Array<() => void> = [];
    try {
        for (const key of uniqueSorted) {
            const prev = movePathLocks.get(key) ?? Promise.resolve();
            let release!: () => void;
            const current = new Promise<void>((resolve) => {
                release = resolve;
            });
            const chained = prev.then(() => current);
            movePathLocks.set(key, chained);
            releases.push(() => {
                release();
                if (movePathLocks.get(key) === chained) {
                    movePathLocks.delete(key);
                }
            });
            await prev;
        }
        return await fn();
    } finally {
        for (let i = releases.length - 1; i >= 0; i--) {
            releases[i]!();
        }
    }
}

function isAuthorizedSafeAgent(agentId: string, ctx: McpToolCallContext): boolean {
    if (!ctx.config.allowedAgentWorkspaces.includes(agentId)) return false;
    if (!getMcpServerContext().agents.has(agentId)) return false;
    if (ctx.roots.some((r) => r.source === "agent" && r.agentId === agentId)) {
        return true;
    }
    return isSafeAgentWorkspace(agentId);
}

function isCaseOnlyRenameOnWin32(srcAbs: string, dstAbs: string): boolean {
    return process.platform === "win32" && srcAbs !== dstAbs && srcAbs.toLowerCase() === dstAbs.toLowerCase();
}

function isStrictSubpath(candidateAbs: string, parentAbs: string): boolean {
    const c = normalizePathForCompare(candidateAbs);
    const p = normalizePathForCompare(parentAbs);
    if (!c || !p) return false;
    if (p === "/") return c.length > 1 && c.startsWith("/");
    return c.startsWith(p + sep);
}

export function createListRootsTool(): McpToolDefinition {
    return {
        name: "list_roots",
        description:
            "List all authorized local root directories, active permissions, and host environment info. Call this first when you need to know which paths are accessible.",
        inputSchema: {
            type: "object",
            properties: {},
            additionalProperties: false,
        },
        annotations: {
            title: "List Authorized Roots",
            readOnlyHint: true,
            destructiveHint: false,
            idempotentHint: true,
            openWorldHint: false,
        },
        async execute(_args, ctx) {
            const payload = {
                platform: process.platform,
                defaultRoot: ctx.defaultRoot?.path ?? null,
                roots: ctx.roots.map((r) => ({
                    id: r.id,
                    label: r.label,
                    path: r.path,
                    source: r.source,
                    ...(r.agentId ? { agentId: r.agentId } : {}),
                })),
                permissions: ctx.config.permissions,
            };
            return {
                content: [{ type: "text", text: jsonText(payload) }],
                structuredValue: payload,
            };
        },
    };
}

export function createMovePathTool(): McpToolDefinition {
    return {
        name: "move_path",
        description:
            "Move or rename a file or directory within authorized roots. Refuses moving a root directory itself or its ancestor. Set overwrite=true to replace an existing file (requires allowDelete; directories cannot overwrite files).",
        inputSchema: {
            type: "object",
            properties: {
                source: { type: "string", description: "Source file or directory path (relative to default root or absolute within allowed roots)" },
                destination: { type: "string", description: "Destination path within allowed roots" },
                overwrite: { type: "boolean", description: "Allow replacing an existing destination file (default: false; requires allowDelete)" },
            },
            required: ["source", "destination"],
            additionalProperties: false,
        },
        annotations: {
            title: "Move or Rename Path",
            readOnlyHint: false,
            destructiveHint: true,
            idempotentHint: false,
            openWorldHint: false,
        },
        async execute(args, ctx) {
            if (!ctx.config.permissions.allowWrite) {
                return { content: [{ type: "text", text: "Write permission is disabled" }], isError: true };
            }
            const source = typeof args.source === "string" ? args.source : "";
            const destination = typeof args.destination === "string" ? args.destination : "";
            const overwrite = args.overwrite === true;
            if (!source || !destination) {
                return { content: [{ type: "text", text: "source and destination are required strings" }], isError: true };
            }

            let src;
            let dst;
            try {
                src = resolveAllowedPath(source, ctx.roots, {
                    defaultRoot: ctx.defaultRoot,
                    allowRootSelf: false,
                });
                dst = resolveAllowedPath(destination, ctx.roots, {
                    defaultRoot: ctx.defaultRoot,
                    allowRootSelf: false,
                });
            } catch (error) {
                const message = error instanceof Error ? error.message : String(error);
                return { content: [{ type: "text", text: message }], isError: true };
            }

            // Windows 仅改大小写重命名（如 foo.txt -> Foo.txt）：源和目标指向同一文件，直接 rename
            const caseOnlyWin32 = isCaseOnlyRenameOnWin32(src.absPath, dst.absPath);
            const lockKeys = [normalizePathForCompare(src.absPath), normalizePathForCompare(dst.absPath)];
            const outcome = await withMoveLock(lockKeys, async (): Promise<McpToolResult> => {
                let srcStat;
                try {
                    srcStat = lstatSync(src.absPath);
                } catch {
                    return { content: [{ type: "text", text: `Source path not found: ${source}` }], isError: true };
                }
                if (srcStat.isSymbolicLink()) {
                    return { content: [{ type: "text", text: `Symlinks are not allowed: ${source}` }], isError: true };
                }

                if (src.absPath === dst.absPath) {
                    const payload = { source: src.absPath, destination: dst.absPath };
                    return {
                        content: [{ type: "text", text: `No-op: source and destination are identical (${src.absPath})` }],
                        structuredValue: payload,
                    };
                }

                // 禁止将目录移动到其自身子目录之下（必须在 mkdir(dstParent) 之前拦截，避免残留空目录）
                if (srcStat.isDirectory() && isStrictSubpath(dst.absPath, src.absPath)) {
                    return {
                        content: [
                            {
                                type: "text",
                                text: `Cannot move a directory into itself or its subdirectory: ${source} -> ${destination}`,
                            },
                        ],
                        isError: true,
                    };
                }

                const validateDestination = ():
                    | { ok: true; dstExists: boolean }
                    | { ok: false; result: McpToolResult } => {
                    if (caseOnlyWin32) return { ok: true, dstExists: false };
                    let dstStat: ReturnType<typeof lstatSync> | undefined;
                    try {
                        dstStat = lstatSync(dst.absPath);
                    } catch {
                        dstStat = undefined;
                    }
                    if (!dstStat) return { ok: true, dstExists: false };
                    if (dstStat.isSymbolicLink()) {
                        return {
                            ok: false,
                            result: {
                                content: [{ type: "text", text: `Symlinks are not allowed at destination: ${destination}` }],
                                isError: true,
                            },
                        };
                    }
                    if (!overwrite) {
                        return {
                            ok: false,
                            result: {
                                content: [
                                    {
                                        type: "text",
                                        text: `Destination already exists: ${destination} (pass overwrite=true to replace)`,
                                    },
                                ],
                                isError: true,
                            },
                        };
                    }
                    if (!ctx.config.permissions.allowDelete) {
                        return {
                            ok: false,
                            result: {
                                content: [
                                    {
                                        type: "text",
                                        text: "Overwriting an existing destination requires allowDelete permission",
                                    },
                                ],
                                isError: true,
                            },
                        };
                    }
                    if (dstStat.isDirectory()) {
                        return {
                            ok: false,
                            result: {
                                content: [{ type: "text", text: `Cannot overwrite existing directory: ${destination}` }],
                                isError: true,
                            },
                        };
                    }
                    if (srcStat.isDirectory()) {
                        return {
                            ok: false,
                            result: {
                                content: [
                                    {
                                        type: "text",
                                        text: `Cannot overwrite existing file with a directory: ${destination}`,
                                    },
                                ],
                                isError: true,
                            },
                        };
                    }
                    return { ok: true, dstExists: true };
                };

                const preCheck = validateDestination();
                if (!preCheck.ok) return preCheck.result;

                const dstParent = dirname(dst.absPath);
                if (!existsSync(dstParent)) {
                    await mkdir(dstParent, { recursive: true });
                }

                // mkdir 后再次校验目标状态（在路径锁内防外部进程竞态创建）
                const postCheck = validateDestination();
                if (!postCheck.ok) return postCheck.result;
                const dstExists = postCheck.dstExists;

                try {
                    if (srcStat.isFile() && !overwrite && !caseOnlyWin32 && process.platform !== "win32") {
                        // POSIX 非覆写普通文件：使用原子 link(2)（目标已存在时原子报 EEXIST）+ unlink(2)，仅 EXDEV 回退 rename
                        let linked = false;
                        try {
                            await link(src.absPath, dst.absPath);
                            linked = true;
                        } catch (linkErr: unknown) {
                            const linkCode = (linkErr as { code?: string } | null)?.code;
                            if (linkCode === "EEXIST") {
                                return {
                                    content: [
                                        {
                                            type: "text",
                                            text: `Destination already exists: ${destination} (pass overwrite=true to replace)`,
                                        },
                                    ],
                                    isError: true,
                                };
                            }
                            if (linkCode === "EXDEV") {
                                await rename(src.absPath, dst.absPath);
                            } else {
                                throw linkErr;
                            }
                        }
                        if (linked) {
                            try {
                                await unlink(src.absPath);
                            } catch (unlinkErr) {
                                await unlink(dst.absPath).catch(() => {});
                                throw unlinkErr;
                            }
                        }
                    } else if (dstExists && !caseOnlyWin32) {
                        // 优先尝试原子 rename；仅在目标平台因已存在/权限拒绝覆盖时采用同目录备份 + 失败回滚
                        try {
                            await rename(src.absPath, dst.absPath);
                        } catch (err: unknown) {
                            const code = (err as { code?: string } | null)?.code;
                            if (code !== "EEXIST" && code !== "EPERM" && code !== "EACCES") {
                                throw err;
                            }
                            const backupPath = `${dst.absPath}.mcp-bak-${process.pid}-${Date.now()}-${randomBytes(4).toString("hex")}`;
                            await rename(dst.absPath, backupPath);
                            try {
                                await rename(src.absPath, dst.absPath);
                                await rm(backupPath, { force: true }).catch(() => {});
                            } catch (moveErr) {
                                await rename(backupPath, dst.absPath).catch(() => {});
                                throw moveErr;
                            }
                        }
                    } else {
                        await rename(src.absPath, dst.absPath);
                    }
                } catch (err: unknown) {
                    const code = (err as { code?: string } | null)?.code;
                    if (code === "EXDEV") {
                        return {
                            content: [
                                {
                                    type: "text",
                                    text: `Cross-volume/cross-device move is not supported: ${source} -> ${destination}`,
                                },
                            ],
                            isError: true,
                        };
                    }
                    const message = err instanceof Error ? err.message : String(err);
                    return { content: [{ type: "text", text: `Failed to move path: ${message}` }], isError: true };
                }

                const payload = { source: src.absPath, destination: dst.absPath };
                return {
                    content: [{ type: "text", text: `Moved ${src.absPath} -> ${dst.absPath}` }],
                    structuredValue: payload,
                };
            });
            return {
                content: outcome.content,
                ...(outcome.isError ? { isError: true } : {}),
                ...(outcome.structuredValue !== undefined ? { structuredValue: outcome.structuredValue } : {}),
            };
        },
    };
}

export function createDeletePathTool(): McpToolDefinition {
    return {
        name: "delete_path",
        description:
            "Delete a file or directory inside authorized roots. Never deletes an authorized root directory itself or its ancestor. Deleting a directory requires recursive=true.",
        inputSchema: {
            type: "object",
            properties: {
                path: { type: "string", description: "Target file or directory path within allowed roots" },
                recursive: { type: "boolean", description: "Required (true) when deleting a directory (default: false)" },
            },
            required: ["path"],
            additionalProperties: false,
        },
        annotations: {
            title: "Delete Path",
            readOnlyHint: false,
            destructiveHint: true,
            idempotentHint: false,
            openWorldHint: false,
        },
        async execute(args, ctx) {
            if (!ctx.config.permissions.allowDelete) {
                return { content: [{ type: "text", text: "Delete permission is disabled" }], isError: true };
            }
            const targetPath = typeof args.path === "string" ? args.path : "";
            const recursive = args.recursive === true;
            if (!targetPath) {
                return { content: [{ type: "text", text: "path is required" }], isError: true };
            }

            let target;
            try {
                target = resolveAllowedPath(targetPath, ctx.roots, {
                    defaultRoot: ctx.defaultRoot,
                    allowRootSelf: false,
                });
            } catch (error) {
                const message = error instanceof Error ? error.message : String(error);
                return { content: [{ type: "text", text: message }], isError: true };
            }

            let st;
            try {
                st = lstatSync(target.absPath);
            } catch {
                return { content: [{ type: "text", text: `Path not found: ${targetPath}` }], isError: true };
            }
            if (st.isSymbolicLink()) {
                return { content: [{ type: "text", text: `Symlinks are not allowed: ${targetPath}` }], isError: true };
            }

            if (st.isDirectory() && !recursive) {
                return {
                    content: [{ type: "text", text: `Target is a directory; pass recursive=true to delete it: ${targetPath}` }],
                    isError: true,
                };
            }

            try {
                await rm(target.absPath, { recursive: st.isDirectory() ? recursive : false, force: false });
            } catch (error) {
                const message = error instanceof Error ? error.message : String(error);
                return { content: [{ type: "text", text: `Failed to delete path: ${message}` }], isError: true };
            }
            const payload = { deleted: target.absPath, kind: st.isDirectory() ? "directory" : "file" };
            return {
                content: [{ type: "text", text: `Deleted ${payload.kind}: ${target.absPath}` }],
                structuredValue: payload,
            };
        },
    };
}

export function createListAgentsTool(): McpToolDefinition {
    return {
        name: "list_agents",
        description:
            "List authorized local SeedAgent agents (selected in allowedAgentWorkspaces) available for delegation via ask_agent.",
        inputSchema: {
            type: "object",
            properties: {},
            additionalProperties: false,
        },
        annotations: {
            title: "List Authorized Local Agents",
            readOnlyHint: true,
            destructiveHint: false,
            idempotentHint: true,
            openWorldHint: false,
        },
        async execute(_args, ctx) {
            if (!ctx.config.permissions.allowAgents) {
                return { content: [{ type: "text", text: "Agent orchestration permission is disabled" }], isError: true };
            }
            const extCtx = getMcpServerContext();
            const agents = extCtx.agents
                .list()
                .filter((id) => isAuthorizedSafeAgent(id, ctx))
                .map((id) => {
                    const cfg = extCtx.agents.load(id);
                    return {
                        id: typeof cfg.id === "string" ? cfg.id : id,
                        name: typeof cfg.name === "string" ? cfg.name : id,
                        workspaceDir: extCtx.paths.resolveWorkspaceDir(cfg),
                        provider: typeof cfg.defaultProvider === "string" ? cfg.defaultProvider : null,
                        model: typeof cfg.defaultModel === "string" ? cfg.defaultModel : null,
                    };
                });
            return {
                content: [{ type: "text", text: jsonText({ agents }) }],
                structuredValue: { agents },
            };
        },
    };
}

function extractLastAssistantMessage(messages: readonly unknown[]): { text: string; timestamp?: number } | null {
    for (let i = messages.length - 1; i >= 0; i--) {
        const msg = messages[i] as { role?: unknown; content?: unknown; timestamp?: unknown } | undefined;
        if (!msg || msg.role !== "assistant") continue;
        let text = "";
        if (typeof msg.content === "string") {
            text = msg.content;
        } else if (Array.isArray(msg.content)) {
            text = msg.content
                .filter((b): b is { type: string; text: string } =>
                    Boolean(b && typeof b === "object" && (b as { type?: unknown }).type === "text" && typeof (b as { text?: unknown }).text === "string"),
                )
                .map((b) => b.text)
                .join("\n");
        }
        return {
            text,
            ...(typeof msg.timestamp === "number" ? { timestamp: msg.timestamp } : {}),
        };
    }
    return null;
}

export function createAskAgentTool(): McpToolDefinition {
    return {
        name: "ask_agent",
        description:
            "Delegate a prompt to an authorized local SeedAgent agent (must be enabled in allowedAgentWorkspaces) and wait for its reply. Pass sessionId to continue a previous MCP-created session, or omit it to start a new isolated session.",
        inputSchema: {
            type: "object",
            properties: {
                agentId: { type: "string", description: "Target authorized local agent ID (see list_agents)" },
                prompt: { type: "string", description: "Task or question to send to the local agent" },
                sessionId: { type: "string", description: "Optional MCP session ID returned by a prior ask_agent call" },
                timeoutSec: {
                    type: "number",
                    description: `Optional timeout in seconds (default ${DEFAULT_AGENT_TIMEOUT_SEC}, range ${MIN_AGENT_TIMEOUT_SEC}..${MAX_AGENT_TIMEOUT_SEC})`,
                },
            },
            required: ["agentId", "prompt"],
            additionalProperties: false,
        },
        annotations: {
            title: "Ask Local Agent",
            readOnlyHint: false,
            destructiveHint: false,
            idempotentHint: false,
            openWorldHint: true,
        },
        async execute(args, ctx) {
            if (!ctx.config.permissions.allowAgents) {
                return { content: [{ type: "text", text: "Agent orchestration permission is disabled" }], isError: true };
            }
            const agentId = typeof args.agentId === "string" ? args.agentId.trim() : "";
            const prompt = typeof args.prompt === "string" ? args.prompt : "";
            const existingSessionId =
                typeof args.sessionId === "string" && args.sessionId.trim() ? args.sessionId.trim() : undefined;
            const rawTimeout =
                typeof args.timeoutSec === "number" && Number.isFinite(args.timeoutSec)
                    ? args.timeoutSec
                    : DEFAULT_AGENT_TIMEOUT_SEC;
            const timeoutSec = Math.min(MAX_AGENT_TIMEOUT_SEC, Math.max(MIN_AGENT_TIMEOUT_SEC, Math.round(rawTimeout)));

            if (!agentId || !prompt.trim()) {
                return { content: [{ type: "text", text: "agentId and prompt are required" }], isError: true };
            }
            if (!ctx.config.allowedAgentWorkspaces.includes(agentId)) {
                return {
                    content: [
                        {
                            type: "text",
                            text: `Agent "${agentId}" is not authorized for MCP delegation (select it under allowedAgentWorkspaces in mcp-server settings)`,
                        },
                    ],
                    isError: true,
                };
            }
            if (!getMcpServerContext().agents.has(agentId)) {
                return { content: [{ type: "text", text: `Agent not found: ${agentId}` }], isError: true };
            }
            if (!isAuthorizedSafeAgent(agentId, ctx)) {
                return {
                    content: [
                        {
                            type: "text",
                            text: `Agent "${agentId}" has an unsafe or inaccessible workspace and cannot be invoked via MCP`,
                        },
                    ],
                    isError: true,
                };
            }

            // 中止前移：在获取并发槽位或 newSession 落盘前即拒绝已取消请求，避免产生孤儿会话
            if (ctx.signal?.aborted) {
                return { content: [{ type: "text", text: "ask_agent aborted before execution" }], isError: true };
            }

            const slot = await agentSlotLimiter.acquire(ctx.signal);
            if (slot !== "acquired") {
                return {
                    content: [
                        {
                            type: "text",
                            text:
                                slot === "aborted"
                                    ? "ask_agent aborted while waiting for execution slot"
                                    : `Timed out waiting for a free ask_agent slot (max ${MAX_CONCURRENT_AGENT_CALLS} concurrent agent calls)`,
                        },
                    ],
                    isError: true,
                };
            }

            let lockedSessionId: string | undefined;
            let deferUnlock = false;
            try {
                let sessionId: string;
                if (existingSessionId) {
                    const decoded = decodeSessionId(existingSessionId);
                    if (!decoded || decoded.agentId !== agentId) {
                        return {
                            content: [{ type: "text", text: `sessionId "${existingSessionId}" does not belong to agent "${agentId}"` }],
                            isError: true,
                        };
                    }
                    // 仅允许续接由 MCP 创建的专属会话，防止向用户主 UI 活跃对话注入提示或超时误中止
                    if (!mcpAgentSessionRegistry.has(existingSessionId)) {
                        return {
                            content: [
                                {
                                    type: "text",
                                    text: `sessionId "${existingSessionId}" was not created by MCP ask_agent. Omit sessionId to start a new isolated MCP session.`,
                                },
                            ],
                            isError: true,
                        };
                    }
                    if (inFlightSessions.has(existingSessionId)) {
                        return {
                            content: [
                                {
                                    type: "text",
                                    text: `Session "${existingSessionId}" already has an active MCP ask_agent call (or is finishing abort); retry shortly or omit sessionId to start a new session.`,
                                },
                            ],
                            isError: true,
                        };
                    }
                    inFlightSessions.add(existingSessionId);
                    lockedSessionId = existingSessionId;

                    const extCtx = getMcpServerContext();
                    const active = (await extCtx.sessions.ensure(existingSessionId)) as { snapshot?: () => { busy?: boolean } };
                    const info = (await extCtx.sessions.info(existingSessionId)) as { busy?: boolean; isStreaming?: boolean } | undefined;
                    if (active.snapshot?.().busy || info?.busy || info?.isStreaming) {
                        return {
                            content: [
                                {
                                    type: "text",
                                    text: `Session "${existingSessionId}" is currently busy; retry later or omit sessionId to start a new session.`,
                                },
                            ],
                            isError: true,
                        };
                    }
                    sessionId = existingSessionId;
                } else {
                    const extCtx = getMcpServerContext();
                    sessionId = await extCtx.sessions.new(agentId);
                    const evictedIds = mcpAgentSessionRegistry.record(sessionId);
                    for (const oldId of evictedIds) {
                        if (inFlightSessions.has(oldId)) continue;
                        try {
                            const maybePromise = extCtx.sessions.delete(oldId);
                            if (maybePromise && typeof maybePromise.catch === "function") {
                                void maybePromise.catch(() => {});
                            }
                        } catch {
                            // best-effort cleanup
                        }
                    }
                    inFlightSessions.add(sessionId);
                    lockedSessionId = sessionId;
                }

                const extCtx = getMcpServerContext();
                const beforeMessages = await extCtx.sessions.messages(sessionId);
                const beforeCount = beforeMessages.length;
                const beforeLastAssistant = extractLastAssistantMessage(beforeMessages);
                const startedAt = Date.now();

                if (ctx.signal?.aborted) {
                    return { content: [{ type: "text", text: "ask_agent aborted before execution" }], isError: true };
                }

                let timer: ReturnType<typeof setTimeout> | undefined;
                let onAbort: (() => void) | undefined;
                let abortPromise: Promise<unknown> | undefined;
                let promptPromise: Promise<unknown> | undefined;
                try {
                    promptPromise = extCtx.sessions.prompt(sessionId, prompt);
                    void promptPromise.catch(() => {});

                    const triggerAbort = () => {
                        if (!abortPromise) {
                            abortPromise = extCtx.sessions.abort(sessionId).catch(() => {});
                        }
                    };

                    const guardPromise = new Promise<never>((_resolve, reject) => {
                        timer = setTimeout(() => {
                            triggerAbort();
                            reject(new Error(`ask_agent timed out after ${timeoutSec}s (session ${sessionId} aborted)`));
                        }, timeoutSec * 1000);
                        onAbort = () => {
                            triggerAbort();
                            reject(new Error(`ask_agent aborted by caller (session ${sessionId} aborted)`));
                        };
                        ctx.signal?.addEventListener("abort", onAbort, { once: true });
                    });
                    await Promise.race([promptPromise, guardPromise]);
                } catch (error) {
                    // 超时/中止触发了 abort 时，先短暂等待收尾完成；若仍未收敛则延迟释放会话锁，避免立即重试撞上 SessionBusyError
                    if (abortPromise && lockedSessionId) {
                        const settleAll = Promise.allSettled([abortPromise, ...(promptPromise ? [promptPromise] : [])]);
                        let settledInGrace = false;
                        let graceTimer: ReturnType<typeof setTimeout> | undefined;
                        await Promise.race([
                            settleAll.then(() => {
                                settledInGrace = true;
                            }),
                            new Promise<void>((resolveWait) => {
                                graceTimer = setTimeout(resolveWait, ABORT_SETTLE_GRACE_MS);
                                graceTimer.unref?.();
                            }),
                        ]);
                        if (graceTimer) clearTimeout(graceTimer);
                        if (!settledInGrace) {
                            deferUnlock = true;
                            const sid = lockedSessionId;
                            let released = false;
                            const releaseDeferred = () => {
                                if (released) return;
                                released = true;
                                clearTimeout(fallbackTimer);
                                inFlightSessions.delete(sid);
                                agentSlotLimiter.release();
                            };
                            const fallbackTimer = setTimeout(releaseDeferred, ABORT_LOCK_MAX_HOLD_MS);
                            fallbackTimer.unref?.();
                            void settleAll.finally(releaseDeferred);
                        }
                    }

                    if (error instanceof extCtx.sessions.SessionBusyError) {
                        return {
                            content: [
                                {
                                    type: "text",
                                    text: `Session "${sessionId}" is busy; retry later or omit sessionId to start a new session.`,
                                },
                            ],
                            isError: true,
                        };
                    }
                    throw error;
                } finally {
                    if (timer) clearTimeout(timer);
                    if (onAbort) ctx.signal?.removeEventListener("abort", onAbort);
                }

                const afterMessages = await extCtx.sessions.messages(sessionId);
                let replyText = "";
                if (afterMessages.length > beforeCount) {
                    replyText = extractLastAssistantMessage(afterMessages.slice(beforeCount))?.text ?? "";
                }
                if (!replyText) {
                    // 兜底兼容自动压缩（压缩后消息数可能 <、=== 或 > beforeCount）：按最新 assistant 消息比对时间戳/内容
                    const candidate = extractLastAssistantMessage(afterMessages);
                    if (candidate && candidate.text) {
                        const isNewer =
                            (candidate.timestamp !== undefined && candidate.timestamp >= startedAt) ||
                            beforeLastAssistant === null ||
                            candidate.text !== beforeLastAssistant.text ||
                            candidate.timestamp !== beforeLastAssistant.timestamp;
                        if (isNewer) replyText = candidate.text;
                    }
                }

                if (!replyText) {
                    return {
                        content: [
                            {
                                type: "text",
                                text: `Session: ${sessionId}\n\nAgent "${agentId}" finished without producing a new text reply.`,
                            },
                        ],
                        isError: true,
                    };
                }

                const payload = {
                    agentId,
                    sessionId,
                    reply: replyText,
                };
                return {
                    content: [{ type: "text", text: `Session: ${sessionId}\n\n${payload.reply}` }],
                    structuredValue: payload,
                };
            } finally {
                if (!deferUnlock) {
                    if (lockedSessionId) {
                        inFlightSessions.delete(lockedSessionId);
                    }
                    agentSlotLimiter.release();
                }
            }
        },
    };
}
