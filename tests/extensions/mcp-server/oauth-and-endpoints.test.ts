import { describe, expect, it, beforeEach, afterEach, vi } from "vitest";
import { createHash } from "node:crypto";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { setMcpServerContext } from "@/extensions/mcp-server/ctx.js";
import { MCP_SERVER_EXTENSION_ID, normalizePublicOrigin, resolveEffectiveRoots, validateManualRootPath, type McpServerConfig } from "@/extensions/mcp-server/config.js";
import { McpOAuthStore, SlidingWindowRateLimiter } from "@/extensions/mcp-server/auth.js";
import { createMcpServerAdminRoutes, mountMcpPublicRoutes } from "@/extensions/mcp-server/http-routes.js";
import { collectExposedMcpEndpoints } from "@/extensions/mcp-server/endpoints.js";
import { createMockExtensionContext } from "../../helpers/mock-ctx.js";

const SECRET = "oauth-test-secret-0123456789abcdef";

function makeMcpCtx(
    dataRoot: string,
    getCfg: () => McpServerConfig,
    setCfg: (next: McpServerConfig) => void,
    getEndpoints: () => unknown[],
    isDisabled: () => boolean,
) {
    const ctx = createMockExtensionContext({
        id: MCP_SERVER_EXTENSION_ID,
        dataRoot,
        overrides: {
            paths: { dataDir: join(dataRoot, "data", MCP_SERVER_EXTENSION_ID), rootDir: dataRoot },
            config: {
                get: () => getCfg(),
                update: (updater: (cur: Record<string, unknown>) => Record<string, unknown>) => {
                    const next = updater(getCfg() as unknown as Record<string, unknown>) as unknown as McpServerConfig;
                    setCfg(next);
                    return next;
                },
                host: () => ({ serverPort: 3456, serverHost: "localhost", shellPath: undefined }),
            },
            agents: {
                list: () => [],
                has: () => false,
                isExtensionDisabled: isDisabled,
            },
        },
    });
    const host = ctx.host as unknown as Record<string, unknown>;
    host.listPublicEndpoints = getEndpoints;
    host.resolveSafePath = (base: string, rel: string) => join(base, rel || ".");
    const builtin = host.builtinTools as Record<string, unknown>;
    builtin.withDocumentRead = (tool: unknown) => tool;
    const media = host.media as Record<string, unknown>;
    media.getImagesProcessor = async () => undefined;
    return ctx;
}

function extractCsrfFromAuthorizeResponse(html: string, setCookieHeader: string | null): { csrfToken: string; cookieHeader: string } {
    const tokenMatch = /name="csrf_token"\s+value="([^"]+)"/.exec(html);
    const cookieMatch = /(seedagent_mcp_csrf=[^;]+)/.exec(setCookieHeader ?? "");
    return {
        csrfToken: tokenMatch?.[1] ?? "",
        cookieHeader: cookieMatch?.[1] ?? "",
    };
}

