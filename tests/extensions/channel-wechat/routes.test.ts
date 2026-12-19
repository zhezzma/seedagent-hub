import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import type { ExtensionContext } from '@seedagent/sdk';
import {
    activate,
    createChannelWechatRoutes,
} from '@/extensions/channel-wechat/index.js';
import { ChannelWechatError } from '@/extensions/channel-wechat/types.js';

const {
    restoreMonitorFromPersistedLoginMock,
    stopMonitorMock,
    closeMock,
    getStatusMock,
    getChannelWechatRuntimeMock,
} = vi.hoisted(() => {
    const restoreMonitorFromPersistedLoginMock = vi.fn(async () => undefined);
    const stopMonitorMock = vi.fn(async () => undefined);
    const closeMock = vi.fn(() => undefined);
    const getStatusMock = vi.fn(async () => ({
        peerUserIds: ['peer-1'],
        peers: {
            'peer-1': {
                connected: true,
                monitorRunning: true,
                lastError: null,
                currentAgent: 'wx-1',
                accountId: 'acc-1',
                sessionPausedRemainingMs: 0,
            },
        },
    }));
    const runtime = {
        getStatus: getStatusMock,
        startLogin: async () => ({ sessionKey: 'panel-session', qrcode: 'qr', qrcodeUrl: 'url' }),
        waitLogin: async (sessionKey: string, timeoutMs?: number) => ({ sessionKey, timeoutMs, status: 'pending' }),
        restoreMonitorFromPersistedLogin: restoreMonitorFromPersistedLoginMock,
        stopMonitor: stopMonitorMock,
        close: closeMock,
    };
    return {
        restoreMonitorFromPersistedLoginMock,
        stopMonitorMock,
        closeMock,
        getStatusMock,
        getChannelWechatRuntimeMock: vi.fn(async () => runtime),
    };
});

vi.mock('@/extensions/channel-wechat/runtime.js', () => ({
    getChannelWechatRuntime: getChannelWechatRuntimeMock,
    peekChannelWechatRuntime: getChannelWechatRuntimeMock,
}));

const mockCtx = {
    config: { get: () => ({}), update: (fn: (c: Record<string, unknown>) => Record<string, unknown>) => fn({}) },
    agents: { list: () => [] },
    models: { listCatalog: async () => [], listAuthorizedCatalog: async () => [] },
    log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    onDispose: vi.fn(),
} as unknown as ExtensionContext;

