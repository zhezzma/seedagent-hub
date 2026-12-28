/**
 * index.ts — context-compressor 扩展入口（v2：headroom-lite × SoL-Pi 融合形态）。
 *
 * 架构（设计文档：对话 2026-10 融合方案）：
 * - ToolTask.afterTool（落盘前，一次性）：启发式压缩 + Observation 归档 +
 *   v2 标记 + 账本记账。落盘即压缩态 → 历史前缀字节稳定（headroom cache
 *   模式的结构化实现）；
 * - GenerationTask.beforeRequest（投影层，每请求）：FULL_SENDS 宽限期——
 *   新压缩块前 N 次请求投影原文（热数据免 retrieve），位置守卫保证缓存
 *   失效代价趋近于零（见 grace.ts 设计注释）；
 * - headroom_retrieve：分页取回原文（16KB/页，next_offset 续读）；
 * - EPR 兜底（二期，默认关）：启发式无收益的大 bash 日志交小模型出回执，
 *   逐条引文对账通过才替换（reducer/）；
 * - ledger.jsonl 事件账本：压缩/宽限/召回全程可审计，stats 从账本聚合。
 *
 * 不碰的东西（headroom 同款边界）：user/assistant/system prompt、错误结果
 * （isError）、含图片块的结果、read 等精确定位型工具输出（行号是 edit 的命根）。
 */
import {
    AgentDoc,
    GenerationTask,
    HookApi,
    ToolTask,
    defineExtension,
    hook,
    type Extension,
    type ToolExecutionResult,
} from "@earendil-works/pi-durable";
import type { Context } from "@earendil-works/chord/context";
import type { TextContent } from "@earendil-works/pi-ai";
import {
    definePlugin,
    type ExtensionActivation,
    type ExtensionCommandDeclaration,
    type ExtensionContext,
} from "@seedagent/sdk";
import { configureCcrStore, purgeAll, storeOriginal } from "./ccr-store.js";
import {
    configureCompressorConfig,
    toolGroupOf,
    MIN_CHARS,
    OBSERVATION_MIN_BYTES,
    readConfig,
    updateCompressorConfig,
} from "./config.js";
import { compressViaRouter } from "./router.js";
import { buildMarker } from "./marker.js";
import { createHeadroomRetrieveTool } from "./retrieve-tool.js";
import { aggregateLedger, appendEvent, configureLedger, flushLedger, rotateLedger } from "./ledger.js";
import { configureGraceLogger, graceBeforeRequest } from "./grace.js";
import { configureReducerLogger, reduceWithLlm } from "./reducer/provider.js";
import { createContextCompressorSettingsRoutes } from "./settings-routes.js";

let configuredCtx: ExtensionContext | undefined;

/** 命令回执的 custom kind 白名单（sharedDisplayableKinds 注册）。 */
const COMMAND_KIND = "compressor-command";

/** 结果 output 提取纯文本；含非文本块（图片等）返回 undefined 整体不碰。 */
function joinTextOutput(output: ToolExecutionResult["output"]): string | undefined {
    if (!Array.isArray(output) || output.length === 0) return undefined;
    if (!output.every((block) => block.type === "text")) return undefined;
    return output
        .map((block) => (block as TextContent).text)
        .join("\n");
}

/**
 * EPR 兜底（二期）：启发式无收益 + llmReducer 开启 + bash 大日志（≥10KB）
 * 才请模型（isError 结果在 afterTool 已拦截，此处恒为 false）。回执模型：显式
 * reducerModel 优先；空 = 会话当前模型（设置表单「使用当前 session 模型」勾选态）。
 */

/** 会话当前模型（EPR 回执模型未显式配置时的回落目标）：AgentDoc → provider/modelId（goal sessionModelRef 同款）。 */
async function sessionModelRef(
    api: HookApi,
    context: Context | undefined,
): Promise<{ provider: string; modelId: string } | undefined> {
    if (!context) return undefined;
    try {
        const agent = await api.snapshot(AgentDoc, api.conversationId, context) as
            | { model?: { provider: string; modelId: string } }
            | undefined;
        if (!agent?.model) return undefined;
        return { provider: agent.model.provider, modelId: agent.model.modelId };
    } catch {
        return undefined;
    }
}

