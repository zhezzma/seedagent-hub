import { describe, expect, it, vi } from "vitest";

import { createPendingLoginManager } from '@/extensions/channel-wechat/login-qr.js';

function makeActive(sessionKey: string) {
    return { sessionKey, qrcode: 'q', qrcodeUrl: 'u', startedAt: Date.now() };
}

describe('channel-wechat pendingLogin.wait 超时', () => {
    it('超时后返回当前 pending 状态而非永久挂起', async () => {
        const manager = createPendingLoginManager();
        await manager.start(async () => makeActive('s1'));

        const startedAt = Date.now();
        const state = await manager.wait('s1', 300);
        const elapsed = Date.now() - startedAt;

        expect(state).toMatchObject({ status: 'pending', connected: false, sessionKey: 's1' });
        expect(elapsed).toBeGreaterThanOrEqual(250);
        expect(elapsed).toBeLessThan(5000);
    });

    it('等待期间登录落定 → 提前返回终态（connected）', async () => {
        const manager = createPendingLoginManager();
        await manager.start(async () => makeActive('s1'));
        setTimeout(() => manager.markConnected('s1', 'account-1'), 50);

        const state = await manager.wait('s1', 5000);
        expect(state).toMatchObject({ status: 'connected', connected: true, accountId: 'account-1' });
    });

    it('等待期间登录过期 → 返回 expired 而非抛错', async () => {
        const manager = createPendingLoginManager();
        await manager.start(async () => makeActive('s1'));
        setTimeout(() => manager.markExpired('s1', 'qr expired'), 50);

        const state = await manager.wait('s1', 5000);
        expect(state).toMatchObject({ status: 'expired', authExpired: true, error: 'qr expired' });
    });

    it('无任何登录会话记录 → 保持 409 报错语义', async () => {
        const manager = createPendingLoginManager();
        await expect(manager.wait('ghost', 100)).rejects.toThrow('No active login session');
    });

    it('未知 sessionKey → 立即 409，不空等满 timeoutMs', async () => {
        const manager = createPendingLoginManager();
        const startedAt = Date.now();
        await expect(manager.wait('ghost', 60000)).rejects.toThrow('No active login session');
        // 耗时远小于 timeoutMs，说明首轮检测即抛出而非轮询到 deadline
        expect(Date.now() - startedAt).toBeLessThan(1000);
    });

    it('等待中途条目被 TTL 清理 → 立即 409，不等到 deadline', async () => {
        vi.useFakeTimers();
        try {
            const manager = createPendingLoginManager();
            await manager.start(async () => makeActive('s1'));

            const waitPromise = manager.wait('s1', 30000);
            const expectation = expect(waitPromise).rejects.toThrow('No active login session');

            // 模拟等待期间（pending 未落定）快进超过 TTL 后发起新 start 触发 purge 清理
            vi.setSystemTime(Date.now() + 31 * 60 * 1000);
            await manager.start(async () => makeActive('s2'));

            // purge 立即唤醒等待中的 waiter 抛 409，无需等到 deadline
            await expectation;
        } finally {
            vi.useRealTimers();
        }
    });

    it('孤儿 pending 条目超过 TTL → 下次 start 触发清理，wait 立即 409', async () => {
        vi.useFakeTimers();
        try {
            const manager = createPendingLoginManager();
            await manager.start(async () => makeActive('orphan'));

            // 未调用 settle/mark*，直接快进超过 30 分钟 TTL 后触发新 start
            vi.setSystemTime(Date.now() + 31 * 60 * 1000);
            await manager.start(async () => makeActive('fresh'));

            await expect(manager.wait('orphan', 1000)).rejects.toThrow('No active login session');
        } finally {
            vi.useRealTimers();
        }
    });
});
