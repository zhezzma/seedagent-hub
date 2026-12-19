import { afterEach, describe, expect, it, vi } from 'vitest';

import { buildQuotePrefix } from '@/extensions/channel-wechat/message-map.js';
import { createPendingLoginManager } from '@/extensions/channel-wechat/login-qr.js';

describe('channel-wechat buildQuotePrefix（ref_msg 内联引用）', () => {
    it('无 ref_msg 返回空串', () => {
        expect(buildQuotePrefix({ item_list: [{ type: 1, text_item: { text: 'hi' } }] })).toBe('');
        expect(buildQuotePrefix({})).toBe('');
    });

    it('title + 内嵌文本拼接', () => {
        const prefix = buildQuotePrefix({
            item_list: [{
                type: 1,
                text_item: { text: '后续回复' },
                ref_msg: { title: '摘要', message_item: { text_item: { text: '被引用的原文' } } },
            }],
        });
        expect(prefix).toBe('[引用消息：摘要 | 被引用的原文]\n');
    });

    it('ref_msg 在非首个 item 上也能找到', () => {
        const prefix = buildQuotePrefix({
            item_list: [
                { type: 1, text_item: { text: 'a' } },
                { type: 1, ref_msg: { message_item: { text_item: { text: '引用内容' } } } },
            ],
        });
        expect(prefix).toBe('[引用消息：引用内容]\n');
    });

    it('内嵌媒体类型标注标签', () => {
        expect(buildQuotePrefix({ item_list: [{ type: 1, ref_msg: { message_item: { image_item: {} } } }] })).toBe('[引用消息：[图片]]\n');
        expect(buildQuotePrefix({ item_list: [{ type: 1, ref_msg: { message_item: { file_item: { file_name: 'a.pdf' } } } }] })).toBe('[引用消息：[文件：a.pdf]]\n');
    });

    it('仅 svr_id（无内联内容）降级为占位提示', () => {
        const prefix = buildQuotePrefix({ item_list: [{ type: 1, ref_msg: { svr_id: '123456789' } }] });
        expect(prefix).toBe('[引用了一条消息（内容未提供）]\n');
    });
});

describe('channel-wechat pendingLogin TTL 清理', () => {
    afterEach(() => {
        vi.restoreAllMocks();
    });

    it('终态条目超过 TTL 后在下一次 start 时被清理', async () => {
        const manager = createPendingLoginManager();
        const factory = async () => ({ sessionKey: 's1', qrcode: 'q', qrcodeUrl: 'u', startedAt: Date.now() });

        const active = await manager.start(factory);
        manager.markConnected(active.sessionKey, 'account-1');
        expect(await manager.wait('s1', 1000)).toMatchObject({ status: 'connected' });

        // 时间推进超过 30 分钟 TTL
        const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 31 * 60 * 1000);
        await manager.start(async () => ({ sessionKey: 's2', qrcode: 'q2', qrcodeUrl: 'u2', startedAt: Date.now() }));
        nowSpy.mockRestore();

        await expect(manager.wait('s1', 1000)).rejects.toThrow('No active login session');
    });

    it('TTL 内的终态条目保留', async () => {
        const manager = createPendingLoginManager();
        const factory = async () => ({ sessionKey: 's1', qrcode: 'q', qrcodeUrl: 'u', startedAt: Date.now() });

        const active = await manager.start(factory);
        manager.markConnected(active.sessionKey, 'account-1');

        await manager.start(async () => ({ sessionKey: 's2', qrcode: 'q2', qrcodeUrl: 'u2', startedAt: Date.now() }));

        expect(await manager.wait('s1', 1000)).toMatchObject({ status: 'connected' });
    });
});