async function tryEvidenceReceipt(
    toolName: string,
    text: string,
    result: ToolExecutionResult,
    api: HookApi | undefined,
    context: Context | undefined,
): Promise<ToolExecutionResult | undefined> {
    const config = readConfig();
    if (!config.llmReducer) return undefined;
    if (toolName !== "bash") return undefined;
    if (Buffer.byteLength(text, "utf8") < OBSERVATION_MIN_BYTES) return undefined;
    if (!api?.models) return undefined;

    // 回执模型：显式配置优先；空 = 跟随会话当前模型（快照读不到/会话未设模型
    // → 静默放弃，fail-open 放行原文）
    let reducerModel = config.reducerModel;
    if (!reducerModel) {
        const sessionRef = await sessionModelRef(api, context);
        if (!sessionRef) return undefined;
        reducerModel = `${sessionRef.provider}/${sessionRef.modelId}`;
    }

    const outcome = await reduceWithLlm(
        api.models,
        reducerModel,
        toolName,
        text,
        false,
        config.reducerMaxTokens,
    );
    if (!outcome) return undefined;

    appendEvent({
        event: "compress",
        hash: outcome.hash,
        tool: toolName,
        kind: "epr",
        originalBytes: text.length,
        compressedBytes: outcome.receipt.length,
    });
    (configuredCtx?.log.info ?? console.info)(
        `[context-compressor] ${toolName} 输出已按 EPR 回执压缩: ${text.length} → ${outcome.receipt.length} 字符（hash=${outcome.hash}）`,
    );
    return { ...result, output: [{ type: "text", text: outcome.receipt }] };
}

/**
 * afterTool 主钩子。整体 fail-open：任何异常都返回 undefined 放行原文，
 * 压缩失败绝不炸会话；原文存档失败（返回 undefined hash）同样放行——
 * 不可取回的压缩比可取回的原文更危险。
 */
async function afterTool(
    call: { name: string },
    result: ToolExecutionResult,
    api?: HookApi,
    context?: Context,
): Promise<ToolExecutionResult | undefined> {
    try {
        const config = readConfig();
        if (!config.enabled) return undefined;
        // 错误结果不压：错误信息本身就是高价值短文本
        if (result.isError === true) return undefined;

        const text = joinTextOutput(result.output);
        if (text === undefined || text.length < MIN_CHARS) return undefined;

        let group = toolGroupOf(call.name);
        if (group === "other" && configuredCtx && api && context) {
            const [agentId, agent] = await Promise.all([
                configuredCtx.sessions.readAgentId(api, context),
                api.agent(context),
            ]);
            if (agentId && agent.extensions) {
                const opts = { agentId, availableToolNames: new Set(agent.tools.map(tool => tool.name)), selectedExtensions: agent.extensions };
                const contracts = configuredCtx.host.contracts;
                const webTools = new Set([
                    ...contracts.toolsForCapability("public-web-search", opts),
                    ...contracts.toolsForCapability("public-web-fetch", opts),
                ]);
                group = toolGroupOf(call.name, webTools);
            }
        }
        if (group === "never" || !config.tools[group]) return undefined;
        const outcome = compressViaRouter(group, text);
        if (outcome) {
            const hash = await storeOriginal(text, { toolName: call.name, kind: outcome.kind });
            if (hash === undefined) return undefined;

            // 口径统一：账本记含标记行的最终长度，标记内的节省百分比也按含标记
            // 长度计算（标记长度不随百分比位数显著变化，一次迭代即收敛）
            const markerLength = buildMarker({
                kind: outcome.kind,
                originalChars: text.length,
                compressedChars: outcome.compressed.length,
                hash,
            }).length;
            const marker = buildMarker({
                kind: outcome.kind,
                originalChars: text.length,
                compressedChars: outcome.compressed.length + markerLength + 2,
                hash,
            });
            const compressed = outcome.compressed + `\n\n${marker}`;
            appendEvent({
                event: "compress",
                hash,
                tool: call.name,
                kind: outcome.kind,
                originalBytes: text.length,
                compressedBytes: compressed.length,
            });
            (configuredCtx?.log.info ?? console.info)(
                `[context-compressor] ${call.name} 输出已压缩（${outcome.kind}）: ${text.length} → ${compressed.length} 字符（hash=${hash}）`,
            );
            return { ...result, output: [{ type: "text", text: compressed }] };
        }

        // 启发式无收益 → EPR 兜底（默认关）
        return await tryEvidenceReceipt(call.name, text, result, api, context);
    } catch (error) {
        (configuredCtx?.log.warn ?? console.warn)(`[context-compressor] afterTool fail-open: ${error}`);
        return undefined;
    }
}

