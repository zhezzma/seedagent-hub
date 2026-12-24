import { randomUUID } from 'node:crypto';
import { assertWechatCredentialsReady, getWechatContext } from './ctx.js';
import { CDN_BASE_URL, ILINK_API_BASE_URL, downloadInboundMedia, fetchQrCode, notifyStart, notifyStop, pollQrStatus, sendMediaFromFile, sendTextMessage, sendTyping } from './api.js';
import { createConfigCache } from './config-cache.js';
import { createPendingLoginManager } from './login-qr.js';
import { createChannelWechatMonitor } from './monitor.js';
import {
    createChannelWechatStore,
    type ChannelWechatStore,
    type ChannelWechatStoreOptions,
} from './store.js';
import { buildWechatAgentId } from './message-map.js';
import { ChannelWechatError, type ChannelWechatBoundPeerStatus, type ChannelWechatLoginAccount, type ChannelWechatLoginSessionState, type ChannelWechatStatus } from './types.js';

interface ChannelWechatLoginStartResult {
    sessionKey: string;
    qrcode: string;
    qrcodeUrl: string;
}


interface RuntimeMonitor {
    start(): void | Promise<void>;
    stop?(): void | Promise<void>;
}

interface BoundPeerRuntimeState {
    peerUserId: string;
    currentAgent?: string;
    loginAccount?: ChannelWechatLoginAccount;
    connected: boolean;
    monitorRunning: boolean;
    lastError: string | null;
}

/** token 失效（errcode -14）时的暂停时长；上游语义：暂停后自动重试，不销毁可恢复的登录态。 */
const SESSION_PAUSE_MS = 60 * 60 * 1000;

type LoginSettleOutcome =
    | { kind: 'confirmed'; account: ChannelWechatLoginAccount; peerUserId?: string }
    | { kind: 'binded' };

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
    return new Promise((resolve) => {
        if (signal?.aborted) {
            resolve();
            return;
        }
        const timer = setTimeout(finish, ms);
        const onAbort = () => finish();
        function finish() {
            clearTimeout(timer);
            signal?.removeEventListener('abort', onAbort);
            resolve();
        }
        signal?.addEventListener('abort', onAbort, { once: true });
    });
}

/**
 * 出站长文本分片（对齐上游 textChunkLimit: 4000）：避免超长消息被微信服务端拒收/截断。
 * 按换行边界优先切分，单片不超过 4000 字符。
 */
function splitTextForWeixin(text: string, limit = 4000): string[] {
    if (text.length <= limit) return [text];
    const chunks: string[] = [];
    let remaining = text;
    while (remaining.length > limit) {
        let cut = remaining.lastIndexOf('\n', limit);
        if (cut < limit / 2) cut = limit;
        chunks.push(remaining.slice(0, cut));
        remaining = remaining.slice(cut).replace(/^\n+/, '');
    }
    if (remaining) chunks.push(remaining);
    return chunks;
}

interface ChannelWechatExtensionConfig {
    allowAgents?: string[];
    /** 入站 peer 白名单（可选）：配置后仅名单内微信用户可进入会话；空/未配置保持首个发消息者自动绑定。 */
    allowPeers?: string[];
    /** 微信新建 agent 的默认模型/提供者；未配置时由上游 SDK 默认解析（不推荐）。 */
    defaultModel?: string;
    defaultProvider?: string;
}

function getChannelWechatConfig(): ChannelWechatExtensionConfig {
    const raw = getWechatContext().config.get();
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        return {};
    }
    return raw as ChannelWechatExtensionConfig;
}

export class ChannelWechatRuntime {
    static async create(options?: ChannelWechatStoreOptions): Promise<ChannelWechatRuntime> {
        const runtime = new ChannelWechatRuntime(options);
        try {
            await runtime.hydrate();
            return runtime;
        } catch (error) {
            runtime.store.close();
            throw error;
        }
    }

