/**
 * context-compressor 扩展配置：经 configManager 存取（application.json 的
 * extensions["context-compressor"] 段），缺省字段回落默认值（fail-open）。
 *
 * v2 新增：
 * - graceSends：宽限期长度（落盘压缩态，但前 N 次请求投影原文；0 = 关闭）；
 * - llmReducer / reducerModel / reducerMaxTokens：EPR 二期——启发式无收益的
 *   大 bash 日志交给小模型出回执，逐条引文验证后才替换（默认关）。
 *
 * 工具开关按组划分：bash（日志，含 powershell）/ grep（搜索）/ mcp（MCP 工具的 JSON 返回）
 * / web（web_search/web_fetch，网页与搜索结果低密度）/ other（其余工具，默认关——
 * 保守起见未知工具不碰；read 在此组，压了会打偏 edit 行号）。
 * headroom_ 前缀工具（retrieve 自身）永不压缩（防自递归）。
 */
import type { ExtensionConfigDomain } from "@seedagent/sdk";

export const EXTENSION_ID = "context-compressor";

let configuredConfig: Pick<ExtensionConfigDomain, "get" | "update"> | undefined;

export function configureCompressorConfig(config: Pick<ExtensionConfigDomain, "get" | "update">): void {
    configuredConfig = config;
}

export function parseModelRef(value: unknown): { provider: string; modelId: string } | undefined {
    if (typeof value !== "string") return undefined;
    const trimmed = value.trim();
    const slash = trimmed.indexOf("/");
    if (slash <= 0 || slash === trimmed.length - 1) return undefined;
    const provider = trimmed.slice(0, slash).trim();
    const modelId = trimmed.slice(slash + 1).trim();
    if (!provider || !modelId) return undefined;
    return { provider, modelId };
}

export interface CompressorToolToggles {
    bash: boolean;
    grep: boolean;
    mcp: boolean;
    web: boolean;
    other: boolean;
}

export interface CompressorConfig {
    enabled: boolean;
    tools: CompressorToolToggles;
    /** 宽限期：新压缩块在前 N 次 provider 请求投影原文（0 = 关闭）。 */
    graceSends: number;
    /** EPR 二期总开关：启发式无收益的大 bash 日志走 LLM 回执（默认关）。 */
    llmReducer: boolean;
    /** 回执模型（"provider/model"）；空串 = 跟随会话当前模型（设置表单勾选「使用当前 session 模型」）。 */
    reducerModel: string;
    /** 回执生成的 maxTokens。 */
    reducerMaxTokens: number;
}

const DEFAULT_CONFIG: CompressorConfig = {
    enabled: true,
    tools: { bash: true, grep: true, mcp: true, web: true, other: false },
    graceSends: 2,
    llmReducer: false,
    reducerModel: "",
    reducerMaxTokens: 2048,
};

/** 低于该长度的输出不做压缩（压缩开销/信息风险大于收益）。 */
export const MIN_CHARS = 1200;
/** 观察归档门槛：≥10KB 的输出走 Observation 生命周期（SoL-Pi 同款阈值）。 */
export const OBSERVATION_MIN_BYTES = 10 * 1024;

export type ToolGroup = keyof CompressorToolToggles;
export type ToolGroupResolution = { group: ToolGroup } | { group: "never" };

/** 工具名 → 开关组。headroom_ 前缀（本扩展工具）永不压缩。 */
export function toolGroupOf(toolName: string): ToolGroupResolution {
    if (toolName.startsWith("headroom_")) return { group: "never" };
    // powershell 输出形态同 bash（命令日志），归 bash 组
    if (toolName === "bash" || toolName === "powershell") return { group: "bash" };
    // web 工具单列一组（web_search 名字含 search，须在 grep 判断前拦截）
    if (toolName === "web_search" || toolName === "web_fetch") return { group: "web" };
    if (/^grep/i.test(toolName) || /search/i.test(toolName)) return { group: "grep" };
    // MCP 工具名前缀已改 mcp__<server>__<tool>（上游 createMcpToolName）；startsWith
    // ("mcp_") 对新名也命中，改精确前缀防未来其它 mcp_ 开头的非 MCP 工具误入
    if (toolName.startsWith("mcp__")) return { group: "mcp" };
    return { group: "other" };
}

