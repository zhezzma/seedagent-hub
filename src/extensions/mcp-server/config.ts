/**
 * mcp-server 扩展配置持久化（application.json → extensions["mcp-server"]）。
 *
 * 独立于 seedagent 全局 BEARER_TOKEN：首次读取若无 secretKey 自动生成 32 字节
 * base64url 随机密钥并落盘，确保「泄露 MCP 连接 URL ≠ 泄露全局管理令牌」。
 */
import { randomBytes } from "node:crypto";
import { existsSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, resolve, sep } from "node:path";
import { getMcpServerContext, stripWin32ExtendedPrefix } from "./ctx.js";
import { isRecord } from "../../shared/record.js";

export const MCP_SERVER_EXTENSION_ID = "mcp-server";

export interface McpServerPermissions {
    allowRead: boolean;
    allowWrite: boolean;
    allowDelete: boolean;
    allowShell: boolean;
    allowCodemode: boolean;
    allowAgents: boolean;
}

export interface McpServerConfig {
    /** 独立能力密钥（绝不复用全局 BEARER_TOKEN）。 */
    secretKey: string;
    /** 手动配置的本地目录白名单（绝对路径）。 */
    allowedRoots: string[];
    /** 勾选暴露工作区的 Agent ID 列表。 */
    allowedAgentWorkspaces: string[];
    /** 可选公网基址（如服务器反代域名 https://mcp.example.com 或 http://1.2.3.4:3000）。 */
    publicOrigin: string;
    /** 是否启用内置轻量 OAuth 2.1（PKCE + 发现元数据 + 本地授权确认页）。 */
    allowOAuth: boolean;
    /** 是否把白名单根目录下的 AGENTS.md 注入到 MCP initialize.instructions。 */
    includeAgentsMd: boolean;
    /** shell 工具默认超时（秒），最小 1，最大 600。 */
    defaultShellTimeoutSec: number;
    /** 是否信任反向代理的 X-Forwarded-* / X-Real-IP 头（部署在已覆写代理头的本机或外置 Nginx/Caddy 后方时开启；仅公网直连或仅用 Cloudflare Tunnel 时保持关闭）。 */
    trustProxy: boolean;
    permissions: McpServerPermissions;
}

export interface ResolvedRoot {
    /** 稳定标识（手动目录取序号+目录名，agent 取 agent:<id>）。 */
    readonly id: string;
    /** 展示名称。 */
    readonly label: string;
    /** 真实规范绝对路径（已去 Win32 \\?\ 前缀）。 */
    readonly path: string;
    readonly source: "manual" | "agent";
    readonly agentId?: string;
}

export const DEFAULT_PERMISSIONS: McpServerPermissions = {
    allowRead: true,
    allowWrite: false,
    allowDelete: false,
    allowShell: false,
    allowCodemode: true,
    allowAgents: false,
};

export const DEFAULT_SHELL_TIMEOUT_SEC = 60;
export const MAX_SHELL_TIMEOUT_SEC = 600;

export function generateSecretKey(): string {
    return randomBytes(32).toString("base64url");
}

function readBoolean(value: unknown, fallback: boolean): boolean {
    return typeof value === "boolean" ? value : fallback;
}

function readStringArray(value: unknown): string[] {
    if (!Array.isArray(value)) return [];
    const seen = new Set<string>();
    const out: string[] = [];
    for (const item of value) {
        if (typeof item !== "string") continue;
        const trimmed = item.trim();
        if (!trimmed || seen.has(trimmed)) continue;
        seen.add(trimmed);
        out.push(trimmed);
    }
    return out;
}

export function normalizePublicOrigin(raw: unknown): string {
    if (typeof raw !== "string") return "";
    const trimmed = raw.trim().replace(/\/+$/, "");
    if (!trimmed) return "";
    try {
        const parsed = new URL(trimmed);
        if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return "";
        if (parsed.username || parsed.password) return "";
        return parsed.origin;
    } catch {
        return "";
    }
}

function clampShellTimeout(raw: unknown): number {
    const num = typeof raw === "number" ? raw : typeof raw === "string" ? Number(raw.trim()) : NaN;
    if (!Number.isFinite(num) || num <= 0) return DEFAULT_SHELL_TIMEOUT_SEC;
    return Math.min(MAX_SHELL_TIMEOUT_SEC, Math.max(1, Math.round(num)));
}