    private readonly store: ChannelWechatStore;
    private readonly configCache = createConfigCache();
    private readonly pendingLogin = createPendingLoginManager();
    private readonly unboundLoginAccountsById: Record<string, ChannelWechatLoginAccount> = {};
    private readonly peerStateByPeerUserId: Record<string, BoundPeerRuntimeState> = {};
    private readonly peerUserIdByAccountId: Record<string, string> = {};
    private readonly getUpdatesBufByAccountId: Record<string, string> = {};
    private readonly monitorByAccountId = new Map<string, RuntimeMonitor>();
    /** errcode -14 触发的账号级暂停（内存态；到期自动恢复轮询）。 */
    private readonly pausedUntilByAccountId = new Map<string, number>();
    /** 当前在途登录轮询的中止控制器：新登录开始或 stopMonitor 时中止旧轮询。 */
    private loginPollAbort: AbortController | null = null;

    private constructor(options?: ChannelWechatStoreOptions) {
        this.store = createChannelWechatStore(options);
    }

    private async hydrate(): Promise<void> {
        const peers = await this.store.listPeerStates();
        for (const { peerUserId, state } of peers) {
            this.peerStateByPeerUserId[peerUserId] = {
                peerUserId,
                currentAgent: state.peerCurrentAgent,
                loginAccount: state.loginAccount ? { ...state.loginAccount } : undefined,
                connected: Boolean(state.loginAccount),
                monitorRunning: false,
                lastError: null,
            };
            if (state.loginAccount) {
                this.peerUserIdByAccountId[state.loginAccount.accountId] = peerUserId;
            }
        }
    }

    private getAllowAgents(): string[] {
        const allowAgents = getChannelWechatConfig().allowAgents;
        return Array.isArray(allowAgents)
            ? allowAgents.filter((agentId): agentId is string => typeof agentId === 'string' && agentId.length > 0)
            : [];
    }

    private buildAllowedAgentList(): Array<{ id: string; name: string }> {
        const ctx = getWechatContext();
        return this.getAllowAgents().map((agentId) => ({
            id: agentId,
            name: ctx.agents.getDisplayName(agentId),
        }));
    }

