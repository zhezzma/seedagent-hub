import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';

// 分发层单测：mock registry 注入三个假 provider（ssh/devbridge/cloudflare）——
// 真实 registry 现已注册全部三家（键集防线见 providers/*.test.ts），分发层协议
// 无关，用假表锁「三 provider 并发」的聚合形状与 start/stop/:id 分发契约。

const registryMock = vi.hoisted(() => {
    const makeState = (status: string, url: string | null = null) => ({
        status, url, error: null, lastReadyAt: null, pendingReconnect: 0, urlVerified: null,
    });
    const ssh = {
        id: 'ssh',
        label: 'SSH 反向隧道',
        isConfigured: vi.fn(() => true),
        getState: vi.fn(() => makeState('ready', 'http://1.2.3.4:18799')),
        start: vi.fn(async () => makeState('ready', 'http://1.2.3.4:18799')),
        stop: vi.fn(() => makeState('idle')),
    };
    const devbridge = {
        id: 'devbridge',
        label: 'DevBridge',
        isConfigured: vi.fn(() => false),
        getState: vi.fn(() => makeState('idle')),
        start: vi.fn(async () => makeState('connecting')),
        stop: vi.fn(() => makeState('idle')),
    };
    const cloudflare = {
        id: 'cloudflare',
        label: 'Cloudflare Tunnel',
        isConfigured: vi.fn(() => false),
        getState: vi.fn(() => makeState('idle')),
        start: vi.fn(async () => makeState('connecting')),
        stop: vi.fn(() => makeState('idle')),
    };
    return { providerRegistry: [ssh, devbridge, cloudflare], ssh, devbridge, cloudflare };
});

vi.mock('@/extensions/tunnel/registry.js', () => ({
    providerRegistry: registryMock.providerRegistry,
}));

import type { ExtensionContext } from '@seedagent/sdk';
import { configureTunnelRuntime } from '@/extensions/tunnel/runtime.js';

const store: { config: Record<string, unknown> } = { config: {} };
const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };

const mockRequireBearerToken = () => {
    const token = process.env.BEARER_TOKEN?.trim();
    if (!token) throw new Error('未配置 BEARER_TOKEN');
    return token;
};

function installTunnelCtx() {
    configureTunnelRuntime({
        id: 'tunnel',
        log: logger,
        paths: { vendorDir: () => '/tmp/vendor/tunnel' },
        config: {
            get: vi.fn(() => store.config['tunnel']),
            update: vi.fn((updater: (cur: Record<string, unknown>) => Record<string, unknown>) => {
                store.config['tunnel'] = updater({ ...(store.config['tunnel'] as Record<string, unknown> ?? {}) });
            }),
            host: vi.fn(() => ({ serverHost: '0.0.0.0', serverPort: Number(process.env.PORT || 18789) })),
        },
        host: { isShuttingDown: () => false, requireBearerToken: mockRequireBearerToken },
    } as unknown as ExtensionContext);
}

// 局域网 IP 识别 mock：/state 常驻下发（真实实现依赖 os/dgram，在 lan-ip.test.ts 单测）
const lanIpMock = vi.hoisted(() => ({ getRealLanIps: vi.fn(async () => ['192.168.4.200']) }));
vi.mock('@/extensions/tunnel/lan-ip.js', () => lanIpMock);

import { createTunnelRoutes, requireTunnelBearerToken } from '@/extensions/tunnel/server-routes.js';
import { activate } from '@/extensions/tunnel/index.js';

function createRoutes() {
    installTunnelCtx();
    return activate({
        id: 'tunnel',
        onDispose: vi.fn(() => () => {}),
        log: logger,
        paths: { vendorDir: () => '/tmp/vendor/tunnel' },
        config: {
            get: vi.fn(() => store.config['tunnel']),
            update: vi.fn((updater: (cur: Record<string, unknown>) => Record<string, unknown>) => {
                store.config['tunnel'] = updater({ ...(store.config['tunnel'] as Record<string, unknown> ?? {}) });
            }),
            host: vi.fn(() => ({ serverHost: '0.0.0.0', serverPort: Number(process.env.PORT || 18789) })),
        },
        host: { isShuttingDown: () => false, requireBearerToken: mockRequireBearerToken },
    } as unknown as ExtensionContext);
}

function buildApp(): Hono {
    const app = new Hono();
    app.route('/api/extensions/tunnel', createTunnelRoutes());
    return app;
}