/** 命令回执（custom entry，不触发新 turn、不进 LLM 上下文——notify 同款）。 */
async function emitCommandMessage(sessionId: string, content: string): Promise<void> {
    if (!configuredCtx) return;
    await configuredCtx.sessions.postCustomMessage(sessionId, COMMAND_KIND, content);
}

function formatNumber(value: number): string {
    return value.toLocaleString("en-US");
}

function formatStats(): string {
    const stats = aggregateLedger();
    if (stats.compressCalls === 0) return "上下文压缩器：账本为空（尚无压缩记录）。";

    const lines = [
        "上下文压缩器统计（账本聚合，字符口径）",
        `- 压缩次数: ${formatNumber(stats.compressCalls)}`,
        `- 字符: ${formatNumber(stats.charsIn)} → ${formatNumber(stats.charsOut)}（省约 ${Math.round(stats.savedRatio * 100)}%，≈${formatNumber(Math.round((stats.charsIn - stats.charsOut) / 4))} tokens）`,
        `- 宽限投影（full）: ${formatNumber(stats.graceSends)} 次 | 分页召回（recall）: ${formatNumber(stats.recalls)} 次 | EPR 驳回: ${formatNumber(stats.eprRejects)} 次`,
    ];
    if (stats.byTool.length > 0) {
        lines.push("按工具:");
        for (const row of stats.byTool) {
            lines.push(`  ${row.tool}: ${row.calls} 次, ${formatNumber(row.charsIn)} → ${formatNumber(row.charsOut)}`);
        }
    }
    if (stats.byKind.length > 0) {
        lines.push("按类型:");
        for (const row of stats.byKind) {
            lines.push(`  ${row.kind}: ${row.calls} 次, ${formatNumber(row.charsIn)} → ${formatNumber(row.charsOut)}`);
        }
    }
    return lines.join("\n");
}

export const extension: Extension = defineExtension({
    name: "context-compressor",
    tools: [createHeadroomRetrieveTool()],
    hooks: [
        hook(ToolTask, {
            afterTool: (call, result, api, context) => afterTool(call, result, api, context),
        }),
        hook(GenerationTask, {
            beforeRequest: graceBeforeRequest,
        }),
    ],
});

export const commands: ExtensionCommandDeclaration[] = [
    {
        name: "compressor",
        description: "上下文压缩器：/compressor [stats|on|off|purge|reset] 查看统计/开关/清空存档/轮转账本",
        handler: async (sessionId, args) => {
            const action = String(args ?? "").trim().toLowerCase() || "stats";
            let message: string;

            switch (action) {
                case "stats":
                    await flushLedger();
                    message = formatStats();
                    break;
                case "on":
                case "off": {
                    updateCompressorConfig({ enabled: action === "on" });
                    message = `上下文压缩已${action === "on" ? "开启" : "关闭"}。`;
                    break;
                }
                case "purge": {
                    const removed = purgeAll();
                    message = `已清空 CCR 原文存档 ${removed} 条。`;
                    break;
                }
                case "reset":
                    message = (await rotateLedger())
                        ? "账本已轮转（ledger.1.jsonl 保留一代）。"
                        : "账本为空，无需轮转。";
                    break;
                default:
                    message = "用法：/compressor [stats|on|off|purge|reset]";
                    break;
            }

            await emitCommandMessage(sessionId, message).catch((error) =>
                (configuredCtx?.log.warn ?? console.warn)(`[context-compressor] command receipt failed: ${error}`),
            );
            return { handled: true };
        },
    },
];

export const activate = definePlugin((ctx: ExtensionContext): ExtensionActivation => {
    configuredCtx = ctx;
    configureCompressorConfig(ctx.config);
    configureCcrStore({ dataDir: ctx.paths.dataDir, log: ctx.log });
    configureLedger({ dataDir: ctx.paths.dataDir, log: ctx.log });
    configureGraceLogger((msg) => ctx.log.warn(msg));
    configureReducerLogger((msg) => ctx.log.warn(msg));

    return {
        extension,
        commands,
        contributions: {
            displayableKinds: [COMMAND_KIND],
        },
        server: {
            mountRoutes: (app, basePath) => {
                app.route(basePath, createContextCompressorSettingsRoutes(ctx.models));
            },
        },
    };
});