    private createDefaultMonitor(accountId: string): RuntimeMonitor {
        const isSessionPaused = () => this.getSessionPausedRemainingMs(accountId) > 0;
        return createChannelWechatMonitor({
            accountId,
            store: this.store,
            runtime: this,
            isPeerAllowed: () => {
                const allowPeers = getChannelWechatConfig().allowPeers;
                return Array.isArray(allowPeers) && allowPeers.length > 0
                    ? allowPeers.filter((peer): peer is string => typeof peer === 'string' && peer.length > 0)
                    : undefined;
            },
            sendText: async ({ loginAccountId, peerUserId, text, contextToken }) => {
                const account = this.getLoginAccount(loginAccountId);
                if (!account) {
                    throw new ChannelWechatError(409, `No active weixin login account for text send: ${loginAccountId}`);
                }
                // 暂停期（errcode -14）出站 fail-fast：对齐上游 assertSessionActive，避免吃一堆鉴权失败重试噪音
                if (isSessionPaused()) {
                    throw new ChannelWechatError(503, 'weixin session paused (token stale), outbound suppressed');
                }
                const normalized = text.replace(/\s+/g, ' ').trim();
                const preview = normalized.length <= 64 ? normalized : `${normalized.slice(0, 32)}…${normalized.slice(-24)}`;
                getWechatContext().log.info(`[channel_wechat] sendText account=${loginAccountId} to=${peerUserId} chars=${text.length} hasContext=${Boolean(contextToken)} preview=${JSON.stringify(preview)}`);
                // 对齐上游 textChunkLimit：超长文本分片发送，避免被微信服务端拒收/截断
                for (const chunk of splitTextForWeixin(text)) {
                    assertWechatCredentialsReady();
                    await sendTextMessage({
                        baseUrl: account.baseUrl,
                        token: account.token,
                        toUserId: peerUserId,
                        text: chunk,
                        contextToken,
                    });
                }
            },
            sendTyping: async ({ loginAccountId, peerUserId, contextToken, status = 1 }) => {
                const account = this.getLoginAccount(loginAccountId);
                if (!account) {
                    throw new ChannelWechatError(409, `No active weixin login account for typing send: ${loginAccountId}`);
                }
                if (isSessionPaused()) {
                    throw new ChannelWechatError(503, 'weixin session paused (token stale), outbound suppressed');
                }
                // typing ticket 走按用户缓存（24h 随机刷新 + 失败指数退避），避免每条消息都回源 getconfig
                assertWechatCredentialsReady();
                const typingTicket = await this.configCache.getForUser({
                    baseUrl: account.baseUrl,
                    token: account.token,
                    userId: peerUserId,
                    contextToken,
                });
                if (!typingTicket) {
                    return;
                }
                assertWechatCredentialsReady();
                await sendTyping({
                    baseUrl: account.baseUrl,
                    token: account.token,
                    ilinkUserId: peerUserId,
                    typingTicket,
                    status,
                });
            },
            sendMedia: async ({ loginAccountId, peerUserId, filePath, contextToken }) => {
                const account = this.getLoginAccount(loginAccountId);
                if (!account) {
                    throw new ChannelWechatError(409, `No active weixin login account for image send: ${loginAccountId}`);
                }
                if (isSessionPaused()) {
                    throw new ChannelWechatError(503, 'weixin session paused (token stale), outbound suppressed');
                }
                // Generic media naming is reserved for future expansion. The
                // current downstream implementation is still image-only.
                assertWechatCredentialsReady();
                await sendMediaFromFile({
                    baseUrl: account.baseUrl,
                    token: account.token,
                    toUserId: peerUserId,
                    filePath,
                    contextToken,
                    cdnBaseUrl: CDN_BASE_URL,
                });
            },
            // 入站仅接受图片载荷：显式传入 32MB 上限（IMAGE_MAX_BYTES），避免沿用 100MB 默认上限导致 ~300MB 堆峰值。
            downloadInboundMedia: async (rawMessage: any) => downloadInboundMedia(rawMessage, CDN_BASE_URL, { maxBytes: getWechatContext().host.media.maxImageBytes }),
            listAllowedAgents: () => this.buildAllowedAgentList(),
        });
    }

    /**
     * 长轮询二维码状态直至登录终态（对齐上游 2.4.x）。
     * - confirmed：返回凭据；expired：抛 410（前端面板会自动重开登录）
     * - scaned_but_redirect：切换到服务端下发的 IDC 主机继续轮询
     * - binded_redirect：bot 已绑定到本端，凭据仍有效，无需重复登录
     * - need_verifycode / verify_code_blocked：服务端要求配对码二次校验，当前端未实现输入链路，明确失败
     * - 网络抖动/长轮询超时在 api 层已转为 wait
     */
    private async pollUntilLoginSettles(qrcode: string, timeoutMs: number, abortSignal?: AbortSignal): Promise<LoginSettleOutcome> {
        const deadline = Date.now() + timeoutMs;
        let currentBaseUrl: string | undefined;
        while (Date.now() <= deadline) {
            if (abortSignal?.aborted) {
                throw new ChannelWechatError(499, 'Login polling cancelled');
            }
            assertWechatCredentialsReady();
            const status = await pollQrStatus(
                qrcode,
                abortSignal ? { baseUrl: currentBaseUrl, abortSignal } : { baseUrl: currentBaseUrl },
            );
            if (abortSignal?.aborted) {
                throw new ChannelWechatError(499, 'Login polling cancelled');
            }
            switch (status.status) {
                case 'confirmed': {
                    if (!status.bot_token || !status.ilink_bot_id) {
                        throw new ChannelWechatError(502, 'Missing confirmed login fields from upstream');
                    }
                    // 对齐上游 accounts.ts：baseurl 缺失时回退默认 API 地址，而非整次登录失败
                    return {
                        kind: 'confirmed',
                        account: { accountId: status.ilink_bot_id, token: status.bot_token, baseUrl: status.baseurl || ILINK_API_BASE_URL },
                        // 扫码用户 ID：登录成功即可预创建/预绑定专属 agent（客户端立即可见可配置）
                        peerUserId: status.ilink_user_id,
                    };
                }
                case 'expired':
                    throw new ChannelWechatError(410, 'QR code expired');
                case 'scaned_but_redirect': {
                    if (status.redirect_host) {
                        currentBaseUrl = `https://${status.redirect_host}`;
                        getWechatContext().log.info(`[channel_wechat] login:idc_redirect host=${status.redirect_host}`);
                    }
                    break;
                }
                case 'binded_redirect':
                    return { kind: 'binded' };
                case 'need_verifycode':
                case 'verify_code_blocked':
                    throw new ChannelWechatError(409, '服务端要求配对码二次校验，当前版本暂不支持，请重新发起登录或稍后再试');
                default:
                    // wait / scaned：继续长轮询
                    break;
            }
            await sleep(1000, abortSignal);
        }
        throw new ChannelWechatError(408, 'Login wait timed out');
    }