// 环境隔离：resolveServerPort 优先读 process.env.PORT；BEARER_TOKEN 必填校验
// 需要确定的环境基线（宿主会话可能导出两者）。
const savedPort = process.env.PORT;
const savedBearer = process.env.BEARER_TOKEN;
beforeAll(() => {
    delete process.env.PORT;
    process.env.BEARER_TOKEN = 'test-strong-token';
});
afterAll(() => {
    if (savedPort !== undefined) process.env.PORT = savedPort;
    if (savedBearer !== undefined) process.env.BEARER_TOKEN = savedBearer;
    else delete process.env.BEARER_TOKEN;
});

describe('tunnel server routes（分发层）', () => {
    beforeEach(() => {
        store.config = {};
        process.env.BEARER_TOKEN = 'test-strong-token';
        vi.clearAllMocks();
        installTunnelCtx();
    });

    it('GET /state：三 provider 键 + configured/label + serverPort/lanIps', async () => {
        const res = await buildApp().request('/api/extensions/tunnel/state');
        expect(res.status).toBe(200);
        const body = await res.json();
        // 顶层仅包含 serverPort/lanIps/providers（shareToken 剥离至按需 POST /share-token）
        expect(Object.keys(body.payload).sort()).toEqual(['lanIps', 'providers', 'serverPort']);
        expect(body.payload).not.toHaveProperty('shareToken');
        expect(body.payload.serverPort).toBe(18789);
        expect(body.payload.lanIps).toEqual(['192.168.4.200']);
        expect(body.payload.providers).toEqual({
            ssh: {
                status: 'ready', url: 'http://1.2.3.4:18799', error: null, lastReadyAt: null,
                pendingReconnect: 0, urlVerified: null,
                configured: true, label: 'SSH 反向隧道',
            },
            devbridge: {
                status: 'idle', url: null, error: null, lastReadyAt: null,
                pendingReconnect: 0, urlVerified: null,
                configured: false, label: 'DevBridge',
            },
            cloudflare: {
                status: 'idle', url: null, error: null, lastReadyAt: null,
                pendingReconnect: 0, urlVerified: null,
                configured: false, label: 'Cloudflare Tunnel',
            },
        });
        // /state 只读：不触发任何 provider 的 start/stop
        expect(registryMock.ssh.start).not.toHaveBeenCalled();
        expect(registryMock.ssh.stop).not.toHaveBeenCalled();
    });

    it('GET /state falls back to empty lanIps instead of 500 when IP detection throws', async () => {
        // /state 是面板 3s 轮询的生命线：识别层极端失败不得拖垮端点
        lanIpMock.getRealLanIps.mockRejectedValueOnce(new Error('createSocket failed'));
        const res = await buildApp().request('/api/extensions/tunnel/state');
        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body.payload.lanIps).toEqual([]);
        expect(body.payload.providers.ssh.configured).toBe(true);
    });

    it('GET /state caches getRealLanIps() for 10s TTL and refreshes after expiry', async () => {
        let now = 1_000_000;
        const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => now);
        try {
            lanIpMock.getRealLanIps
                .mockResolvedValueOnce(['192.168.4.200'])
                .mockResolvedValueOnce(['192.168.4.201']);
            const app = buildApp();

            const first = await (await app.request('/api/extensions/tunnel/state')).json();
            expect(first.payload.lanIps).toEqual(['192.168.4.200']);
            expect(lanIpMock.getRealLanIps).toHaveBeenCalledTimes(1);

            // 9s 内命中缓存，不重复探测
            now += 9_000;
            const second = await (await app.request('/api/extensions/tunnel/state')).json();
            expect(second.payload.lanIps).toEqual(['192.168.4.200']);
            expect(lanIpMock.getRealLanIps).toHaveBeenCalledTimes(1);

            // 满 10s 后过期重新探测
            now += 1_001;
            const third = await (await app.request('/api/extensions/tunnel/state')).json();
            expect(third.payload.lanIps).toEqual(['192.168.4.201']);
            expect(lanIpMock.getRealLanIps).toHaveBeenCalledTimes(2);
        } finally {
            nowSpy.mockRestore();
        }
    });

    it('POST /share-token：合法 BEARER_TOKEN 返回 trim 后值，缺失/空白拒绝返回 500 且带 Cache-Control: no-store', async () => {
        process.env.BEARER_TOKEN = '  custom-token-123  ';
        const res = await buildApp().request('/api/extensions/tunnel/share-token', { method: 'POST' });
        expect(res.status).toBe(200);
        expect(res.headers.get('cache-control')).toBe('no-store');
        await expect(res.json()).resolves.toEqual({ ok: true, payload: { shareToken: 'custom-token-123' } });

        for (const bad of [undefined, '', '   ']) {
            if (bad === undefined) delete process.env.BEARER_TOKEN;
            else process.env.BEARER_TOKEN = bad;
            vi.mocked(logger.error).mockClear();

            const errRes = await buildApp().request('/api/extensions/tunnel/share-token', { method: 'POST' });
            expect(errRes.status).toBe(500);
            expect(errRes.headers.get('cache-control')).toBe('no-store');
            const body = await errRes.json();
            expect(body.ok).toBe(false);
            expect(body.error).toContain('BEARER_TOKEN');
            expect(body).not.toHaveProperty('payload');
            expect(vi.mocked(logger.error)).toHaveBeenCalledTimes(1);
        }
    });

    it('POST /start/ssh 走通：返回 TunnelStateEx 并调用对应 provider', async () => {
        const res = await buildApp().request('/api/extensions/tunnel/start/ssh', { method: 'POST' });
        expect(res.status).toBe(200);
        await expect(res.json()).resolves.toMatchObject({
            ok: true,
            payload: { status: 'ready', url: 'http://1.2.3.4:18799', configured: true, label: 'SSH 反向隧道' },
        });
        expect(registryMock.ssh.start).toHaveBeenCalledTimes(1);
        // 分发层协议无关：只触达目标 provider
        expect(registryMock.devbridge.start).not.toHaveBeenCalled();
        expect(registryMock.cloudflare.start).not.toHaveBeenCalled();
    });

    it('POST /start/ssh：BEARER_TOKEN 缺失或纯空白时拒绝启动并返回 500 + error 日志', async () => {
        for (const bad of [undefined, '', '   ']) {
            if (bad === undefined) delete process.env.BEARER_TOKEN;
            else process.env.BEARER_TOKEN = bad;
            vi.clearAllMocks();

            const res = await buildApp().request('/api/extensions/tunnel/start/ssh', { method: 'POST' });
            expect(res.status).toBe(500);
            const body = await res.json();
            expect(body.ok).toBe(false);
            expect(body.error).toContain('BEARER_TOKEN');
            expect(registryMock.ssh.start).not.toHaveBeenCalled();
            expect(vi.mocked(logger.error)).toHaveBeenCalledTimes(1);
        }
    });

    it('POST /start/:id provider start 失败 → 502 带原因', async () => {
        registryMock.ssh.start.mockRejectedValueOnce(new Error('All configured authentication methods failed'));
        const res = await buildApp().request('/api/extensions/tunnel/start/ssh', { method: 'POST' });
        expect(res.status).toBe(502);
        const body = await res.json();
        expect(body.error).toContain('All configured authentication methods failed');
    });

    it('POST /start/unknown → 404，且不触达任何 provider', async () => {
        const res = await buildApp().request('/api/extensions/tunnel/start/unknown', { method: 'POST' });
        expect(res.status).toBe(404);
        expect(registryMock.ssh.start).not.toHaveBeenCalled();
        expect(registryMock.devbridge.start).not.toHaveBeenCalled();
        expect(registryMock.cloudflare.start).not.toHaveBeenCalled();
    });

    it('POST /stop/ssh：停止并返回 TunnelStateEx（幂等）', async () => {
        const first = await buildApp().request('/api/extensions/tunnel/stop/ssh', { method: 'POST' });
        expect(first.status).toBe(200);
        await expect(first.json()).resolves.toMatchObject({
            ok: true,
            payload: { status: 'idle', configured: true, label: 'SSH 反向隧道' },
        });
        const second = await buildApp().request('/api/extensions/tunnel/stop/ssh', { method: 'POST' });
        expect(second.status).toBe(200);
        expect(registryMock.ssh.stop).toHaveBeenCalledTimes(2);
        expect(registryMock.devbridge.stop).not.toHaveBeenCalled();
    });

    it('POST /stop/unknown → 404', async () => {
        const res = await buildApp().request('/api/extensions/tunnel/stop/unknown', { method: 'POST' });
        expect(res.status).toBe(404);
    });
});

