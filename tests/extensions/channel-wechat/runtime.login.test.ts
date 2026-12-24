import { beforeEach, describe, expect, it, vi } from 'vitest';

const {
    pollQrStatusMock,
    listPeerStatesMock,
    fetchQrCodeMock,
    notifyStartMock,
    notifyStopMock,
    agentGetMock,
    agentCreateMock,
    storeGetPeerCurrentAgentMock,
    storeSavePeerLoginAccountMock,
    storeSetPeerCurrentAgentMock,
    storeSaveGetUpdatesBufMock,
    storeCloseMock,
    getExtensionConfigMock,
} = vi.hoisted(() => ({
    pollQrStatusMock: vi.fn(),
    listPeerStatesMock: vi.fn(async () => []),
    fetchQrCodeMock: vi.fn(),
    notifyStartMock: vi.fn(async () => undefined),
    notifyStopMock: vi.fn(async () => undefined),
    agentGetMock: vi.fn(() => undefined),
    agentCreateMock: vi.fn(async () => ({ id: 'wx-created', config: { name: 'x' } })),
    storeGetPeerCurrentAgentMock: vi.fn(async () => undefined),
    storeSavePeerLoginAccountMock: vi.fn(async () => undefined),
    storeSetPeerCurrentAgentMock: vi.fn(async () => undefined),
    storeSaveGetUpdatesBufMock: vi.fn(async () => undefined),
    storeCloseMock: vi.fn(),
    getExtensionConfigMock: vi.fn(() => ({})),
}));

vi.mock('@/extensions/channel-wechat/api.js', () => ({
    CDN_BASE_URL: 'https://cdn.example.test',
    ILINK_API_BASE_URL: 'https://ilink.example.test',
    downloadInboundMedia: vi.fn(),
    fetchQrCode: fetchQrCodeMock,
    getTypingTicket: vi.fn(),
    notifyStart: notifyStartMock,
    notifyStop: notifyStopMock,
    pollQrStatus: pollQrStatusMock,
    sendMediaFromFile: vi.fn(),
    sendTextMessage: vi.fn(),
    sendTyping: vi.fn(),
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
        getPeerCurrentAgent: storeGetPeerCurrentAgentMock,
        savePeerLoginAccount: storeSavePeerLoginAccountMock,
        setPeerCurrentAgent: storeSetPeerCurrentAgentMock,
        saveGetUpdatesBuf: storeSaveGetUpdatesBufMock,
        close: storeCloseMock,
    })),
}));

vi.mock('@/extensions/channel-wechat/config-cache.js', () => ({
    createConfigCache: vi.fn(() => ({
        getForUser: vi.fn(),
    })),
}));

import { setWechatContext } from '@/extensions/channel-wechat/ctx.js';
import { ChannelWechatError } from '@/extensions/channel-wechat/types.js';
import { ChannelWechatRuntime, getChannelWechatRuntime } from '@/extensions/channel-wechat/runtime.js';
import { createChannelWechatMonitor } from '@/extensions/channel-wechat/monitor.js';
import { sendTextMessage } from '@/extensions/channel-wechat/api.js';
const assertReadyMock = vi.fn();

setWechatContext({
    config: { get: getExtensionConfigMock },
    agents: {
        has: (id: string) => Boolean(agentGetMock(id)),
        getDisplayName: (id: string) => agentGetMock(id)?.config?.name ?? id,
        create: agentCreateMock,
        getExtensionCatalogGlobal: vi.fn(() => [
            { id: 'question', tags: ['interactive-ui'] },
            { id: 'questionnaire', tags: ['interactive-ui'] },
            { id: 'permission-gate', tags: ['interactive-ui'] },
            { id: 'tasklist', tags: ['interactive-ui'] },
            { id: 'superpowers', tags: [] },
            { id: 'shell-gate', tags: [] },
            { id: 'memory', tags: [] },
        ]),
    },
    paths: { dataDir: '/tmp/seedagent-root' },
    host: { credentials: { assertReady: assertReadyMock }, media: { maxImageBytes: 32 * 1024 * 1024 } },
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
} as any);

