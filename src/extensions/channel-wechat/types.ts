export class ChannelWechatError extends Error {
    constructor(public status: number, message: string) {
        super(message);
        this.name = 'ChannelWechatError';
    }
}

export interface ChannelWechatLoginAccount {
    /**
     * accountId 来自每次扫码登录后的临时机器人账号标识。
     * 它不是长期主键，因此只能作为 peer 状态里的当前在线登录信息持久化。
     */
    accountId: string;
    token: string;
    baseUrl: string;
}

export type ChannelWechatLoginSessionState =
    | {
        status: 'pending';
        connected: false;
        authExpired: false;
        sessionKey: string;
        startedAt: number;
        qrcodeUrl: string;
    }
    | {
        status: 'connected';
        connected: true;
        authExpired: false;
        sessionKey: string;
        accountId: string;
    }
    | {
        status: 'expired';
        connected: false;
        authExpired: true;
        sessionKey: string;
        error: string;
    }
    | {
        status: 'failed';
        connected: false;
        authExpired: false;
        sessionKey: string;
        error: string;
    };

export interface ChannelWechatPeerState {
    loginAccount?: ChannelWechatLoginAccount;
    getUpdatesBuf?: string;
    /** 当前 peer 选中的 agent。新 peer 默认为 buildWechatAgentId 派生的短 ID；旧部署可能是完整 peerUserId。 */
    peerCurrentAgent?: string;
    /** 同一 peer 在不同 agent 下复用的 session 映射。 */
    peerAgentSessions: Record<string, string>;
    lastSeenContextToken?: string;
    dedupe: string[];
    /** 最后更新时间戳（ms，单调递增）。 */
    updatedAt?: number;
}

/** 通道状态快照：根对象直接以 peerUserId 为 key。 */
export type ChannelWechatState = Record<string, ChannelWechatPeerState>;

export interface ChannelWechatBoundPeerStatus {
    connected: boolean;
    monitorRunning: boolean;
    lastError: string | null;
    currentAgent?: string;
    accountId: string | null;
    /** token 暂停（errcode -14）剩余毫秒数；0 表示未暂停。 */
    sessionPausedRemainingMs?: number;
}

export interface ChannelWechatStatus {
    peerUserIds: string[];
    peers: Record<string, ChannelWechatBoundPeerStatus>;
}
