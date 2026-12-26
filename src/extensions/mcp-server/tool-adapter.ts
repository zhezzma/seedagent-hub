/**
 * 通用 ToolRegistration → MCP Tool 桥接器。
 *
 * 与 codemode 同构：不重写任何 pi 工具逻辑，直接把 pi-durable 官方工具
 * （read / write / edit / bash / powershell）和 seedagent 自研工具
 * （ls / find / grep）投影为标准 MCP Tool：
 * - Schema 投影（兼容 pi-schema 与 TypeBox）
 * - prepareArguments 畸形修复 + validateToolArguments 校验与类型强转
 * - OutputBuffer 截断与 retainedOutput()（bash/powershell 流式输出原生工作）
 * - ToolExecutionResult（text / image / diagnostics / structuredOutput）→ MCP CallToolResult
 */
import { BACKGROUND_CONTEXT, withAbortSignal, type Context } from "@earendil-works/chord/context";
import { OutputBuffer, PROGRESS_BYTES_PER_SECOND, type OutputSkip } from "@earendil-works/chord/output";
import { validateToolArguments } from "@earendil-works/pi-ai/utils/validation";
import type {
    ToolDiagnostic,
    ToolExecutionApi,
    ToolExecutionResult,
    ToolRegistration,
} from "@earendil-works/pi-durable";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import type { McpServerConfig, ResolvedRoot } from "./config.js";
import type { GuardedExecutionEnv } from "./guarded-env.js";

export type McpContentBlock =
    | { type: "text"; text: string }
    | { type: "image"; data: string; mimeType: string };

export interface McpToolAnnotations {
    title?: string;
    readOnlyHint?: boolean;
    destructiveHint?: boolean;
    idempotentHint?: boolean;
    openWorldHint?: boolean;
}

export interface McpToolResult {
    content: McpContentBlock[];
    isError?: boolean;
    /** 供 codemode 嵌套脚本消费的结构化结果（不改变 MCP wire content）。 */
    structuredValue?: unknown;
}

export interface McpToolCallContext {
    readonly config: McpServerConfig;
    readonly roots: readonly ResolvedRoot[];
    readonly defaultRoot: ResolvedRoot | undefined;
    readonly env: GuardedExecutionEnv | undefined;
    readonly signal?: AbortSignal;
    readonly authKind: "secret-path" | "secret-query" | "secret-header" | "oauth";
    /** 嵌套调用标记：codemode 脚本内调用工具为 tools，直接 MCP 调用默认 model。 */
    readonly caller?: "model" | "tools";
}

export interface McpToolDefinition {
    readonly name: string;
    readonly description: string;
    readonly inputSchema: Record<string, unknown>;
    readonly outputSchema?: Record<string, unknown>;
    readonly annotations?: McpToolAnnotations;
    execute(args: Record<string, unknown>, ctx: McpToolCallContext): Promise<McpToolResult>;
}

const DEFAULT_MAX_BYTES = 50 * 1024;
const DEFAULT_MAX_LINES = 2000;

/** 把 pi-schema / TypeBox schema 归一化为干净的 JSON Schema object。 */
export function normalizeToJsonSchema(schema: unknown): Record<string, unknown> {
    if (!schema || typeof schema !== "object") {
        return { type: "object", properties: {} };
    }
    try {
        const plain = JSON.parse(JSON.stringify(schema)) as Record<string, unknown>;
        if (!plain.type) plain.type = "object";
        if (plain.type === "object" && !plain.properties) plain.properties = {};
        return plain;
    } catch {
        return { type: "object", properties: {} };
    }
}

