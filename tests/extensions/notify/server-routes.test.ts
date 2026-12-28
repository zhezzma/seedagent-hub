import { describe, expect, it, beforeEach, vi } from 'vitest';
import { Hono } from 'hono';
import { configureNotifyConfig } from '@/extensions/notify/config.js';
import { configureNotifyStateEvents } from '@/extensions/notify/state-event.js';
import { createNotifySettingsRoutes } from '@/extensions/notify/server-routes.js';

let notifyCfg: Record<string, unknown> | undefined;
const emitted: Array<{ sessionId: string; event: string; data: unknown }> = [];

function buildApp(): Hono {
    const app = new Hono();
    app.route('/api/extensions/notify', createNotifySettingsRoutes());
    return app;
}

describe('notify server routes', () => {
    beforeEach(() => {
        notifyCfg = undefined;
        emitted.length = 0;
        configureNotifyConfig({
            config: {
                get: () => notifyCfg,
                update: (updater) => {
                    notifyCfg = updater(notifyCfg ?? {});
                    return notifyCfg;
                },
            } as never,
            log: { warn: vi.fn() },
        });
        configureNotifyStateEvents({
            emit: (sessionId, event, data) => {
                emitted.push({ sessionId, event, data });
            },
        });
    });

    it('GET /settings no longer exists on the notify sub-app', async () => {
        const app = buildApp();
        const res = await app.request('/api/extensions/notify/settings');
        expect(res.status).toBe(404);
    });

    it('POST /settings/sessions/:id with enabled=true calls enable and emits ext.notify_state', async () => {
        const app = buildApp();
        const res = await app.request('/api/extensions/notify/settings/sessions/sess-1', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ enabled: true }),
        });
        expect(res.status).toBe(200);
        await expect(res.json()).resolves.toEqual({
            ok: true,
            payload: { sessionId: 'sess-1', enabled: true, result: 'updated' },
        });
        expect(emitted).toEqual([
            { sessionId: 'sess-1', event: 'ext.notify_state', data: { sessionId: 'sess-1', enabled: true } },
        ]);
    });

    it('POST /settings/sessions/:id with enabled=false calls disable', async () => {
        const app = buildApp();
        await app.request('/api/extensions/notify/settings/sessions/sess-1', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ enabled: true }),
        });

        const res = await app.request('/api/extensions/notify/settings/sessions/sess-1', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ enabled: false }),
        });
        expect(res.status).toBe(200);
        await expect(res.json()).resolves.toEqual({
            ok: true,
            payload: { sessionId: 'sess-1', enabled: false, result: 'updated' },
        });
    });

    it('POST /settings/sessions/:id with missing enabled returns 400', async () => {
        const app = buildApp();
        const res = await app.request('/api/extensions/notify/settings/sessions/sess-1', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: '{}',
        });
        expect(res.status).toBe(400);
        await expect(res.json()).resolves.toEqual({
            ok: false,
            error: 'enabled is required (true/false)',
        });
    });

    it('POST /settings/sessions/:id rejects non-boolean enabled (strict JSON boolean)', async () => {
        const app = buildApp();
        for (const bad of ['true', 'on', 1, null]) {
            const res = await app.request('/api/extensions/notify/settings/sessions/sess-1', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ enabled: bad }),
            });
            expect(res.status).toBe(400);
            await expect(res.json()).resolves.toEqual({
                ok: false,
                error: 'enabled is required (true/false)',
            });
        }
    });

    it('POST /settings/sessions/:id returns 409 when config is invalid', async () => {
        notifyCfg = { autoNotifyOnAssistantEnd: { default: 'bad', agents: {}, sessions: {} } };
        const app = buildApp();
        const res = await app.request('/api/extensions/notify/settings/sessions/sess-1', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ enabled: true }),
        });
        expect(res.status).toBe(409);
        await expect(res.json()).resolves.toEqual({
            ok: false,
            error: 'notify config is invalid',
        });
        expect(emitted).toHaveLength(0);
    });

    it('GET /settings/sessions/:id reads effective state without changing it', async () => {
        const app = buildApp();
        const url = '/api/extensions/notify/settings/sessions/sess-1?agentId=agent-1';
        const res = await app.request(url);
        expect(res.status).toBe(200);
        await expect(res.json()).resolves.toEqual({ ok: true, payload: { sessionId: 'sess-1', enabled: false } });
        expect(emitted).toHaveLength(0);
        await app.request(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ enabled: true }) });
        const next = await app.request(url);
        await expect(next.json()).resolves.toEqual({ ok: true, payload: { sessionId: 'sess-1', enabled: true } });
        expect(emitted).toHaveLength(1);
    });
});