describe('channel-wechat routes', () => {
    beforeEach(() => {
        vi.clearAllMocks();
    });

    it('keeps login endpoints working with unified success payloads', async () => {
        const runtime = {
            startLogin: async () => ({ sessionKey: 'session-1', qrcode: 'qr', qrcodeUrl: 'url' }),
            waitLogin: async (sessionKey: string, timeoutMs?: number) => ({ sessionKey, timeoutMs, status: 'pending' }),
        };
        const app = new Hono();
        app.route('/api/extensions/channel-wechat', createChannelWechatRoutes(runtime as any));

        const startRes = await app.request('/api/extensions/channel-wechat/login/start', { method: 'POST' });
        expect(startRes.status).toBe(200);
        await expect(startRes.json()).resolves.toEqual({
            ok: true,
            payload: { sessionKey: 'session-1', qrcode: 'qr', qrcodeUrl: 'url' },
        });

        const waitRes = await app.request('/api/extensions/channel-wechat/login/wait', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ sessionKey: 'session-1', timeoutMs: 5000 }),
        });
        expect(waitRes.status).toBe(200);
        await expect(waitRes.json()).resolves.toEqual({
            ok: true,
            payload: { sessionKey: 'session-1', timeoutMs: 5000, status: 'pending' },
        });
    });

    it('exposes GET /status with runtime monitor status payload', async () => {
        const statusPayload = {
            peerUserIds: ['peer-1'],
            peers: {
                'peer-1': {
                    connected: true,
                    monitorRunning: true,
                    lastError: null,
                    currentAgent: 'wx-1',
                    accountId: 'acc-1',
                    sessionPausedRemainingMs: 0,
                },
            },
        };
        const runtime = {
            startLogin: async () => ({ sessionKey: 'session-1', qrcode: 'qr', qrcodeUrl: 'url' }),
            waitLogin: async (sessionKey: string, timeoutMs?: number) => ({ sessionKey, timeoutMs, status: 'pending' }),
            getStatus: vi.fn(async () => statusPayload),
        };
        const app = new Hono();
        app.route('/api/extensions/channel-wechat', createChannelWechatRoutes(runtime as any));

        const statusRes = await app.request('/api/extensions/channel-wechat/status');
        expect(statusRes.status).toBe(200);
        expect(runtime.getStatus).toHaveBeenCalledTimes(1);
        await expect(statusRes.json()).resolves.toEqual({
            ok: true,
            payload: statusPayload,
        });
    });

    it('maps ChannelWechatError and generic errors to unified failure payloads', async () => {
        const runtime = {
            getStatus: async () => {
                throw new Error('status boom');
            },
            startLogin: async () => {
                throw new ChannelWechatError(410, 'expired');
            },
            waitLogin: async () => {
                throw new Error('boom');
            },
        };
        const app = new Hono();
        app.route('/api/extensions/channel-wechat', createChannelWechatRoutes(runtime as any));

        const statusRes = await app.request('/api/extensions/channel-wechat/status');
        expect(statusRes.status).toBe(500);
        await expect(statusRes.json()).resolves.toEqual({ ok: false, error: 'status boom' });

        const startRes = await app.request('/api/extensions/channel-wechat/login/start', { method: 'POST' });
        expect(startRes.status).toBe(410);
        await expect(startRes.json()).resolves.toEqual({ ok: false, error: 'expired' });

        const waitRes = await app.request('/api/extensions/channel-wechat/login/wait', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ sessionKey: 'session-1' }),
        });
        expect(waitRes.status).toBe(500);
        await expect(waitRes.json()).resolves.toEqual({ ok: false, error: 'boom' });
    });

    it('activate(ctx) mounts login/status endpoints and wires onStart/onStop monitor lifecycle', async () => {
        const activation = activate(mockCtx);
        expect(activation.server?.mountRoutes).toBeTypeOf('function');
        expect(activation.server?.onStart).toBeTypeOf('function');
        expect(activation.server?.onStop).toBeTypeOf('function');

        const app = new Hono();
        await activation.server?.mountRoutes?.(app, '/api/extensions/channel-wechat');

        const loginRes = await app.request('/api/extensions/channel-wechat/login/start', { method: 'POST' });
        expect(loginRes.status).toBe(200);
        await expect(loginRes.json()).resolves.toEqual({
            ok: true,
            payload: { sessionKey: 'panel-session', qrcode: 'qr', qrcodeUrl: 'url' },
        });

        const statusRes = await app.request('/api/extensions/channel-wechat/status');
        expect(statusRes.status).toBe(200);
        expect(getStatusMock).toHaveBeenCalledTimes(1);

        const settingsRes = await app.request('/api/extensions/channel-wechat/settings');
        expect(settingsRes.status).toBe(200);
        await expect(settingsRes.json()).resolves.toEqual({
            ok: true,
            payload: {
                allowAgents: [],
                availableAgents: [],
                defaultModel: '',
                modelGroups: [],
            },
        });

        await activation.server?.onStart?.();
        expect(getChannelWechatRuntimeMock).toHaveBeenCalled();
        expect(restoreMonitorFromPersistedLoginMock).toHaveBeenCalledTimes(1);

        await activation.server?.onStop?.();
        expect(stopMonitorMock).toHaveBeenCalledTimes(1);
        expect(closeMock).toHaveBeenCalledTimes(1);
    });

    it('onStop releases SQLite store via runtime.close() even when stopMonitor rejects', async () => {
        const activation = activate(mockCtx);
        stopMonitorMock.mockRejectedValueOnce(new Error('stop boom'));

        await expect(activation.server?.onStop?.()).rejects.toThrow('stop boom');
        expect(closeMock).toHaveBeenCalledTimes(1);
    });
});
