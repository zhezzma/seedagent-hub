/**
 * then-run —— 通用突变工具融合层（SoL-Pi Action Fusion 的 seedagent 移植 + 通用化）。
 *
 * 融合的经济学：edit/write 后跟验证命令（测试/构建）是 agent 最高频的确定性
 * 两连拍，第二拍的模型决策没有信息量。withThenRun 给任意突变工具扩展一个可选
 * then_run 参数，突变成功后同轮执行命令，消灭一次完整模型往返。
 *
 * 与 SoL-Pi 原版的差异（seedagent durable 适配）：
 * - 后继命令经 api.executeTool("bash", ...) 嵌套执行——嵌套调用过 ToolTask
 *   hooks（call.parent 指向本调用），shell-gate/permission-gate 门禁天然生效
 *   （原版直接构造 bash 工具执行，绕过 harness 门禁，是其安全面缺口）；
 * - 失败语义显式三分：SUCCEEDED = exit 0、FAILED = 执行了但失败（非零退出）、
 *   SKIPPED = 没执行（突变失败/文件被干扰/命令被拦截）。SoL-Pi 原版把命令
 *   失败作为整个调用的 throw 收场（isError=true 混淆突变成功性）。本层以嵌套
 *   bash 回执判定：pi-durable 的 bash 工具对非零退出置 isError 并带 exitCode
 *   结构化回执——执行过却失败记 FAILED，isError 且无回执（被门禁拦截/工具
 *   缺失/中止）记 SKIPPED；
 * - 突变成功 + 命令失败：isError 保持不变——突变是事实，测试失败是文本信号，
 *   避免模型把整个结果误判为「编辑失败」。
 * - 突变失败存在两种形态且都跳过命令：throw（内建 edit/write 的失败路径）与
 *   isError-result（MCP 写语义工具的常态）——通用包装器的接入前提。
 *
 * 并发安全（移植 SoL-Pi 同款双保险）：
 * - withFusedFileQueue：同一 canonical 路径的融合操作串行（命令看到的是自己
 *   那次突变的状态，不被同文件的并行融合操作插队）；
 * - assertUnchangedBeforeCommand：突变完成后 hash → yield → 再 hash，外部
 *   并发突变者插了队就让路跳过命令（模型重新评估，不跑在脏状态上）。
 */
import { createHash } from "node:crypto";
import { readFile, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Type } from "typebox";
import type { Context } from "@earendil-works/chord/context";
import { boundOutput } from "@earendil-works/chord/output";
import type { NestedToolExecutionResult, ToolExecutionApi, ToolExecutionResult, ToolPark, ToolRegistration } from "@earendil-works/pi-durable";
import { isToolPark } from "@seedagent/sdk";

export const THEN_RUN_SUCCEEDED = "[then_run:succeeded]";
export const THEN_RUN_FAILED = "[then_run:failed]";
export const THEN_RUN_SKIPPED = "[then_run:skipped]";

export interface ThenRunInput {
    command: string;
    timeout?: number;
}

/** then_run 参数 schema（可选对象，随宿主工具参数一起扩展进模型可见定义）。 */
export function createThenRunSchema() {
    return Type.Optional(
        Type.Object(
            {
                command: Type.String({ description: "本工具成功后立即执行的 bash 命令（如测试/构建/运行）" }),
                timeout: Type.Optional(Type.Number({ description: "超时秒数（可选，无默认超时）" })),
            },
            {
                description:
                    "可选。本工具成功后立即在同一轮执行的后续命令——省掉单独一轮 bash 调用；" +
                    "本工具失败则命令跳过。命令经 bash 工具执行，受同一门禁约束。",
            },
        ),
    );
}

// ─── 路径归一（~ / file://；cwd 由调用方传入，取会话 agent.cwd） ────────────

function stripToolPathPrefix(filePath: string): string {
    return filePath.startsWith("@") ? filePath.slice(1) : filePath;
}

