/**
 * mcp-server 内置 QuickJS codemode 批量脚本工具。
 *
 * 严格收束在本扩展内（直接依赖 npm 包 @earendil-works/pi-codemode，零跨扩展引用）：
 * - 云端网页端（Gemini/ChatGPT）一次 MCP 调用即可在本地 QuickJS WASM 沙箱里组合调用
 *   当前权限允许的全部工具（tools.find / tools.read / tools.grep / tools.edit ...）；
 * - 脚本内所有工具调用同样经过 GuardedExecutionEnv、路径白名单与审计日志；
 * - 独立并发限流（最多 2 个活跃 worker，超时 120s，堆上限 256 MiB）。
 */
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import {
    CodemodeSandbox,
    type CodemodeResult,
    type CodemodeTool,
    type CodemodeWasmModule,
} from "@earendil-works/pi-codemode";
import {
    codemodeSection,
    DISCOVERY_GLOBALS,
    discover,
    offeredToolsLine,
    type DiscoveryCatalog,
} from "@earendil-works/pi-codemode/discovery";
import { getMcpServerContext } from "./ctx.js";
import type { McpContentBlock, McpToolCallContext, McpToolDefinition } from "./tool-adapter.js";
import { mcpAuditLog } from "./audit.js";

const DEFAULT_TIMEOUT_MS = 120_000;
const MAX_TIMEOUT_MS = 300_000;
const MEMORY_LIMIT_BYTES = 256 * 1024 * 1024;
const MAX_CONCURRENT_WORKERS = 2;
const WORKER_WAIT_TIMEOUT_MS = 30_000;
const MAX_TEXT_CHARS = 60_000;

interface CodemodeWorkerPool {
    reserve(signal: AbortSignal | undefined, timeoutMs: number): Promise<"reserved" | "aborted" | "timeout">;
    release(): void;
}

let workerPoolInstance: CodemodeWorkerPool | undefined;
function getWorkerPool(): CodemodeWorkerPool {
    if (!workerPoolInstance) {
        workerPoolInstance = getMcpServerContext().host.codemode.createWorkerPool(
            () => MAX_CONCURRENT_WORKERS,
        ) as CodemodeWorkerPool;
    }
    return workerPoolInstance;
}

function extensionDir(): string {
    return dirname(fileURLToPath(import.meta.url));
}

function getWasmModule(): Promise<CodemodeWasmModule> {
    return getMcpServerContext().host.codemode.loadQuickJSWasm(
        extensionDir(),
        import.meta.url,
        "mcp-server/codemode",
    ) as Promise<CodemodeWasmModule>;
}

function resolveWorkerUrl(): URL | undefined {
    return getMcpServerContext().host.codemode.resolveWorkerUrl(extensionDir());
}

function formatCodemodeResult(result: CodemodeResult): { content: McpContentBlock[]; isError?: boolean; structuredValue?: unknown } {
    const content: McpContentBlock[] = [];
    const textParts: string[] = [];
    const consoleLines: string[] = [];

    for (const item of result.output) {
        if (item.type === "image") {
            content.push({ type: "image", data: item.data, mimeType: item.mimeType });
        } else if (item.console) {
            consoleLines.push(item.text);
        } else {
            textParts.push(item.text);
        }
    }

    if (result.ok && result.value !== undefined) {
        let rendered: string | undefined;
        if (typeof result.value === "string") {
            rendered = result.value;
        } else {
            try {
                rendered = JSON.stringify(result.value, null, 2);
            } catch {
                rendered = String(result.value);
            }
        }
        if (rendered !== undefined) textParts.push(rendered);
    }

    if (consoleLines.length > 0) {
        textParts.push(`<console_output>\n${consoleLines.join("\n")}\n</console_output>`);
    }

    if (!result.ok) {
        const err = result.error;
        const msg = err.stack ? `${err.kind}: ${err.message}\n${err.stack}` : `${err.kind}: ${err.message}`;
        textParts.push(`Error (${msg})`);
    }

    let combined = textParts.join("\n\n");
    if (combined.length > MAX_TEXT_CHARS) {
        const half = Math.floor(MAX_TEXT_CHARS / 2);
        combined = `${combined.slice(0, half)}\n\n...[truncated ${combined.length - MAX_TEXT_CHARS} chars]...\n\n${combined.slice(-half)}`;
    }

    if (combined) {
        content.unshift({ type: "text", text: combined });
    } else if (content.length === 0) {
        content.push({ type: "text", text: result.ok ? "(ok, no output)" : "Script failed" });
    }

    return {
        content,
        ...(result.ok ? {} : { isError: true }),
        structuredValue: result.ok ? result.value : undefined,
    };
}