describe('tunnel route registration', () => {
    beforeEach(() => {
        store.config = {};
        process.env.BEARER_TOKEN = 'test-strong-token';
        vi.clearAllMocks();
        installTunnelCtx();
    });

    it('registers provider without legacy settings form and mounts server routes', async () => {
        const provider = createRoutes();
        expect(provider.extension.name).toBe('tunnel');
        expect(provider.settings).toBeUndefined();

        const app = new Hono();
        provider.server!.mountRoutes!(app, '/api/extensions/tunnel');
        expect(app.routes.length).toBeGreaterThan(0);
    });

    it('onStart skips unconfigured providers with a config-incomplete warning', async () => {
        // 勾了 autostart 但凭据不齐：不跑启动，但必须留下可观测的
        // 「配置不完整」warn（否则「勾了却没连上」排障无痕）。
        const provider = createRoutes();
        registryMock.ssh.isConfigured.mockReturnValueOnce(false);
        store.config['tunnel'] = { providers: { ssh: { autostart: true } } };

        await provider.server!.onStart!();
        expect(registryMock.ssh.start).not.toHaveBeenCalled();
        expect(logger.info).not.toHaveBeenCalled();
        expect(logger.warn).toHaveBeenCalledTimes(1);
        expect(String((logger.warn as ReturnType<typeof vi.fn>).mock.calls[0]?.[0])).toContain('配置不完整');
    });

    it('onStart (autostart) fires provider start asynchronously when BEARER_TOKEN is configured', async () => {
        const provider = createRoutes();
        store.config['tunnel'] = {
            providers: {
                ssh: { autostart: true },
                devbridge: { apiKey: 'k', tunnelName: 't', autostart: true },
            },
        };
        registryMock.devbridge.isConfigured.mockReturnValueOnce(true);

        await provider.server!.onStart!();
        await vi.waitFor(() => expect(registryMock.ssh.start).toHaveBeenCalled());
        await vi.waitFor(() => expect(registryMock.devbridge.start).toHaveBeenCalled());
        // 未勾 autostart 的 provider 不得被触达
        expect(registryMock.cloudflare.start).not.toHaveBeenCalled();
        expect(logger.error).not.toHaveBeenCalled();
    });

    it('onStart (autostart) refuses to start providers when BEARER_TOKEN is missing or blank', async () => {
        delete process.env.BEARER_TOKEN;
        const provider = createRoutes();
        store.config['tunnel'] = {
            providers: {
                ssh: { autostart: true },
            },
        };

        await provider.server!.onStart!();
        expect(registryMock.ssh.start).not.toHaveBeenCalled();
        const errorCalls = vi.mocked(logger.error).mock.calls.map(([m]) => String(m));
        expect(errorCalls.some((m) => m.includes('BEARER_TOKEN'))).toBe(true);
    });

    it('onStart catches provider start failure and logs instead of unhandled rejection', async () => {
        const provider = createRoutes();
        store.config['tunnel'] = { providers: { ssh: { autostart: true } } };
        registryMock.ssh.start.mockRejectedValueOnce(new Error('provision boom'));

        await provider.server!.onStart!();
        // fire-and-forget 的 catch 必须落日志：启动失败不得变成未处理 rejection 或无声无息
        await vi.waitFor(() => expect(logger.warn).toHaveBeenCalled());
        const warnCalls = vi.mocked(logger.warn).mock.calls.map(([m]) => String(m));
        expect(warnCalls.some((m) => m.includes('autostart failed') && m.includes('provision boom'))).toBe(true);
    });

    it('onStart without autostart does nothing', async () => {
        const provider = createRoutes();
        store.config['tunnel'] = { providers: { ssh: { autostart: false } } };

        await provider.server!.onStart!();
        expect(registryMock.ssh.start).not.toHaveBeenCalled();
    });

    it('onStop stops every registered provider', async () => {
        const provider = createRoutes();
        await provider.server!.onStop!();
        expect(registryMock.ssh.stop).toHaveBeenCalled();
        expect(registryMock.devbridge.stop).toHaveBeenCalled();
        expect(registryMock.cloudflare.stop).toHaveBeenCalled();
    });
});

describe('requireTunnelBearerToken', () => {
    it('缺失/空白 token 抛错；合法 token 返回 trim 后值', () => {
        for (const bad of [undefined, '', '   ']) {
            if (bad === undefined) delete process.env.BEARER_TOKEN;
            else process.env.BEARER_TOKEN = bad;
            expect(() => requireTunnelBearerToken()).toThrow(/BEARER_TOKEN/);
        }

        process.env.BEARER_TOKEN = '  strong-random-value  ';
        try {
            expect(requireTunnelBearerToken()).toBe('strong-random-value');
        } finally {
            process.env.BEARER_TOKEN = 'test-strong-token';
        }
    });
});