    async getStatus(): Promise<ChannelWechatStatus> {
        const peerUserIds = Object.keys(this.peerStateByPeerUserId).sort();
        const peers: Record<string, ChannelWechatBoundPeerStatus> = Object.fromEntries(peerUserIds.map((peerUserId) => {
            const peer = this.peerStateByPeerUserId[peerUserId];
            return [peerUserId, {
                connected: peer.connected,
                monitorRunning: peer.monitorRunning,
                lastError: peer.lastError,
                currentAgent: peer.currentAgent,
                accountId: peer.connected ? (peer.loginAccount?.accountId ?? null) : null,
                sessionPausedRemainingMs: peer.loginAccount ? this.getSessionPausedRemainingMs(peer.loginAccount.accountId) : 0,
            }];
        }));
        return {
            peerUserIds,
            peers,
        };
    }

    async startLogin(): Promise<ChannelWechatLoginStartResult> {
        assertWechatCredentialsReady();
        // 新登录发起时立即中止尚未结束的旧轮询，避免后台僵尸 poll 累积
        this.loginPollAbort?.abort();
        const pollAbort = new AbortController();
        this.loginPollAbort = pollAbort;

        // 携带本地最近 bot token（对齐上游 2.3.1）：服务端识别已绑定 bot 后下发 binded_redirect，避免重复发会话
        const localTokenList = this.listLoginAccounts().map((account) => account.token);
        const active = await this.pendingLogin.start(async () => {
            assertWechatCredentialsReady();
            const qr = await fetchQrCode(ILINK_API_BASE_URL, localTokenList);
            return { sessionKey: randomUUID(), qrcode: qr.qrcode, qrcodeUrl: qr.qrcodeUrl, startedAt: Date.now() };
        });

        this.pendingLogin.settle(active.sessionKey, async (login) => {
            try {
                const outcome = await this.pollUntilLoginSettles(login.qrcode, 480000, pollAbort.signal);
                if (outcome.kind === 'binded') {
                    // bot 已绑定到本端：凭据仍有效，复用本地已有账号恢复监听（含尚未 bind 的 unbound 账号）
                    const candidates = [
                        ...Object.values(this.peerStateByPeerUserId).map((peer) => peer.loginAccount),
                        ...Object.values(this.unboundLoginAccountsById),
                    ].filter((account): account is ChannelWechatLoginAccount => Boolean(account));
                    if (candidates.length === 0) {
                        throw new ChannelWechatError(409, '服务端报告 bot 已绑定，但本端没有可用凭据；请确认原实例是否仍在运行，或重新扫码登录新 bot');
                    }
                    if (candidates.length > 1) {
                        getWechatContext().log.warn(`[channel_wechat] login:binded_multiple_candidates count=${candidates.length}; using first accountId=${candidates[0].accountId}`);
                    }
                    const existing = candidates[0];
                    await this.startMonitor(existing.accountId);
                    // agent 目录可能被用户手动删除：复用凭据的同时确保专属 agent 存在（删了就重建）
                    const boundPeerUserId = this.peerUserIdByAccountId[existing.accountId];
                    if (boundPeerUserId) {
                        const peerAgentId = await this.ensureWechatAgent(boundPeerUserId);
                        const storedAgentId = await this.store.getPeerCurrentAgent(boundPeerUserId);
                        if (!(storedAgentId && getWechatContext().agents.has(storedAgentId))) {
                            await this.setPeerCurrentAgent(boundPeerUserId, peerAgentId);
                        }
                    }
                    this.pendingLogin.markConnected(login.sessionKey, existing.accountId);
                    getWechatContext().log.info(`[channel_wechat] login:binded_reuse session=${login.sessionKey} accountId=${existing.accountId}`);
                    return;
                }
                const boundPeerUserId = this.peerUserIdByAccountId[outcome.account.accountId];
                if (boundPeerUserId) {
                    // 同一 bot 重发凭据（旧 token 过期后重扫）：先持久化再刷新内存，避免写失败污染运行态；
                    // 避免 unbound/bound 双条目并行轮询及旧 token 的 -14 暂停误染新 token
                    const nextAccount = { ...outcome.account };
                    await this.store.savePeerLoginAccount(boundPeerUserId, nextAccount);
                    const peer = this.peerStateByPeerUserId[boundPeerUserId];
                    peer.loginAccount = nextAccount;
                    peer.connected = true;
                    peer.lastError = null;
                    this.pausedUntilByAccountId.delete(outcome.account.accountId);
                    await this.startMonitor(outcome.account.accountId);
                    this.pendingLogin.markConnected(login.sessionKey, outcome.account.accountId);
                    getWechatContext().log.info(`[channel_wechat] login:refreshed session=${login.sessionKey} accountId=${outcome.account.accountId} peer=${boundPeerUserId}`);
                    return;
                }
                getWechatContext().log.info(`[channel_wechat] login:confirmed session=${login.sessionKey} accountId=${outcome.account.accountId}`);
                // allowPeers 白名单校验：配置后若扫码者不在白名单内，直接拒绝登录（不落 unbound、不启动 monitor）
                const allowPeers = getChannelWechatConfig().allowPeers;
                const peerAllowed = !Array.isArray(allowPeers) || allowPeers.length === 0
                    || (outcome.peerUserId != null && allowPeers.includes(outcome.peerUserId));
                if (!peerAllowed) {
                    getWechatContext().log.warn(`[channel_wechat] login:peer_not_allowed peer=${outcome.peerUserId ?? 'unknown'}; rejecting login`);
                    throw new ChannelWechatError(403, `Peer not allowed: ${outcome.peerUserId ?? 'unknown'}`);
                }
                if (outcome.peerUserId) {
                    const peerAgentId = await this.ensureWechatAgent(outcome.peerUserId);
                    await this.bindPeerLoginAccount(outcome.peerUserId, outcome.account);
                    await this.setPeerCurrentAgent(outcome.peerUserId, (await this.store.getPeerCurrentAgent(outcome.peerUserId)) ?? peerAgentId);
                } else {
                    this.unboundLoginAccountsById[outcome.account.accountId] = { ...outcome.account };
                }
                await this.startMonitor(outcome.account.accountId);
                this.pendingLogin.markConnected(login.sessionKey, outcome.account.accountId);
            } catch (error) {
                if (error instanceof ChannelWechatError && error.status === 410) {
                    this.pendingLogin.markExpired(login.sessionKey, error.message);
                } else {
                    this.pendingLogin.markFailed(login.sessionKey, error instanceof Error ? error.message : String(error));
                }
                throw error;
            } finally {
                if (this.loginPollAbort === pollAbort) {
                    this.loginPollAbort = null;
                }
            }
        }).catch((error) => {
            getWechatContext().log.warn(`[channel_wechat] login:settle_failed session=${active.sessionKey} error=${error instanceof Error ? error.message : String(error)}`);
        });

        return { sessionKey: active.sessionKey, qrcode: active.qrcode, qrcodeUrl: active.qrcodeUrl };
    }