/** 无 outputSchema 工具的实际返回是拼接文本（string，见 buildSandboxBridgeTool
 *  返回值）——声明层统一补缺省 { type: "string" }，否则 pi-codemode 渲染为
 *  Promise<unknown>，api()/声明文档与运行时返回类型不符（audit P1-8）。 */
function declareToolShape(tool: McpToolDefinition): CodemodeTool {
    return {
        name: tool.name,
        description: tool.description,
        inputSchema: tool.inputSchema,
        outputSchema: tool.outputSchema ?? { type: "string" },
    } as CodemodeTool;
}

/** 提示段声明预算：0 = 不内联工具声明（上游 DEFAULT_CODEMODE_INLINE_BUDGET 同款）。
 *  本工具集已通过 tools/list 完整下发给客户端，instructions 里只需 offeredToolsLine
 *  返回值摘要 + codemodeSection 的工具名清单；内联声明是重复首包开销（复审 P2-5）。 */
const CODEMODE_HINTS_BUDGET_TOKENS = 0;

/** 渲染脚本内可用工具的按需发现提示（注入 MCP initialize.instructions）：
 *  offeredToolsLine（返回值类型摘要行）+ codemodeSection（声明按预算收敛，
 *  超出的工具列名不展开）。v1.9/1.10 上游宿主不再内联全量声明，api() 发现
 *  流接管首包 token 收敛（audit #154，pi-codemode discovery 同款语义）。 */
export function renderCodemodeToolHints(callableTools: readonly McpToolDefinition[]): string {
    if (callableTools.length === 0) return "";
    const declared = callableTools.map(declareToolShape);
    const parts: string[] = [];
    const offered = offeredToolsLine(declared);
    if (offered) parts.push(offered);
    const sectionText = codemodeSection({ tools: declared, namespaces: [] }, CODEMODE_HINTS_BUDGET_TOKENS);
    if (sectionText) parts.push(sectionText);
    return parts.join("\n");
}

/** 构造注入 QuickJS CodemodeSandbox 的嵌套桥接工具（非 pi-durable ToolRegistration）。 */
function buildSandboxBridgeTool(targetTool: McpToolDefinition, ctx: McpToolCallContext): CodemodeTool {
    const bridge = declareToolShape(targetTool);

    bridge.execute = async (nestedArgs, nestedCtx) => {
        const started = Date.now();
        const argObj =
            nestedArgs && typeof nestedArgs === "object" && !Array.isArray(nestedArgs)
                ? (nestedArgs as Record<string, unknown>)
                : {};
        let recorded = false;
        try {
            const res = await targetTool.execute(argObj, {
                ...ctx,
                signal: nestedCtx.signal,
                caller: "tools",
            });
            const textJoined = res.content
                .filter((b): b is { type: "text"; text: string } => b.type === "text")
                .map((b) => b.text)
                .join("\n");
            mcpAuditLog.record({
                tool: `codemode:${targetTool.name}`,
                args: argObj,
                ok: !res.isError,
                durationMs: Date.now() - started,
                ...(res.isError ? { error: textJoined } : {}),
                authKind: ctx.authKind,
            });
            recorded = true;
            // 非零退出等 isError 但声明了 outputSchema 的工具结果按上游结构化返回（如 bash 的 exitCode），
            // 只有无声明结构化结果的失败才抛为脚本 Error。
            const hasDeclaredStructuredResult = targetTool.outputSchema !== undefined && res.structuredValue !== undefined;
            if (res.isError && !hasDeclaredStructuredResult) {
                throw new Error(textJoined || `Tool ${targetTool.name} failed`);
            }
            return res.structuredValue !== undefined ? res.structuredValue : textJoined;
        } catch (error) {
            if (!recorded) {
                const msg = error instanceof Error ? error.message : String(error);
                mcpAuditLog.record({
                    tool: `codemode:${targetTool.name}`,
                    args: argObj,
                    ok: false,
                    durationMs: Date.now() - started,
                    error: msg,
                    authKind: ctx.authKind,
                });
            }
            throw error;
        }
    };

    return bridge;
}

