/**
 * MCP 服务端双模鉴权：
 * 1. 能力密钥（适配 Gemini / ChatGPT 网页端「无认证」直连）：
 *    - 路径密钥：/mcp/<secretKey>
 *    - Query 密钥：?secret-key=<secretKey>（或 ?key=）
 *    - Header 密钥：x-secret-key 或 Authorization: Bearer <secretKey>
 *    全程 crypto.timingSafeEqual 常量时间比对，严禁向日志输出密钥。
 *
 * 2. 轻量内置 OAuth 2.1（适配强制 OAuth 发现的客户端）：
 *    - RFC 9728 Protected Resource Metadata: /.well-known/oauth-protected-resource
 *    - RFC 8414 Authorization Server Metadata: /.well-known/oauth-authorization-server
 *    - RFC 7591 Dynamic Client Registration: POST /mcp/oauth/register（带每 IP + 全局限流、去重与活跃保护淘汰）
 *    - 授权确认页（仅放行已注册客户端或 loopback 本地客户端、PKCE S256 强制、CSRF 双提交绑定全参数、
 *      RFC 8707 resource 校验、RFC 9207 iss 回传）：GET/POST /mcp/oauth/authorize
 *    - Token 换取与刷新（RFC 8707 resource 归一化绑定、refresh 独立过期与重放整族吊销）：POST /mcp/oauth/token
 *    - 落盘仅保存 SHA-256 哈希（<DATA_DIR>/extension-data/mcp-server/oauth.json，0600 权限，不落明文 token）。
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Context } from "hono";
import { getConnInfo } from "@hono/node-server/conninfo";
import { getMcpServerContext } from "./ctx.js";
import { writeFileAtomicSync } from "../../shared/atomic-write.js";
import { MCP_SERVER_EXTENSION_ID, resolveServerPort, type McpServerConfig } from "./config.js";
import { detectHostIpv4Addresses } from "./endpoints.js";
import type { McpAuditEntry } from "./audit.js";

const ACCESS_TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 天
const REFRESH_TOKEN_TTL_MS = 90 * 24 * 60 * 60 * 1000; // 90 天
const AUTH_CODE_TTL_MS = 5 * 60 * 1000; // 5 分钟
const CSRF_TTL_MS = 10 * 60 * 1000; // 10 分钟
const PENDING_CLIENT_TTL_MS = 15 * 60 * 1000; // 未完成授权的匿名 DCR 客户端仅驻留内存 15 分钟
const CLIENT_EVICTION_GRACE_MS = 10 * 60 * 1000; // 持久化客户端创建 10 分钟内受保护不被淘汰
const MAX_CLIENTS = 100;
const MAX_PENDING_CLIENTS = 100;
const MAX_PENDING_CLIENTS_PER_SOURCE = 10;
const MAX_TOKENS = 200;
const MAX_AUTH_CODES = 200;
const MAX_CSRF_TOKENS = 500;
const MAX_CSRF_TOKENS_PER_SOURCE = 20;
const MAX_USED_REFRESH_HASHES = 500;
export const MAX_REDIRECT_URIS_PER_CLIENT = 10;
export const MAX_REDIRECT_URI_LENGTH = 512;

/** RFC 7636 S256 code_challenge（32 字节 SHA-256 的 base64url 固定 43 字符）。 */
const PKCE_S256_CHALLENGE_RE = /^[A-Za-z0-9_-]{43}$/;
const PKCE_VERIFIER_RE = /^[A-Za-z0-9\-._~]{43,128}$/;

interface RegisteredClient {
    readonly clientId: string;
    readonly clientName: string;
    readonly redirectUris: string[];
    readonly createdAt: number;
}

interface PendingRegisteredClient extends RegisteredClient {
    readonly expiresAt: number;
    readonly sourceKey?: string;
}

interface PendingAuthCode {
    readonly code: string;
    readonly clientId: string;
    readonly redirectUri: string;
    readonly codeChallenge: string;
    readonly codeChallengeMethod: "S256";
    readonly scope: string;
    readonly resource?: string;
    readonly expiresAt: number;
}

interface PendingCsrfToken {
    readonly token: string;
    readonly clientId: string;
    readonly redirectUri: string;
    readonly codeChallenge: string;
    readonly scope: string;
    readonly resource: string;
    readonly expiresAt: number;
    readonly sourceKey?: string;
}

interface StoredTokenRecord {
    readonly accessTokenHash: string;
    readonly refreshTokenHash: string;
    readonly clientId: string;
    readonly scope: string;
    readonly resource?: string;
    readonly issuedAt: number;
    readonly expiresAt: number;
    readonly refreshExpiresAt: number;
}

export interface IssuedTokenPair {
    readonly accessToken: string;
    readonly refreshToken: string;
    readonly clientId: string;
    readonly scope: string;
    readonly resource?: string;
    readonly issuedAt: number;
    readonly expiresAt: number;
}

interface PersistedOAuthState {
    clients: RegisteredClient[];
    tokens: StoredTokenRecord[];
    /** 已消耗的 refresh token hash → clientId（跨重启保留重放检测记录）。 */
    usedRefreshHashes?: Array<[string, string]>;
}

export function safeSecretEqual(candidate: string | undefined, expected: string): boolean {
    if (!candidate || !expected) return false;
    const a = Buffer.from(candidate, "utf8");
    const b = Buffer.from(expected, "utf8");
    if (a.length !== b.length) return false;
    return timingSafeEqual(a, b);
}

export function isValidPkceChallenge(value: string): boolean {
    return PKCE_S256_CHALLENGE_RE.test(value);
}

/** 归一化 RFC 8707 resource URI（去首尾空白与末尾斜杠，兼容客户端传 `/mcp/`）。 */
export function normalizeResourceUri(raw: string | undefined): string {
    if (!raw) return "";
    return raw.trim().replace(/\/+$/, "");
}

function sha256Base64Url(input: string): string {
    return createHash("sha256").update(input, "utf8").digest("base64url");
}

function sha256Hex(input: string): string {
    return createHash("sha256").update(input, "utf8").digest("hex");
}

function isLoopbackHostname(hostname: string): boolean {
    const clean = hostname.toLowerCase().replace(/^\[|\]$/g, "");
    return clean === "localhost" || clean === "127.0.0.1" || clean === "::1";
}

export function isLoopbackIp(ip: string | null | undefined): boolean {
    if (!ip) return false;
    const clean = ip.trim().toLowerCase().replace(/^\[|\]$/g, "");
    return (
        clean === "127.0.0.1" ||
        clean === "::1" ||
        clean === "::ffff:127.0.0.1" ||
        clean.startsWith("127.") ||
        clean.startsWith("::ffff:127.")
    );
}