/**
 * 读取当前 mcp-server 配置；若尚未生成 secretKey，则自动生成并持久化，
 * 保证重启后已粘到客户端的 URL 不意外失效。
 */
export function readMcpServerConfig(): McpServerConfig {
    const ctx = getMcpServerContext();
    const raw = ctx.config.get<Record<string, unknown>>() ?? {};
    const rawPerms = isRecord(raw.permissions) ? raw.permissions : {};

    let secretKey = typeof raw.secretKey === "string" && raw.secretKey.trim().length >= 16
        ? raw.secretKey.trim()
        : "";
    if (!secretKey) {
        secretKey = generateSecretKey();
        ctx.config.update((cur) => ({
            ...cur,
            secretKey,
        }));
    }

    return {
        secretKey,
        allowedRoots: readStringArray(raw.allowedRoots),
        allowedAgentWorkspaces: readStringArray(raw.allowedAgentWorkspaces),
        publicOrigin: normalizePublicOrigin(raw.publicOrigin),
        allowOAuth: readBoolean(raw.allowOAuth, true),
        includeAgentsMd: readBoolean(raw.includeAgentsMd, true),
        defaultShellTimeoutSec: clampShellTimeout(raw.defaultShellTimeoutSec),
        trustProxy: readBoolean(raw.trustProxy, false),
        permissions: {
            allowRead: readBoolean(rawPerms.allowRead, DEFAULT_PERMISSIONS.allowRead),
            allowWrite: readBoolean(rawPerms.allowWrite, DEFAULT_PERMISSIONS.allowWrite),
            allowDelete: readBoolean(rawPerms.allowDelete, DEFAULT_PERMISSIONS.allowDelete),
            allowShell: readBoolean(rawPerms.allowShell, DEFAULT_PERMISSIONS.allowShell),
            allowCodemode: readBoolean(rawPerms.allowCodemode, DEFAULT_PERMISSIONS.allowCodemode),
            allowAgents: readBoolean(rawPerms.allowAgents, DEFAULT_PERMISSIONS.allowAgents),
        },
    };
}

export function saveMcpServerConfig(patch: Partial<McpServerConfig>): McpServerConfig {
    const current = readMcpServerConfig();
    const next: McpServerConfig = {
        secretKey: patch.secretKey && patch.secretKey.trim().length >= 16 ? patch.secretKey.trim() : current.secretKey,
        allowedRoots: patch.allowedRoots !== undefined ? readStringArray(patch.allowedRoots) : current.allowedRoots,
        allowedAgentWorkspaces:
            patch.allowedAgentWorkspaces !== undefined
                ? readStringArray(patch.allowedAgentWorkspaces)
                : current.allowedAgentWorkspaces,
        publicOrigin: patch.publicOrigin !== undefined ? normalizePublicOrigin(patch.publicOrigin) : current.publicOrigin,
        allowOAuth: patch.allowOAuth !== undefined ? Boolean(patch.allowOAuth) : current.allowOAuth,
        includeAgentsMd: patch.includeAgentsMd !== undefined ? Boolean(patch.includeAgentsMd) : current.includeAgentsMd,
        defaultShellTimeoutSec:
            patch.defaultShellTimeoutSec !== undefined
                ? clampShellTimeout(patch.defaultShellTimeoutSec)
                : current.defaultShellTimeoutSec,
        trustProxy: patch.trustProxy !== undefined ? Boolean(patch.trustProxy) : current.trustProxy,
        permissions: {
            allowRead: patch.permissions?.allowRead ?? current.permissions.allowRead,
            allowWrite: patch.permissions?.allowWrite ?? current.permissions.allowWrite,
            allowDelete: patch.permissions?.allowDelete ?? current.permissions.allowDelete,
            allowShell: patch.permissions?.allowShell ?? current.permissions.allowShell,
            allowCodemode: patch.permissions?.allowCodemode ?? current.permissions.allowCodemode,
            allowAgents: patch.permissions?.allowAgents ?? current.permissions.allowAgents,
        },
    };

    getMcpServerContext().config.update((cur) => ({
        ...cur,
        secretKey: next.secretKey,
        allowedRoots: next.allowedRoots,
        allowedAgentWorkspaces: next.allowedAgentWorkspaces,
        publicOrigin: next.publicOrigin,
        allowOAuth: next.allowOAuth,
        includeAgentsMd: next.includeAgentsMd,
        defaultShellTimeoutSec: next.defaultShellTimeoutSec,
        trustProxy: next.trustProxy,
        permissions: next.permissions,
    }));

    return next;
}

