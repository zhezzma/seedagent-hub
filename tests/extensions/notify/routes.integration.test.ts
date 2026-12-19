import { describe, expect, it, beforeEach, vi } from 'vitest';
import { Hono } from 'hono';
import { activate } from '@/extensions/notify/index.js';
import { createMockExtensionContext } from '../../helpers/mock-ctx.js';

describe('extension activation integration: notify', () => {
    let cfg: Record<string, unknown> | undefined;
    let broadcasted: unknown[];

    function setup() {
        const ctx = createMockExtensionContext({
            id: 'notify',
            overrides: {
                config: {
                    get: () => cfg,
                    update: (updater: (cur: Record<string, unknown>) => Record<string, unknown>) => {
                        cfg = updater(cfg ?? {});
                        return cfg;
                    },
                    host: () => ({ serverPort: 3000 }),
                },
                agents: {
                    list: () => ['coder', 'main'],
                    getDisplayName: (id: string) => id,
                },
                events: {
                    broadcastNotification: vi.fn((payload: unknown) => broadcasted.push(payload)),
                    emit: vi.fn(),
                },
                host: {
                    contracts: { getInteractiveTools: async () => ({}) },
                },
            },
        });
        const activation = activate(ctx);
        const app = new Hono();
        activation.server?.mountRoutes?.(app, '/api/extensions/notify');
        return { app, activation };
    }

    beforeEach(() => {
        cfg = undefined;
        broadcasted = [];
    });

    it('registers routes, command, eventSources, and session.purge hook', () => {
        const { activation } = setup();
        expect(activation.server?.mountRoutes).toBeTruthy();
        expect(activation.commands?.some((c) => c.name === 'notify')).toBe(true);
        expect(activation.contributions?.displayableKinds).toContain('notify-command');
        expect(activation.contributions?.eventSources).toHaveLength(1);
        expect(typeof activation.hooks?.['session.purge']).toBe('function');
    });

    it('mounted GET/PUT /api/extensions/notify/settings round-trip', async () => {
        const { app } = setup();
        const getRes = await app.request('/api/extensions/notify/settings');
        expect(getRes.status).toBe(200);
        await expect(getRes.json()).resolves.toEqual({
            ok: true,
            payload: {
                corrupt: false,
                default: false,
                agentIds: ['coder', 'main'],
                agents: { coder: 'default', main: 'default' },
            },
        });

        const putRes = await app.request('/api/extensions/notify/settings', {
            method: 'PUT',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
                default: true,
                agents: { coder: 'default', main: 'disable' },
            }),
        });
        expect(putRes.status).toBe(200);
        expect(cfg).toMatchObject({
            autoNotifyOnAssistantEnd: { default: true, agents: { main: false }, sessions: {} },
        });

        const badRes = await app.request('/api/extensions/notify/settings', {
            method: 'PUT',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ default: 'yes', agents: {} }),
        });
        expect(badRes.status).toBe(400);
    });

    it('mounted POST /api/extensions/notify broadcasts notification', async () => {
        const { app } = setup();
        const res = await app.request('/api/extensions/notify', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ message: '任务完成', type: 'info' }),
        });
        expect(res.status).toBe(200);
        await expect(res.json()).resolves.toEqual({ ok: true, payload: { delivered: true } });
        expect(broadcasted).toHaveLength(1);
    });

    it('mounted POST /api/extensions/notify/settings/sessions/:id enables session', async () => {
        const { app } = setup();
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
    });
});