function coerceBoolean(value: unknown, fallback: boolean): boolean {
    return typeof value === "boolean" ? value : fallback;
}

function coerceNumber(value: unknown, fallback: number, min: number, max: number): number {
    if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
    return Math.min(max, Math.max(min, Math.floor(value)));
}

function coerceString(value: unknown, fallback: string): string {
    return typeof value === "string" ? value : fallback;
}

/** 读取生效配置：类型不合法的字段逐项回落默认值，整体缺失返回全默认。 */
export function readConfig(): CompressorConfig {
    const raw = configuredConfig?.get<Record<string, unknown>>();
    if (!raw || typeof raw !== "object") return DEFAULT_CONFIG;

    const rawTools = typeof raw.tools === "object" && raw.tools !== null
        ? (raw.tools as Record<string, unknown>)
        : {};

    return {
        enabled: coerceBoolean(raw.enabled, DEFAULT_CONFIG.enabled),
        tools: {
            bash: coerceBoolean(rawTools.bash, DEFAULT_CONFIG.tools.bash),
            grep: coerceBoolean(rawTools.grep, DEFAULT_CONFIG.tools.grep),
            mcp: coerceBoolean(rawTools.mcp, DEFAULT_CONFIG.tools.mcp),
            web: coerceBoolean(rawTools.web, DEFAULT_CONFIG.tools.web),
            other: coerceBoolean(rawTools.other, DEFAULT_CONFIG.tools.other),
        },
        graceSends: coerceNumber(raw.graceSends, DEFAULT_CONFIG.graceSends, 0, 8),
        llmReducer: coerceBoolean(raw.llmReducer, DEFAULT_CONFIG.llmReducer),
        reducerModel: coerceString(raw.reducerModel, DEFAULT_CONFIG.reducerModel),
        reducerMaxTokens: coerceNumber(raw.reducerMaxTokens, DEFAULT_CONFIG.reducerMaxTokens, 256, 32768),
    };
}

/** 局部更新配置（未提供的键保持现值）。 */
export function updateCompressorConfig(
    patch: Partial<Omit<CompressorConfig, "tools">> & { tools?: Partial<CompressorToolToggles> },
): void {
    if (!configuredConfig) {
        throw new Error("[context-compressor] config domain not configured");
    }
    configuredConfig.update((current) => {
        const currentTools = typeof current.tools === "object" && current.tools !== null
            ? (current.tools as Record<string, unknown>)
            : {};
        return {
            ...current,
            enabled: patch.enabled ?? coerceBoolean(current.enabled, DEFAULT_CONFIG.enabled),
            tools: {
                bash: patch.tools?.bash ?? coerceBoolean(currentTools.bash, DEFAULT_CONFIG.tools.bash),
                grep: patch.tools?.grep ?? coerceBoolean(currentTools.grep, DEFAULT_CONFIG.tools.grep),
                mcp: patch.tools?.mcp ?? coerceBoolean(currentTools.mcp, DEFAULT_CONFIG.tools.mcp),
                web: patch.tools?.web ?? coerceBoolean(currentTools.web, DEFAULT_CONFIG.tools.web),
                other: patch.tools?.other ?? coerceBoolean(currentTools.other, DEFAULT_CONFIG.tools.other),
            },
            graceSends: patch.graceSends ?? coerceNumber(current.graceSends, DEFAULT_CONFIG.graceSends, 0, 8),
            llmReducer: patch.llmReducer ?? coerceBoolean(current.llmReducer, DEFAULT_CONFIG.llmReducer),
            reducerModel: patch.reducerModel ?? coerceString(current.reducerModel, DEFAULT_CONFIG.reducerModel),
            reducerMaxTokens: patch.reducerMaxTokens
                ?? coerceNumber(current.reducerMaxTokens, DEFAULT_CONFIG.reducerMaxTokens, 256, 32768),
        };
    });
}

/** 工具是否在压缩白名单内（组开关 + 全局开关共同裁决）。 */
export function isToolCompressible(toolName: string): boolean {
    const config = readConfig();
    if (!config.enabled) return false;
    const resolution = toolGroupOf(toolName);
    if (resolution.group === "never") return false;
    return config.tools[resolution.group];
}


