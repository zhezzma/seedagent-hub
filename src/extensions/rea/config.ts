// src/extensions/rea/config.ts
// rea 扩展配置（application.json 的 extensions["rea"] 区块，扁平键，与
// open-code-review 同惯例）。配置只决定"注册出去的 MCP 条目长什么样"；
// 工具本体在 MCP 子系统（<DATA_DIR>/mcp/servers.json 的托管条目），扩展不包工具。
import type { ExtensionConfigDomain, ExtensionLogger } from "@seedagent/sdk";

let configuredConfig: Pick<ExtensionConfigDomain, "get" | "update"> | undefined;
let configuredLog: Pick<ExtensionLogger, "error"> | undefined;

export function configureReaConfig(opts: {
    config: Pick<ExtensionConfigDomain, "get" | "update">;
    log: Pick<ExtensionLogger, "error">;
}): void {
    configuredConfig = opts.config;
    configuredLog = opts.log;
}

export interface ReaExtensionConfig {
    /** MCP 条目的 agent 可见性："*" 全部（默认），否则显式 agentId 列表。 */
    readonly agents: string[] | "*";
    /** 拉起 rea mcp 子进程的 node 可执行文件；缺省 process.execPath（本进程 node）。 */
    readonly nodePath: string;
    /** REA_MCP_MAX_RESPONSE_BYTES（rea 官方瘦身变量）；缺省不注入。 */
    readonly maxResponseBytes?: number;
}

const EXTENSION_ID = "rea";

function describeInvalidValue(raw: unknown): string {
    if (raw === null) return "null";
    const type = typeof raw;
    if (type === "string" || type === "number" || type === "boolean") {
        return JSON.stringify(raw);
    }
    try {
        return JSON.stringify(raw) ?? String(raw);
    } catch {
        return Object.prototype.toString.call(raw);
    }
}

/**
 * agents 严格归一化：
 * - undefined → "*"（未配置时保持默认全部可见）
 * - "*" → "*"
 * - string[] → 清洗空白串并去重；若含 "*" 则归一为 "*"（对齐 src/mcp/types.ts:validateAgents）
 * - 显式非法类型（如 "coder" / null / 123 / {} / 含非字符串元素的数组）→ 抛 Error（fail-fast，绝不静默回退 "*"）
 */
export function parseAgentsInput(raw: unknown): string[] | "*" {
    if (raw === "*" || raw === undefined) return "*";
    if (Array.isArray(raw) && raw.every((a): a is string => typeof a === "string")) {
        const cleaned = [...new Set(raw.map((a) => a.trim()).filter((a) => a !== ""))];
        if (cleaned.includes("*")) return "*";
        return cleaned;
    }
    throw new Error(`rea 配置字段 agents 非法：必须是 "*" 或字符串数组（收到 ${describeInvalidValue(raw)}）`);
}

/** 读路径归一化：配置非法时不抛崩启动，但按 fail-closed 降级为 []（不分配给任何 agent）并记错误日志，绝不反向放宽到 "*"。 */
function loadAgents(raw: unknown): string[] | "*" {
    try {
        return parseAgentsInput(raw);
    } catch (error) {
        (configuredLog?.error ?? console.error)(
            `[rea] 配置字段 agents 非法，已按 fail-closed 降级为空白名单 []：${error instanceof Error ? error.message : String(error)}`,
        );
        return [];
    }
}

function normalizeNodePath(raw: unknown): string {
    return typeof raw === "string" && raw.trim() !== "" ? raw.trim() : process.execPath;
}

function normalizeMaxResponseBytes(raw: unknown): number | undefined {
    if (typeof raw !== "number" || !Number.isFinite(raw) || raw <= 0) return undefined;
    return Math.floor(raw);
}

function readSetting<T>(key: string): T | undefined {
    return configuredConfig?.get<Record<string, unknown>>()?.[key] as T | undefined;
}

/** 读 extensions["rea"] 区块；未配置字段回退默认；非法 agents 按 fail-closed 降级为 [] 并记错。 */
export function loadConfig(): ReaExtensionConfig {
    return {
        agents: loadAgents(readSetting<unknown>("agents")),
        nodePath: normalizeNodePath(readSetting<unknown>("nodePath")),
        maxResponseBytes: normalizeMaxResponseBytes(readSetting<unknown>("maxResponseBytes")),
    };
}

/** 整体保存（设置表单 POST）；显式非法 agents 直接抛错 fail-fast 拒绝落盘；返回清洗后的生效值。 */
export function saveConfig(next: Partial<ReaExtensionConfig>): ReaExtensionConfig {
    const merged: ReaExtensionConfig = {
        agents: parseAgentsInput(next.agents),
        nodePath: normalizeNodePath(next.nodePath),
        maxResponseBytes: normalizeMaxResponseBytes(next.maxResponseBytes),
    };
    if (!configuredConfig) {
        throw new Error("[rea] config domain not configured");
    }
    configuredConfig.update(() => ({
        agents: merged.agents,
        nodePath: merged.nodePath,
        ...(merged.maxResponseBytes !== undefined ? { maxResponseBytes: merged.maxResponseBytes } : {}),
    }));
    return merged;
}

/** MCP 托管条目 id（同时是工具名前缀来源：mcp__rea__<tool>）。 */
export const REA_SERVER_ID = "rea";
/** 托管标记值（mcp-entry 注册/注销与判断共用，防误删用户手配的同名条目）。 */
export const REA_MANAGED_BY = "extension:rea";