describe('channel-wechat login settle (upstream 2.4.x QR states)', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        listPeerStatesMock.mockResolvedValue([]);
    });

    const settle = async (qrcode: string) => {
        const runtime = await ChannelWechatRuntime.create();
        return (runtime as any).pollUntilLoginSettles(qrcode, 480000);
    };

    it('confirmed: returns credentials from bot_token/ilink_bot_id/baseurl', async () => {
        pollQrStatusMock.mockResolvedValue({
            status: 'confirmed',
            bot_token: 'bot-token',
            ilink_bot_id: 'bot-id',
            baseurl: 'https://api.example.test',
            ilink_user_id: 'user@im.wechat',
        });

        await expect(settle('qr')).resolves.toEqual({
            kind: 'confirmed',
            account: { accountId: 'bot-id', token: 'bot-token', baseUrl: 'https://api.example.test' },
            peerUserId: 'user@im.wechat',
        });
    });

    it('confirmed: fails when required fields are missing', async () => {
        pollQrStatusMock.mockResolvedValue({ status: 'confirmed', bot_token: 'bot-token' });

        await expect(settle('qr')).rejects.toMatchObject({ status: 502 } as Partial<ChannelWechatError>);
    });

    it('expired: throws 410 so the web panel can restart the login', async () => {
        pollQrStatusMock.mockResolvedValue({ status: 'expired' });

        await expect(settle('qr')).rejects.toMatchObject({ status: 410 } as Partial<ChannelWechatError>);
    });

    it('binded_redirect: reports already-bound without credentials', async () => {
        pollQrStatusMock.mockResolvedValue({ status: 'binded_redirect' });

        await expect(settle('qr')).resolves.toEqual({ kind: 'binded' });
    });

    it('need_verifycode: fails fast with an explicit message', async () => {
        pollQrStatusMock.mockResolvedValue({ status: 'need_verifycode' });

        await expect(settle('qr')).rejects.toMatchObject({ status: 409 } as Partial<ChannelWechatError>);
    });

    it('verify_code_blocked: fails fast with an explicit message', async () => {
        pollQrStatusMock.mockResolvedValue({ status: 'verify_code_blocked' });

        await expect(settle('qr')).rejects.toMatchObject({ status: 409 } as Partial<ChannelWechatError>);
    });

    it('scaned_but_redirect: switches polling host then settles on confirmed', async () => {
        pollQrStatusMock
            .mockResolvedValueOnce({ status: 'scaned_but_redirect', redirect_host: 'idc.example.test' })
            .mockResolvedValueOnce({
                status: 'confirmed',
                bot_token: 'bot-token',
                ilink_bot_id: 'bot-id',
                baseurl: 'https://api.example.test',
            });

        await expect(settle('qr')).resolves.toEqual({
            kind: 'confirmed',
            account: { accountId: 'bot-id', token: 'bot-token', baseUrl: 'https://api.example.test' },
        });
        expect(pollQrStatusMock).toHaveBeenCalledTimes(2);
        expect(pollQrStatusMock).toHaveBeenLastCalledWith('qr', { baseUrl: 'https://idc.example.test' });
    });
});