/** 一键轮换密钥：立即作废旧的能力 URL。 */
export function rotateMcpServerSecret(): string {
    const nextSecret = generateSecretKey();
    saveMcpServerConfig({ secretKey: nextSecret });
    return nextSecret;
}

function canonicalExistingDir(rawPath: string): string | null {
    try {
        const abs = resolve(rawPath);
        if (!existsSync(abs)) return null;
        if (!statSync(abs).isDirectory()) return null;
        // 优先使用 realpathSync.native：在 Windows 上展开 8.3 短名并还原真实磁盘大小写
        const real =
            typeof realpathSync.native === "function"
                ? realpathSync.native(abs)
                : realpathSync(abs);
        return stripWin32ExtendedPrefix(real);
    } catch {
        return null;
    }
}

/** 路径归一化（剥除 Win32 扩展前缀、保留 POSIX 根 `/`、去尾部斜杠、Win32 小写归一）。 */
export function normalizePathForCompare(p: string): string {
    const stripped = stripWin32ExtendedPrefix(p);
    const clean = stripped === "/" ? "/" : stripped.replace(/[\\/]+$/, "");
    return process.platform === "win32" ? clean.toLowerCase() : clean;
}

/** 判断 candidate 是否等于 parent 或位于 parent 之下（输入可为原始或已归一化路径）。 */
export function isSameOrSubpath(candidate: string, parent: string): boolean {
    const c = normalizePathForCompare(candidate);
    const p = normalizePathForCompare(parent);
    if (!c || !p) return false;
    if (p === "/") return c.startsWith("/");
    return c === p || c.startsWith(p + sep);
}

/** 解析当前 DATA_DIR 的真实磁盘路径（若存在），供路径守卫与根目录校验复用。 */
export function resolveDataRootReal(): string | null {
    return canonicalExistingDir(getMcpServerContext().paths.rootDir);
}

/**
 * 判定手动白名单根目录是否被禁止：
 * - 文件系统根目录（如 `/`、`C:\`）
 * - SeedAgent 数据根目录 `DATA_DIR` 本身及其任意子目录（含凭据/配置/会话库）
 */
export function getForbiddenManualRootReason(real: string, dataRootReal: string | null = resolveDataRootReal()): string | null {
    if (dirname(real) === real) {
        return `禁止将文件系统根目录直接加入白名单：${real}`;
    }
    if (dataRootReal && isSameOrSubpath(real, dataRootReal)) {
        return `禁止将 SeedAgent 数据目录或其子目录（含凭据与配置）加入白名单：${real}`;
    }
    return null;
}

function resolveSafeAgentWorkspace(
    agentId: string,
    dataRootReal: string | null = resolveDataRootReal(),
    logWarnings = false,
): { agentCfg: Record<string, unknown>; real: string } | null {
    const ctx = getMcpServerContext();
    if (!ctx.agents.has(agentId)) return null;
    try {
        const agentCfg = ctx.agents.load(agentId);
        const wsDir = ctx.paths.resolveWorkspaceDir(agentCfg);
        const real = canonicalExistingDir(wsDir);
        if (!real) return null;
        if (dirname(real) === real) {
            if (logWarnings) {
                ctx.log.warn(`[mcp-server] 运行期忽略不安全的 agent "${agentId}" 工作区根目录：${real}`);
            }
            return null;
        }
        if (dataRootReal && isSameOrSubpath(real, dataRootReal)) {
            const defaultAgentWs = canonicalExistingDir(ctx.paths.agentWorkspaceDir(agentId));
            if (!defaultAgentWs || !isSameOrSubpath(real, defaultAgentWs)) {
                if (logWarnings) {
                    ctx.log.warn(
                        `[mcp-server] 运行期忽略位于 DATA_DIR 内的非 workspace 子目录 agent "${agentId}" 工作区：${real}`,
                    );
                }
                return null;
            }
        }
        return { agentCfg, real };
    } catch (error) {
        if (logWarnings) {
            ctx.log.warn(
                `[mcp-server] 解析 agent "${agentId}" 工作区失败（已跳过）: ${error instanceof Error ? error.message : String(error)}`,
            );
        }
        return null;
    }
}

