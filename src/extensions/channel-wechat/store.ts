import { lstatSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { getWechatContext } from './ctx.js';
import type { ExtensionContext } from '@seedagent/sdk';
import type {
    ChannelWechatLoginAccount,
    ChannelWechatPeerState,
    ChannelWechatState,
} from './types.js';

export interface ChannelWechatStoreOptions {
    dataDir?: string;
    /** Test injection; production always uses the host credential storage. */
    credentials?: Pick<ExtensionContext['host']['credentials'], 'declareFiles' | 'readJson' | 'writeJson'>;
}

export interface ChannelWechatStore {
    getState(): Promise<ChannelWechatState>;
    listPeerStates(): Promise<Array<{ peerUserId: string; state: ChannelWechatPeerState }>>;
    savePeerLoginAccount(peerUserId: string, account: ChannelWechatLoginAccount): Promise<void>;
    setPeerCurrentAgent(peerUserId: string, agentId: string): Promise<void>;
    getPeerCurrentAgent(peerUserId: string): Promise<string | undefined>;
    setPeerAgentSession(peerUserId: string, agentId: string, sessionId: string): Promise<void>;
    getPeerAgentSession(peerUserId: string, agentId: string): Promise<string | undefined>;
    clearPeerAgentSession(peerUserId: string, agentId: string): Promise<void>;
    setLastSeenContextToken(peerUserId: string, token: string): Promise<void>;
    getLastSeenContextToken(peerUserId: string): Promise<string | undefined>;
    saveGetUpdatesBuf(peerUserId: string, cursor: string): Promise<void>;
    getGetUpdatesBuf(peerUserId: string): Promise<string | undefined>;
    checkAndRememberProcessedMessage(peerUserId: string, dedupeKey: string): Promise<boolean>;
    close(): void;
}

function createEmptyPeerState(): ChannelWechatPeerState {
    return {
        loginAccount: undefined,
        getUpdatesBuf: undefined,
        peerCurrentAgent: undefined,
        peerAgentSessions: {},
        lastSeenContextToken: undefined,
        dedupe: [],
    };
}

function parsePeerState(parsed: unknown): ChannelWechatPeerState {
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('Corrupted channel-wechat peer state: expected JSON object');
    }
    const record = parsed as Record<string, unknown>;
    const peer = createEmptyPeerState();
    if (record.loginAccount && typeof record.loginAccount === 'object' && !Array.isArray(record.loginAccount)) {
        const account = record.loginAccount as Record<string, unknown>;
        if (
            typeof account.accountId === 'string' &&
            typeof account.token === 'string' &&
            typeof account.baseUrl === 'string'
        ) {
            peer.loginAccount = {
                accountId: account.accountId,
                token: account.token,
                baseUrl: account.baseUrl,
            };
        }
    }
    if (typeof record.getUpdatesBuf === 'string') peer.getUpdatesBuf = record.getUpdatesBuf;
    if (typeof record.peerCurrentAgent === 'string') peer.peerCurrentAgent = record.peerCurrentAgent;
    if (record.peerAgentSessions && typeof record.peerAgentSessions === 'object' && !Array.isArray(record.peerAgentSessions)) {
        const sessions: Record<string, string> = {};
        for (const [agentId, sessionId] of Object.entries(record.peerAgentSessions as Record<string, unknown>)) {
            if (typeof sessionId === 'string') sessions[agentId] = sessionId;
        }
        peer.peerAgentSessions = sessions;
    }
    if (typeof record.lastSeenContextToken === 'string') peer.lastSeenContextToken = record.lastSeenContextToken;
    if (typeof record.updatedAt === 'number' && Number.isFinite(record.updatedAt)) peer.updatedAt = record.updatedAt;
    if (Array.isArray(record.dedupe)) {
        peer.dedupe = record.dedupe.filter((key): key is string => typeof key === 'string');
    }
    return peer;
}

// Encode opaque peer IDs reversibly without case or path ambiguities.
function peerFile(peerUserId: string): string {
    const hex = Buffer.from(peerUserId, 'utf8').toString('hex');
    if (!hex || hex.length > 240 || Buffer.from(hex, 'hex').toString('utf8') !== peerUserId) {
        throw new Error('Invalid WeChat peer ID');
    }
    return `peers/${hex}/state.json`;
}

function isMissing(error: unknown): boolean {
    return (error as NodeJS.ErrnoException).code === 'ENOENT';
}