    getLoginAccount(accountId: string): ChannelWechatLoginAccount | undefined {
        const peerUserId = this.peerUserIdByAccountId[accountId];
        if (peerUserId) {
            const bound = this.peerStateByPeerUserId[peerUserId]?.loginAccount;
            return bound ? { ...bound } : undefined;
        }
        const account = this.unboundLoginAccountsById[accountId];
        return account ? { ...account } : undefined;
    }

    listLoginAccounts(): ChannelWechatLoginAccount[] {
        const bound = Object.values(this.peerStateByPeerUserId)
            .map((peer) => peer.loginAccount)
            .filter((account): account is ChannelWechatLoginAccount => Boolean(account));
        const unbound = Object.values(this.unboundLoginAccountsById);
        return [...bound, ...unbound].map((account) => ({ ...account }));
    }

    getBoundPeerUserIdForAccount(accountId: string): string | undefined {
        return this.peerUserIdByAccountId[accountId];
    }

    async bindPeerLoginAccount(peerUserId: string, account: ChannelWechatLoginAccount): Promise<void> {
        const previousPeerUserId = this.peerUserIdByAccountId[account.accountId];
        if (previousPeerUserId && previousPeerUserId !== peerUserId) {
            delete this.peerUserIdByAccountId[account.accountId];
        }

        const existingBoundAccount = this.peerStateByPeerUserId[peerUserId]?.loginAccount;
        if (existingBoundAccount && existingBoundAccount.accountId !== account.accountId) {
            await this.stopMonitor(existingBoundAccount.accountId);
            delete this.peerUserIdByAccountId[existingBoundAccount.accountId];
        }

        delete this.unboundLoginAccountsById[account.accountId];
        this.peerUserIdByAccountId[account.accountId] = peerUserId;
        // 紧跟绑定赋值同步读取并消费暂存游标，避免前面 await 期间 runLoop 写入的新游标被旧快照回滚覆盖或误删
        const transientCursor = this.getUpdatesBufByAccountId[account.accountId];
        delete this.getUpdatesBufByAccountId[account.accountId];
        const peer = this.peerStateByPeerUserId[peerUserId] ?? {
            peerUserId,
            currentAgent: buildWechatAgentId(peerUserId),
            connected: false,
            monitorRunning: false,
            lastError: null,
        };
        peer.loginAccount = { ...account };
        peer.connected = true;
        peer.lastError = null;
        peer.currentAgent ??= buildWechatAgentId(peerUserId);
        // 换绑时 stopMonitor(旧账号) 会把本 peer 的 monitorRunning 清成 false，而新账号的 monitor
        // （处理当前消息的）实际在跑——以真实状态校正，避免 getStatus 出现 connected=true/running=false 矛盾
        peer.monitorRunning = this.monitorByAccountId.has(account.accountId) || peer.monitorRunning;
        this.peerStateByPeerUserId[peerUserId] = peer;
        await this.store.savePeerLoginAccount(peerUserId, account);
        if (typeof transientCursor === 'string' && transientCursor.length > 0) {
            await this.store.saveGetUpdatesBuf(peerUserId, transientCursor);
        }
        if (!await this.store.getPeerCurrentAgent(peerUserId)) {
            await this.store.setPeerCurrentAgent(peerUserId, peer.currentAgent);
        }
    }