describe('channel-wechat startLogin (binded_redirect reuse)', () => {
    beforeEach(() => {
        vi.clearAllMocks();
    });

    it('locked credentials block fresh sends and login requests but allow stopping and closing', async () => {
        const account = { accountId: 'bot-id', token: 'synthetic-token', baseUrl: 'https://api.example.test' };
        listPeerStatesMock.mockResolvedValue([{peerUserId:'peer', state:{loginAccount:account, peerAgentSessions:{}, dedupe:[]}}]);
        const runtime = await ChannelWechatRuntime.create();
        await runtime.startMonitor(account.accountId);
        const monitor = vi.mocked(createChannelWechatMonitor).mock.results.at(-1)!.value;
        const deps = vi.mocked(createChannelWechatMonitor).mock.calls.at(-1)![0];
        assertReadyMock.mockImplementation(() => { throw Error('synthetic key missing'); });
        try {
            await expect(deps.sendText({loginAccountId:account.accountId,peerUserId:'peer',text:'hello',contextToken:'synthetic-context'})).rejects.toMatchObject({status:503});
            await expect(runtime.startLogin()).rejects.toMatchObject({status:503});
            expect(sendTextMessage).not.toHaveBeenCalled();
            expect(fetchQrCodeMock).not.toHaveBeenCalled();
            await expect(runtime.stopMonitor()).resolves.toBeUndefined();
            expect(monitor.stop).toHaveBeenCalled();
            expect(notifyStopMock).not.toHaveBeenCalled();
            expect(() => runtime.close()).not.toThrow();
            expect(storeCloseMock).toHaveBeenCalled();
        } finally { assertReadyMock.mockReset(); }
    });

    it('reuses the persisted login account when server reports binded_redirect', async () => {
        const persistedAccount = { accountId: 'bot-id', token: 'bot-token', baseUrl: 'https://api.example.test' };
        listPeerStatesMock.mockResolvedValue([
            { peerUserId: 'peer@im.wechat', state: { loginAccount: persistedAccount, peerAgentSessions: {}, dedupe: [] } },
        ]);
        fetchQrCodeMock.mockResolvedValue({ qrcode: 'qr-code', qrcodeUrl: 'https://example.test/qr' });
        pollQrStatusMock.mockResolvedValue({ status: 'binded_redirect' });

        const runtime = await ChannelWechatRuntime.create();
        const payload = await runtime.startLogin();
        // 等 settle 回调完整落定（binded 分支末尾 markConnected → waitLogin 返回 connected）
        await vi.waitFor(async () => {
            const loginState = await runtime.waitLogin(payload.sessionKey);
            expect(loginState).toMatchObject({ status: 'connected' });
        });
        // agent 目录被删除时：binded 复用凭据同时重建专属 agent（store 残留 currentAgent 指向不存在的 agent）
        expect(agentCreateMock).toHaveBeenCalledTimes(1);
        expect(notifyStartMock).toHaveBeenCalledWith({ baseUrl: persistedAccount.baseUrl, token: persistedAccount.token });
    });

    it('binded_redirect: agent 仍存在时不重建', async () => {
        const persistedAccount = { accountId: 'bot-id', token: 'bot-token', baseUrl: 'https://api.example.test' };
        listPeerStatesMock.mockResolvedValue([
            { peerUserId: 'peer@im.wechat', state: { loginAccount: persistedAccount, peerCurrentAgent: 'wx-alive', peerAgentSessions: {}, dedupe: [] } },
        ]);
        agentGetMock.mockReturnValue({ id: 'wx-alive', config: { name: 'x' } });
        storeGetPeerCurrentAgentMock.mockResolvedValue('wx-alive');
        fetchQrCodeMock.mockResolvedValue({ qrcode: 'qr-code', qrcodeUrl: 'https://example.test/qr' });
        pollQrStatusMock.mockResolvedValue({ status: 'binded_redirect' });

        const runtime = await ChannelWechatRuntime.create();
        const payload = await runtime.startLogin();
        await vi.waitFor(async () => {
            const loginState = await runtime.waitLogin(payload.sessionKey);
            expect(loginState).toMatchObject({ status: 'connected' });
        });
        expect(agentCreateMock).not.toHaveBeenCalled();
        expect(storeSetPeerCurrentAgentMock).not.toHaveBeenCalled();
    });
});