export function createChannelWechatStore(options?: ChannelWechatStoreOptions): ChannelWechatStore {
    const dataDir = options?.dataDir ?? getWechatContext().paths.dataDir;
    const credentials = options?.credentials ?? getWechatContext().host.credentials;
    // No migration or fallback: existing SQLite needs explicit user action.
    for (const name of ['state.sqlite', 'state.sqlite-wal', 'state.sqlite-shm', 'state.sqlite-journal']) {
        try {
            lstatSync(join(dataDir, name));
            throw new Error('Old WeChat SQLite data is not supported; retain it outside the data directory before signing in again');
        } catch (error) {
            if (!isMissing(error)) throw error;
        }
    }
    credentials.declareFiles(['peers/*/state.json']);
    let closed = false;

    function assertOpen(): void {
        if (closed) throw new Error('ChannelWechatStore is closed');
    }

    function readPeerRow(peerUserId: string): ChannelWechatPeerState | undefined {
        assertOpen();
        const value = credentials.readJson(peerFile(peerUserId));
        return value === undefined ? undefined : parsePeerState(value);
    }

    function persistPeer(peerUserId: string, peer: ChannelWechatPeerState): void {
        peer.updatedAt = Math.max(Date.now(), (peer.updatedAt ?? 0) + 1);
        credentials.writeJson(peerFile(peerUserId), peer);
    }

    // Both SDK calls are synchronous, and writes use the host atomic writer.
    // The service's exclusive data-directory lifetime lock covers other processes.
    function mutatePeer(peerUserId: string, mutate: (peer: ChannelWechatPeerState) => void): void {
        const peer = readPeerRow(peerUserId) ?? createEmptyPeerState();
        mutate(peer);
        persistPeer(peerUserId, peer);
    }

    function listPeers(): Array<{ peerUserId: string; state: ChannelWechatPeerState }> {
        assertOpen();
        const dir = join(dataDir, 'peers');
        let names: string[];
        try {
            const st = lstatSync(dir);
            if (!st.isDirectory() || st.isSymbolicLink()) throw new Error('Invalid WeChat peer directory');
            names = readdirSync(dir);
        } catch (error) {
            if (isMissing(error)) return [];
            throw error;
        }
        return names.filter(name => /^[0-9a-f]+$/.test(name)).sort().flatMap(name => {
            const peerUserId = Buffer.from(name, 'hex').toString('utf8');
            if (peerFile(peerUserId) !== `peers/${name}/state.json`) throw new Error('Invalid WeChat peer file');
            const state = readPeerRow(peerUserId);
            // A failed first write may have created the directory but no committed JSON.
            return state === undefined ? [] : [{ peerUserId, state }];
        });
    }

    return {
        async getState(): Promise<ChannelWechatState> {
            return Object.fromEntries(listPeers().map(({peerUserId, state}) => [peerUserId, state]));
        },
        async listPeerStates(): Promise<Array<{ peerUserId: string; state: ChannelWechatPeerState }>> {
            return listPeers();
        },
        async savePeerLoginAccount(peerUserId: string, account: ChannelWechatLoginAccount): Promise<void> {
            mutatePeer(peerUserId, (peer) => {
                peer.loginAccount = { ...account };
            });
        },
        async setPeerCurrentAgent(peerUserId: string, agentId: string): Promise<void> {
            mutatePeer(peerUserId, (peer) => {
                peer.peerCurrentAgent = agentId;
            });
        },
        async getPeerCurrentAgent(peerUserId: string): Promise<string | undefined> {
            return readPeerRow(peerUserId)?.peerCurrentAgent;
        },
        async setPeerAgentSession(peerUserId: string, agentId: string, sessionId: string): Promise<void> {
            mutatePeer(peerUserId, (peer) => {
                peer.peerAgentSessions[agentId] = sessionId;
            });
        },
        async getPeerAgentSession(peerUserId: string, agentId: string): Promise<string | undefined> {
            return readPeerRow(peerUserId)?.peerAgentSessions[agentId];
        },
        async clearPeerAgentSession(peerUserId: string, agentId: string): Promise<void> {
            const peer = readPeerRow(peerUserId);
            if (!peer || !Object.hasOwn(peer.peerAgentSessions, agentId)) return;
            delete peer.peerAgentSessions[agentId];
            persistPeer(peerUserId, peer);
        },
        async setLastSeenContextToken(peerUserId: string, token: string): Promise<void> {
            mutatePeer(peerUserId, (peer) => {
                peer.lastSeenContextToken = token;
            });
        },
        async getLastSeenContextToken(peerUserId: string): Promise<string | undefined> {
            return readPeerRow(peerUserId)?.lastSeenContextToken;
        },
        async saveGetUpdatesBuf(peerUserId: string, cursor: string): Promise<void> {
            mutatePeer(peerUserId, (peer) => {
                peer.getUpdatesBuf = cursor;
            });
        },
        async getGetUpdatesBuf(peerUserId: string): Promise<string | undefined> {
            return readPeerRow(peerUserId)?.getUpdatesBuf;
        },
        async checkAndRememberProcessedMessage(peerUserId: string, dedupeKey: string): Promise<boolean> {
            const peer = readPeerRow(peerUserId) ?? createEmptyPeerState();
            if (peer.dedupe.includes(dedupeKey)) return true;
            peer.dedupe = [...peer.dedupe, dedupeKey].slice(-100);
            persistPeer(peerUserId, peer);
            return false;
        },
        close(): void {
            if (closed) return;
            closed = true;
        },
    };
}
