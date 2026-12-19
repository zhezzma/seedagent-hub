import { describe, expect, it, beforeEach, vi } from 'vitest';
import { Hono } from 'hono';
import { configureNotifyDelivery } from '@/extensions/notify/delivery.js';
import { createNotifyBroadcastRoutes } from '@/extensions/notify/server-routes.js';

const broadcastMock = vi.fn();

function buildApp(): Hono {
    const app = new Hono();
    app.route('/api/extensions/notify', createNotifyBroadcastRoutes());
    return app;
}

describe('notify broadcast routes', () => {
    beforeEach(() => {
        broadcastMock.mockReset();
        configureNotifyDelivery({
            events: { broadcastNotification: broadcastMock },
            contracts: { getInteractiveTools: async () => ({}) },
        });
    });

    it('POST / broadcasts a notification and reports delivery', async () => {
        const app = buildApp();
        const res = await app.request('/api/extensions/notify', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ message: '任务完成', title: '通知', type: 'warning', sessionId: 'sess-1' }),
        });
        expect(res.status).toBe(200);
        await expect(res.json()).resolves.toEqual({ ok: true, payload: { delivered: true } });
        expect(broadcastMock).toHaveBeenCalledTimes(1);
        expect(broadcastMock).toHaveBeenCalledWith({
            message: '任务完成',
            title: '通知',
            type: 'warning',
            sessionId: 'sess-1',
        });
    });

    it('POST / applies defaults: type=info, empty title', async () => {
        const app = buildApp();
        const res = await app.request('/api/extensions/notify', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ message: 'hi' }),
        });
        expect(res.status).toBe(200);
        expect(broadcastMock).toHaveBeenCalledWith({
            message: 'hi',
            title: '',
            type: 'info',
        });
    });

    it('POST / rejects missing message with 400', async () => {
        const app = buildApp();
        const res = await app.request('/api/extensions/notify', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({}),
        });
        expect(res.status).toBe(400);
        expect(broadcastMock).not.toHaveBeenCalled();
    });

    it('POST / rejects an invalid type with 400', async () => {
        const app = buildApp();
        const res = await app.request('/api/extensions/notify', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ message: 'x', type: 'loud' }),
        });
        expect(res.status).toBe(400);
        expect(broadcastMock).not.toHaveBeenCalled();
    });

    it('POST / rejects invalid JSON with 400', async () => {
        const app = buildApp();
        const res = await app.request('/api/extensions/notify', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: '{oops',
        });
        expect(res.status).toBe(400);
        expect(broadcastMock).not.toHaveBeenCalled();
    });
});