/** 构造面向单个无状态工具调用的轻量 ToolExecutionApi（复用 OutputBuffer）。 */
export function createMcpToolExecutionApi(
    env: ExecutionEnv | undefined,
    options: { retain?: "head" | "tail"; maxBytes?: number; maxLines?: number; caller?: "model" | "tools" } = {},
): {
    api: ToolExecutionApi;
    buffer: OutputBuffer;
    diagnostics: ToolDiagnostic[];
} {
    const retain = options.retain ?? "head";
    const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
    const maxLines = options.maxLines ?? DEFAULT_MAX_LINES;
    const buffer = new OutputBuffer({ retain, maxBytes, maxLines });
    const diagnostics: ToolDiagnostic[] = [];

    const unsupported = (method: string) => () => {
        throw new Error(`ToolExecutionApi.${method} is not available in stateless MCP execution`);
    };

    const api = {
        taskId: 0 as unknown as ToolExecutionApi["taskId"],
        conversationId: 0 as unknown as ToolExecutionApi["conversationId"],
        callId: `mcp-${Date.now()}`,
        // pi-durable 1.12.0：调用方标记。直接 MCP 调用为 model（不读溢出文件）；
        // codemode 嵌套调用传 tools，允许 bash/powershell 经私有可信身份回读自身 spill。
        caller: options.caller ?? "model",
        wake: undefined,
        checkpoint: undefined,
        registry: undefined as unknown as ToolExecutionApi["registry"],
        env,
        now: () => Date.now(),
        agent: async () => ({ model: undefined }) as unknown as Awaited<ReturnType<ToolExecutionApi["agent"]>>,
        models: {
            getModel: () => undefined,
        } as unknown as ToolExecutionApi["models"],
        output(chunk: string | Uint8Array, skipped?: OutputSkip): void {
            buffer.push(chunk, skipped);
        },
        outputWindow:
            retain === "tail"
                ? { maxBytes, maxLines, minIntervalMs: 100, bytesPerSecond: PROGRESS_BYTES_PER_SECOND }
                : undefined,
        retainedOutput() {
            const snap = buffer.snapshot();
            return {
                text: snap.text,
                truncated: snap.droppedBytes > 0 || snap.droppedLines > 0,
            };
        },
        diagnostic(diag: ToolDiagnostic): void {
            diagnostics.push(diag);
        },
        details: async () => {},
        commit: unsupported("commit"),
        memo: unsupported("memo"),
        readSignal: unsupported("readSignal"),
        createTask: unsupported("createTask"),
        getTask: unsupported("getTask"),
        waitForTask: unsupported("waitForTask"),
        conversation: unsupported("conversation"),
        executeTool: unsupported("executeTool"),
        readDoc: unsupported("readDoc"),
        watchDoc: unsupported("watchDoc"),
    } as unknown as ToolExecutionApi;

    return { api, buffer, diagnostics };
}

function sanitizeDiagnostics(diagnostics: readonly ToolDiagnostic[]): ToolDiagnostic[] {
    return diagnostics.map((d) => {
        if (d.code === "full_output") {
            return {
                ...d,
                message: "Full command output exceeded the inline buffer limit and was omitted (temporary spill files outside authorized roots are not exposed).",
            };
        }
        return d;
    });
}

function renderDiagnosticsText(diagnostics: readonly ToolDiagnostic[]): string {
    return sanitizeDiagnostics(diagnostics)
        .map((d) => `[${d.severity}] ${d.message}`)
        .join("\n");
}

function toMcpResult(
    result: ToolExecutionResult,
    buffer: OutputBuffer,
    recordedDiagnostics: readonly ToolDiagnostic[],
): McpToolResult {
    buffer.end();
    const content: McpContentBlock[] = [];

    if (result.output && result.output.length > 0) {
        for (const item of result.output) {
            if (item.type === "text") {
                content.push({ type: "text", text: item.text });
            } else if (item.type === "image") {
                content.push({ type: "image", data: item.data, mimeType: item.mimeType });
            }
        }
    } else if (result.output === undefined) {
        const snap = buffer.snapshot();
        if (snap.text) {
            content.push({ type: "text", text: snap.text });
        }
        if (snap.droppedBytes > 0 || snap.droppedLines > 0) {
            content.push({
                type: "text",
                text: `[warn] Output truncated: ${snap.droppedLines} lines, ${snap.droppedBytes} bytes dropped`,
            });
        }
    }

    const allDiagnostics = [...recordedDiagnostics, ...(result.diagnostics ?? [])];
    if (allDiagnostics.length > 0) {
        content.push({ type: "text", text: renderDiagnosticsText(allDiagnostics) });
    }

    if (content.length === 0) {
        content.push({ type: "text", text: result.isError ? "Tool execution failed" : "(ok)" });
    }

    // 结构化值：优先 ToolExecutionResult.structuredOutput（read/bash/powershell 自带），
    // 否则回退文本拼接，供 codemode 嵌套脚本直接使用。
    // 剥离 bash/powershell 产生的宿主机临时溢出路径 fullOutputPath，防止泄露系统用户名/临时目录给 codemode。
    let structuredValue: unknown = result.structuredOutput;
    if (structuredValue && typeof structuredValue === "object" && !Array.isArray(structuredValue) && "fullOutputPath" in structuredValue) {
        const copy = { ...(structuredValue as Record<string, unknown>) };
        delete copy.fullOutputPath;
        structuredValue = copy;
    }
    // isError 且无结构化结果时保持 undefined，防止 codemode 将失败误判为已声明结构化结果而按成功返回。
    if (structuredValue === undefined && !result.isError) {
        const textOnly = content
            .filter((b): b is { type: "text"; text: string } => b.type === "text")
            .map((b) => b.text)
            .join("\n");
        structuredValue = textOnly;
    }

    return {
        content,
        ...(result.isError ? { isError: true } : {}),
        structuredValue,
    };
}