/**
 * 校验指定 Agent 的工作区是否安全可暴露（与 resolveEffectiveRoots 共用同一套判定逻辑）：
 * - Agent 在 agentConfigLoader 中存在
 * - 工作区解析为已存在目录且非文件系统根目录
 * - 若位于 DATA_DIR 之内，必须位于该 Agent 自身的默认 workspace 子目录之下
 */
export function isSafeAgentWorkspace(agentId: string, dataRootReal: string | null = resolveDataRootReal()): boolean {
    return resolveSafeAgentWorkspace(agentId, dataRootReal, false) !== null;
}

/**
 * 合并「手动目录白名单」与「勾选的 Agent 工作区」为真实有效的根目录清单。
 * 自动去重，并在运行期同样执行系统根 / DATA_DIR 禁令（防止手改 application.json 绕过表单校验）。
 */
export function resolveEffectiveRoots(config: McpServerConfig): ResolvedRoot[] {
    const roots: ResolvedRoot[] = [];
    const seen = new Set<string>();
    const dataRootReal = resolveDataRootReal();

    let manualIdx = 0;
    for (const rawPath of config.allowedRoots) {
        const real = canonicalExistingDir(rawPath);
        if (!real) continue;
        const forbidden = getForbiddenManualRootReason(real, dataRootReal);
        if (forbidden) {
            getMcpServerContext().log.warn(`[mcp-server] 运行期忽略非法手动白名单目录：${forbidden}`);
            continue;
        }
        const key = normalizePathForCompare(real);
        if (seen.has(key)) continue;
        seen.add(key);
        manualIdx += 1;
        const name = basename(real) || real;
        roots.push({
            id: `root-${manualIdx}`,
            label: name,
            path: real,
            source: "manual",
        });
    }

    for (const agentId of config.allowedAgentWorkspaces) {
        const resolved = resolveSafeAgentWorkspace(agentId, dataRootReal, true);
        if (!resolved) continue;
        const { agentCfg, real } = resolved;
        const key = normalizePathForCompare(real);
        if (seen.has(key)) continue;
        seen.add(key);
        const labelName = typeof agentCfg.name === "string" && agentCfg.name ? agentCfg.name : "";
        roots.push({
            id: `agent:${agentId}`,
            label: labelName ? `${labelName} (${agentId})` : agentId,
            path: real,
            source: "agent",
            agentId,
        });
    }

    return roots;
}

/** 校验单条手动根目录文本（表单保存用）：必须为已存在的非系统根/非 DATA_DIR 的绝对目录。 */
export function validateManualRootPath(rawPath: string): { ok: true; resolved: string } | { ok: false; message: string } {
    const trimmed = rawPath.trim();
    if (!trimmed) return { ok: false, message: "目录路径不能为空" };
    const isAbs = trimmed.startsWith("/") || /^[a-zA-Z]:[\\/]/.test(trimmed);
    if (!isAbs) return { ok: false, message: `必须是绝对路径：${trimmed}` };
    const real = canonicalExistingDir(trimmed);
    if (!real) return { ok: false, message: `目录不存在或不是文件夹：${trimmed}` };
    const forbidden = getForbiddenManualRootReason(real);
    if (forbidden) {
        return { ok: false, message: forbidden };
    }
    return { ok: true, resolved: real };
}

/** 服务端本机监听端口（与 index.ts 一致：PORT 环境变量优先于 application.json）。 */
export function resolveServerPort(): number {
    const envPort = Number(process.env.PORT);
    if (Number.isInteger(envPort) && envPort > 0 && envPort <= 65535) return envPort;
    return getMcpServerContext().config.host().serverPort;
}