/** 构造 pi-codemode 1.9/1.10 发现目录与全局函数（api / searchTools / describeTool / describeNamespace）。 */
function buildDiscoveryGlobals(callableTools: readonly McpToolDefinition[]): CodemodeTool[] {
    const catalog: DiscoveryCatalog = {
        tools: callableTools.map(declareToolShape),
        namespaces: [],
    };
    return DISCOVERY_GLOBALS.map((globalName) => ({
        name: globalName,
        spread: true,
        execute: (args: unknown) => discover(catalog, globalName, Array.isArray(args) ? args : []),
    }));
}

export function createMcpCodemodeTool(callableTools: readonly McpToolDefinition[]): McpToolDefinition {
    const toolNames = callableTools.map((t) => t.name).join(", ");
    const discoveryGlobals = buildDiscoveryGlobals(callableTools);
    return {
        name: "codemode",
        description:
            `Run a JavaScript async function body inside a local QuickJS sandbox to batch multiple local tool calls in one round trip. ` +
            `Top-level await and return are supported. Call enabled tools via \`await tools.<name>(args)\` (currently enabled: ${toolNames || "none"}), or inspect signatures via \`await api(...)\`. ` +
            `Use \`text(val)\`, \`image(img)\`, \`console.log(...)\`, or \`return value\` to emit output. No network/fs/process globals exist directly—use \`tools.*\`.`,
        inputSchema: {
            type: "object",
            properties: {
                code: {
                    type: "string",
                    description: "JavaScript async function body (top-level await & return supported)",
                },
                timeoutMs: {
                    type: "number",
                    description: `Optional execution timeout in milliseconds (default ${DEFAULT_TIMEOUT_MS}, max ${MAX_TIMEOUT_MS})`,
                },
            },
            required: ["code"],
            additionalProperties: false,
        },
        annotations: {
            title: "Run Local Codemode Script",
            readOnlyHint: false,
            destructiveHint: false,
            idempotentHint: false,
            openWorldHint: false,
        },
        async execute(args, ctx: McpToolCallContext) {
            if (!ctx.config.permissions.allowCodemode) {
                return { content: [{ type: "text", text: "Codemode is disabled in mcp-server settings" }], isError: true };
            }
            const code = typeof args.code === "string" ? args.code : "";
            if (!code.trim()) {
                return { content: [{ type: "text", text: "code is required (non-empty JavaScript string)" }], isError: true };
            }
            const rawTimeout = typeof args.timeoutMs === "number" && Number.isFinite(args.timeoutMs) ? args.timeoutMs : DEFAULT_TIMEOUT_MS;
            const timeoutMs = Math.min(MAX_TIMEOUT_MS, Math.max(1000, Math.round(rawTimeout)));

            const workerPool = getWorkerPool();
            const admission = await workerPool.reserve(ctx.signal, WORKER_WAIT_TIMEOUT_MS);
            if (admission !== "reserved") {
                return {
                    content: [
                        {
                            type: "text",
                            text:
                                admission === "aborted"
                                    ? "Codemode execution aborted"
                                    : `Timed out waiting for a free codemode sandbox worker (max ${MAX_CONCURRENT_WORKERS})`,
                        },
                    ],
                    isError: true,
                };
            }

            let reserved = true;
            let sandbox: CodemodeSandbox | undefined;
            try {
                const wasm = await getWasmModule();
                sandbox = new CodemodeSandbox({
                    wasm,
                    workerUrl: resolveWorkerUrl(),
                    memoryLimitBytes: MEMORY_LIMIT_BYTES,
                    timeoutMs,
                    globals: discoveryGlobals,
                    acquireWorker: () => {
                        if (!reserved) throw new Error("Codemode worker slot already released");
                        reserved = false;
                        return workerPool.release;
                    },
                });

                for (const targetTool of callableTools) {
                    sandbox.registerTool(buildSandboxBridgeTool(targetTool, ctx));
                }

                const result = await sandbox.execute(code, {
                    timeoutMs,
                    ...(ctx.signal ? { signal: ctx.signal } : {}),
                });
                return formatCodemodeResult(result);
            } catch (error) {
                return {
                    content: [{ type: "text", text: `Codemode sandbox error: ${error instanceof Error ? error.message : String(error)}` }],
                    isError: true,
                };
            } finally {
                try {
                    await sandbox?.close();
                } catch {
                    // ignore close errors
                }
                if (reserved) {
                    reserved = false;
                    workerPool.release();
                }
            }
        },
    };
}
