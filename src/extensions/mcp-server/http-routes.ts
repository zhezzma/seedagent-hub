/**
 * mcp-server 扩展路由注册入口（严格收束在本扩展内）。
 *
 * 挂载两部分路由：
 * 1. 对外 MCP 与 OAuth 2.1 端点（直接挂顶层 app，位于 /api/* 之外、mountWebStatic 之前）：
 *    - /.well-known/oauth-protected-resource（及 /mcp、/mcp/ 路径插入变体）
 *    - /.well-known/oauth-authorization-server（及 /mcp、/mcp/ 路径插入变体）
 *    - /.well-known/openid-configuration（及 /mcp、/mcp/ 路径插入变体）
 *    - /mcp/oauth/register | /mcp/oauth/authorize | /mcp/oauth/token
 *    - /mcp、/mcp/、/mcp/:secret、/mcp/:secret/（无状态 Streamable HTTP JSON-RPC 2.0）
 *    自带全局禁用门禁（isExtensionGloballyDisabled）、优雅关机门禁、bodyLimit、限流、CORS 与双模鉴权。
 *
 * 2. 管理 API（挂在 /api/extensions/mcp-server 下，受全局 BEARER_TOKEN 保护）：
 *    - GET  /settings
 *    - PUT  /settings
 *    - POST /rotate-secret
 *    - POST /oauth/revoke
 */
