import { beforeEach, describe, expect, it, vi } from 'vitest';

const {
    listPeerStatesMock,
    getExtensionConfigMock,
    agentGetMock,
    pendingLoginStartMock,
    pendingLoginSettleMock,
    fetchQrCodeMock,
} = vi.hoisted(() => ({
    listPeerStatesMock: vi.fn(async () => []),
    getExtensionConfigMock: vi.fn(() => ({
        allowAgents: ['coder', 'reviewer'],
    })),
    agentGetMock: vi.fn((agentId: string) => ({ config: { name: `agent:${agentId}` } })),
    pendingLoginStartMock: vi.fn(async (factory: () => Promise<any>) => factory()),
    pendingLoginSettleMock: vi.fn(() => Promise.resolve()),
    fetchQrCodeMock: vi.fn(async () => ({ qrcode: 'qr-code', qrcodeUrl: 'https://example.test/qr' })),
}));

vi.mock('@/extensions/channel-wechat/api.js', () => ({
    CDN_BASE_URL: 'https://cdn.example.test',
    ILINK_API_BASE_URL: 'https://ilink.example.test',
    downloadInboundMedia: vi.fn(),
    fetchQrCode: fetchQrCodeMock,
    getTypingTicket: vi.fn(),
    notifyStart: vi.fn(),
    notifyStop: vi.fn(),
    pollQrStatus: vi.fn(),
    sendMediaFromFile: vi.fn(),
    sendTextMessage: vi.fn(),
    sendTyping: vi.fn(),
}));

vi.mock('@/extensions/channel-wechat/login-qr.js', () => ({
    createPendingLoginManager: () => ({
        start: pendingLoginStartMock,
        settle: pendingLoginSettleMock,
        wait: vi.fn(),
        markConnected: vi.fn(),
        markExpired: vi.fn(),
        markFailed: vi.fn(),
    }),
}));

vi.mock('@/extensions/channel-wechat/monitor.js', () => ({
    createChannelWechatMonitor: vi.fn(() => ({
        start: vi.fn(),
        stop: vi.fn(),
    })),
}));

vi.mock('@/extensions/channel-wechat/store.js', () => ({
    createChannelWechatStore: vi.fn(() => ({
        listPeerStates: listPeerStatesMock,
        close: vi.fn(),
    })),
}));

import { setWechatContext } from '@/extensions/channel-wechat/ctx.js';
import { ChannelWechatRuntime } from '@/extensions/channel-wechat/runtime.js';
import { createChannelWechatMonitor } from '@/extensions/channel-wechat/monitor.js';
import { CDN_BASE_URL, downloadInboundMedia } from '@/extensions/channel-wechat/api.js';

const IMAGE_MAX_BYTES = 32 * 1024 * 1024;

setWechatContext({
    config: { get: getExtensionConfigMock },
    agents: {
        has: (id: string) => Boolean(agentGetMock(id)),
        getDisplayName: (id: string) => agentGetMock(id)?.config?.name ?? id,
        create: vi.fn(async () => undefined),
    },
    paths: { dataDir: '/tmp/seedagent-root' },
    host: { credentials: { assertReady: () => {} }, media: { maxImageBytes: IMAGE_MAX_BYTES } },
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
} as any);

describe('channel-wechat runtime config', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        listPeerStatesMock.mockResolvedValue([]);
        pendingLoginStartMock.mockImplementation(async (factory: () => Promise<any>) => factory());
        pendingLoginSettleMock.mockResolvedValue(undefined);
        fetchQrCodeMock.mockResolvedValue({ qrcode: 'qr-code', qrcodeUrl: 'https://example.test/qr' });
        getExtensionConfigMock.mockReturnValue({
            allowAgents: ['coder', 'reviewer'],
        });
    });

    it("reads allowAgents via getExtensionConfig('channel-wechat') and exposes no enabled/configured flags", async () => {
        const runtime = await ChannelWechatRuntime.create();

        await expect(runtime.getStatus()).resolves.toEqual({
            peerUserIds: [],
            peers: {},
        });
        expect((runtime as any).buildAllowedAgentList()).toEqual([
            { id: 'coder', name: 'agent:coder' },
            { id: 'reviewer', name: 'agent:reviewer' },
        ]);
    });

    it('startLogin no longer depends on any enabled switch', async () => {
        getExtensionConfigMock.mockReturnValue({
            allowAgents: ['coder'],
        });
        const runtime = await ChannelWechatRuntime.create();

        await expect(runtime.startLogin()).resolves.toMatchObject({
            qrcode: 'qr-code',
            qrcodeUrl: 'https://example.test/qr',
        });
        expect(pendingLoginStartMock).toHaveBeenCalledTimes(1);
        expect(fetchQrCodeMock).toHaveBeenCalledTimes(1);
    });

    it('P-14(扩)：默认 monitor 的 downloadInboundMedia 显式透传 IMAGE_MAX_BYTES (32MB) 上限', async () => {
        const runtime = await ChannelWechatRuntime.create();
        (runtime as any).createDefaultMonitor('acc-1');

        const monitorDeps = vi.mocked(createChannelWechatMonitor).mock.calls[0]?.[0] as any;
        expect(monitorDeps).toBeDefined();
        const rawMessage = { message_id: 'm-img' };
        await monitorDeps.downloadInboundMedia(rawMessage);
        expect(downloadInboundMedia).toHaveBeenCalledWith(rawMessage, CDN_BASE_URL, { maxBytes: IMAGE_MAX_BYTES });
    });
});