export function resolveToolPath(cwd: string, filePath: string): string {
    const stripped = stripToolPathPrefix(filePath);
    const expanded = stripped.startsWith("file://") ? fileURLToPath(stripped) : stripped;
    if (expanded === "~") return homedir();
    if (expanded.startsWith("~/")) return resolve(homedir(), expanded.slice(2));
    return resolve(cwd, expanded);
}

// ─── 融合文件队列（per canonical path 串行；与 Pi 内建突变队列不嵌套） ───────

const queueTails = new Map<string, Promise<void>>();
/** 同步跟踪在飞融合操作计数（含 api.agent / realpath 阶段，防快路径击穿）。 */
let activeFusedCount = 0;
/** 快路径（无 then_run）在飞执行集合：供后抵达的融合操作入队前排空。 */
const inFlightPlainExecs = new Set<Promise<unknown>>();

function isMissingPathError(error: unknown): boolean {
    return (
        typeof error === "object" &&
        error !== null &&
        "code" in error &&
        (error.code === "ENOENT" || error.code === "ENOTDIR")
    );
}

/** canonical 队列键：realpath 归一（含尚不存在的尾段回溯）。 */
async function canonicalQueueKey(filePath: string): Promise<string> {
    const resolvedPath = resolve(filePath);
    let current = resolvedPath;
    const missingSegments: string[] = [];

    while (true) {
        try {
            return resolve(await realpath(current), ...missingSegments);
        } catch (error) {
            if (!isMissingPathError(error)) throw error;
            const parent = dirname(current);
            if (parent === current) return resolvedPath;
            missingSegments.unshift(basename(current));
            current = parent;
        }
    }
}

export async function withFusedFileQueue<T>(filePath: string, work: () => Promise<T>): Promise<T> {
    const key = await canonicalQueueKey(filePath);
    const previous = queueTails.get(key) ?? Promise.resolve();
    let release!: () => void;
    const owned = new Promise<void>((resolveOwned) => {
        release = resolveOwned;
    });
    const tail = previous.then(() => owned);
    queueTails.set(key, tail);

    await previous;
    try {
        return await work();
    } finally {
        release();
        if (queueTails.get(key) === tail) queueTails.delete(key);
    }
}

// ─── 干扰守卫：突变完成后文件必须原样，命令才准跑 ────────────────────────────

async function fileSha256(path: string): Promise<string> {
    return createHash("sha256").update(await readFile(path)).digest("hex");
}

export async function assertUnchangedBeforeCommand(
    path: string,
    yieldForInterference: () => Promise<void> = () => new Promise<void>((resolve) => setImmediate(resolve)),
): Promise<void> {
    try {
        const mutationHash = await fileSha256(path);
        await yieldForInterference();
        const commandHash = await fileSha256(path);
        if (mutationHash !== commandHash) {
            throw new Error("突变后文件内容又被并发修改（target changed after the fused mutation）");
        }
    } catch (error) {
        throw new Error(`${THEN_RUN_SKIPPED} ${error instanceof Error ? error.message : String(error)}；命令未执行。`);
    }
}

// ─── 执行与输出合成 ────────────────────────────────────────────────────────