    async setPeerCurrentAgent(peerUserId: string, agentId: string): Promise<void> {
        await this.store.setPeerCurrentAgent(peerUserId, agentId);
        const peer = this.peerStateByPeerUserId[peerUserId] ?? {
            peerUserId,
            connected: false,
            monitorRunning: false,
            lastError: null,
        };
        peer.currentAgent = agentId;
        this.peerStateByPeerUserId[peerUserId] = peer;
    }

    async saveGetUpdatesBuf(accountOrPeerId: string, cursor: string): Promise<void> {
        const peerUserId = this.peerUserIdByAccountId[accountOrPeerId];
        if (peerUserId) {
            await this.store.saveGetUpdatesBuf(peerUserId, cursor);
            return;
        }
        this.getUpdatesBufByAccountId[accountOrPeerId] = cursor;
    }

    async restoreMonitorFromPersistedLogin(): Promise<void> {
        const peerEntries = Object.values(this.peerStateByPeerUserId);
        for (const peer of peerEntries) {
            const account = peer.loginAccount;
            if (!account) continue;
            try {
                await this.startMonitor(account.accountId);
                peer.connected = true;
                peer.monitorRunning = true;
                peer.lastError = null;
            } catch (error) {
                peer.connected = false;
                peer.monitorRunning = false;
                peer.lastError = error instanceof Error ? error.message : String(error);
            }
        }
    }

