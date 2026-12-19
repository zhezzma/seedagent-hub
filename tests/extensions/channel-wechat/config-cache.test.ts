import { beforeEach, describe, expect, it, vi } from 'vitest';

const getTypingTicketMock = vi.hoisted(() => vi.fn());

vi.mock('@/extensions/channel-wechat/api.js', () => ({
    getTypingTicket: getTypingTicketMock,
}));

import { createConfigCache } from '@/extensions/channel-wechat/config-cache.js';
import { setWechatContext } from '@/extensions/channel-wechat/ctx.js';

setWechatContext({ log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } } as any);

describe('channel-wechat config-cache', () => {
    beforeEach(() => {
        vi.clearAllMocks();
    });

    const params = { baseUrl: 'https://api.example.test', token: 'tok', userId: 'peer@im.wechat' };

    it('成功获取 ticket 后命中缓存，不再回源', async () => {
        getTypingTicketMock.mockResolvedValue('ticket-1');
        const cache = createConfigCache();

        await expect(cache.getForUser(params)).resolves.toBe('ticket-1');
        await expect(cache.getForUser(params)).resolves.toBe('ticket-1');
        expect(getTypingTicketMock).toHaveBeenCalledTimes(1);
    });

    it('空 typing_ticket 不视为成功：退避窗口内不回源，窗口过后重试成功', async () => {
        getTypingTicketMock.mockResolvedValue(undefined);
        const cache = createConfigCache();

        await expect(cache.getForUser(params)).resolves.toBeUndefined();
        expect(getTypingTicketMock).toHaveBeenCalledTimes(1);

        // 首次失败退避窗口 2s：窗口内命中缓存不回源
        await expect(cache.getForUser(params)).resolves.toBeUndefined();
        expect(getTypingTicketMock).toHaveBeenCalledTimes(1);

        // 推进系统时间越过退避窗口后重新回源
        const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 3000);
        getTypingTicketMock.mockResolvedValue('ticket-late');
        await expect(cache.getForUser(params)).resolves.toBe('ticket-late');
        expect(getTypingTicketMock).toHaveBeenCalledTimes(2);
        nowSpy.mockRestore();
    });

    it('失败时沿用已有有效票，而非返回 undefined', async () => {
        getTypingTicketMock.mockResolvedValue('ticket-1');
        const cache = createConfigCache();
        await cache.getForUser(params);

        getTypingTicketMock.mockRejectedValue(new Error('network down'));
        await expect(cache.getForUser(params)).resolves.toBe('ticket-1');
    });

    it('首次失败返回 undefined 且不抛错（不阻塞 typing 主流程）', async () => {
        getTypingTicketMock.mockRejectedValue(new Error('boom'));
        const cache = createConfigCache();

        await expect(cache.getForUser(params)).resolves.toBeUndefined();
    });

    it('超过上限（128）时淘汰最旧用户，防缓存无界增长', async () => {
        const randSpy = vi.spyOn(Math, 'random').mockReturnValue(0.5);
        try {
            getTypingTicketMock.mockImplementation(async ({ ilinkUserId }: { ilinkUserId: string }) => `ticket-${ilinkUserId}`);
            const cache = createConfigCache();

            for (let i = 0; i < 129; i++) {
                await cache.getForUser({ ...params, userId: `u-${i}` });
            }
            expect(getTypingTicketMock).toHaveBeenCalledTimes(129);

            // u-1 仍在缓存内，不回源
            await expect(cache.getForUser({ ...params, userId: 'u-1' })).resolves.toBe('ticket-u-1');
            expect(getTypingTicketMock).toHaveBeenCalledTimes(129);

            // 最旧键 u-0 已被淘汰，再次查询会重新回源
            await expect(cache.getForUser({ ...params, userId: 'u-0' })).resolves.toBe('ticket-u-0');
            expect(getTypingTicketMock).toHaveBeenCalledTimes(130);
        } finally {
            randSpy.mockRestore();
        }
    });

    it('P2-7：读命中刷新到 Map 尾部实现真 LRU，满容时淘汰最久未读键而非最早插入键', async () => {
        const randSpy = vi.spyOn(Math, 'random').mockReturnValue(0.5);
        try {
            getTypingTicketMock.mockImplementation(async ({ ilinkUserId }: { ilinkUserId: string }) => `ticket-${ilinkUserId}`);
            const cache = createConfigCache();

            // 填满 128 个条目：u-0 .. u-127
            for (let i = 0; i < 128; i++) {
                await cache.getForUser({ ...params, userId: `u-${i}` });
            }
            expect(getTypingTicketMock).toHaveBeenCalledTimes(128);

            // 读命中 u-0，刷新其 LRU 位置至尾部（此时 u-1 成为最久未读键）
            await expect(cache.getForUser({ ...params, userId: 'u-0' })).resolves.toBe('ticket-u-0');
            expect(getTypingTicketMock).toHaveBeenCalledTimes(128);

            // 插入第 129 个用户 u-128，应淘汰 u-1 而保留 u-0
            await expect(cache.getForUser({ ...params, userId: 'u-128' })).resolves.toBe('ticket-u-128');
            expect(getTypingTicketMock).toHaveBeenCalledTimes(129);

            // u-0 仍在缓存内，不回源
            await expect(cache.getForUser({ ...params, userId: 'u-0' })).resolves.toBe('ticket-u-0');
            expect(getTypingTicketMock).toHaveBeenCalledTimes(129);

            // u-1 已被淘汰，再次查询会重新回源
            await expect(cache.getForUser({ ...params, userId: 'u-1' })).resolves.toBe('ticket-u-1');
            expect(getTypingTicketMock).toHaveBeenCalledTimes(130);
        } finally {
            randSpy.mockRestore();
        }
    });

    it('P2-7：刷新失败沿用旧条目时经 setEntry 重新纳管，即使在飞期间被淘汰也能保留退避窗口', async () => {
        let now = 1_000_000;
        const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => now);
        const randSpy = vi.spyOn(Math, 'random').mockReturnValue(0.5);
        try {
            let rejectInFlight: ((err: Error) => void) | undefined;
            getTypingTicketMock.mockImplementation(async ({ ilinkUserId }: { ilinkUserId: string }) => {
                if (ilinkUserId === 'u-0' && now > 1_000_000) {
                    return await new Promise<string>((_resolve, reject) => {
                        rejectInFlight = reject;
                    });
                }
                return `ticket-${ilinkUserId}`;
            });
            const cache = createConfigCache();

            // 1. 首次成功写入 u-0
            await expect(cache.getForUser({ ...params, userId: 'u-0' })).resolves.toBe('ticket-u-0');
            expect(getTypingTicketMock).toHaveBeenCalledTimes(1);

            // 2. 推进时间超过 TTL，触发 u-0 后台刷新（挂起在飞）
            now += 24 * 60 * 60 * 1000;
            const refreshPromise = cache.getForUser({ ...params, userId: 'u-0' });

            // 3. 在飞期间写入 128 个其他用户，把 u-0 挤出缓存
            for (let i = 1; i <= 128; i++) {
                await cache.getForUser({ ...params, userId: `u-${i}` });
            }
            const callsBeforeReject = getTypingTicketMock.mock.calls.length;

            // 4. u-0 刷新失败 → 沿用旧票并通过 setEntry 重新纳管进缓存
            rejectInFlight!(new Error('refresh failed'));
            await expect(refreshPromise).resolves.toBe('ticket-u-0');

            // 5. 退避窗口内再次查询 u-0 应命中缓存，不立即重复回源
            await expect(cache.getForUser({ ...params, userId: 'u-0' })).resolves.toBe('ticket-u-0');
            expect(getTypingTicketMock).toHaveBeenCalledTimes(callsBeforeReject);
        } finally {
            nowSpy.mockRestore();
            randSpy.mockRestore();
        }
    });
});