describe('channel-wechat startLogin (login-time agent provisioning)', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        listPeerStatesMock.mockResolvedValue([]);
        getExtensionConfigMock.mockReturnValue({});
        agentGetMock.mockReturnValue(undefined);
        storeGetPeerCurrentAgentMock.mockResolvedValue(undefined);
    });

    const startConfirmedLogin = async () => {
        fetchQrCodeMock.mockResolvedValue({ qrcode: 'qr-code', qrcodeUrl: 'https://example.test/qr' });
        pollQrStatusMock.mockResolvedValue({
            status: 'confirmed',
            bot_token: 'bot-token',
            ilink_bot_id: 'bot-id',
            baseurl: 'https://api.example.test',
            ilink_user_id: 'peer@im.wechat',
        });
        const runtime = await ChannelWechatRuntime.create();
        await runtime.startLogin();
        // 等 settle 落定（startMonitor → notifyStart 是终态前的最后一个副作用）
        await vi.waitFor(() => {
            expect(notifyStartMock).toHaveBeenCalled();
        });
        return agentCreateMock.mock.calls[0] as [string, Record<string, unknown>];
    };

    it('confirmed: pre-creates agent with defaults and binds peer', async () => {
        const [agentId, overrides] = await startConfirmedLogin();

        expect(agentCreateMock).toHaveBeenCalledTimes(1);
        expect(agentId).toMatch(/^wx-[0-9a-f]{8}$/);
        expect(overrides.name).toBe('微信助手');
        expect(String(overrides.description)).toContain('channel-wechat');
        const disabled = overrides.disabledExtensions as string[];
        for (const ext of ['question', 'questionnaire', 'permission-gate', 'tasklist']) {
            expect(disabled).toContain(ext);
        }
        // 主人指定保留：superpowers/shell-gate/memory 不在禁用清单
        for (const ext of ['superpowers', 'shell-gate', 'memory']) {
            expect(disabled).not.toContain(ext);
        }
        // 预绑定：凭据落到 peer、当前 agent 指向新建短 ID
        expect(storeSavePeerLoginAccountMock).toHaveBeenCalledWith(
            'peer@im.wechat',
            expect.objectContaining({ accountId: 'bot-id', token: 'bot-token' }),
        );
        expect(storeSetPeerCurrentAgentMock).toHaveBeenCalledWith('peer@im.wechat', agentId);
        // 预绑定后不再进入 unbound 池
        expect(notifyStartMock).toHaveBeenCalledWith({ baseUrl: 'https://api.example.test', token: 'bot-token' });
    });

    it('confirmed: 扩展配置的 defaultModel/defaultProvider 透传到 agent 创建', async () => {
        getExtensionConfigMock.mockReturnValue({ defaultModel: 'zai_glm-5.3-flash', defaultProvider: 'autoclaw' });

        const [, overrides] = await startConfirmedLogin();

        expect(overrides.defaultModel).toBe('zai_glm-5.3-flash');
        expect(overrides.defaultProvider).toBe('autoclaw');
    });

    it('confirmed: allowPeers 不含扫码用户时直接拒绝绑定并置登录失败（不落 unbound、不启动 monitor）', async () => {
        getExtensionConfigMock.mockReturnValue({ allowPeers: ['other@im.wechat'] });
        fetchQrCodeMock.mockResolvedValue({ qrcode: 'qr-code', qrcodeUrl: 'https://example.test/qr' });
        pollQrStatusMock.mockResolvedValue({
            status: 'confirmed',
            bot_token: 'bot-token',
            ilink_bot_id: 'bot-id',
            baseurl: 'https://api.example.test',
            ilink_user_id: 'peer@im.wechat',
        });

        const runtime = await ChannelWechatRuntime.create();
        const started = await runtime.startLogin();
        await vi.waitFor(async () => {
            const state = await runtime.waitLogin(started.sessionKey, 50);
            expect(state).toMatchObject({ status: 'failed', connected: false });
        });

        expect(agentCreateMock).not.toHaveBeenCalled();
        expect(storeSavePeerLoginAccountMock).not.toHaveBeenCalled();
        expect(runtime.getLoginAccount('bot-id')).toBeUndefined();
        expect(notifyStartMock).not.toHaveBeenCalled();
    });

    it('startLogin 发起新登录或 stopMonitor 时中止旧的 pollUntilLoginSettles 轮询', async () => {
        const signals: AbortSignal[] = [];
        fetchQrCodeMock
            .mockResolvedValueOnce({ qrcode: 'qr-1', qrcodeUrl: 'https://example.test/qr1' })
            .mockResolvedValueOnce({ qrcode: 'qr-2', qrcodeUrl: 'https://example.test/qr2' });
        pollQrStatusMock.mockImplementation((_qr: string, opts?: { abortSignal?: AbortSignal }) => {
            if (opts?.abortSignal) signals.push(opts.abortSignal);
            return new Promise((_resolve, reject) => {
                opts?.abortSignal?.addEventListener('abort', () => reject(new ChannelWechatError(499, 'Login polling cancelled')), { once: true });
            });
        });

        const runtime = await ChannelWechatRuntime.create();
        await runtime.startLogin();
        await vi.waitFor(() => expect(signals).toHaveLength(1));
        expect(signals[0].aborted).toBe(false);

        // 发起第二次登录应立即中止第一次轮询
        await runtime.startLogin();
        expect(signals[0].aborted).toBe(true);
        await vi.waitFor(() => expect(signals).toHaveLength(2));
        expect(signals[1].aborted).toBe(false);

        // stopMonitor() 应中止当前在途登录轮询
        await runtime.stopMonitor();
        expect(signals[1].aborted).toBe(true);
    });

    it('getChannelWechatRuntime 首次 create 失败后关闭 store 并清理缓存，避免句柄泄漏与单例永久毒化', async () => {
        const key = Symbol.for('seedagent.ChannelWechatRuntime');
        const instanceKey = Symbol.for('seedagent.ChannelWechatRuntimeInstance');
        delete (globalThis as Record<PropertyKey, unknown>)[key];
        delete (globalThis as Record<PropertyKey, unknown>)[instanceKey];
        listPeerStatesMock.mockRejectedValueOnce(new Error('transient hydrate failure'));
        listPeerStatesMock.mockResolvedValueOnce([]);

        await expect(getChannelWechatRuntime()).rejects.toThrow('transient hydrate failure');
        expect(storeCloseMock).toHaveBeenCalledTimes(1);

        const recovered = await getChannelWechatRuntime();
        expect(recovered).toBeInstanceOf(ChannelWechatRuntime);
        recovered.close();
        expect(storeCloseMock).toHaveBeenCalledTimes(2);
        expect((globalThis as Record<PropertyKey, unknown>)[key]).toBeUndefined();
    });

    it('bindPeerLoginAccount：await stopMonitor 期间写入的新暂存游标不被旧快照回滚覆盖或残留', async () => {
        const oldAccount = { accountId: 'old-bot', token: 'old-tok', baseUrl: 'https://old.example.test' };
        const newAccount = { accountId: 'new-bot', token: 'new-tok', baseUrl: 'https://new.example.test' };
        listPeerStatesMock.mockResolvedValue([
            { peerUserId: 'peer@im.wechat', state: { loginAccount: oldAccount, peerCurrentAgent: 'wx-1', peerAgentSessions: {}, dedupe: [] } },
        ]);

        let releaseStop!: () => void;
        const stopGate = new Promise<void>((resolve) => { releaseStop = resolve; });
        const stopCalled = vi.fn(() => stopGate);
        vi.mocked(createChannelWechatMonitor).mockReturnValueOnce({
            start: vi.fn(),
            stop: stopCalled,
        });

        const runtime = await ChannelWechatRuntime.create();
        await runtime.startMonitor('old-bot');
        // 绑定前新账号已有旧游标 cursor-old
        await runtime.saveGetUpdatesBuf('new-bot', 'cursor-old');

        // 发起换绑，卡在 await stopMonitor('old-bot')
        const bindPromise = runtime.bindPeerLoginAccount('peer@im.wechat', newAccount);
        await vi.waitFor(() => expect(stopCalled).toHaveBeenCalledTimes(1));

        // 模拟 await 窗口期间 runLoop 为尚未完成绑定的 new-bot 写入更新后的游标 cursor-new
        await runtime.saveGetUpdatesBuf('new-bot', 'cursor-new');

        releaseStop();
        await bindPromise;

        // 必须持久化最新游标 cursor-new，而非 await 前的旧快照 cursor-old，且暂存槽位已清空
        expect(storeSaveGetUpdatesBufMock).toHaveBeenCalledWith('peer@im.wechat', 'cursor-new');
        expect(runtime.getTransientGetUpdatesBuf('new-bot')).toBeUndefined();
    });

    it('setPeerCurrentAgent：store 持久化写失败时显式抛错且不污染内存运行态', async () => {
        const persistedAccount = { accountId: 'bot-1', token: 'tok-1', baseUrl: 'https://api.example.test' };
        listPeerStatesMock.mockResolvedValue([
            {
                peerUserId: 'peer@im.wechat',
                state: { loginAccount: persistedAccount, peerCurrentAgent: 'wx-old', peerAgentSessions: {}, dedupe: [] },
            },
        ]);
        storeSetPeerCurrentAgentMock.mockRejectedValueOnce(new Error('sqlite write failed'));

        const runtime = await ChannelWechatRuntime.create();
        await expect(runtime.setPeerCurrentAgent('peer@im.wechat', 'wx-new')).rejects.toThrow('sqlite write failed');

        const status = await runtime.getStatus();
        expect(status.peers['peer@im.wechat']?.currentAgent).toBe('wx-old');
    });
});
