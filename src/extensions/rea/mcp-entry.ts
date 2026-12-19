// src/extensions/rea/mcp-entry.ts
// rea 的 MCP 托管条目管理：扩展生命周期（enable/disable）与安装/设置变更时，
// 把 rea 注册为 <DATA_DIR>/mcp/servers.json 里带 managedBy 标记的条目——
// 连接、重连、工具注册全部由既有 MCP 子系统承担，本模块只负责"条目存在性"。
//
// 所有权约定：只 upsert/remove 自家标记的条目；用户手写的同名 "rea" 条目
// （无标记）永不被触碰，冲突在设置面板显式报给用户。
import type { ExtensionContext } from "@seedagent/sdk";

import { loadConfig, REA_MANAGED_BY, REA_SERVER_ID, type ReaExtensionConfig } from "./config.js";
import { reaEntryPath, readReaInstallStatus } from "./installer.js";

let configuredCtx: Pick<ExtensionContext, "id" | "agents" | "log" | "host"> | undefined;

export function configureReaMcpEntry(ctx: Pick<ExtensionContext, "id" | "agents" | "log" | "host">): void {
    configuredCtx = ctx;
}

/** 构建 rea 的 MCP 托管条目（stdio：nodePath 拉起包内 bin 脚本的 mcp 子命令）。 */
export function buildReaServerConfig(config: ReaExtensionConfig): Record<string, unknown> {
    const entryPath = reaEntryPath();
    if (!entryPath) {
        throw new Error("rea 运行时未安装或包损坏（找不到 MCP 启动入口）——请先在设置面板安装。");
    }
    return {
        id: REA_SERVER_ID,
        displayName: "REA 逆向工程",
        enabled: true,
        managedBy: configuredCtx?.id ?? REA_MANAGED_BY,
        transport: {
            type: "stdio",
            command: config.nodePath,
            args: [entryPath, "mcp"],
            // rea 官方瘦身变量：响应体上限。其余 REA_* 变量按需在 servers.json 手动加
            //（managedBy 条目被扩展重写时会丢失手改 env——把常用项收进扩展设置是后续活）
            ...(config.maxResponseBytes !== undefined
                ? { env: { REA_MCP_MAX_RESPONSE_BYTES: String(config.maxResponseBytes) } }
                : {}),
        },
        agents: config.agents,
    };
}

function readManagedState(): { registered: boolean; foreign: boolean } {
    if (!configuredCtx) return { registered: false, foreign: false };
    const state = configuredCtx.host.mcp.getManagedServerState(REA_SERVER_ID) as
        | { registered?: unknown; foreign?: unknown }
        | undefined;
    return {
        registered: Boolean(state?.registered),
        foreign: Boolean(state?.foreign),
    };
}

/** 当前是否存在自家托管条目。 */
export function hasManagedEntry(): boolean {
    return readManagedState().registered;
}

/** 存在同名但非托管条目（用户手配）——upsert 拒绝覆盖，设置面板显式提示。 */
export function hasForeignEntry(): boolean {
    return readManagedState().foreign;
}

/**
 * 注册 / 刷新托管条目（enable 与安装完成与设置保存共用）。
 * 三重门禁：扩展全局禁用 / 运行时未安装 / 同名非托管条目冲突，均静默跳过并给 reason
 * （设置面板负责引导；不阻塞调用方）。禁用门禁是开关契约的一半：disable 路径删条目，
 * 禁用期间任何入口（设置表单保存/安装 rpc）都不得重新注册，否则禁用态下工具面复活。
 */
export async function upsertReaEntry(configOverride?: Partial<ReaExtensionConfig>): Promise<{ registered: boolean; reason?: string }> {
    if (!configuredCtx) {
        return { registered: false, reason: "not_configured" };
    }
    if (configuredCtx.agents.isExtensionDisabled("rea")) {
        return { registered: false, reason: "extension_disabled" };
    }
    const config = { ...loadConfig(), ...configOverride };
    const status = readReaInstallStatus();
    if (!status.installed || !status.entryPath) {
        // 未安装或包损坏（缺入口）都归 not_installed：设置面板负责引导，不阻塞扩展启动
        return { registered: false, reason: "not_installed" };
    }
    const result = (await configuredCtx.host.mcp.upsertManagedServer(buildReaServerConfig(config))) as
        | { registered?: boolean; reason?: string }
        | undefined;
    if (!result?.registered) {
        configuredCtx.log.warn("rea 托管条目注册跳过：存在同名非托管 MCP 服务器配置（servers.json 的 rea 条目），请手动处理冲突。");
        return { registered: false, reason: result?.reason };
    }
    return { registered: true };
}

/**
 * 注销托管条目（disable 共用）：只删自家标记的条目；条目不存在或属用户手配时为 no-op。
 * 删除后显式断连（对齐 REST DELETE 路径：store 变更广播只触发 reconcile，不主动断旧连接）。
 */
export async function removeReaEntry(): Promise<{ removed: boolean }> {
    if (!configuredCtx) return { removed: false };
    await configuredCtx.host.mcp.removeManagedServer(REA_SERVER_ID);
    return { removed: true };
}