function errorText(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

/** 结果的内容块；output 省略时回落 retained 文本（内建 edit/write 恒有显式 output，此处为通用路径兑底）。 */
function resultBlocks(result: ToolExecutionResult, api: ToolExecutionApi): NonNullable<ToolExecutionResult["output"]> {
    if (Array.isArray(result.output)) return result.output;
    const retained = api.retainedOutput().text;
    return retained ? [{ type: "text" as const, text: retained }] : [];
}

/** 在不改变 isError/其余字段的前提下追加一段文本（isError-result 突变的 SKIPPED 段）。 */
function appendSection(
    result: ToolExecutionResult,
    api: ToolExecutionApi,
    section: string,
): ToolExecutionResult {
    return {
        ...result,
        output: [...resultBlocks(result, api), { type: "text" as const, text: section }],
    };
}

/** 嵌套 bash 的结构化回执（pi-durable bash 的 structuredOutput schema）。 */
interface ShellStructuredOutput {
    output: string;
    truncated: boolean;
    fullOutputPath?: string;
    exitCode: number;
}

/** then_run 输出给模型前的尾部预算：留出突变结果与外层 50KB/2000 行默认窗口的余量，避免外层 head 截掉失败尾部。 */
const THEN_RUN_OUTPUT_LIMITS = { maxBytes: 48 * 1024, maxLines: 1900, retain: "tail" } as const;
/** 门禁/参数/中止类诊断表示命令未真正执行；tool_error（如超时）等其余错误说明已执行后失败。
 * pi-durable 1.12 新增的 abandoned/faulted/orphaned 恢复场景诊断同样按已执行处理（FAILED）：
 * parked/重启后命令可能已发生突变，提示未执行会诱导模型重试。 */
const NOT_EXECUTED_DIAGNOSTIC_CODES = new Set(["blocked", "tool_unavailable", "invalid_arguments", "aborted", "interrupted"]);

function formatShellOutput(shell: ShellStructuredOutput): string {
    const bounded = boundOutput(shell.output, THEN_RUN_OUTPUT_LIMITS);
    const lines: string[] = [];
    if (bounded.droppedBytes > 0 || bounded.droppedLines > 0) {
        lines.push(`[输出已截断，仅保留末尾；前部省略 ${bounded.droppedLines} 行 / ${bounded.droppedBytes} 字节（output truncated）]`);
    }
    lines.push(bounded.text);
    if (shell.truncated && shell.fullOutputPath) lines.push(`（输出已截断，完整输出：${shell.fullOutputPath}）`);
    return lines.filter((line) => line !== "").join("\n");
}

function thenRunSection(
    command: string,
    // 1.6.0 executeTool 双重载（wait?:true→NestedToolExecutionResult / wait:false→
    // NestedToolCall），ReturnType 对重载取最后签名会解析成 NestedToolCall——
    // 此处消费的是默认 wait:true 形态，显式标注结果类型
    nested: NestedToolExecutionResult,
): string {
    const shell = nested.structuredOutput as ShellStructuredOutput | undefined;

    if (!nested.isError && shell !== undefined) {
        return [THEN_RUN_SUCCEEDED, `$ ${command}`, formatShellOutput(shell)]
            .filter((line) => line !== "")
            .join("\n");
    }

    if (nested.isError && shell !== undefined) {
        // 真实执行过但失败（非零退出）：突变保留，失败作为文本信号交还模型
        return [`${THEN_RUN_FAILED} exit=${shell.exitCode}`, `$ ${command}`, formatShellOutput(shell)]
            .filter((line) => line !== "")
            .join("\n");
    }

    const errors = nested.diagnostics.filter((d) => d.severity === "error");
    const executedFailure = errors.some(
        (d) => (d.code !== undefined && !NOT_EXECUTED_DIAGNOSTIC_CODES.has(d.code)) || /timed out|timeout/i.test(d.message),
    );
    if (executedFailure) {
        const reason = errors.map((d) => d.message).filter(Boolean).join("；") || "命令执行失败";
        return [`${THEN_RUN_FAILED} ${reason}`, `$ ${command}`].join("\n");
    }

    // 没执行过（被门禁拦截/工具缺失/中止前失败）：原因取自诊断
    const reason = nested.diagnostics.map((d) => d.message).filter(Boolean).join("；") || "命令未能执行";
    return `${THEN_RUN_SKIPPED} ${reason}；突变结果不受影响。`;
}

/**
 * 应用一次文件突变，且当模型给了 then_run 时，在同轮执行后继命令并合并观察。
 *
 * 流程：队列槽内 突变 →（突变失败则 SKIPPED 抛出）→ 干扰守卫 → 嵌套 bash →
 * 合并输出。命令失败不翻转结果 isError（见文件头设计说明）。
 */
export async function executeMutationThenRun(args: {
    absolutePath: string | undefined;
    thenRun: ThenRunInput | undefined;
    mutate: () => Promise<ToolExecutionResult | ToolPark>;
    api: ToolExecutionApi;
    context: Context;
}): Promise<ToolExecutionResult | ToolPark> {
    const { absolutePath, thenRun, mutate, api, context } = args;

    const run = async (): Promise<ToolExecutionResult | ToolPark> => {
        let mutationResult: ToolExecutionResult | ToolPark;
        try {
            mutationResult = await mutate();
        } catch (error) {
            if (thenRun !== undefined) {
                // 突变没成功：命令必须跳过，且原因要显式可见（吞掉会让模型以为命令跑过了）
                throw new Error(
                    `${errorText(error)}\n\n${THEN_RUN_SKIPPED} 突变未成功完成，命令未执行。`,
                );
            }
            throw error;
        }

        // pi-durable：base 的 execute 可能 park（kind sleep/wait，例如审批门控挂起）。
        // wrapper 契约（harness/define.ts wrapTool 文档）：api 原样透传、base 的 park
        // 原样返回——harness 唤醒后重跑本 execute，突变与 then_run 届时才真正执行；
        // 若在此把 park 当成功结果直跑 then_run，命令会在突变挂起期间就执行（脏状态）。
        if (isToolPark(mutationResult)) return mutationResult;

        if (thenRun === undefined) return mutationResult;

        // isError-result 形态的突变失败（MCP 工具常态；内建 edit/write 失败即 throw
        // 走不到这里）：命令跳过，isError 原语义保留，追加 SKIPPED 段（不 throw，
        // 避免 harness 把已含错误信息的结果再包一层）
        if (mutationResult.isError === true) {
            return appendSection(mutationResult, api, `${THEN_RUN_SKIPPED} 突变以错误结束（isError），命令未执行。`);
        }

        if (absolutePath !== undefined) {
            await assertUnchangedBeforeCommand(absolutePath);
        }

        // 嵌套调用 reject 仅发生在中止/Harness 关闭（外层调用正在死亡）——原样上抛
        const nested = await api.executeTool(
            "bash",
            {
                command: thenRun.command,
                ...(thenRun.timeout !== undefined ? { timeout: thenRun.timeout } : {}),
            },
            context,
            { key: "then_run" },
        );

        const baseBlocks = resultBlocks(mutationResult, api);
        const baseText = baseBlocks
            .filter((block): block is { type: "text"; text: string } => block.type === "text")
            .map((block) => block.text)
            .join("\n");
        // 非文本块（如图片）原样保留，文本面合并 then_run 段——通用包装不丢宿主输出形态
        const nonTextBlocks = baseBlocks.filter((block) => block.type !== "text");

        return {
            ...mutationResult,
            output: [
                ...nonTextBlocks,
                {
                    type: "text",
                    text: [baseText, thenRunSection(thenRun.command, nested)].filter(Boolean).join("\n\n"),
                },
            ],
        };
    };

    // 无路径可锚定的工具（通用包装器的退化场景）：跳过队列与守卫，仅融合
    if (absolutePath === undefined) return run();
    return withFusedFileQueue(absolutePath, run);
}

// ─── 通用包装器 ────────────────────────────────────────────────────────────

export interface WithThenRunOptions {
    /** 从工具参数提取突变目标绝对路径；缺省取 args.path。无法提取时跳过队列/守卫仅融合。 */
    getAbsolutePath?: (args: Record<string, unknown>) => string | undefined;
}

/**
 * 给任意突变工具扩展 then_run 能力（纯变换，不改名——applyWrap 对改名wrapper
 * 会丢弃目标工具）。泛型保留入参工具的具体类型：官方 wrapTool(tool, wrapper) 要求
 * wrapper 对具体工具类型自映射（secret-vault 的 shellSecretDecorator 同款）。
 */
export function withThenRun<T extends ToolRegistration>(base: T, options: WithThenRunOptions = {}): T {
    // parameters 类型上必填（pi-ai Tool），兜底仅防 as 断言绕过——给 type:"object"
    // 而非裸 {}，产出才是合法对象 schema（工具声明与 harness 参数校验都消费它）
    const baseParameters = (base.parameters ?? { type: "object" }) as { properties?: Record<string, unknown> } & Record<string, unknown>;
    const baseProperties = baseParameters.properties ?? {};

    const description =
        `${base.description}\n\n` +
        "then_run（可选）：提供 { command, timeout? } 时，本工具成功后立即在同一轮执行该命令" +
        "（如跑测试/构建/运行），合并返回两者的观察，省去单独一轮 bash 调用；" +
        "本工具失败则命令跳过。命令经 bash 工具执行，受同一门禁约束。";

    // 基座 schema 整体展开后仅覆写 properties：required / additionalProperties /
    // $defs 等基座声明原样保留。不能用 Type.Object 重建——required 会按 typebox
    // Optional 标记重算，而上游工具的 parameters 是 pi-schema obj() 产的纯 JSON
    // Schema（无该标记），可选参数会被误判必填（edit/write 恰好全必填未触雷）；
    // $defs 也会在重建中丢失，令 $ref 悬空（harness unresolvedRefs:"reject"
    // 编译必炸）。then_run 可选，不入 required
    const parameters: Record<string, unknown> = {
        ...baseParameters,
        properties: { ...baseProperties, then_run: createThenRunSchema() },
    };

    return {
        ...base,
        description,
        parameters: parameters as never,
        async execute(rawArgs: unknown, api: ToolExecutionApi, context: Context) {
            const args = rawArgs as Record<string, unknown> & { then_run?: ThenRunInput };
            const { then_run, ...baseArgs } = args;

            // 快路径：绝大多数 edit/write 未传 then_run 且当前无在飞融合操作/队列，
            // 直接透传 base.execute，跳过 api.agent() + realpath() + 队列包装。
            // 同步登记到 inFlightPlainExecs，供随后抵达的融合操作在入队前排空。
            if (then_run === undefined && activeFusedCount === 0 && queueTails.size === 0) {
                const plainExec = base.execute(baseArgs as never, api, context);
                inFlightPlainExecs.add(plainExec);
                try {
                    return await plainExec;
                } finally {
                    inFlightPlainExecs.delete(plainExec);
                }
            }

            const isFused = then_run !== undefined;
            if (isFused) activeFusedCount += 1;
            try {
                // 等待在飞快路径操作排空，防止先发的无 then_run 调用与后续队列操作并发击穿
                if (inFlightPlainExecs.size > 0) {
                    await Promise.allSettled(Array.from(inFlightPlainExecs));
                }

                // cwd 取会话 agent.cwd（与内建 edit 的 env 同源）；不可得时不硬兜
                // process.cwd()（与 env cwd 可能不同源，锚错队列/守卫不如不锚）
                let absolutePath: string | undefined;
                if (options.getAbsolutePath) {
                    absolutePath = options.getAbsolutePath(args);
                } else if (typeof args.path === "string") {
                    try {
                        const agent = await api.agent(context);
                        absolutePath = agent.cwd ? resolveToolPath(agent.cwd, args.path) : undefined;
                    } catch {
                        absolutePath = undefined;
                    }
                }

                return await executeMutationThenRun({
                    absolutePath,
                    thenRun: then_run,
                    mutate: () => base.execute(baseArgs as never, api, context),
                    api,
                    context,
                });
            } finally {
                if (isFused) activeFusedCount -= 1;
            }
        },
    } as T;
}