    async startMonitor(accountId: string): Promise<void> {
        assertWechatCredentialsReady();
        const peerUserId = this.peerUserIdByAccountId[accountId];
        if (peerUserId && this.peerStateByPeerUserId[peerUserId]?.monitorRunning) return;
        if (!peerUserId && this.monitorByAccountId.has(accountId)) return;
        const monitor = this.monitorByAccountId.get(accountId) ?? this.createDefaultMonitor(accountId);
        this.monitorByAccountId.set(accountId, monitor);
        await monitor.start();
        // 账号级生命周期通知（对齐上游 2.1.10/2.3.1 notifyStart）；fire-and-forget，失败只记日志
        const account = this.getLoginAccount(accountId);
        if (account) {
            void (async () => {
                assertWechatCredentialsReady();
                await notifyStart({ baseUrl: account.baseUrl, token: account.token });
            })().catch((error) => {
                getWechatContext().log.warn(`[channel_wechat] notifyStart failed account=${accountId}: ${error instanceof Error ? error.message : String(error)}`);
            });
        }
        if (peerUserId) {
            const peer = this.peerStateByPeerUserId[peerUserId];
            if (peer) {
                peer.monitorRunning = true;
                peer.connected = true;
                peer.lastError = null;
            }
        }
    }

    async stopMonitor(accountId?: string): Promise<void> {
        if (accountId) {
            const monitor = this.monitorByAccountId.get(accountId);
            if (monitor) {
                const activeAccount = this.getLoginAccount(accountId);
                await monitor.stop?.();
                this.monitorByAccountId.delete(accountId);
                this.pausedUntilByAccountId.delete(accountId);
                if (activeAccount) {
                    void (async () => {
                        assertWechatCredentialsReady();
                        await notifyStop({ baseUrl: activeAccount.baseUrl, token: activeAccount.token });
                    })().catch((error) => {
                        getWechatContext().log.warn(`[channel_wechat] notifyStop failed account=${accountId}: ${error instanceof Error ? error.message : String(error)}`);
                    });
                }
            }
            const peerUserId = this.peerUserIdByAccountId[accountId];
            if (peerUserId && this.peerStateByPeerUserId[peerUserId]) {
                this.peerStateByPeerUserId[peerUserId].monitorRunning = false;
            }
            return;
        }
        this.loginPollAbort?.abort();
        this.loginPollAbort = null;
        await Promise.all(this.listLoginAccounts().map((account) => this.stopMonitor(account.accountId)));
    }

    async waitLogin(sessionKey: string, timeoutMs = 480000): Promise<ChannelWechatLoginSessionState> {
        const normalizedSessionKey = typeof sessionKey === 'string' ? sessionKey.trim() : '';
        if (!normalizedSessionKey) throw new ChannelWechatError(400, 'sessionKey is required');
        if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new ChannelWechatError(400, 'timeoutMs must be greater than 0');
        // 封顶 480s，防止超大 timeoutMs 长时间占住连接
        const clampedTimeoutMs = Math.min(Math.max(1, timeoutMs), 480000);
        return this.pendingLogin.wait(normalizedSessionKey, clampedTimeoutMs);
    }