export interface AdaptPiToolOptions {
    name?: string;
    description?: string;
    annotations?: McpToolAnnotations;
    retain?: "head" | "tail";
    /** 投影与校验前对 inputSchema 做扩展（如为 shell 补充可选 cwd 参数）。 */
    schemaTransform?: (schema: Record<string, unknown>) => Record<string, unknown>;
    /** 执行前参数守卫与归一化（如路径白名单解析、权限二次校验）。 */
    preflight?: (args: Record<string, unknown>, ctx: McpToolCallContext) => Record<string, unknown>;
    /** 按本次调用派生隔离的 ExecutionEnv（如 bash 的 per-call cwd，绝不变异共享 ctx.env）。 */
    envTransform?: (args: Record<string, unknown>, ctx: McpToolCallContext) => ExecutionEnv | undefined;
}

/** 把单个 pi-durable ToolRegistration 适配为标准 McpToolDefinition。 */
export function adaptPiTool(tool: ToolRegistration<any, any>, options: AdaptPiToolOptions = {}): McpToolDefinition {
    const name = options.name ?? tool.name;
    const description = options.description ?? tool.description;
    const baseInputSchema = normalizeToJsonSchema(tool.parameters);
    const inputSchema = options.schemaTransform ? options.schemaTransform(baseInputSchema) : baseInputSchema;
    const outputSchema = tool.structuredOutputSchema
        ? normalizeToJsonSchema(tool.structuredOutputSchema)
        : undefined;
    const retain = options.retain ?? tool.outputLimits?.retain ?? "head";

    return {
        name,
        description,
        inputSchema,
        ...(outputSchema ? { outputSchema } : {}),
        ...(options.annotations ? { annotations: options.annotations } : {}),
        async execute(rawArgs: Record<string, unknown>, ctx: McpToolCallContext): Promise<McpToolResult> {
            const prepared = tool.prepareArguments ? tool.prepareArguments(rawArgs) : rawArgs;
            const validated = validateToolArguments(
                { name, description, parameters: inputSchema as never },
                { type: "toolCall", id: `mcp-${Date.now()}`, name, arguments: (prepared ?? {}) as never },
            ) as Record<string, unknown>;

            const finalArgs = options.preflight ? options.preflight(validated, ctx) : validated;
            const effectiveEnv = options.envTransform ? options.envTransform(finalArgs, ctx) : ctx.env;
            const { api, buffer, diagnostics } = createMcpToolExecutionApi(effectiveEnv, {
                retain,
                caller: ctx.caller ?? "model",
            });
            const chordContext: Context = ctx.signal
                ? withAbortSignal(ctx.signal, BACKGROUND_CONTEXT)
                : BACKGROUND_CONTEXT;

            let rawResult: unknown;
            try {
                rawResult = await tool.execute(finalArgs as never, api, chordContext);
            } finally {
                const spillScope = effectiveEnv as
                    | (ExecutionEnv & { closeUnconsumedSpillReader?: (context: Context) => Promise<void> })
                    | undefined;
                await spillScope?.closeUnconsumedSpillReader?.(chordContext);
            }
            if (rawResult && typeof rawResult === "object" && "kind" in rawResult && rawResult.kind) {
                return {
                    content: [{ type: "text", text: `Tool "${name}" attempted to park (${String(rawResult.kind)}), unsupported in stateless MCP` }],
                    isError: true,
                };
            }
            return toMcpResult(rawResult as ToolExecutionResult, buffer, diagnostics);
        },
    };
}