import { Hono, type Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import { fail, reply } from "@seedagent/sdk";
import { parseJsonBody } from "../../shared/model-selection.js";
import { getMcpServerContext } from "./ctx.js";
import {
    MAX_SHELL_TIMEOUT_SEC,
    MCP_SERVER_EXTENSION_ID,
    normalizePublicOrigin,
    readMcpServerConfig,
    resolveEffectiveRoots,
    rotateMcpServerSecret,
    saveMcpServerConfig,
    validateManualRootPath,
    type McpServerConfig,
    type McpServerPermissions,
} from "./config.js";
import {
    authenticateMcpRequest,
    buildAuthorizationServerMetadata,
    buildProtectedResourceMetadata,
    extractClientRateKey,
    isValidPkceChallenge,
    isValidRedirectUri,
    MAX_REDIRECT_URIS_PER_CLIENT,
    mcpOAuthStore,
    normalizeResourceUri,
    renderAuthorizeHtml,
    resolveRequestOrigin,
    safeSecretEqual,
    SlidingWindowRateLimiter,
    verifyOAuthClientAndRedirect,
    type McpOAuthStore,
} from "./auth.js";
import { collectExposedMcpEndpoints, type ExposedMcpEndpoint } from "./endpoints.js";
import { handleMcpPostRequest } from "./protocol.js";
import { mcpAuditLog, type McpAuditEntry } from "./audit.js";

const CSRF_COOKIE_NAME = "seedagent_mcp_csrf";
const OAUTH_BODY_LIMIT_BYTES = 64 * 1024;
const MCP_BODY_LIMIT_BYTES = 4 * 1024 * 1024;
const SHUTDOWN_DRAIN_WAIT_MS = 3_000;

function setMcpCorsHeaders(c: Context): void {
    // 无 Cookie 凭证需求：固定 Access-Control-Allow-Origin: *，避免反射任意 Origin 导致缓存污染或恶意页混淆
    c.header("Access-Control-Allow-Origin", "*");
    c.header("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
    c.header(
        "Access-Control-Allow-Headers",
        "Content-Type, Accept, Authorization, X-Secret-Key, Mcp-Session-Id, MCP-Protocol-Version",
    );
    c.header("Access-Control-Expose-Headers", "Mcp-Session-Id, MCP-Protocol-Version, WWW-Authenticate");
}

function setAuthorizeSecurityHeaders(c: Context): void {
    c.header("Cache-Control", "no-store");
    c.header("Pragma", "no-cache");
    c.header("X-Frame-Options", "DENY");
    c.header("X-Content-Type-Options", "nosniff");
    // 不设置 form-action 'self'：Chromium 系浏览器会按 CSP3 对表单提交后的 302 跨源回调校验 form-action，
    // 设 'self' 会直接阻断 OAuth 授权跳转；回调目标安全性由服务端 verifyOAuthClientAndRedirect 强制把关。
    c.header(
        "Content-Security-Policy",
        "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'",
    );
}

function parseCookieValue(cookieHeader: string | undefined, name: string): string {
    if (!cookieHeader) return "";
    for (const part of cookieHeader.split(";")) {
        const eq = part.indexOf("=");
        if (eq < 0) continue;
        const k = part.slice(0, eq).trim();
        if (k === name) {
            try {
                return decodeURIComponent(part.slice(eq + 1).trim());
            } catch {
                return "";
            }
        }
    }
    return "";
}

function setCsrfCookie(c: Context, token: string, origin: string): void {
    const secure = origin.startsWith("https://") ? "; Secure" : "";
    c.header(
        "Set-Cookie",
        `${CSRF_COOKIE_NAME}=${encodeURIComponent(token)}; HttpOnly; SameSite=Lax; Path=/mcp/oauth/authorize; Max-Age=600${secure}`,
    );
}

function clientRateKey(c: Context, config: ReturnType<typeof readMcpServerConfig>): string {
    return extractClientRateKey(c, config);
}

function checkExtensionActive(c: Context): Response | null {
    const ctx = getMcpServerContext();
    if (ctx.agents.isExtensionDisabled(MCP_SERVER_EXTENSION_ID)) {
        return c.json({ error: "MCP server extension is disabled" }, 404);
    }
    if (ctx.host.isShuttingDown()) {
        return c.json({ error: "Server is shutting down" }, 503);
    }
    return null;
}

/** 构造挂在顶层 app 的公网/本机 MCP + OAuth 2.1 路由（导出便于单测直挂 Hono 测试）。 */
export function mountMcpPublicRoutes(
    app: Hono,
    options: {
        oauthStore?: McpOAuthStore;
        dcrLimiter?: SlidingWindowRateLimiter;
        dcrHourlyLimiter?: SlidingWindowRateLimiter;
        dcrGlobalHourlyLimiter?: SlidingWindowRateLimiter;
        authorizeGetGlobalLimiter?: SlidingWindowRateLimiter;
        authFailureLimiter?: SlidingWindowRateLimiter;
        globalAuthFailureLimiter?: SlidingWindowRateLimiter;
        shutdownSignal?: () => AbortSignal;
        trackInFlight?: <T>(promise: Promise<T>) => Promise<T>;
    } = {},
): void {
    const oauthStore = options.oauthStore ?? mcpOAuthStore;
    const dcrLimiter = options.dcrLimiter ?? new SlidingWindowRateLimiter(5, 60_000);
    const dcrHourlyLimiter = options.dcrHourlyLimiter ?? new SlidingWindowRateLimiter(20, 60 * 60_000);
    const dcrGlobalLimiter = new SlidingWindowRateLimiter(30, 60_000, 16);
    const dcrGlobalHourlyLimiter = options.dcrGlobalHourlyLimiter ?? new SlidingWindowRateLimiter(120, 60 * 60_000, 16);
    const authorizeGetLimiter = new SlidingWindowRateLimiter(30, 60_000);
    const authorizeGetGlobalLimiter =
        options.authorizeGetGlobalLimiter ?? new SlidingWindowRateLimiter(120, 60_000, 16);
    const authFailureLimiter = options.authFailureLimiter ?? new SlidingWindowRateLimiter(20, 5 * 60_000);
    const globalAuthFailureLimiter = options.globalAuthFailureLimiter ?? new SlidingWindowRateLimiter(120, 5 * 60_000, 16);
    const defaultAbortController = new AbortController();
    const getShutdownSignal = options.shutdownSignal ?? (() => defaultAbortController.signal);
    const trackInFlight = options.trackInFlight ?? (<T>(promise: Promise<T>): Promise<T> => promise);

    // ── OAuth 2.1 自动发现元数据（RFC 9728 / RFC 8414，仅响应根路径与 /mcp[/] 路径插入变体） ──
    const handleProtectedResource = (c: Context) => {
        setMcpCorsHeaders(c);
        c.header("Cache-Control", "no-store");
        c.header("Vary", "Host");
        const blocked = checkExtensionActive(c);
        if (blocked) return blocked;
        const config = readMcpServerConfig();
        if (!config.allowOAuth) return c.json({ error: "OAuth is disabled" }, 404);
        const origin = resolveRequestOrigin(c, config);
        return c.json(buildProtectedResourceMetadata(origin));
    };

    const handleAuthServerMeta = (c: Context) => {
        setMcpCorsHeaders(c);
        c.header("Cache-Control", "no-store");
        c.header("Vary", "Host");
        const blocked = checkExtensionActive(c);
        if (blocked) return blocked;
        const config = readMcpServerConfig();
        if (!config.allowOAuth) return c.json({ error: "OAuth is disabled" }, 404);
        const origin = resolveRequestOrigin(c, config);
        return c.json(buildAuthorizationServerMetadata(origin));
    };

    app.options("/.well-known/*", (c) => {
        setMcpCorsHeaders(c);
        return c.body(null, 204);
    });
    // 仅对根路径与本服务真实 OAuth 资源路径 /mcp（含尾部斜杠）返回元数据：
    // - PRM 对齐 RFC 9728 §3.3（resource 固定为 ${origin}/mcp），绝不对 /mcp/<secret> 等能力密钥路径或任意子路径返回 200；
    // - AS / OIDC 元数据保留 /mcp[/] 路径插入变体以兼容旧版 MCP 客户端，同样阻断 /mcp/<secret> 与任意子路径。
    app.get("/.well-known/oauth-protected-resource", handleProtectedResource);
    app.get("/.well-known/oauth-protected-resource/mcp", handleProtectedResource);
    app.get("/.well-known/oauth-protected-resource/mcp/", handleProtectedResource);
    app.get("/.well-known/oauth-authorization-server", handleAuthServerMeta);
    app.get("/.well-known/oauth-authorization-server/mcp", handleAuthServerMeta);
    app.get("/.well-known/oauth-authorization-server/mcp/", handleAuthServerMeta);
    app.get("/.well-known/openid-configuration", handleAuthServerMeta);
    app.get("/.well-known/openid-configuration/mcp", handleAuthServerMeta);
    app.get("/.well-known/openid-configuration/mcp/", handleAuthServerMeta);
    // 防止未命中的 OAuth / OIDC 探测路径（含非 GET 方法与任意子路径）落入 mountWebStatic 返回 200 index.html，
    // 同时不误伤无关的 /.well-known/*（如 acme-challenge）；Hono 的 /* 与 oauth-* 均涵盖无尾斜杠前缀及多级子路径。
    const handleWellKnownNotFound = (c: Context) => {
        setMcpCorsHeaders(c);
        c.header("Cache-Control", "no-store");
        return c.json({ error: "Not Found" }, 404);
    };
    app.all("/.well-known/oauth-*", handleWellKnownNotFound);
    app.all("/.well-known/openid-configuration/*", handleWellKnownNotFound);

    // ── OAuth 2.1 DCR / Authorize / Token（强制请求体上限 64KB）──
    app.use(
        "/mcp/oauth/*",
        bodyLimit({
            maxSize: OAUTH_BODY_LIMIT_BYTES,
            onError: (c) => {
                setMcpCorsHeaders(c);
                return c.json({ error: "invalid_request", error_description: "Request body too large" }, 413);
            },
        }),
    );

    // 授权确认页严格禁跨域（收束在扩展内，不修改宿主 src/index.ts）：
    // - GET / POST 经本中间件剥离顶层 cors() 写入的 Access-Control-Allow-* 头；
    // - 宿主顶层 cors() 若短接 OPTIONS 仅返 204 + Access-Control-Allow-Origin: *（无 Credentials），
    //   且 POST 强制依赖 SameSite=Strict HttpOnly CSRF Cookie + Secret Key，跨域预检无法读取响应或携带 Cookie。
    app.use("/mcp/oauth/authorize", async (c, next) => {
        await next();
        const corsHeadersToStrip = [
            "Access-Control-Allow-Origin",
            "Access-Control-Allow-Credentials",
            "Access-Control-Expose-Headers",
            "Access-Control-Allow-Methods",
            "Access-Control-Allow-Headers",
        ];
        try {
            for (const h of corsHeadersToStrip) {
                c.res.headers.delete(h);
            }
        } catch {
            // 兜底：若响应头对象不可变，克隆一份剥离跨域头后的新 Response
            const headers = new Headers(c.res.headers);
            for (const h of corsHeadersToStrip) {
                headers.delete(h);
            }
            c.res = new Response(c.res.body, {
                status: c.res.status,
                statusText: c.res.statusText,
                headers,
            });
        }
    });

    // 授权确认页单独 OPTIONS 路由（无顶层 cors() 独立挂载时生效）
    app.options("/mcp/oauth/authorize", (c) => {
        setAuthorizeSecurityHeaders(c);
        return c.body(null, 204);
    });
    app.options("/mcp/oauth/*", (c) => {
        setMcpCorsHeaders(c);
        return c.body(null, 204);
    });

    app.post("/mcp/oauth/register", async (c) => {
        setMcpCorsHeaders(c);
        c.header("Cache-Control", "no-store");
        const blocked = checkExtensionActive(c);
        if (blocked) return blocked;
        const config = readMcpServerConfig();
        if (!config.allowOAuth) return c.json({ error: "OAuth is disabled" }, 404);

        // 可选引导凭证：携带有效 Authorization: Bearer <secretKey> 时直接持久化并豁免匿名 DCR 限流
        const authHeader = c.req.header("authorization");
        const bearerToken = authHeader ? /^Bearer\s+(.+)$/i.exec(authHeader.trim())?.[1]?.trim() : undefined;
        const hasBootstrapSecret = Boolean(bearerToken && safeSecretEqual(bearerToken, config.secretKey));

        const dcrRateKey = !hasBootstrapSecret ? clientRateKey(c, config) : undefined;
        if (!hasBootstrapSecret && dcrRateKey) {
            const rate = dcrLimiter.check(dcrRateKey);
            if (!rate.allowed) {
                c.header("Retry-After", String(rate.retryAfterSec));
                return c.json({ error: "slow_down", error_description: "Too many client registration requests" }, 429);
            }
            const hourlyRate = dcrHourlyLimiter.check(dcrRateKey);
            if (!hourlyRate.allowed) {
                c.header("Retry-After", String(hourlyRate.retryAfterSec));
                return c.json({ error: "slow_down", error_description: "Too many client registration requests" }, 429);
            }
            const globalRate = dcrGlobalLimiter.check("global-dcr");
            if (!globalRate.allowed) {
                c.header("Retry-After", String(globalRate.retryAfterSec));
                return c.json({ error: "slow_down", error_description: "Client registration rate limit exceeded" }, 429);
            }
            const globalHourlyRate = dcrGlobalHourlyLimiter.check("global-dcr-hourly");
            if (!globalHourlyRate.allowed) {
                c.header("Retry-After", String(globalHourlyRate.retryAfterSec));
                return c.json({ error: "slow_down", error_description: "Client registration rate limit exceeded" }, 429);
            }
        }

        let body: Record<string, unknown>;
        try {
            body = (await c.req.json()) as Record<string, unknown>;
        } catch {
            return c.json({ error: "invalid_client_metadata", error_description: "Invalid JSON body" }, 400);
        }

        const rawUris = body.redirect_uris;
        if (
            !Array.isArray(rawUris) ||
            rawUris.length === 0 ||
            rawUris.length > MAX_REDIRECT_URIS_PER_CLIENT ||
            !rawUris.every((u) => typeof u === "string")
        ) {
            return c.json(
                {
                    error: "invalid_redirect_uri",
                    error_description: `redirect_uris must be a string array with 1..${MAX_REDIRECT_URIS_PER_CLIENT} items`,
                },
                400,
            );
        }
        for (const uri of rawUris as string[]) {
            if (!isValidRedirectUri(uri)) {
                return c.json(
                    {
                        error: "invalid_redirect_uri",
                        error_description: "Each redirect_uri must be https:// or http://localhost|127.0.0.1 (<=512 chars)",
                    },
                    400,
                );
            }
        }

        const clientName = typeof body.client_name === "string" ? body.client_name : "MCP Client";
        let client;
        if (hasBootstrapSecret) {
            client = oauthStore.registerClient({ clientName, redirectUris: rawUris as string[] });
        } else {
            const pendingResult = oauthStore.registerPendingClient(
                { clientName, redirectUris: rawUris as string[] },
                dcrRateKey,
            );
            if (!pendingResult.ok) {
                c.header("Retry-After", String(pendingResult.retryAfterSec));
                return c.json(
                    {
                        error: "slow_down",
                        error_description: "Too many pending client registrations; complete authorization or retry later",
                    },
                    429,
                );
            }
            client = pendingResult.client;
        }
        return c.json(
            {
                client_id: client.clientId,
                client_name: client.clientName,
                redirect_uris: client.redirectUris,
                token_endpoint_auth_method: "none",
                grant_types: ["authorization_code", "refresh_token"],
                response_types: ["code"],
            },
            201,
        );
    });

    app.get("/mcp/oauth/authorize", (c) => {
        setAuthorizeSecurityHeaders(c);
        const blocked = checkExtensionActive(c);
        if (blocked) return blocked;
        const config = readMcpServerConfig();
        if (!config.allowOAuth) return c.text("OAuth is disabled", 404);

        const sourceKey = clientRateKey(c, config);
        const authPageRate = authorizeGetLimiter.check(sourceKey);
        if (!authPageRate.allowed) {
            c.header("Retry-After", String(authPageRate.retryAfterSec));
            return c.text("Too many authorization page requests, please retry later", 429);
        }
        const authPageGlobalRate = authorizeGetGlobalLimiter.check("global-oauth-authorize-get");
        if (!authPageGlobalRate.allowed) {
            c.header("Retry-After", String(authPageGlobalRate.retryAfterSec));
            return c.text("Too many authorization page requests, please retry later", 429);
        }

        const responseType = c.req.query("response_type") ?? "";
        const clientId = c.req.query("client_id") ?? "";
        const redirectUri = c.req.query("redirect_uri") ?? "";
        const state = c.req.query("state") ?? "";
        const codeChallenge = c.req.query("code_challenge") ?? "";
        const codeChallengeMethod = c.req.query("code_challenge_method") ?? "";
        const scope = c.req.query("scope") ?? "mcp";
        const resource = normalizeResourceUri(c.req.query("resource") ?? "");

        if (responseType !== "code") {
            return c.text("Unsupported response_type (expected code)", 400);
        }
        if (codeChallengeMethod !== "S256" || !isValidPkceChallenge(codeChallenge)) {
            return c.text("PKCE with valid S256 code_challenge (43 base64url chars) is required", 400);
        }
        const check = verifyOAuthClientAndRedirect(oauthStore, clientId, redirectUri);
        if (!check.ok) {
            return c.text(check.message, 400);
        }

        const origin = resolveRequestOrigin(c, config);
        const expectedResource = `${origin}/mcp`;
        if (resource && resource !== expectedResource) {
            return c.text(`Invalid resource indicator (expected ${expectedResource})`, 400);
        }

        const csrfToken = oauthStore.issueCsrfToken({ clientId, redirectUri, codeChallenge, scope, resource }, sourceKey);
        if (!csrfToken) {
            c.header("Retry-After", "60");
            return c.text("Authorization server is busy (too many active authorization sessions), please retry shortly", 429);
        }
        setCsrfCookie(c, csrfToken, origin);

        return c.html(
            renderAuthorizeHtml({
                clientName: check.clientName,
                clientId,
                redirectUri,
                state,
                codeChallenge,
                scope,
                resource,
                csrfToken,
                unregisteredLoopback: check.unregisteredLoopback,
            }),
        );
    });

    app.post("/mcp/oauth/authorize", async (c) => {
        setAuthorizeSecurityHeaders(c);
        const blocked = checkExtensionActive(c);
        if (blocked) return blocked;
        const config = readMcpServerConfig();
        if (!config.allowOAuth) return c.text("OAuth is disabled", 404);

        const sourceKey = clientRateKey(c, config);
        const rateKey = `oauth-auth:${sourceKey}`;
        const rateStatus = authFailureLimiter.isBlocked(rateKey);
        if (rateStatus.blocked) {
            c.header("Retry-After", String(rateStatus.retryAfterSec));
            return c.text("Too many failed authorization attempts, please retry later", 429);
        }

        let form: Record<string, unknown>;
        try {
            form = (await c.req.parseBody()) as Record<string, unknown>;
        } catch {
            return c.text("Invalid form body", 400);
        }
        const str = (key: string) => (typeof form[key] === "string" ? (form[key] as string) : "");
        const clientId = str("client_id");
        const redirectUri = str("redirect_uri");
        const state = str("state");
        const codeChallenge = str("code_challenge");
        const codeChallengeMethod = str("code_challenge_method");
        const scope = str("scope") || "mcp";
        const resource = normalizeResourceUri(str("resource"));
        const decision = str("decision");
        const secretKey = str("secret_key");
        const formCsrf = str("csrf_token");
        const cookieCsrf = parseCookieValue(c.req.header("cookie"), CSRF_COOKIE_NAME);

        // 客户端或回调不合法时绝不 302 跳转（防 Open Redirect）
        const check = verifyOAuthClientAndRedirect(oauthStore, clientId, redirectUri);
        if (!check.ok) {
            return c.text(check.message, 400);
        }
        if (codeChallengeMethod !== "S256" || !isValidPkceChallenge(codeChallenge)) {
            return c.text("Invalid PKCE code_challenge or code_challenge_method", 400);
        }

        const origin = resolveRequestOrigin(c, config);
        const expectedResource = `${origin}/mcp`;
        if (resource && resource !== expectedResource) {
            return c.text(`Invalid resource indicator (expected ${expectedResource})`, 400);
        }

        const csrfOk = oauthStore.consumeCsrfToken({
            formToken: formCsrf,
            cookieToken: cookieCsrf,
            clientId,
            redirectUri,
            codeChallenge,
            scope,
            resource,
        });
        if (!csrfOk) {
            return c.text("Invalid or expired authorization session (CSRF check failed). Reload the page and retry.", 403);
        }

        const redirectTarget = new URL(redirectUri);

        if (decision !== "approve") {
            redirectTarget.searchParams.set("error", "access_denied");
            if (state) redirectTarget.searchParams.set("state", state);
            redirectTarget.searchParams.set("iss", origin);
            return c.redirect(redirectTarget.toString(), 302);
        }

        if (!safeSecretEqual(secretKey.trim(), config.secretKey)) {
            const globalStatus = globalAuthFailureLimiter.isBlocked("global-oauth-auth");
            if (globalStatus.blocked) {
                c.header("Retry-After", String(globalStatus.retryAfterSec));
                return c.text("Too many failed authorization attempts, please retry later", 429);
            }
            authFailureLimiter.recordFailure(rateKey);
            globalAuthFailureLimiter.recordFailure("global-oauth-auth");
            // 失败重试时重签发新的 CSRF token，避免用户刷新重填全部参数
            const nextCsrf = oauthStore.issueCsrfToken(
                { clientId, redirectUri, codeChallenge, scope, resource },
                sourceKey,
            );
            if (!nextCsrf) {
                c.header("Retry-After", "60");
                return c.text("Authorization server is busy, please reload and retry shortly", 429);
            }
            setCsrfCookie(c, nextCsrf, origin);
            return c.html(
                renderAuthorizeHtml({
                    clientName: check.clientName,
                    clientId,
                    redirectUri,
                    state,
                    codeChallenge,
                    scope,
                    resource,
                    csrfToken: nextCsrf,
                    unregisteredLoopback: check.unregisteredLoopback,
                    errorMessage: "访问密钥不正确，请核对 SeedAgent「本地 MCP 服务端」设置页中的 Secret Key。",
                }),
                403,
            );
        }

        const code = oauthStore.issueAuthCode({
            clientId,
            redirectUri,
            codeChallenge,
            scope,
            ...(resource ? { resource } : {}),
        });
        redirectTarget.searchParams.set("code", code);
        if (state) redirectTarget.searchParams.set("state", state);
        redirectTarget.searchParams.set("iss", origin);
        return c.redirect(redirectTarget.toString(), 302);
    });

    app.post("/mcp/oauth/token", async (c) => {
        setMcpCorsHeaders(c);
        c.header("Cache-Control", "no-store");
        c.header("Pragma", "no-cache");
        const blocked = checkExtensionActive(c);
        if (blocked) return blocked;
        const config = readMcpServerConfig();
        if (!config.allowOAuth) return c.json({ error: "unsupported_grant_type" }, 404);

        const tokenRateKey = `oauth-token:${clientRateKey(c, config)}`;
        const tokenRateStatus = authFailureLimiter.isBlocked(tokenRateKey);
        if (tokenRateStatus.blocked) {
            c.header("Retry-After", String(tokenRateStatus.retryAfterSec));
            return c.json({ error: "slow_down", error_description: "Too many failed token requests" }, 429);
        }

        let params: Record<string, string> = {};
        const ct = (c.req.header("content-type") || "").toLowerCase();
        if (ct.includes("application/json")) {
            try {
                const json = (await c.req.json()) as Record<string, unknown>;
                for (const [k, v] of Object.entries(json)) {
                    if (typeof v === "string") params[k] = v;
                }
            } catch {
                return c.json({ error: "invalid_request" }, 400);
            }
        } else {
            try {
                const form = await c.req.parseBody();
                for (const [k, v] of Object.entries(form)) {
                    if (typeof v === "string") params[k] = v;
                }
            } catch {
                return c.json({ error: "invalid_request", error_description: "Malformed request body" }, 400);
            }
        }

        const grantType = params.grant_type;
        if (grantType === "authorization_code") {
            const expectedResource = `${resolveRequestOrigin(c, config)}/mcp`;
            const exchanged = oauthStore.exchangeAuthCode({
                code: params.code || "",
                clientId: params.client_id || "",
                redirectUri: params.redirect_uri || "",
                codeVerifier: params.code_verifier || "",
                expectedResource,
                ...(params.resource ? { resource: params.resource } : {}),
            });
            if (!exchanged.ok) {
                const tokenGlobalStatus = globalAuthFailureLimiter.isBlocked("global-oauth-token");
                if (tokenGlobalStatus.blocked) {
                    c.header("Retry-After", String(tokenGlobalStatus.retryAfterSec));
                    return c.json({ error: "slow_down", error_description: "Too many failed token requests" }, 429);
                }
                authFailureLimiter.recordFailure(tokenRateKey);
                globalAuthFailureLimiter.recordFailure("global-oauth-token");
                return c.json({ error: exchanged.error, error_description: exchanged.description }, 400);
            }
            return c.json({
                access_token: exchanged.token.accessToken,
                token_type: "Bearer",
                expires_in: Math.floor((exchanged.token.expiresAt - Date.now()) / 1000),
                refresh_token: exchanged.token.refreshToken,
                scope: exchanged.token.scope,
            });
        }

        if (grantType === "refresh_token") {
            const expectedResource = `${resolveRequestOrigin(c, config)}/mcp`;
            const exchanged = oauthStore.exchangeRefreshToken({
                refreshToken: params.refresh_token || "",
                clientId: params.client_id || undefined,
                expectedResource,
                ...(params.resource ? { resource: params.resource } : {}),
            });
            if (!exchanged.ok) {
                const tokenGlobalStatus = globalAuthFailureLimiter.isBlocked("global-oauth-token");
                if (tokenGlobalStatus.blocked) {
                    c.header("Retry-After", String(tokenGlobalStatus.retryAfterSec));
                    return c.json({ error: "slow_down", error_description: "Too many failed token requests" }, 429);
                }
                authFailureLimiter.recordFailure(tokenRateKey);
                globalAuthFailureLimiter.recordFailure("global-oauth-token");
                return c.json({ error: exchanged.error, error_description: exchanged.description }, 400);
            }
            return c.json({
                access_token: exchanged.token.accessToken,
                token_type: "Bearer",
                expires_in: Math.floor((exchanged.token.expiresAt - Date.now()) / 1000),
                refresh_token: exchanged.token.refreshToken,
                scope: exchanged.token.scope,
            });
        }

        return c.json({ error: "unsupported_grant_type" }, 400);
    });

    // ── Streamable HTTP MCP 端点（强制请求体上限 4MB，兼容尾部斜杠）──
    const mcpBodyLimit = bodyLimit({
        maxSize: MCP_BODY_LIMIT_BYTES,
        onError: (c) => {
            setMcpCorsHeaders(c);
            return c.json({ error: "Request body too large" }, 413);
        },
    });
    app.use("/mcp", mcpBodyLimit);
    app.use("/mcp/", mcpBodyLimit);
    app.use("/mcp/:secret", mcpBodyLimit);
    app.use("/mcp/:secret/", mcpBodyLimit);

    const handleMcpEndpoint = async (c: Context, pathSecret?: string): Promise<Response> => {
        setMcpCorsHeaders(c);
        if (c.req.method === "OPTIONS") {
            return c.body(null, 204);
        }

        const blocked = checkExtensionActive(c);
        if (blocked) return blocked;

        const config = readMcpServerConfig();
        const rateKey = `mcp-auth:${clientRateKey(c, config)}`;
        const rateStatus = authFailureLimiter.isBlocked(rateKey);
        if (rateStatus.blocked) {
            c.header("Retry-After", String(rateStatus.retryAfterSec));
            return c.json({ error: "Too many failed authentication attempts" }, 429);
        }

        const auth = authenticateMcpRequest(c, config, pathSecret, oauthStore);
        if (!auth.ok) {
            // 仅在提供了错误凭证时计入失败退避（无凭证 OAuth 发现探测不计失败；合法凭证绝不受全局失败桶连坐锁死）
            const providedAnyCred =
                pathSecret !== undefined ||
                c.req.query("secret-key") !== undefined ||
                c.req.query("key") !== undefined ||
                c.req.header("x-secret-key") !== undefined ||
                c.req.header("authorization") !== undefined;
            if (providedAnyCred) {
                const mcpGlobalStatus = globalAuthFailureLimiter.isBlocked("global-mcp-auth");
                if (mcpGlobalStatus.blocked) {
                    c.header("Retry-After", String(mcpGlobalStatus.retryAfterSec));
                    return c.json({ error: "Too many failed authentication attempts" }, 429);
                }
                authFailureLimiter.recordFailure(rateKey);
                globalAuthFailureLimiter.recordFailure("global-mcp-auth");
            }
            if (auth.wwwAuthenticate) {
                c.header("WWW-Authenticate", auth.wwwAuthenticate);
            }
            return c.json({ error: auth.error }, auth.status);
        }

        if (c.req.method === "POST") {
            return trackInFlight(
                handleMcpPostRequest(c, config, auth.authKind, {
                    shutdownSignal: getShutdownSignal(),
                }),
            );
        }
        if (c.req.method === "DELETE") {
            return c.body(null, 204);
        }
        if (c.req.method === "GET") {
            // 无状态 Streamable HTTP 规范：不提供服务端主动推送 SSE 流时明确返 405
            c.header("Allow", "POST, DELETE, OPTIONS");
            return c.json(
                { error: "Method Not Allowed: stateless Streamable HTTP MCP server accepts POST JSON-RPC requests" },
                405,
            );
        }
        c.header("Allow", "POST, DELETE, OPTIONS");
        return c.json({ error: "Method Not Allowed" }, 405);
    };

    // 保留 /mcp/oauth 路径段：绝不被 /mcp/:secret 误吞返回 401 并污染认证失败计数
    app.all("/mcp/oauth", (c) => {
        setMcpCorsHeaders(c);
        return c.json({ error: "Not Found" }, 404);
    });
    app.all("/mcp/oauth/", (c) => {
        setMcpCorsHeaders(c);
        return c.json({ error: "Not Found" }, 404);
    });

    app.all("/mcp", (c) => handleMcpEndpoint(c, undefined));
    app.all("/mcp/", (c) => handleMcpEndpoint(c, undefined));
    app.all("/mcp/:secret", (c) => handleMcpEndpoint(c, c.req.param("secret")));
    app.all("/mcp/:secret/", (c) => handleMcpEndpoint(c, c.req.param("secret")));
    // 兜底捕获未匹配的 /mcp/* 子路径，防止落入 Web UI SPA fallback 返回 index.html
    app.all("/mcp/*", (c) => {
        setMcpCorsHeaders(c);
        return c.json({ error: "Not Found" }, 404);
    });
}

export interface McpServerSettingsPayload {
    secretKey: string;
    primaryUrl: string;
    endpoints: ExposedMcpEndpoint[];
    effectiveRootCount: number;
    oauthActiveTokens: number;
    auditEntries: McpAuditEntry[];
    publicOrigin: string;
    allowedRoots: string[];
    allowedAgentWorkspaces: string[];
    availableAgents: string[];
    allowOAuth: boolean;
    includeAgentsMd: boolean;
    trustProxy: boolean;
    defaultShellTimeoutSec: number;
    maxShellTimeoutSec: number;
    permissions: McpServerPermissions;
}

function buildMcpSettingsPayload(
    config: McpServerConfig,
    oauthStore: McpOAuthStore,
): McpServerSettingsPayload {
    const endpoints = collectExposedMcpEndpoints(config);
    const webReady = endpoints.filter((e) => e.webAiReady);
    const primary = webReady[0] ?? endpoints[0];
    const roots = resolveEffectiveRoots(config);
    return {
        secretKey: config.secretKey,
        primaryUrl: primary ? primary.capabilityUrl : `/mcp/${config.secretKey}`,
        endpoints,
        effectiveRootCount: roots.length,
        oauthActiveTokens: oauthStore.activeTokenCount(),
        auditEntries: mcpAuditLog.list(8),
        publicOrigin: config.publicOrigin,
        allowedRoots: config.allowedRoots,
        allowedAgentWorkspaces: config.allowedAgentWorkspaces,
        availableAgents: getMcpServerContext().agents.list(),
        allowOAuth: config.allowOAuth,
        includeAgentsMd: config.includeAgentsMd,
        trustProxy: config.trustProxy,
        defaultShellTimeoutSec: config.defaultShellTimeoutSec,
        maxShellTimeoutSec: MAX_SHELL_TIMEOUT_SEC,
        permissions: config.permissions,
    };
}

/** 管理 API（挂载于 /api/extensions/mcp-server，受 BEARER_TOKEN 保护）。 */
export function createMcpServerAdminRoutes(oauthStore: McpOAuthStore = mcpOAuthStore): Hono {
    const app = new Hono();

    app.get("/settings", (c) => {
        const config = readMcpServerConfig();
        return reply(c, buildMcpSettingsPayload(config, oauthStore));
    });

    app.put("/settings", async (c) => {
        const parsed = await parseJsonBody(c);
        if (!parsed.ok) return parsed.response;
        const body = parsed.body;

        try {
            // 1. 校验 publicOrigin
            if (body.publicOrigin !== undefined && typeof body.publicOrigin !== "string") {
                return fail(c, "公网基址必须是合法的 http:// 或 https:// 地址（不含用户名密码）", 400);
            }
            const rawOrigin = typeof body.publicOrigin === "string" ? body.publicOrigin.trim() : "";
            let publicOrigin = "";
            if (rawOrigin) {
                publicOrigin = normalizePublicOrigin(rawOrigin);
                if (!publicOrigin) {
                    return fail(c, "公网基址必须是合法的 http:// 或 https:// 地址（不含用户名密码）", 400);
                }
            }

            // 2. 校验手动根目录列表
            if (!Array.isArray(body.allowedRoots) || body.allowedRoots.some((item) => typeof item !== "string")) {
                return fail(c, "allowedRoots 必须是字符串数组", 400);
            }
            const validatedRoots: string[] = [];
            for (const rawLine of body.allowedRoots as string[]) {
                const line = rawLine.trim();
                if (!line) continue;
                const check = validateManualRootPath(line);
                if (!check.ok) return fail(c, check.message, 400);
                validatedRoots.push(check.resolved);
            }

            // 3. 校验勾选的 Agent 工作区
            if (
                !Array.isArray(body.allowedAgentWorkspaces)
                || body.allowedAgentWorkspaces.some((item) => typeof item !== "string")
            ) {
                return fail(c, "allowedAgentWorkspaces 必须是字符串数组", 400);
            }
            const ctx = getMcpServerContext();
            const allowedAgentWorkspaces: string[] = [];
            for (const rawId of body.allowedAgentWorkspaces as string[]) {
                const id = rawId.trim();
                if (!id) continue;
                if (!ctx.agents.has(id)) {
                    return fail(c, `未知的 Agent 工作区：${id}`, 400);
                }
                if (!allowedAgentWorkspaces.includes(id)) {
                    allowedAgentWorkspaces.push(id);
                }
            }

            // 4. 校验超时
            const timeoutText =
                typeof body.defaultShellTimeoutSec === "string"
                    ? body.defaultShellTimeoutSec.trim()
                    : body.defaultShellTimeoutSec;
            const rawTimeout =
                typeof timeoutText === "number"
                    ? timeoutText
                    : typeof timeoutText === "string" && timeoutText !== ""
                        ? Number(timeoutText)
                        : Number.NaN;
            if (!Number.isInteger(rawTimeout) || rawTimeout < 1 || rawTimeout > MAX_SHELL_TIMEOUT_SEC) {
                return fail(c, `Shell 默认超时须为 1 ~ ${MAX_SHELL_TIMEOUT_SEC} 秒之间的整数`, 400);
            }

            // 5. 校验顶层布尔开关
            const topBoolFields = ["allowOAuth", "includeAgentsMd", "trustProxy"] as const;
            for (const field of topBoolFields) {
                if (typeof body[field] !== "boolean") {
                    return fail(c, `${field} 必须是布尔值`, 400);
                }
            }

            // 6. 校验权限对象布尔开关
            if (!body.permissions || typeof body.permissions !== "object" || Array.isArray(body.permissions)) {
                return fail(c, "permissions 必须是对象", 400);
            }
            const rawPerms = body.permissions as Record<string, unknown>;
            const permFields = [
                "allowRead",
                "allowWrite",
                "allowDelete",
                "allowShell",
                "allowCodemode",
                "allowAgents",
            ] as const;
            for (const field of permFields) {
                if (typeof rawPerms[field] !== "boolean") {
                    return fail(c, `${field} 必须是布尔值`, 400);
                }
            }

            const updated = saveMcpServerConfig({
                publicOrigin,
                allowedRoots: validatedRoots,
                allowedAgentWorkspaces,
                allowOAuth: body.allowOAuth as boolean,
                includeAgentsMd: body.includeAgentsMd as boolean,
                trustProxy: body.trustProxy as boolean,
                defaultShellTimeoutSec: rawTimeout,
                permissions: {
                    allowRead: rawPerms.allowRead as boolean,
                    allowWrite: rawPerms.allowWrite as boolean,
                    allowDelete: rawPerms.allowDelete as boolean,
                    allowShell: rawPerms.allowShell as boolean,
                    allowCodemode: rawPerms.allowCodemode as boolean,
                    allowAgents: rawPerms.allowAgents as boolean,
                },
            });

            return reply(c, buildMcpSettingsPayload(updated, oauthStore));
        } catch (error) {
            const msg = error instanceof Error ? error.message : String(error);
            getMcpServerContext().log.error(`[mcp-server] 设置保存失败: ${msg}`);
            return fail(c, `保存失败：${msg}`, 500);
        }
    });

    app.post("/rotate-secret", (c) => {
        const nextSecret = rotateMcpServerSecret();
        // OAuth 令牌由 secretKey 派生授权：轮换根密钥时同步吊销全部已签发 OAuth 令牌
        const revokedOAuthTokens = oauthStore.revokeAll();
        const config = readMcpServerConfig();
        return reply(c, {
            secretKey: nextSecret,
            revokedOAuthTokens,
            endpoints: collectExposedMcpEndpoints(config),
        });
    });

    app.post("/oauth/revoke", (c) => {
        const revoked = oauthStore.revokeAll();
        return reply(c, { revoked });
    });

    app.all("*", (c) => fail(c, "Not Found", 404));

    return app;
}

export { SHUTDOWN_DRAIN_WAIT_MS };