    /**
     * 确保微信 peer 的专属 agent 存在并返回其 agentId。
     * 创建/沿用规则：store 已绑定的 agentId 优先（旧部署为完整 peerUserId）沿用；
     * 否则派生短 ID 新建，并带默认值（name/description/disabledExtensions/默认模型）。
     */
    async ensureWechatAgent(peerUserId: string): Promise<string> {
        const ctx = getWechatContext();
        const storedAgentId = await this.store.getPeerCurrentAgent(peerUserId);
        if (storedAgentId && ctx.agents.has(storedAgentId)) return storedAgentId;
        const agentId = buildWechatAgentId(peerUserId);
        if (ctx.agents.has(agentId)) return agentId;
        await ctx.agents.create(agentId, this.buildWechatAgentOverrides(peerUserId));
        ctx.log.info(`[channel_wechat] agent created peer=${peerUserId} agentId=${agentId}`);
        return agentId;
    }

    /**
     * 微信新建 agent 的默认配置（对齐 POST /api/agents 创建路径支持的字段）：
     * - name/description 可识别；
     * - disabledExtensions：按扩展 manifest 的 tags 声明式禁用不适合微信场景的扩展（interactive-ui 交互面板类无法在聊天中呈现）；
     * - defaultModel/defaultProvider：来自扩展设置，未配置时不下发（避免空键打掉全局默认）。
     */
    private buildWechatAgentOverrides(_peerUserId: string): Record<string, unknown> {
        const extConfig = getChannelWechatConfig();
        const catalog = getWechatContext().agents.getExtensionCatalogGlobal();
        const disabledExtensions = catalog
            .filter((ext) => ext.tags?.includes('interactive-ui'))
            .map((ext) => ext.id);
        return {
            name: '微信助手',
            description: '微信消息通道自动创建的专属 agent（channel-wechat）',
            disabledExtensions,
            ...(extConfig.defaultModel && extConfig.defaultProvider
                ? { defaultModel: extConfig.defaultModel, defaultProvider: extConfig.defaultProvider }
                : {}),
        };
    }

    getTransientGetUpdatesBuf(accountId: string): string | undefined {
        return this.getUpdatesBufByAccountId[accountId];
    }

    /** errcode -14（token 暂时失效）时暂停该账号轮询；到期自动恢复，不销毁登录态（对齐上游 session-guard）。 */
    markSessionPaused(accountId: string, reason: string, durationMs = SESSION_PAUSE_MS): void {
        this.pausedUntilByAccountId.set(accountId, Date.now() + durationMs);
        const peerUserId = this.peerUserIdByAccountId[accountId];
        const peer = peerUserId ? this.peerStateByPeerUserId[peerUserId] : undefined;
        if (peer) {
            peer.lastError = reason;
        }
        getWechatContext().log.warn(`[channel_wechat] session paused account=${accountId} durationMs=${durationMs} reason=${reason}`);
    }

    /** 账号剩余暂停毫秒数；0 表示未暂停（到期时顺带清理）。 */
    getSessionPausedRemainingMs(accountId: string): number {
        const until = this.pausedUntilByAccountId.get(accountId);
        if (until === undefined) return 0;
        const remaining = until - Date.now();
        if (remaining <= 0) {
            this.pausedUntilByAccountId.delete(accountId);
            return 0;
        }
        return remaining;
    }

    /** 释放扩展自有 SQLite 连接句柄，并解除全局单例引用以便重新初始化。 */
    close(): void {
        this.store.close();
        if (runtimeInstance === this) {
            runtimePromise = undefined;
            runtimeInstance = undefined;
        }
    }
}

let runtimePromise: Promise<ChannelWechatRuntime> | undefined;
let runtimeInstance: ChannelWechatRuntime | undefined;

/** 只读探测已初始化的 runtime 单例；未初始化时返回 undefined，不触发惰性建库。 */
export function peekChannelWechatRuntime(): Promise<ChannelWechatRuntime> | undefined {
    return runtimePromise;
}

export function getChannelWechatRuntime(): Promise<ChannelWechatRuntime> {
    if (!runtimePromise) {
        runtimePromise = ChannelWechatRuntime.create()
            .then((runtime) => {
                runtimeInstance = runtime;
                return runtime;
            })
            .catch((err) => {
                runtimePromise = undefined;
                runtimeInstance = undefined;
                throw err;
            });
    }
    return runtimePromise;
}