/**
 * 读取真实 TCP 对端 IP（Node HTTP 服务器下由 @hono/node-server/conninfo 提供；
 * 无底层 socket 的单测环境 app.request() 返回 null）。
 */
export function getRemotePeerIp(c: Context): string | null {
    try {
        const info = getConnInfo(c);
        const addr = info?.remote?.address?.trim();
        if (addr) return addr;
    } catch {
        // 非 Node socket 环境（如 vitest app.request）
    }
    const envIncoming = (c.env as { incoming?: { socket?: { remoteAddress?: string } } } | undefined)?.incoming;
    const fallback = envIncoming?.socket?.remoteAddress?.trim();
    return fallback || null;
}

function isValidClientIpCandidate(raw: string | undefined): string | null {
    if (!raw) return null;
    const trimmed = raw.trim();
    if (!trimmed || trimmed.length > 64 || /[\s"'\\/]/.test(trimmed)) return null;
    return trimmed;
}

function parseHostCandidate(raw: string | undefined): { host: string; hostname: string } | null {
    const trimmed = raw?.trim();
    if (!trimmed || /[\s"'\\/@?<>]/.test(trimmed)) return null;
    try {
        const parsed = new URL(`https://${trimmed}`);
        if (parsed.username || parsed.password || parsed.pathname !== "/" || parsed.search || parsed.hash) {
            return null;
        }
        if (!parsed.hostname) return null;
        return { host: parsed.host.toLowerCase(), hostname: parsed.hostname.toLowerCase() };
    } catch {
        return null;
    }
}

/**
 * 仅在请求带 CF-Ray 且 Host（或 X-Forwarded-Host）匹配已注册 Cloudflare Tunnel 入口时，
 * 才判定为可信 Cloudflare 隧道流量，防止同机共存的 SSH / DevBridge / Nginx 回环流量伪造 CF-Ray + CF-Connecting-IP。
 */
function isTrustedCloudflareTunnelRequest(c: Context): boolean {
    if (!c.req.header("cf-ray")?.trim()) return false;
    const cfEndpoints = getMcpServerContext().host
        .listPublicEndpoints()
        .filter((ep) => ep.trustsProxyHeaders?.includes("cf-ray"));
    if (cfEndpoints.length === 0) return false;

    const candidates = [
        parseHostCandidate(c.req.header("host")),
        parseHostCandidate(c.req.header("x-forwarded-host")?.split(",")[0]),
    ].filter((v): v is { host: string; hostname: string } => v !== null);
    if (candidates.length === 0) return false;

    for (const ep of cfEndpoints) {
        try {
            const parsed = new URL(ep.url);
            const epHost = parsed.host.toLowerCase();
            const epHostname = parsed.hostname.toLowerCase();
            if (candidates.some((cand) => cand.host === epHost || cand.hostname === epHostname)) {
                return true;
            }
        } catch {
            // ignore malformed endpoint URL
        }
    }
    return false;
}

/**
 * 提取不可伪造的限流客户端标识：
 * - 开启 trustProxy 时：
 *   - 绝不凭 CF-Ray 采信 CF-Connecting-IP；仅读取 X-Forwarded-For **最右侧**（受信任反代追加的真实客户端项），
 *     次选 X-Real-IP，最后回退 peerIp；
 * - 未开启 trustProxy 时：
 *   - 仅当回环对端、携带 CF-Ray 且 Host / X-Forwarded-Host 命中已注册 Cloudflare 隧道入口时采信 CF-Connecting-IP；
 *   - 其余情况（含未显式开启 trustProxy 的本机 Nginx/Caddy/SSH/DevBridge）**绝不自动采信**
 *     X-Forwarded-For / X-Real-IP / CF-Connecting-IP，强制回退真实 peerIp；
 * - 无 socket 的单测环境：仅在 trustProxy=true 时取代理头，否则退回 "direct"。
 */
export function extractClientRateKey(c: Context, config: McpServerConfig, peerIpOverride?: string | null): string {
    const peerIp = peerIpOverride !== undefined ? peerIpOverride : getRemotePeerIp(c);

    if (config.trustProxy) {
        const xff = c.req.header("x-forwarded-for");
        if (xff) {
            const parts = xff.split(",").map((s) => s.trim()).filter(Boolean);
            // 取最右侧由受信任代理追加的客户端 IP，避免攻击者通过左侧伪造值绕过限流
            const rightmost = isValidClientIpCandidate(parts[parts.length - 1]);
            if (rightmost) return rightmost;
        }
        const realIp = isValidClientIpCandidate(c.req.header("x-real-ip"));
        if (realIp) return realIp;
    } else if (isLoopbackIp(peerIp) && isTrustedCloudflareTunnelRequest(c)) {
        const cfIp = isValidClientIpCandidate(c.req.header("cf-connecting-ip"));
        if (cfIp) return cfIp;
    }

    if (peerIp) return peerIp;
    return "direct";
}

/** 严格解析并验证 origin（拒绝引号、空白、userinfo、路径、查询串，防止头注入与投毒）。 */
function parseStrictOrigin(proto: string, host: string): string | null {
    const cleanProto = proto.trim().toLowerCase();
    if (cleanProto !== "http" && cleanProto !== "https") return null;
    const cleanHost = host.trim();
    if (!cleanHost || /[\s"'\\/@?<>]/.test(cleanHost)) return null;
    try {
        const parsed = new URL(`${cleanProto}://${cleanHost}`);
        if (parsed.protocol !== `${cleanProto}:`) return null;
        if (parsed.username || parsed.password) return null;
        if (parsed.pathname !== "/" || parsed.search || parsed.hash) return null;
        if (!parsed.hostname) return null;
        return parsed.origin;
    } catch {
        return null;
    }
}

/** 判定直连请求的 Host 源站是否属于本机已知地址或已注册公网入口（防公网直连 Host Header Poisoning）。 */
function isAllowedDirectHostOrigin(origin: string, knownPublicOrigins: ReadonlySet<string>): boolean {
    if (knownPublicOrigins.has(origin)) return true;
    try {
        const host = new URL(origin).hostname.toLowerCase();
        if (host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "[::1]") {
            return true;
        }
        const localIps = detectHostIpv4Addresses();
        return localIps.includes(host);
    } catch {
        return false;
    }
}

/**
 * 安全推导当前请求对外可见的源站（origin）：
 * 1. 配置了 publicOrigin → 最高优先级；
 * 2. 命中已注册公网入口契约（sharedPublicEndpoints）→ 直接采信；
 * 3. 开启 trustProxy → 采信经严格校验的 X-Forwarded-Host / X-Forwarded-Proto；
 * 4. 回环对端（未开启 trustProxy）：任何推导出的源站都必须命中已注册公网入口或本机已知地址
 *    （localhost / 127.0.0.1 / ::1 / 本机网卡 IP），拒绝经 SSH / DevBridge 回环隧道投毒任意外部 Host；
 * 5. 非回环公网直连（未配置 publicOrigin 且未开启 trustProxy）：仅放行已知本机 IP / localhost / 已注册公网入口，
 *    拒绝任意伪造 Host 域名，回退本机监听地址防止 OAuth 发现文档投毒。
 */
export function resolveRequestOrigin(c: Context, config: McpServerConfig, peerIpOverride?: string | null): string {
    if (config.publicOrigin) return config.publicOrigin;

    const peerIp = peerIpOverride !== undefined ? peerIpOverride : getRemotePeerIp(c);
    const peerIsLoopback = isLoopbackIp(peerIp);
    const knownPublicOrigins = new Set(
        getMcpServerContext().host
            .listPublicEndpoints()
            .map((ep) => {
                try {
                    return new URL(ep.url).origin;
                } catch {
                    return ep.url.replace(/\/+$/, "");
                }
            }),
    );

    const rawHost = c.req.header("host")?.trim() ?? "";
    const reqUrlProto = c.req.url.startsWith("https://") ? "https" : "http";
    const directOrigin = rawHost ? parseStrictOrigin(reqUrlProto, rawHost) : null;

    const forwardedHost = c.req.header("x-forwarded-host")?.split(",")[0]?.trim() ?? "";
    const forwardedProto = c.req.header("x-forwarded-proto")?.split(",")[0]?.trim().toLowerCase() ?? "";

    const effectiveProto = forwardedProto === "https" || forwardedProto === "http" ? forwardedProto : reqUrlProto;
    const candidateHost = forwardedHost || rawHost;
    const forwardedOrigin = candidateHost ? parseStrictOrigin(effectiveProto, candidateHost) : null;

    if (forwardedOrigin) {
        if (knownPublicOrigins.has(forwardedOrigin) || config.trustProxy) {
            return forwardedOrigin;
        }
        if (peerIsLoopback) {
            // 回环对端未开启 trustProxy 时：仅放行已注册公网入口或本机已知地址，拒绝任意外部伪造 Host / X-Forwarded-Host
            const hostMatches = !forwardedHost || (rawHost !== "" && forwardedHost.toLowerCase() === rawHost.toLowerCase());
            if (hostMatches && isAllowedDirectHostOrigin(forwardedOrigin, knownPublicOrigins)) {
                return forwardedOrigin;
            }
            const safeLoopbackOrigin = rawHost ? parseStrictOrigin(effectiveProto, rawHost) : null;
            if (safeLoopbackOrigin && isAllowedDirectHostOrigin(safeLoopbackOrigin, knownPublicOrigins)) {
                return safeLoopbackOrigin;
            }
            if (directOrigin && isAllowedDirectHostOrigin(directOrigin, knownPublicOrigins)) {
                return directOrigin;
            }
            return `http://127.0.0.1:${resolveServerPort()}`;
        }
        // 无底层 socket 的单测环境下，允许仅 X-Forwarded-Proto 升级（Host 未被改写）
        if (peerIp === null && !forwardedHost && directOrigin) {
            return forwardedOrigin;
        }
    }

    if (directOrigin) {
        // 真实 TCP 连接且未开启 trustProxy（公网直连或回环隧道）：严禁把任意外部伪造的 Host 写入 OAuth 元数据
        if (peerIp !== null && !config.trustProxy) {
            if (isAllowedDirectHostOrigin(directOrigin, knownPublicOrigins)) {
                return directOrigin;
            }
            return `http://127.0.0.1:${resolveServerPort()}`;
        }
        return directOrigin;
    }

    try {
        const urlOrigin = new URL(c.req.url).origin;
        if (peerIp !== null && !config.trustProxy && !isAllowedDirectHostOrigin(urlOrigin, knownPublicOrigins)) {
            return `http://127.0.0.1:${resolveServerPort()}`;
        }
        return urlOrigin;
    } catch {
        return `http://127.0.0.1:${resolveServerPort()}`;
    }
}

function escapeHtml(text: string): string {
    return text
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;")
        .replace(/'/g, "&#39;");
}

export function isLoopbackRedirectUri(uri: string): boolean {
    if (!uri || uri.length > MAX_REDIRECT_URI_LENGTH) return false;
    try {
        const parsed = new URL(uri);
        return parsed.protocol === "http:" && isLoopbackHostname(parsed.hostname);
    } catch {
        return false;
    }
}

export function isValidRedirectUri(uri: string): boolean {
    if (!uri || uri.length > MAX_REDIRECT_URI_LENGTH) return false;
    try {
        const parsed = new URL(uri);
        if (parsed.username || parsed.password) return false;
        if (parsed.protocol === "https:") return true;
        if (parsed.protocol === "http:") return isLoopbackHostname(parsed.hostname);
        return false;
    } catch {
        return false;
    }
}

/** 轻量内存滑动窗口限流器（按桶 key 计数，带硬上限防内存无界增长 OOM）。 */
export class SlidingWindowRateLimiter {
    private readonly hits = new Map<string, number[]>();

    constructor(
        private readonly maxRequests: number,
        private readonly windowMs: number,
        private readonly maxKeys = 10_000,
    ) {}

    check(key: string, now = Date.now()): { allowed: true } | { allowed: false; retryAfterSec: number } {
        const cutoff = now - this.windowMs;
        const arr = (this.hits.get(key) ?? []).filter((ts) => ts > cutoff);
        if (arr.length >= this.maxRequests) {
            const oldest = arr[0] ?? now;
            const retryAfterSec = Math.max(1, Math.ceil((oldest + this.windowMs - now) / 1000));
            this.touchKey(key, arr, now);
            return { allowed: false, retryAfterSec };
        }
        arr.push(now);
        this.touchKey(key, arr, now);
        return { allowed: true };
    }

    /** 仅查询是否被封禁（用于认证失败退避，成功请求不计入）。 */
    isBlocked(key: string, now = Date.now()): { blocked: false } | { blocked: true; retryAfterSec: number } {
        const cutoff = now - this.windowMs;
        const arr = (this.hits.get(key) ?? []).filter((ts) => ts > cutoff);
        if (arr.length === 0) {
            this.hits.delete(key);
            return { blocked: false };
        }
        this.hits.set(key, arr);
        if (arr.length >= this.maxRequests) {
            const oldest = arr[0] ?? now;
            return { blocked: true, retryAfterSec: Math.max(1, Math.ceil((oldest + this.windowMs - now) / 1000)) };
        }
        return { blocked: false };
    }

    recordFailure(key: string, now = Date.now()): void {
        const cutoff = now - this.windowMs;
        const arr = (this.hits.get(key) ?? []).filter((ts) => ts > cutoff);
        arr.push(now);
        this.touchKey(key, arr, now);
    }

    get size(): number {
        return this.hits.size;
    }

    clear(): void {
        this.hits.clear();
    }

    /** 更新键并维护 LRU 顺序 + 容量硬上限（超限时先清理过期项，仍超则淘汰最久未活跃桶）。 */
    private touchKey(key: string, arr: number[], now: number): void {
        if (this.hits.has(key)) {
            this.hits.delete(key);
        } else if (this.hits.size >= this.maxKeys) {
            this.prune(now);
            while (this.hits.size >= this.maxKeys) {
                const oldestKey = this.hits.keys().next().value;
                if (oldestKey === undefined) break;
                this.hits.delete(oldestKey);
            }
        }
        this.hits.set(key, arr);
    }

    private prune(now: number): void {
        const cutoff = now - this.windowMs;
        for (const [k, arr] of this.hits) {
            const kept = arr.filter((ts) => ts > cutoff);
            if (kept.length === 0) this.hits.delete(k);
            else this.hits.set(k, kept);
        }
    }
}

export class McpOAuthStore {
    private loaded = false;
    private clients: RegisteredClient[] = [];
    /** 匿名 DCR 暂存池（纯内存、15 分钟 TTL、不落盘；仅在用户确认授权并换取令牌后晋升持久化）。 */
    private readonly pendingClients = new Map<string, PendingRegisteredClient>();
    private tokens: StoredTokenRecord[] = [];
    private readonly codes = new Map<string, PendingAuthCode>();
    private readonly csrfTokens = new Map<string, PendingCsrfToken>();
    /** 已轮换消耗的 refresh token hash → clientId（用于检测 refresh 重放攻击并吊销整族令牌）。 */
    private readonly usedRefreshHashes = new Map<string, string>();
    private readonly filePathOverride?: string;

    constructor(filePathOverride?: string) {
        this.filePathOverride = filePathOverride;
    }

    private filePath(): string {
        return this.filePathOverride ?? join(getMcpServerContext().paths.dataDir, "oauth.json");
    }

    private ensureLoaded(): void {
        if (this.loaded) return;
        this.loaded = true;
        const fp = this.filePath();
        if (!existsSync(fp)) return;
        try {
            const raw = JSON.parse(readFileSync(fp, "utf8")) as Partial<PersistedOAuthState>;
            this.clients = Array.isArray(raw.clients) ? raw.clients : [];
            const now = Date.now();
            this.tokens = Array.isArray(raw.tokens)
                ? raw.tokens.filter(
                      (t) =>
                          t &&
                          typeof t.accessTokenHash === "string" &&
                          typeof t.refreshTokenHash === "string" &&
                          typeof t.refreshExpiresAt === "number" &&
                          t.refreshExpiresAt > now,
                  )
                : [];
            if (Array.isArray(raw.usedRefreshHashes)) {
                for (const pair of raw.usedRefreshHashes.slice(-MAX_USED_REFRESH_HASHES)) {
                    if (Array.isArray(pair) && typeof pair[0] === "string" && typeof pair[1] === "string") {
                        this.usedRefreshHashes.set(pair[0], pair[1]);
                    }
                }
            }
        } catch (error) {
            getMcpServerContext().log.warn(
                `[mcp-server] 读取 OAuth 状态文件失败（以空状态启动）: ${error instanceof Error ? error.message : String(error)}`,
            );
        }
    }

    private persist(): void {
        const fp = this.filePath();
        const data: PersistedOAuthState = {
            clients: this.clients.slice(-MAX_CLIENTS),
            tokens: this.tokens.slice(-MAX_TOKENS),
            usedRefreshHashes: Array.from(this.usedRefreshHashes.entries()).slice(-MAX_USED_REFRESH_HASHES),
        };
        writeFileAtomicSync(fp, JSON.stringify(data, null, 2), { dirMode: 0o700, mode: 0o600 });
    }

    private pruneExpiredCodes(): void {
        const now = Date.now();
        for (const [code, entry] of this.codes) {
            if (entry.expiresAt <= now) this.codes.delete(code);
        }
        for (const [token, entry] of this.csrfTokens) {
            if (entry.expiresAt <= now) this.csrfTokens.delete(token);
        }
        for (const [clientId, pending] of this.pendingClients) {
            if (pending.expiresAt <= now) this.pendingClients.delete(clientId);
        }
    }

    /**
     * 签发绑定到本次完整授权上下文（含 resource 与 scope）的一次性 CSRF token。
     * 仅清理已过期项；若单来源或全局未过期活跃会话已达上限则拒绝签发（返回 null），绝不淘汰合法用户的未过期 CSRF token。
     */
    issueCsrfToken(
        input: {
            clientId: string;
            redirectUri: string;
            codeChallenge: string;
            scope: string;
            resource: string;
        },
        sourceKey?: string,
    ): string | null {
        this.pruneExpiredCodes();
        if (sourceKey) {
            let sourceCount = 0;
            for (const entry of this.csrfTokens.values()) {
                if (entry.sourceKey === sourceKey) sourceCount++;
            }
            if (sourceCount >= MAX_CSRF_TOKENS_PER_SOURCE) {
                return null;
            }
        }
        if (this.csrfTokens.size >= MAX_CSRF_TOKENS) {
            return null;
        }
        const token = randomBytes(24).toString("base64url");
        this.csrfTokens.set(token, {
            token,
            clientId: input.clientId,
            redirectUri: input.redirectUri,
            codeChallenge: input.codeChallenge,
            scope: input.scope,
            resource: normalizeResourceUri(input.resource),
            expiresAt: Date.now() + CSRF_TTL_MS,
            ...(sourceKey ? { sourceKey } : {}),
        });
        return token;
    }

    /** 校验并消费一次性 CSRF token（需同时匹配 cookie、表单字段及完整授权上下文）。 */
    consumeCsrfToken(input: {
        formToken: string;
        cookieToken: string;
        clientId: string;
        redirectUri: string;
        codeChallenge: string;
        scope: string;
        resource: string;
    }): boolean {
        this.pruneExpiredCodes();
        if (!input.formToken || !input.cookieToken) return false;
        if (!safeSecretEqual(input.formToken, input.cookieToken)) return false;
        const entry = this.csrfTokens.get(input.formToken);
        if (!entry) return false;
        this.csrfTokens.delete(input.formToken);
        return (
            entry.expiresAt > Date.now() &&
            entry.clientId === input.clientId &&
            entry.redirectUri === input.redirectUri &&
            entry.codeChallenge === input.codeChallenge &&
            entry.scope === input.scope &&
            entry.resource === normalizeResourceUri(input.resource)
        );
    }

    private insertPersistedClient(client: RegisteredClient): void {
        if (this.clients.some((c) => c.clientId === client.clientId)) return;
        if (this.clients.length >= MAX_CLIENTS) {
            const now = Date.now();
            const activeClientIds = new Set(
                this.tokens.filter((t) => t.refreshExpiresAt > now).map((t) => t.clientId),
            );
            // 优先淘汰「无活跃 token 且超过 10 分钟保护期」的最旧客户端，次选任意无活跃 token 的最旧客户端
            let evictIdx = this.clients.findIndex(
                (c) => !activeClientIds.has(c.clientId) && now - c.createdAt >= CLIENT_EVICTION_GRACE_MS,
            );
            if (evictIdx < 0) {
                evictIdx = this.clients.findIndex((c) => !activeClientIds.has(c.clientId));
            }
            this.clients.splice(evictIdx >= 0 ? evictIdx : 0, 1);
        }
        this.clients.push(client);
    }

    /**
     * 匿名 RFC 7591 DCR 注册：仅写入有界内存暂存池（15 分钟 TTL、零磁盘写入），
     * 绝不驱逐已持久化客户端，也不驱逐未过期的在飞合法待授权客户端（单来源或全局满池直接返回 429）。
     * 客户端在用户确认授权并完成 exchangeAuthCode 后自动晋升并持久化。
     */
    registerPendingClient(
        input: {
            clientName?: string;
            redirectUris: string[];
        },
        sourceKey?: string,
    ): { ok: true; client: RegisteredClient } | { ok: false; retryAfterSec: number; reason: "source_limit" | "global_limit" } {
        this.ensureLoaded();
        this.pruneExpiredCodes();
        const clientName = (input.clientName || "MCP Client").trim().slice(0, 120) || "MCP Client";
        const dedupedUris = Array.from(new Set(input.redirectUris)).slice(0, MAX_REDIRECT_URIS_PER_CLIENT);
        const sortedKey = [...dedupedUris].sort().join("\n");

        // 同名 + 同 redirectUris 集合优先复用已持久化或已暂存客户端
        const existingPersisted = this.clients.find(
            (c) => c.clientName === clientName && [...c.redirectUris].sort().join("\n") === sortedKey,
        );
        if (existingPersisted) return { ok: true, client: existingPersisted };

        for (const pending of this.pendingClients.values()) {
            if (pending.clientName === clientName && [...pending.redirectUris].sort().join("\n") === sortedKey) {
                return {
                    ok: true,
                    client: {
                        clientId: pending.clientId,
                        clientName: pending.clientName,
                        redirectUris: pending.redirectUris,
                        createdAt: pending.createdAt,
                    },
                };
            }
        }

        if (sourceKey) {
            const now = Date.now();
            let sourceCount = 0;
            let sourceEarliest = now + PENDING_CLIENT_TTL_MS;
            for (const pending of this.pendingClients.values()) {
                if (pending.sourceKey === sourceKey) {
                    sourceCount++;
                    if (pending.expiresAt < sourceEarliest) sourceEarliest = pending.expiresAt;
                }
            }
            if (sourceCount >= MAX_PENDING_CLIENTS_PER_SOURCE) {
                const retryAfterSec = Math.max(1, Math.ceil((sourceEarliest - now) / 1000));
                return { ok: false, retryAfterSec, reason: "source_limit" };
            }
        }

        if (this.pendingClients.size >= MAX_PENDING_CLIENTS) {
            const now = Date.now();
            let earliest = now + PENDING_CLIENT_TTL_MS;
            for (const pending of this.pendingClients.values()) {
                if (pending.expiresAt < earliest) earliest = pending.expiresAt;
            }
            const retryAfterSec = Math.max(1, Math.ceil((earliest - now) / 1000));
            return { ok: false, retryAfterSec, reason: "global_limit" };
        }

        const now = Date.now();
        const client: RegisteredClient = {
            clientId: `mcp_${randomBytes(16).toString("base64url")}`,
            clientName,
            redirectUris: dedupedUris,
            createdAt: now,
        };
        this.pendingClients.set(client.clientId, {
            ...client,
            expiresAt: now + PENDING_CLIENT_TTL_MS,
            ...(sourceKey ? { sourceKey } : {}),
        });
        return { ok: true, client };
    }

    /** 认证/显式注册并立即持久化客户端（用于带 secretKey 引导凭证的 DCR 或内部/测试注册）。 */
    registerClient(input: { clientName?: string; redirectUris: string[] }): RegisteredClient {
        this.ensureLoaded();
        const clientName = (input.clientName || "MCP Client").trim().slice(0, 120) || "MCP Client";
        const dedupedUris = Array.from(new Set(input.redirectUris)).slice(0, MAX_REDIRECT_URIS_PER_CLIENT);
        const sortedKey = [...dedupedUris].sort().join("\n");

        // 同名 + 同 redirectUris 集合直接复用，防重复刷盘与挤占槽位
        const existing = this.clients.find(
            (c) => c.clientName === clientName && [...c.redirectUris].sort().join("\n") === sortedKey,
        );
        if (existing) return existing;

        const client: RegisteredClient = {
            clientId: `mcp_${randomBytes(16).toString("base64url")}`,
            clientName,
            redirectUris: dedupedUris,
            createdAt: Date.now(),
        };
        this.insertPersistedClient(client);
        this.persist();
        return client;
    }

    getClient(clientId: string): RegisteredClient | undefined {
        this.ensureLoaded();
        const persisted = this.clients.find((c) => c.clientId === clientId);
        if (persisted) return persisted;
        const pending = this.pendingClients.get(clientId);
        if (!pending) return undefined;
        if (pending.expiresAt <= Date.now()) {
            this.pendingClients.delete(clientId);
            return undefined;
        }
        return {
            clientId: pending.clientId,
            clientName: pending.clientName,
            redirectUris: pending.redirectUris,
            createdAt: pending.createdAt,
        };
    }

    issueAuthCode(input: {
        clientId: string;
        redirectUri: string;
        codeChallenge: string;
        scope: string;
        resource?: string;
    }): string {
        this.pruneExpiredCodes();
        // 防内存堆积：限制在飞授权码总量（FIFO 淘汰最旧项）
        while (this.codes.size >= MAX_AUTH_CODES) {
            const oldest = this.codes.keys().next().value;
            if (oldest === undefined) break;
            this.codes.delete(oldest);
        }
        const normalizedResource = normalizeResourceUri(input.resource);
        const code = randomBytes(24).toString("base64url");
        this.codes.set(code, {
            code,
            clientId: input.clientId,
            redirectUri: input.redirectUri,
            codeChallenge: input.codeChallenge,
            codeChallengeMethod: "S256",
            scope: input.scope,
            ...(normalizedResource ? { resource: normalizedResource } : {}),
            expiresAt: Date.now() + AUTH_CODE_TTL_MS,
        });
        return code;
    }

    exchangeAuthCode(input: {
        code: string;
        clientId: string;
        redirectUri: string;
        codeVerifier: string;
        resource?: string;
        /** 当前服务自身的受众资源 URI（RFC 8707：用于校验 /token 阶段补传的 resource）。 */
        expectedResource?: string;
    }): { ok: true; token: IssuedTokenPair } | { ok: false; error: string; description: string } {
        this.ensureLoaded();
        this.pruneExpiredCodes();
        const entry = this.codes.get(input.code);
        if (!entry) {
            return { ok: false, error: "invalid_grant", description: "Authorization code is invalid or expired" };
        }
        // 授权码一次性消费
        this.codes.delete(input.code);

        if (entry.clientId !== input.clientId || entry.redirectUri !== input.redirectUri) {
            return { ok: false, error: "invalid_grant", description: "client_id or redirect_uri mismatch" };
        }
        if (!PKCE_VERIFIER_RE.test(input.codeVerifier)) {
            return { ok: false, error: "invalid_grant", description: "PKCE code_verifier format is invalid" };
        }
        const computed = sha256Base64Url(input.codeVerifier);
        if (!safeSecretEqual(computed, entry.codeChallenge)) {
            return { ok: false, error: "invalid_grant", description: "PKCE code_verifier verification failed" };
        }
        const rawReqResource = typeof input.resource === "string" ? input.resource.trim() : "";
        const normalizedReqResource = normalizeResourceUri(rawReqResource);
        if (rawReqResource && !normalizedReqResource) {
            return { ok: false, error: "invalid_target", description: "Invalid resource indicator" };
        }
        if (entry.resource) {
            if (normalizedReqResource !== entry.resource) {
                return { ok: false, error: "invalid_target", description: "resource indicator mismatch" };
            }
        } else if (normalizedReqResource) {
            const normalizedExpected = normalizeResourceUri(input.expectedResource);
            if (normalizedExpected && normalizedReqResource !== normalizedExpected) {
                return {
                    ok: false,
                    error: "invalid_target",
                    description: "resource indicator does not match server resource",
                };
            }
        }
        // RFC 8707：/authorize 未传而 /token 补传的合法 resource 一并持久化到令牌受众绑定
        const boundResource = entry.resource ?? normalizedReqResource;

        const now = Date.now();
        const accessToken = `mct_${randomBytes(32).toString("base64url")}`;
        const refreshToken = `mcr_${randomBytes(32).toString("base64url")}`;
        const record: StoredTokenRecord = {
            accessTokenHash: sha256Hex(accessToken),
            refreshTokenHash: sha256Hex(refreshToken),
            clientId: entry.clientId,
            scope: entry.scope,
            ...(boundResource ? { resource: boundResource } : {}),
            issuedAt: now,
            expiresAt: now + ACCESS_TOKEN_TTL_MS,
            refreshExpiresAt: now + REFRESH_TOKEN_TTL_MS,
        };
        // 达上限前先清理已过期的 token 记录，避免误淘汰仍活跃的令牌
        this.tokens = this.tokens.filter((t) => t.refreshExpiresAt > now);
        this.tokens.push(record);
        if (this.tokens.length > MAX_TOKENS) this.tokens.shift();

        // 若该客户端来自匿名 DCR 内存暂存池，授权码换取成功即证明已通过用户密钥确认，晋升至持久化列表
        const pendingClient = this.pendingClients.get(entry.clientId);
        if (pendingClient) {
            this.pendingClients.delete(entry.clientId);
            this.insertPersistedClient({
                clientId: pendingClient.clientId,
                clientName: pendingClient.clientName,
                redirectUris: pendingClient.redirectUris,
                createdAt: pendingClient.createdAt,
            });
        }

        this.persist();
        return {
            ok: true,
            token: {
                accessToken,
                refreshToken,
                clientId: record.clientId,
                scope: record.scope,
                ...(record.resource ? { resource: record.resource } : {}),
                issuedAt: record.issuedAt,
                expiresAt: record.expiresAt,
            },
        };
    }

    exchangeRefreshToken(input: {
        refreshToken: string;
        clientId?: string;
        resource?: string;
        expectedResource?: string;
    }): { ok: true; token: IssuedTokenPair } | { ok: false; error: string; description: string } {
        this.ensureLoaded();
        if (!input.refreshToken) {
            return { ok: false, error: "invalid_grant", description: "Refresh token is required" };
        }
        const hash = sha256Hex(input.refreshToken);

        // OAuth 2.1 refresh 重放检测：若检测到已被轮换消耗的旧 refresh token，立即吊销该 clientId 整族令牌
        const replayedClientId = this.usedRefreshHashes.get(hash);
        if (replayedClientId) {
            this.tokens = this.tokens.filter((t) => t.clientId !== replayedClientId);
            this.persist();
            getMcpServerContext().log.warn(`[mcp-server] 检测到 OAuth refresh token 重放（client=${replayedClientId}），已吊销该客户端全部令牌`);
            return { ok: false, error: "invalid_grant", description: "Refresh token reuse detected; session revoked" };
        }

        const now = Date.now();
        const idx = this.tokens.findIndex((t) => safeSecretEqual(hash, t.refreshTokenHash));
        if (idx < 0) {
            return { ok: false, error: "invalid_grant", description: "Refresh token is invalid or revoked" };
        }
        const existing = this.tokens[idx]!;
        if (existing.refreshExpiresAt <= now) {
            this.tokens.splice(idx, 1);
            this.persist();
            return { ok: false, error: "invalid_grant", description: "Refresh token has expired" };
        }
        if (input.clientId && existing.clientId !== input.clientId) {
            return { ok: false, error: "invalid_grant", description: "client_id mismatch" };
        }

        // RFC 8707：refresh_token 阶段携带 resource 时，校验格式合法性并与已绑定 resource / 服务自身资源一致
        let normalizedReqResource = "";
        if (input.resource !== undefined && input.resource !== "") {
            const rawReqResource = input.resource.trim();
            normalizedReqResource = normalizeResourceUri(rawReqResource);
            let isValidResourceUrl = false;
            if (normalizedReqResource) {
                try {
                    const parsed = new URL(normalizedReqResource);
                    isValidResourceUrl = (parsed.protocol === "http:" || parsed.protocol === "https:") && !parsed.hash;
                } catch {
                    isValidResourceUrl = false;
                }
            }
            if (!isValidResourceUrl) {
                return { ok: false, error: "invalid_target", description: "resource indicator mismatch" };
            }
            if (existing.resource && normalizedReqResource !== normalizeResourceUri(existing.resource)) {
                return { ok: false, error: "invalid_target", description: "resource indicator mismatch" };
            }
            const normalizedExpected = normalizeResourceUri(input.expectedResource);
            if (normalizedExpected && normalizedReqResource !== normalizedExpected) {
                return { ok: false, error: "invalid_target", description: "resource indicator mismatch" };
            }
        }
        const boundResource = existing.resource ?? (normalizedReqResource || undefined);

        // 记录已消费的旧 refresh hash
        if (this.usedRefreshHashes.size >= MAX_USED_REFRESH_HASHES) {
            const oldest = this.usedRefreshHashes.keys().next().value;
            if (oldest !== undefined) this.usedRefreshHashes.delete(oldest);
        }
        this.usedRefreshHashes.set(existing.refreshTokenHash, existing.clientId);

        const accessToken = `mct_${randomBytes(32).toString("base64url")}`;
        const refreshToken = `mcr_${randomBytes(32).toString("base64url")}`;
        const rotated: StoredTokenRecord = {
            accessTokenHash: sha256Hex(accessToken),
            refreshTokenHash: sha256Hex(refreshToken),
            clientId: existing.clientId,
            scope: existing.scope,
            ...(boundResource ? { resource: boundResource } : {}),
            issuedAt: now,
            expiresAt: now + ACCESS_TOKEN_TTL_MS,
            refreshExpiresAt: now + REFRESH_TOKEN_TTL_MS,
        };
        this.tokens.splice(idx, 1, rotated);
        this.persist();
        return {
            ok: true,
            token: {
                accessToken,
                refreshToken,
                clientId: rotated.clientId,
                scope: rotated.scope,
                ...(rotated.resource ? { resource: rotated.resource } : {}),
                issuedAt: rotated.issuedAt,
                expiresAt: rotated.expiresAt,
            },
        };
    }

    verifyAccessToken(candidate: string, expectedResource?: string): boolean {
        this.ensureLoaded();
        if (!candidate) return false;
        const hash = sha256Hex(candidate);
        const normExpected = normalizeResourceUri(expectedResource);
        const now = Date.now();
        for (const token of this.tokens) {
            if (token.expiresAt <= now) continue;
            if (!safeSecretEqual(hash, token.accessTokenHash)) continue;
            if (token.resource && normExpected && normalizeResourceUri(token.resource) !== normExpected) {
                continue;
            }
            return true;
        }
        return false;
    }

    activeTokenCount(): number {
        this.ensureLoaded();
        const now = Date.now();
        return this.tokens.filter((t) => t.expiresAt > now).length;
    }

    revokeAll(): number {
        this.ensureLoaded();
        const count = this.tokens.length;
        this.tokens = [];
        this.pendingClients.clear();
        this.codes.clear();
        this.csrfTokens.clear();
        this.usedRefreshHashes.clear();
        this.persist();
        return count;
    }
}

export const mcpOAuthStore = new McpOAuthStore();

export type McpAuthResult =
    | { ok: true; authKind: McpAuditEntry["authKind"] }
    | { ok: false; status: 401; error: string; wwwAuthenticate?: string };

/**
 * 统一鉴权入口：
 * 1) 路径密钥 /mcp/:secret
 * 2) Query 密钥 ?secret-key= / ?key=
 * 3) Header 密钥 x-secret-key 或 Authorization: Bearer <secretKey>
 * 4) OAuth 2.1 Bearer access token（allowOAuth=true 时，校验 RFC 8707 resource 绑定）
 */
export function authenticateMcpRequest(
    c: Context,
    config: McpServerConfig,
    pathSecret?: string,
    oauthStore: McpOAuthStore = mcpOAuthStore,
): McpAuthResult {
    // 1. 路径密钥
    if (pathSecret !== undefined) {
        if (safeSecretEqual(pathSecret, config.secretKey)) {
            return { ok: true, authKind: "secret-path" };
        }
        return { ok: false, status: 401, error: "Invalid MCP secret key" };
    }

    // 2. Query 密钥
    const querySecret = c.req.query("secret-key") ?? c.req.query("key");
    if (querySecret !== undefined) {
        if (safeSecretEqual(querySecret, config.secretKey)) {
            return { ok: true, authKind: "secret-query" };
        }
        return { ok: false, status: 401, error: "Invalid MCP secret key" };
    }

    // 3. x-secret-key header
    const headerSecret = c.req.header("x-secret-key");
    if (headerSecret !== undefined) {
        if (safeSecretEqual(headerSecret, config.secretKey)) {
            return { ok: true, authKind: "secret-header" };
        }
        return { ok: false, status: 401, error: "Invalid MCP secret key" };
    }

    const origin = resolveRequestOrigin(c, config);
    const expectedResource = `${origin}/mcp`;

    // 4. Authorization: Bearer <secretKey | oauthAccessToken>
    const authHeader = c.req.header("authorization");
    if (authHeader) {
        const match = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
        const token = match?.[1]?.trim();
        if (token) {
            if (safeSecretEqual(token, config.secretKey)) {
                return { ok: true, authKind: "secret-header" };
            }
            if (config.allowOAuth && oauthStore.verifyAccessToken(token, expectedResource)) {
                return { ok: true, authKind: "oauth" };
            }
        }
    }

    const wwwAuthenticate = config.allowOAuth
        ? `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource", error="invalid_token"`
        : undefined;
    return {
        ok: false,
        status: 401,
        error: "Unauthorized: provide a valid MCP secret key or OAuth Bearer token",
        ...(wwwAuthenticate ? { wwwAuthenticate } : {}),
    };
}

/** RFC 9728 Protected Resource Metadata 文档。 */
export function buildProtectedResourceMetadata(origin: string): Record<string, unknown> {
    return {
        resource: `${origin}/mcp`,
        authorization_servers: [origin],
        bearer_methods_supported: ["header"],
        scopes_supported: ["mcp"],
    };
}

/** RFC 8414 Authorization Server Metadata 文档。 */
export function buildAuthorizationServerMetadata(origin: string): Record<string, unknown> {
    return {
        issuer: origin,
        authorization_endpoint: `${origin}/mcp/oauth/authorize`,
        token_endpoint: `${origin}/mcp/oauth/token`,
        registration_endpoint: `${origin}/mcp/oauth/register`,
        response_types_supported: ["code"],
        grant_types_supported: ["authorization_code", "refresh_token"],
        code_challenge_methods_supported: ["S256"],
        token_endpoint_auth_methods_supported: ["none"],
        scopes_supported: ["mcp"],
    };
}

/**
 * 严格校验 OAuth client_id 与 redirect_uri：
 * - 已通过 DCR 注册的客户端：必须精确命中其 registered.redirectUris；
 * - 未注册客户端：仅放行本机回环回调（http://127.0.0.1 / localhost / [::1]），
 *   严禁放行任意未注册第三方 https:// 回调（杜绝 Open Redirect 与钓鱼授权码劫持）。
 */
export function verifyOAuthClientAndRedirect(
    oauthStore: McpOAuthStore,
    clientId: string,
    redirectUri: string,
): { ok: true; clientName: string; unregisteredLoopback: boolean } | { ok: false; message: string } {
    if (!clientId || !redirectUri) {
        return { ok: false, message: "client_id and redirect_uri are required" };
    }
    if (!isValidRedirectUri(redirectUri)) {
        return { ok: false, message: "redirect_uri must be https:// or http://localhost|127.0.0.1" };
    }
    const registered = oauthStore.getClient(clientId);
    if (registered) {
        if (!registered.redirectUris.includes(redirectUri)) {
            return { ok: false, message: "redirect_uri does not match registered client" };
        }
        return { ok: true, clientName: registered.clientName, unregisteredLoopback: false };
    }
    if (isLoopbackRedirectUri(redirectUri)) {
        return { ok: true, clientName: `Local Client (${clientId.slice(0, 60)})`, unregisteredLoopback: true };
    }
    return {
        ok: false,
        message: "Unknown OAuth client_id: register via /mcp/oauth/register before authorizing non-loopback redirect_uri",
    };
}

/** 渲染本地单页 OAuth 授权确认表单（含一次性 CSRF token）。 */
export function renderAuthorizeHtml(params: {
    clientName: string;
    clientId: string;
    redirectUri: string;
    state: string;
    codeChallenge: string;
    scope: string;
    resource: string;
    csrfToken: string;
    unregisteredLoopback?: boolean;
    errorMessage?: string;
}): string {
    const errBlock = params.errorMessage
        ? `<p style="color:#fca5a5;background:rgba(248,81,73,0.15);border:1px solid rgba(248,81,73,0.35);padding:10px 12px;border-radius:8px;font-size:14px;">${escapeHtml(params.errorMessage)}</p>`
        : "";
    const unregisteredWarn = params.unregisteredLoopback
        ? `<div class="warn" style="color:#fca5a5;font-weight:600;margin-top:6px;">⚠ 未预先注册的本机回环客户端（未走 DCR 注册），请确认这是您正在使用的本机应用。</div>`
        : "";
    let redirectOrigin = params.redirectUri;
    try {
        redirectOrigin = new URL(params.redirectUri).origin;
    } catch {
        // fallback to full redirectUri
    }
    return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>授权访问 SeedAgent 本地 MCP</title>
<style>
  body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; background:#181818; color:#efefef; display:flex; align-items:center; justify-content:center; min-height:100vh; margin:0; padding:16px; }
  .card { background:#242424; border:1px solid #2e2e2e; border-radius:14px; max-width:460px; width:100%; padding:24px; box-shadow:0 20px 50px rgba(0,0,0,.45); }
  h1 { margin:0 0 8px; font-size:20px; }
  p.sub { margin:0 0 18px; color:#8a8a8a; font-size:14px; line-height:1.5; }
  .meta { background:#1c1c1c; border:1px solid #2e2e2e; border-radius:8px; padding:12px; font-size:13px; margin-bottom:16px; word-break:break-all; line-height:1.6; }
  .origin-highlight { background:rgba(0,177,255,0.12); border:1px solid #00b1ff; color:#efefef; border-radius:6px; padding:8px 10px; margin:6px 0 8px; font-family:monospace; font-size:13px; font-weight:600; }
  .warn { color:#fbbf24; font-size:12px; margin-top:4px; }
  label { display:block; font-size:13px; margin-bottom:6px; color:#d4d4d4; }
  input[type=password] { width:100%; box-sizing:border-box; padding:10px 12px; border-radius:8px; border:1px solid #2e2e2e; background:#363636; color:#efefef; font-size:14px; margin-bottom:16px; }
  input[type=password]:focus { outline:2px solid #00b1ff; border-color:#00b1ff; }
  .actions { display:flex; gap:10px; }
  button { flex:1; padding:10px 14px; border-radius:8px; border:none; font-size:14px; font-weight:600; cursor:pointer; }
  button.approve { background:#00b1ff; color:#ffffff; }
  button.deny { background:#2e2e2e; color:#efefef; }
</style>
</head>
<body>
  <div class="card">
    <h1>授权访问本地 MCP 服务端</h1>
    <p class="sub">外部客户端请求以 OAuth 2.1 访问当前 SeedAgent 的受控 MCP 工具。请仔细核对下方回调目标源站，并输入「本地 MCP 服务端」设置页中的访问密钥以确认授权。</p>
    ${errBlock}
    <div class="meta">
      <div><strong>回调目标源站（Origin）：</strong></div>
      <div class="origin-highlight">${escapeHtml(redirectOrigin)}</div>
      <div><strong>完整回调地址：</strong>${escapeHtml(params.redirectUri)}</div>
      <div><strong>客户端名称：</strong>${escapeHtml(params.clientName)}</div>
      <div class="warn">注意：客户端名称由客户端自报、未经服务端校验，请务必以「回调目标源站」为准。</div>
      ${unregisteredWarn}
    </div>
    <form method="POST" action="/mcp/oauth/authorize">
      <input type="hidden" name="csrf_token" value="${escapeHtml(params.csrfToken)}" />
      <input type="hidden" name="client_id" value="${escapeHtml(params.clientId)}" />
      <input type="hidden" name="redirect_uri" value="${escapeHtml(params.redirectUri)}" />
      <input type="hidden" name="state" value="${escapeHtml(params.state)}" />
      <input type="hidden" name="code_challenge" value="${escapeHtml(params.codeChallenge)}" />
      <input type="hidden" name="code_challenge_method" value="S256" />
      <input type="hidden" name="scope" value="${escapeHtml(params.scope)}" />
      <input type="hidden" name="resource" value="${escapeHtml(params.resource)}" />
      <label for="secret_key">MCP 访问密钥（Secret Key）</label>
      <input id="secret_key" name="secret_key" type="password" autocomplete="off" required placeholder="粘贴设置页中的 MCP Secret Key" />
      <div class="actions">
        <button class="deny" type="submit" name="decision" value="deny" formnovalidate>拒绝</button>
        <button class="approve" type="submit" name="decision" value="approve">确认授权</button>
      </div>
    </form>
  </div>
</body>
</html>`;
}