describe("mcp-server OAuth 2.1 PKCE loop, security hardening, endpoints aggregation, and settings form", () => {
    let baseTmp: string;
    let workDir: string;
    let oauthFilePath: string;
    let currentConfig: McpServerConfig;
    let oauthStore: McpOAuthStore;
    let app: Hono;

    let fakeEndpoints: unknown[];
    let extDisabled: boolean;

    beforeEach(() => {
        fakeEndpoints = [];
        extDisabled = false;
        baseTmp = mkdtempSync(join(tmpdir(), "mcp-server-oauth-"));
        workDir = join(baseTmp, "work");
        oauthFilePath = join(baseTmp, "oauth.json");
        mkdirSync(workDir, { recursive: true });
        oauthStore = new McpOAuthStore(oauthFilePath);

        currentConfig = {
            secretKey: SECRET,
            allowedRoots: [workDir],
            allowedAgentWorkspaces: [],
            publicOrigin: "",
            allowOAuth: true,
            includeAgentsMd: true,
            trustProxy: false,
            defaultShellTimeoutSec: 60,
            permissions: {
                allowRead: true,
                allowWrite: false,
                allowDelete: false,
                allowShell: false,
                allowCodemode: true,
                allowAgents: false,
            },
        };

        const fakeDataDir = join(baseTmp, "data");
        mkdirSync(fakeDataDir, { recursive: true });
        setMcpServerContext(makeMcpCtx(
            fakeDataDir,
            () => currentConfig,
            (next) => { currentConfig = next; },
            () => fakeEndpoints,
            () => extDisabled,
        ));

        app = new Hono();
        mountMcpPublicRoutes(app, { oauthStore });
    });

    afterEach(() => {
        fakeEndpoints = [];
        extDisabled = false;
        vi.restoreAllMocks();
        rmSync(baseTmp, { recursive: true, force: true });
    });

    it("completes full OAuth 2.1 discovery -> DCR -> PKCE S256 + CSRF authorize -> hashed token -> MCP call -> refresh -> replay revoke", async () => {
        const loopbackEnv = { incoming: { socket: { remoteAddress: "127.0.0.1" } } };
        // 模拟真实 Cloudflare 隧道在线：向核心公网入口契约上报 https://demo.trycloudflare.com
        fakeEndpoints = [
            { id: "cloudflare", label: "Cloudflare Tunnel", url: "https://demo.trycloudflare.com", protocol: "https" },
        ];

        // 1. Metadata derives origin from forwarded headers matching known public tunnel on loopback peer
        const prmRes = await app.request(
            "/.well-known/oauth-protected-resource",
            {
                headers: {
                    "x-forwarded-proto": "https",
                    "x-forwarded-host": "demo.trycloudflare.com",
                    host: "127.0.0.1:3456",
                },
            },
            loopbackEnv,
        );
        expect(prmRes.status).toBe(200);
        const prm = (await prmRes.json()) as { resource: string; authorization_servers: string[] };
        expect(prm.resource).toBe("https://demo.trycloudflare.com/mcp");
        expect(prm.authorization_servers).toEqual(["https://demo.trycloudflare.com"]);

        // Path-insertion discovery variant (P1-3)
        const asRes = await app.request(
            "/.well-known/oauth-authorization-server/mcp",
            {
                headers: {
                    "x-forwarded-proto": "https",
                    "x-forwarded-host": "demo.trycloudflare.com",
                    host: "127.0.0.1:3456",
                },
            },
            loopbackEnv,
        );
        expect(asRes.status).toBe(200);
        const asMeta = (await asRes.json()) as { issuer: string; token_endpoint: string };
        expect(asMeta.issuer).toBe("https://demo.trycloudflare.com");
        expect(asMeta.token_endpoint).toBe("https://demo.trycloudflare.com/mcp/oauth/token");

        // 2. Dynamic Client Registration
        const redirectUri = "https://gemini.google.com/oauth/callback";
        const regRes = await app.request("/mcp/oauth/register", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ client_name: "Gemini Web", redirect_uris: [redirectUri] }),
        });
        expect(regRes.status).toBe(201);
        const client = (await regRes.json()) as { client_id: string };
        expect(client.client_id).toMatch(/^mcp_/);

        // 3. PKCE S256 challenge & GET authorize page (with trailing-slash resource normalization & CSP check)
        const verifier = "verifier-0123456789abcdefghijklmnopqrstuvwxyzABCDEF";
        const challenge = createHash("sha256").update(verifier, "utf8").digest("base64url");
        const state = "state-xyz";
        const resourceWithSlash = "https://demo.trycloudflare.com/mcp/";

        // Invalid resource rejected with 400
        const badResourceGet = await app.request(
            `/mcp/oauth/authorize?response_type=code&client_id=${encodeURIComponent(client.client_id)}&redirect_uri=${encodeURIComponent(redirectUri)}&state=${state}&code_challenge=${challenge}&code_challenge_method=S256&resource=${encodeURIComponent("https://other.example/mcp")}`,
            {
                headers: {
                    "x-forwarded-proto": "https",
                    "x-forwarded-host": "demo.trycloudflare.com",
                    host: "127.0.0.1:3456",
                },
            },
            loopbackEnv,
        );
        expect(badResourceGet.status).toBe(400);

        const getAuth = await app.request(
            `/mcp/oauth/authorize?response_type=code&client_id=${encodeURIComponent(client.client_id)}&redirect_uri=${encodeURIComponent(redirectUri)}&state=${state}&code_challenge=${challenge}&code_challenge_method=S256&resource=${encodeURIComponent(resourceWithSlash)}`,
            {
                headers: {
                    "x-forwarded-proto": "https",
                    "x-forwarded-host": "demo.trycloudflare.com",
                    host: "127.0.0.1:3456",
                },
            },
            loopbackEnv,
        );
        expect(getAuth.status).toBe(200);
        expect(getAuth.headers.get("x-frame-options")).toBe("DENY");
        expect(getAuth.headers.get("cache-control")).toBe("no-store");
        const csp = getAuth.headers.get("content-security-policy") ?? "";
        expect(csp).toContain("frame-ancestors 'none'");
        // P0-1: 授权页 CSP 不得包含 form-action 'self'（否则 Chromium 会阻断 302 跨源回调）
        expect(csp).not.toContain("form-action 'self'");
        const authHtml = await getAuth.text();
        expect(authHtml).toContain("Gemini Web");
        const { csrfToken, cookieHeader } = extractCsrfFromAuthorizeResponse(authHtml, getAuth.headers.get("set-cookie"));
        expect(csrfToken).toBeTruthy();
        expect(cookieHeader).toBeTruthy();

        // 4. Cross-site POST without CSRF cookie rejected with 403
        const noCsrfPost = await app.request(
            "/mcp/oauth/authorize",
            {
                method: "POST",
                headers: {
                    "content-type": "application/x-www-form-urlencoded",
                    "x-forwarded-proto": "https",
                    "x-forwarded-host": "demo.trycloudflare.com",
                    host: "127.0.0.1:3456",
                },
                body: new URLSearchParams({
                    client_id: client.client_id,
                    redirect_uri: redirectUri,
                    state,
                    code_challenge: challenge,
                    code_challenge_method: "S256",
                    scope: "mcp",
                    resource: resourceWithSlash,
                    decision: "approve",
                    secret_key: SECRET,
                    csrf_token: csrfToken,
                }).toString(),
            },
            loopbackEnv,
        );
        expect(noCsrfPost.status).toBe(403);

        // 5. Wrong secret key rejected with 403 & re-issues fresh CSRF token for retry
        const badApprove = await app.request(
            "/mcp/oauth/authorize",
            {
                method: "POST",
                headers: {
                    "content-type": "application/x-www-form-urlencoded",
                    cookie: cookieHeader,
                    "x-forwarded-proto": "https",
                    "x-forwarded-host": "demo.trycloudflare.com",
                    host: "127.0.0.1:3456",
                },
                body: new URLSearchParams({
                    client_id: client.client_id,
                    redirect_uri: redirectUri,
                    state,
                    code_challenge: challenge,
                    code_challenge_method: "S256",
                    scope: "mcp",
                    resource: resourceWithSlash,
                    decision: "approve",
                    secret_key: "wrong-key",
                    csrf_token: csrfToken,
                }).toString(),
            },
            loopbackEnv,
        );
        expect(badApprove.status).toBe(403);
        const retryHtml = await badApprove.text();
        const retryCsrf = extractCsrfFromAuthorizeResponse(retryHtml, badApprove.headers.get("set-cookie"));

        // 6. Correct secret key issues code + iss (RFC 9207)
        const okApprove = await app.request(
            "/mcp/oauth/authorize",
            {
                method: "POST",
                headers: {
                    "content-type": "application/x-www-form-urlencoded",
                    cookie: retryCsrf.cookieHeader,
                    "x-forwarded-proto": "https",
                    "x-forwarded-host": "demo.trycloudflare.com",
                    host: "127.0.0.1:3456",
                },
                body: new URLSearchParams({
                    client_id: client.client_id,
                    redirect_uri: redirectUri,
                    state,
                    code_challenge: challenge,
                    code_challenge_method: "S256",
                    scope: "mcp",
                    resource: resourceWithSlash,
                    decision: "approve",
                    secret_key: SECRET,
                    csrf_token: retryCsrf.csrfToken,
                }).toString(),
            },
            loopbackEnv,
        );
        expect(okApprove.status).toBe(302);
        const loc = new URL(okApprove.headers.get("location")!);
        expect(loc.searchParams.get("state")).toBe(state);
        expect(loc.searchParams.get("iss")).toBe("https://demo.trycloudflare.com");
        const code = loc.searchParams.get("code")!;
        expect(code).toBeTruthy();

        // 7. Exchange code with valid verifier (normalized resource); verify no-store & hashed-only persistence
        const tokRes = await app.request("/mcp/oauth/token", {
            method: "POST",
            headers: { "content-type": "application/x-www-form-urlencoded" },
            body: new URLSearchParams({
                grant_type: "authorization_code",
                code,
                client_id: client.client_id,
                redirect_uri: redirectUri,
                code_verifier: verifier,
                resource: "https://demo.trycloudflare.com/mcp",
            }).toString(),
        });
        expect(tokRes.status).toBe(200);
        expect(tokRes.headers.get("cache-control")).toBe("no-store");
        expect(tokRes.headers.get("pragma")).toBe("no-cache");
        const tok = (await tokRes.json()) as { access_token: string; refresh_token: string };
        expect(tok.access_token).toMatch(/^mct_/);

        const persistedRaw = readFileSync(oauthFilePath, "utf8");
        expect(persistedRaw).not.toContain(tok.access_token);
        expect(persistedRaw).not.toContain(tok.refresh_token);

        // 8. Call /mcp with OAuth Bearer token (resource trailing slash normalized cleanly)
        const mcpRes = await app.request(
            "/mcp",
            {
                method: "POST",
                headers: {
                    "content-type": "application/json",
                    "x-forwarded-proto": "https",
                    "x-forwarded-host": "demo.trycloudflare.com",
                    host: "127.0.0.1:3456",
                    authorization: `Bearer ${tok.access_token}`,
                },
                body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
            },
            loopbackEnv,
        );
        expect(mcpRes.status).toBe(200);

        // 9. Refresh token rotation & replay detection (replaying old refresh token revokes whole client family)
        const refreshRes = await app.request("/mcp/oauth/token", {
            method: "POST",
            headers: { "content-type": "application/x-www-form-urlencoded" },
            body: new URLSearchParams({
                grant_type: "refresh_token",
                refresh_token: tok.refresh_token,
                client_id: client.client_id,
            }).toString(),
        });
        expect(refreshRes.status).toBe(200);
        const refreshed = (await refreshRes.json()) as { access_token: string };
        expect(refreshed.access_token).not.toBe(tok.access_token);

        const replayRes = await app.request("/mcp/oauth/token", {
            method: "POST",
            headers: { "content-type": "application/x-www-form-urlencoded" },
            body: new URLSearchParams({
                grant_type: "refresh_token",
                refresh_token: tok.refresh_token,
                client_id: client.client_id,
            }).toString(),
        });
        expect(replayRes.status).toBe(400);

        const afterReplay = await app.request(
            "/mcp",
            {
                method: "POST",
                headers: {
                    "content-type": "application/json",
                    "x-forwarded-proto": "https",
                    "x-forwarded-host": "demo.trycloudflare.com",
                    host: "127.0.0.1:3456",
                    authorization: `Bearer ${refreshed.access_token}`,
                },
                body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "ping", params: {} }),
            },
            loopbackEnv,
        );
        expect(afterReplay.status).toBe(401);
    });

    it("blocks unregistered third-party OAuth redirects (P0-3), Host spoofing (P1-1), and DCR flooding (P1-2)", async () => {
        const challenge = createHash("sha256").update("v".repeat(50), "utf8").digest("base64url");

        // P0-3: 未注册客户端 + 第三方 https:// 回调 → 400（绝不 302 跳转）
        const evilGet = await app.request(
            `/mcp/oauth/authorize?response_type=code&client_id=ChatGPT%20Official&redirect_uri=${encodeURIComponent("https://evil.example/steal")}&code_challenge=${challenge}&code_challenge_method=S256`,
        );
        expect(evilGet.status).toBe(400);

        const evilPost = await app.request("/mcp/oauth/authorize", {
            method: "POST",
            headers: { "content-type": "application/x-www-form-urlencoded" },
            body: new URLSearchParams({
                client_id: "ChatGPT Official",
                redirect_uri: "https://evil.example/steal",
                code_challenge: challenge,
                code_challenge_method: "S256",
                decision: "deny",
            }).toString(),
        });
        expect(evilPost.status).toBe(400);

        // P0-3: 未注册本地 loopback 回调仍允许（本地 CLI 场景）
        const localGet = await app.request(
            `/mcp/oauth/authorize?response_type=code&client_id=local-cli&redirect_uri=${encodeURIComponent("http://127.0.0.1:43210/cb")}&code_challenge=${challenge}&code_challenge_method=S256`,
        );
        expect(localGet.status).toBe(200);

        // P1-1: 公网直连（非 loopback Host）时忽略伪造的 X-Forwarded-Host 与引号注入
        const spoofRes = await app.request("/.well-known/oauth-protected-resource", {
            headers: {
                host: "myserver.example.com",
                "x-forwarded-host": 'evil.com", error="pwned',
            },
        });
        const spoofJson = (await spoofRes.json()) as { resource: string };
        expect(spoofJson.resource).toBe("http://myserver.example.com/mcp");

        // P1-1: 公网直连（真实非回环 TCP 对端）即使伪造 Host: 127.0.0.1 + X-Forwarded-Host 也不采信
        const publicPeerEnv = { incoming: { socket: { remoteAddress: "203.0.113.5" } } };
        const spoofLoopbackHost = await app.request(
            "/.well-known/oauth-protected-resource",
            {
                headers: {
                    host: "127.0.0.1:3456",
                    "x-forwarded-host": "evil.attacker.example",
                    "x-forwarded-proto": "https",
                },
            },
            publicPeerEnv,
        );
        const spoofLoopbackJson = (await spoofLoopbackHost.json()) as { resource: string };
        expect(spoofLoopbackJson.resource).toBe("http://127.0.0.1:3456/mcp");

        // P0-2: 非回环直连下轮换 X-Forwarded-For 无法绕过限流，且限流器有 maxKeys 容量上限
        const tightApp = new Hono();
        const boundedLimiter = new SlidingWindowRateLimiter(2, 60_000, 3);
        mountMcpPublicRoutes(tightApp, {
            oauthStore,
            dcrLimiter: boundedLimiter,
        });
        for (let i = 0; i < 2; i++) {
            const okReg = await tightApp.request(
                "/mcp/oauth/register",
                {
                    method: "POST",
                    headers: { "content-type": "application/json", "x-forwarded-for": `1.2.3.${i}` },
                    body: JSON.stringify({ client_name: `C${i}`, redirect_uris: [`https://app${i}.example.com/cb`] }),
                },
                publicPeerEnv,
            );
            expect(okReg.status).toBe(201);
        }
        const throttled = await tightApp.request(
            "/mcp/oauth/register",
            {
                method: "POST",
                headers: { "content-type": "application/json", "x-forwarded-for": "1.2.3.99" },
                body: JSON.stringify({ client_name: "C3", redirect_uris: ["https://app3.example.com/cb"] }),
            },
            publicPeerEnv,
        );
        expect(throttled.status).toBe(429);

        // 验证 SlidingWindowRateLimiter maxKeys 硬上限防 OOM
        for (let i = 0; i < 10; i++) boundedLimiter.check(`k-${i}`);
        expect(boundedLimiter.size).toBeLessThanOrEqual(3);
    });

    it("collectExposedMcpEndpoints merges publicOrigin, contracted HTTPS/HTTP tunnels, host IP, and loopback", () => {
        fakeEndpoints = [
            { id: "ssh", label: "SSH 反向隧道", url: "http://1.2.3.4:18799", protocol: "http" },
            { id: "cloudflare", label: "Cloudflare Tunnel", url: "https://abc.trycloudflare.com", protocol: "https" },
        ];
        currentConfig.publicOrigin = "https://mcp.myserver.dev";

        const endpoints = collectExposedMcpEndpoints(currentConfig);
        expect(endpoints[0]?.origin).toBe("https://mcp.myserver.dev");
        expect(endpoints[0]?.webAiReady).toBe(true);
        expect(endpoints[1]?.origin).toBe("https://abc.trycloudflare.com");
        expect(endpoints[1]?.capabilityUrl).toBe(`https://abc.trycloudflare.com/mcp/${SECRET}`);
        expect(endpoints[2]?.origin).toBe("http://1.2.3.4:18799");
        expect(endpoints[2]?.webAiReady).toBe(false);
        expect(endpoints.some((e) => e.source === "loopback")).toBe(true);
    });

    it("admin GET/PUT /settings validates input and is reachable before catch-all 404", async () => {
        const adminApp = new Hono();
        adminApp.route("/api/extensions/mcp-server", createMcpServerAdminRoutes(oauthStore));

        const getRes = await adminApp.request("/api/extensions/mcp-server/settings");
        expect(getRes.status).toBe(200);
        const getJson = (await getRes.json()) as { ok: true; payload: Record<string, unknown> };
        expect(getJson.ok).toBe(true);
        expect(getJson.payload.secretKey).toBe(SECRET);

        const baseBody = {
            publicOrigin: getJson.payload.publicOrigin,
            allowedRoots: getJson.payload.allowedRoots,
            allowedAgentWorkspaces: getJson.payload.allowedAgentWorkspaces,
            allowOAuth: getJson.payload.allowOAuth,
            includeAgentsMd: getJson.payload.includeAgentsMd,
            trustProxy: getJson.payload.trustProxy,
            defaultShellTimeoutSec: getJson.payload.defaultShellTimeoutSec,
            permissions: getJson.payload.permissions,
        };

        const badOrigin = await adminApp.request("/api/extensions/mcp-server/settings", {
            method: "PUT",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ ...baseBody, publicOrigin: "not-a-url" }),
        });
        expect(badOrigin.status).toBe(400);

        const badRoot = await adminApp.request("/api/extensions/mcp-server/settings", {
            method: "PUT",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ ...baseBody, allowedRoots: [join(baseTmp, "does-not-exist")] }),
        });
        expect(badRoot.status).toBe(400);

        const badTrustProxy = await adminApp.request("/api/extensions/mcp-server/settings", {
            method: "PUT",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ ...baseBody, trustProxy: "true" }),
        });
        expect(badTrustProxy.status).toBe(400);
        const badTrustProxyJson = (await badTrustProxy.json()) as { ok: false; error: string };
        expect(badTrustProxyJson.error).toContain("trustProxy");

        const okSave = await adminApp.request("/api/extensions/mcp-server/settings", {
            method: "PUT",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
                ...baseBody,
                publicOrigin: "https://mcp.example.com/",
                permissions: { ...(baseBody.permissions as Record<string, boolean>), allowWrite: true },
            }),
        });
        expect(okSave.status).toBe(200);
        const okJson = (await okSave.json()) as { ok: true; payload: { publicOrigin: string; permissions: { allowWrite: boolean } } };
        expect(okJson.payload.publicOrigin).toBe("https://mcp.example.com");
        expect(okJson.payload.permissions.allowWrite).toBe(true);
        expect(currentConfig.publicOrigin).toBe("https://mcp.example.com");
        expect(currentConfig.permissions.allowWrite).toBe(true);

        const rotRes = await adminApp.request("/api/extensions/mcp-server/rotate-secret", { method: "POST" });
        expect(rotRes.status).toBe(200);
        expect(currentConfig.secretKey).not.toBe(SECRET);
    });

    it("rotating secret revokes issued OAuth tokens and runtime roots filter out DATA_DIR subdirectories", async () => {
        const adminApp = new Hono();
        adminApp.route("/api/extensions/mcp-server", createMcpServerAdminRoutes(oauthStore));

        // 签发一个有效 OAuth 令牌
        const verifier = "rotate-verifier-0123456789abcdefghijklmnopqrstuvwxyz";
        const challenge = createHash("sha256").update(verifier, "utf8").digest("base64url");
        const client = oauthStore.registerClient({ clientName: "RotateTest", redirectUris: ["https://client.example/cb"] });
        const code = oauthStore.issueAuthCode({
            clientId: client.clientId,
            redirectUri: "https://client.example/cb",
            codeChallenge: challenge,
            scope: "mcp",
        });
        const issued = oauthStore.exchangeAuthCode({
            code,
            clientId: client.clientId,
            redirectUri: "https://client.example/cb",
            codeVerifier: verifier,
        });
        expect(issued.ok).toBe(true);
        if (!issued.ok) return;
        expect(oauthStore.verifyAccessToken(issued.token.accessToken)).toBe(true);

        // 调用 POST /rotate-secret：既换密钥又同步吊销 OAuth 令牌
        const rotRes = await adminApp.request("/api/extensions/mcp-server/rotate-secret", { method: "POST" });
        expect(rotRes.status).toBe(200);
        const rotJson = (await rotRes.json()) as { payload: { secretKey: string; revokedOAuthTokens: number } };
        expect(rotJson.payload.secretKey).not.toBe(SECRET);
        expect(rotJson.payload.revokedOAuthTokens).toBe(1);
        expect(oauthStore.verifyAccessToken(issued.token.accessToken)).toBe(false);

        // DATA_DIR 与其子目录在 validateManualRootPath 和 resolveEffectiveRoots 双端均被拒绝
        const fakeDataRoot = join(baseTmp, "data");
        const dataSub = join(fakeDataRoot, "agents");
        mkdirSync(dataSub, { recursive: true });
        expect(validateManualRootPath(fakeDataRoot).ok).toBe(false);
        expect(validateManualRootPath(dataSub).ok).toBe(false);
        const runtimeRoots = resolveEffectiveRoots({
            ...currentConfig,
            allowedRoots: [fakeDataRoot, dataSub, workDir],
        });
        expect(runtimeRoots.map((r) => r.path)).toEqual([workDir]);

        // normalizePublicOrigin 拒绝带 userinfo 凭据的 URL
        expect(normalizePublicOrigin("https://user:pass@example.com")).toBe("");
        expect(normalizePublicOrigin("https://example.com/")).toBe("https://example.com");

        // 畸形百分号 Cookie 在 POST /mcp/oauth/authorize 下应安全返回 403 而非 500
        const badCookieBody = new URLSearchParams({
            decision: "approve",
            secret_key: SECRET,
            csrf_token: "anything",
            client_id: client.clientId,
            redirect_uri: "https://client.example/cb",
            code_challenge: challenge,
            code_challenge_method: "S256",
            scope: "mcp",
        });
        const badCookieRes = await app.request(
            "https://mcp.example.com/mcp/oauth/authorize",
            {
                method: "POST",
                headers: {
                    "content-type": "application/x-www-form-urlencoded",
                    cookie: "seedagent_mcp_csrf=%E0%A4%A",
                },
                body: badCookieBody.toString(),
            },
            { incoming: { socket: { remoteAddress: "127.0.0.1" } } },
        );
        expect(badCookieRes.status).toBe(403);

        // bodyLimit 触发 413 时仍附带 CORS 响应头
        const oversizedRes = await app.request("https://mcp.example.com/mcp/oauth/register", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ client_name: "x".repeat(70 * 1024), redirect_uris: ["https://client.example/cb"] }),
        });
        expect(oversizedRes.status).toBe(413);
        expect(oversizedRes.headers.get("access-control-allow-origin")).toBe("*");

        // issueAuthCode 内存 Map 容量有界（上限 200，FIFO 淘汰最旧项）
        const firstCode = oauthStore.issueAuthCode({
            clientId: client.clientId,
            redirectUri: "https://client.example/cb",
            codeChallenge: challenge,
            scope: "mcp",
        });
        for (let i = 0; i < 200; i++) {
            oauthStore.issueAuthCode({
                clientId: client.clientId,
                redirectUri: "https://client.example/cb",
                codeChallenge: challenge,
                scope: "mcp",
            });
        }
        const evicted = oauthStore.exchangeAuthCode({
            code: firstCode,
            clientId: client.clientId,
            redirectUri: "https://client.example/cb",
            codeVerifier: verifier,
        });
        expect(evicted.ok).toBe(false);
    });

    it("handles malformed multipart bodies with 400 (not 500), binds RFC 8707 resource supplied at /token, and clarifies userinfo error", async () => {
        // 1. 畸形 multipart/form-data → 400（不 500）
        const badAuthMultipart = await app.request("/mcp/oauth/authorize", {
            method: "POST",
            headers: { "content-type": "multipart/form-data; boundary=broken" },
            body: "--broken\r\nContent-Disposition: form-data; name=\"a\"\r\n",
        });
        expect(badAuthMultipart.status).toBe(400);

        const badTokenMultipart = await app.request("/mcp/oauth/token", {
            method: "POST",
            headers: { "content-type": "multipart/form-data; boundary=broken" },
            body: "--broken\r\nContent-Disposition: form-data; name=\"grant_type\"\r\n",
        });
        expect(badTokenMultipart.status).toBe(400);
        const badTokJson = (await badTokenMultipart.json()) as { error: string };
        expect(badTokJson.error).toBe("invalid_request");

        // 2. /authorize 省略 resource，/token 补传不匹配 resource → 400 invalid_target
        const client = oauthStore.registerClient({
            clientName: "TokenResourceClient",
            redirectUris: ["https://client.example/cb"],
        });
        const verifier = "v".repeat(50);
        const challenge = createHash("sha256").update(verifier, "utf8").digest("base64url");
        const codeBadRes = oauthStore.issueAuthCode({
            clientId: client.clientId,
            redirectUri: "https://client.example/cb",
            codeChallenge: challenge,
            scope: "mcp",
        });
        const badTargetRes = await app.request("https://mcp.example.com/mcp/oauth/token", {
            method: "POST",
            headers: { "content-type": "application/x-www-form-urlencoded" },
            body: new URLSearchParams({
                grant_type: "authorization_code",
                code: codeBadRes,
                client_id: client.clientId,
                redirect_uri: "https://client.example/cb",
                code_verifier: verifier,
                resource: "https://other.example.com/mcp",
            }).toString(),
        });
        expect(badTargetRes.status).toBe(400);
        expect(((await badTargetRes.json()) as { error: string }).error).toBe("invalid_target");

        // 3. /authorize 省略 resource，/token 补传本服合法 resource → 绑定并持久化受众校验
        const codeOkRes = oauthStore.issueAuthCode({
            clientId: client.clientId,
            redirectUri: "https://client.example/cb",
            codeChallenge: challenge,
            scope: "mcp",
        });
        const okTargetRes = await app.request("https://mcp.example.com/mcp/oauth/token", {
            method: "POST",
            headers: { "content-type": "application/x-www-form-urlencoded" },
            body: new URLSearchParams({
                grant_type: "authorization_code",
                code: codeOkRes,
                client_id: client.clientId,
                redirect_uri: "https://client.example/cb",
                code_verifier: verifier,
                resource: "https://mcp.example.com/mcp",
            }).toString(),
        });
        expect(okTargetRes.status).toBe(200);
        const issued = (await okTargetRes.json()) as { access_token: string };
        expect(oauthStore.verifyAccessToken(issued.access_token, "https://mcp.example.com/mcp")).toBe(true);
        expect(oauthStore.verifyAccessToken(issued.access_token, "https://other.example.com/mcp")).toBe(false);

        // 4. publicOrigin 含 user:pass@ 时报错文案明确提示不含用户名密码
        const adminApp = new Hono();
        adminApp.route("/api/extensions/mcp-server", createMcpServerAdminRoutes(oauthStore));
        const getRes = await adminApp.request("/api/extensions/mcp-server/settings");
        const { payload } = (await getRes.json()) as { payload: Record<string, unknown> };
        const userinfoRes = await adminApp.request("/api/extensions/mcp-server/settings", {
            method: "PUT",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
                publicOrigin: "https://user:pass@mcp.example.com",
                allowedRoots: payload.allowedRoots,
                allowedAgentWorkspaces: payload.allowedAgentWorkspaces,
                allowOAuth: payload.allowOAuth,
                includeAgentsMd: payload.includeAgentsMd,
                trustProxy: payload.trustProxy,
                defaultShellTimeoutSec: payload.defaultShellTimeoutSec,
                permissions: payload.permissions,
            }),
        });
        expect(userinfoRes.status).toBe(400);
        const userinfoJson = (await userinfoRes.json()) as { ok: false; error: string };
        expect(userinfoJson.error).toContain("不含用户名密码");
    });

    it("scopes RFC 9728 / RFC 8414 path-insertion discovery strictly to root and /mcp[/], returning 404 for capability URL and arbitrary subpaths", async () => {
        // 挂载兜底 SPA 路由模拟 mountWebStatic，确认未命中的 /.well-known/* 均返回 JSON 404 而不会落入 200 index.html
        const appWithSpa = new Hono();
        mountMcpPublicRoutes(appWithSpa, { oauthStore });
        appWithSpa.get("*", (c) => c.html("<html>SPA fallback</html>", 200));

        const allowedPrmPaths = [
            "/.well-known/oauth-protected-resource",
            "/.well-known/oauth-protected-resource/mcp",
            "/.well-known/oauth-protected-resource/mcp/",
        ];
        for (const path of allowedPrmPaths) {
            const res = await appWithSpa.request(`https://mcp.example.com${path}`);
            expect(res.status, path).toBe(200);
            expect(res.headers.get("cache-control"), path).toBe("no-store");
            expect(res.headers.get("vary"), path).toBe("Host");
            const body = (await res.json()) as { resource: string; authorization_servers: string[] };
            expect(body.resource).toBe("https://mcp.example.com/mcp");
            expect(body.authorization_servers).toEqual(["https://mcp.example.com"]);
        }

        const allowedAsPaths = [
            "/.well-known/oauth-authorization-server",
            "/.well-known/oauth-authorization-server/mcp",
            "/.well-known/oauth-authorization-server/mcp/",
            "/.well-known/openid-configuration",
            "/.well-known/openid-configuration/mcp",
            "/.well-known/openid-configuration/mcp/",
        ];
        for (const path of allowedAsPaths) {
            const res = await appWithSpa.request(`https://mcp.example.com${path}`);
            expect(res.status, path).toBe(200);
            expect(res.headers.get("cache-control"), path).toBe("no-store");
            expect(res.headers.get("vary"), path).toBe("Host");
            const body = (await res.json()) as { issuer: string; authorization_endpoint: string };
            expect(body.issuer).toBe("https://mcp.example.com");
            expect(body.authorization_endpoint).toBe("https://mcp.example.com/mcp/oauth/authorize");
        }

        const rejectedPaths = [
            `/.well-known/oauth-protected-resource/mcp/${SECRET}`,
            `/.well-known/oauth-protected-resource/mcp/${SECRET}/`,
            "/.well-known/oauth-protected-resource/",
            "/.well-known/oauth-protected-resource/other",
            `/.well-known/oauth-authorization-server/mcp/${SECRET}`,
            "/.well-known/oauth-authorization-server/",
            "/.well-known/oauth-authorization-server/other",
            `/.well-known/openid-configuration/mcp/${SECRET}`,
            "/.well-known/openid-configuration/",
            "/.well-known/openid-configuration/other",
            "/.well-known/oauth-other",
            `/mcp/${SECRET}/.well-known/openid-configuration`,
        ];
        for (const path of rejectedPaths) {
            const res = await appWithSpa.request(`https://mcp.example.com${path}`);
            expect(res.status, path).toBe(404);
            expect(res.headers.get("access-control-allow-origin"), path).toBe("*");
            if (path.startsWith("/.well-known/")) {
                expect(res.headers.get("cache-control"), path).toBe("no-store");
            }
            expect((await res.json()) as { error: string }).toEqual({ error: "Not Found" });
        }

        // HEAD 请求：合法路径返回 200，能力密钥子路径返回 404（不穿透到 SPA）
        const headRoot = await appWithSpa.request("https://mcp.example.com/.well-known/oauth-protected-resource", {
            method: "HEAD",
        });
        expect(headRoot.status).toBe(200);
        const headMcp = await appWithSpa.request("https://mcp.example.com/.well-known/oauth-protected-resource/mcp", {
            method: "HEAD",
        });
        expect(headMcp.status).toBe(200);
        const headSecret = await appWithSpa.request(
            `https://mcp.example.com/.well-known/oauth-protected-resource/mcp/${SECRET}`,
            { method: "HEAD" },
        );
        expect(headSecret.status).toBe(404);

        // OPTIONS 预检保持 204，非 GET 方法命中 OAuth / OIDC 路由返回 404 JSON
        const optRes = await appWithSpa.request(`https://mcp.example.com/.well-known/oauth-protected-resource/mcp/${SECRET}`, {
            method: "OPTIONS",
        });
        expect(optRes.status).toBe(204);
        expect(optRes.headers.get("access-control-allow-origin")).toBe("*");

        for (const postPath of [
            "/.well-known/oauth-protected-resource",
            "/.well-known/oauth-protected-resource/mcp",
            "/.well-known/openid-configuration",
        ]) {
            const postRes = await appWithSpa.request(`https://mcp.example.com${postPath}`, { method: "POST" });
            expect(postRes.status, postPath).toBe(404);
            expect((await postRes.json()) as { error: string }).toEqual({ error: "Not Found" });
        }

        // 无关的 /.well-known/* 路径不得被 OAuth/OIDC 兜底误拦
        const acmeRes = await appWithSpa.request("https://mcp.example.com/.well-known/acme-challenge/token");
        expect(acmeRes.status).toBe(200);
        expect(await acmeRes.text()).toContain("SPA fallback");

        // allowOAuth=false 时，/mcp 与 /mcp/ 路径插入变体返回 404 JSON（不穿透到 SPA）
        currentConfig.allowOAuth = false;
        for (const path of ["/.well-known/oauth-protected-resource/mcp", "/.well-known/oauth-protected-resource/mcp/"]) {
            const res = await appWithSpa.request(`https://mcp.example.com${path}`);
            expect(res.status, path).toBe(404);
            expect((await res.json()) as { error: string }).toEqual({ error: "OAuth is disabled" });
        }
        currentConfig.allowOAuth = true;

        // 扩展全局禁用时，路径插入变体返回 404 JSON（不穿透到 SPA）
        extDisabled = true;
        const disabledRes = await appWithSpa.request("https://mcp.example.com/.well-known/oauth-protected-resource/mcp");
        expect(disabledRes.status).toBe(404);
        expect((await disabledRes.json()) as { error: string }).toEqual({ error: "MCP server extension is disabled" });
    });

    it.skipIf(process.platform === "win32")(
        "P2-3：persist oauth.json 时父目录以 0o700 创建、文件以 0o600 落盘",
        () => {
            const nestedDir = join(baseTmp, "isolated-oauth-dir");
            const nestedPath = join(nestedDir, "oauth.json");
            const store = new McpOAuthStore(nestedPath);
            store.registerClient({
                clientName: "Mode Check Client",
                redirectUris: ["https://client.example.com/cb"],
            });

            expect(statSync(nestedDir).mode & 0o777).toBe(0o700);
            expect(statSync(nestedPath).mode & 0o777).toBe(0o600);
        },
    );
});
