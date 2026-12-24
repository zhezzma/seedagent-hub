import { chmodSync, mkdirSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { getWechatContext } from './ctx.js';
import type { ExtensionContext } from '@seedagent/sdk';
import type {
    ChannelWechatLoginAccount,
    ChannelWechatPeerState,
    ChannelWechatState,
} from './types.js';

export const CHANNEL_WECHAT_EXTENSION_ID = 'channel-wechat';
export const CHANNEL_WECHAT_DB_FILENAME = 'state.sqlite';

export interface ChannelWechatStoreOptions {
    /** 自定义 SQLite 路径（如临时目录路径或 `:memory:`）；默认落 `<DATA_DIR>/extension-data/channel-wechat/state.sqlite`。 */
    dbPath?: string;
    /** Test injection; production always uses the host credential codec. */
    credentials?: Pick<ExtensionContext['host']['credentials'], 'sealValue' | 'openValue'>;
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

export function defaultChannelWechatDbPath(): string {
    return join(getWechatContext().paths.dataDir, CHANNEL_WECHAT_DB_FILENAME);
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

function parsePeerState(rawJson: string): ChannelWechatPeerState {
    const parsed: unknown = JSON.parse(rawJson);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('Corrupted channel-wechat peer state row: expected JSON object');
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

function tightenDbPermissions(dbPath: string, tightenedFiles: Map<string, number>): void {
    if (process.platform === 'win32') return;
    if (dbPath === ':memory:' || dbPath.startsWith('file::memory:')) return;
    for (const file of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) {
        let st: ReturnType<typeof statSync>;
        try {
            st = statSync(file);
        } catch (error) {
            if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') continue;
            throw error;
        }
        if (tightenedFiles.get(file) !== st.ino || (st.mode & 0o777) !== 0o600) {
            try {
                chmodSync(file, 0o600);
            } catch (error) {
                if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') continue;
                throw error;
            }
            tightenedFiles.set(file, st.ino);
        }
    }
}

function openDatabase(dbPath: string, tightenedFiles: Map<string, number>): DatabaseSync {
    const isMemory = dbPath === ':memory:' || dbPath.startsWith('file::memory:');
    if (!isMemory) {
        mkdirSync(dirname(dbPath), { recursive: true, mode: 0o700 });
    }
    const db = new DatabaseSync(dbPath);
    try {
        db.exec('PRAGMA journal_mode = WAL;');
        db.exec('PRAGMA busy_timeout = 5000;');
        db.exec(`
            CREATE TABLE IF NOT EXISTS peers (
                peer_user_id TEXT PRIMARY KEY,
                state_json TEXT NOT NULL,
                updated_at INTEGER NOT NULL
            );
        `);
        tightenDbPermissions(dbPath, tightenedFiles);
        return db;
    } catch (error) {
        try {
            db.close();
        } catch {
            // 保留初始化原始错误
        }
        throw error;
    }
}

/**
 * channel-wechat 独立 SQLite 状态存储（`extension-data/channel-wechat/state.sqlite`）。
 *
 * 所有读写直通 SQLite 事务，单一真相，无跨 Agent 分片扫描与写失败内存降级 fallback。
 */
export function createChannelWechatStore(options?: ChannelWechatStoreOptions): ChannelWechatStore {
    const dbPath = options?.dbPath ?? defaultChannelWechatDbPath();
    const credentials = options?.credentials ?? getWechatContext().host.credentials;
    const tightenedFiles = new Map<string, number>();
    const db = openDatabase(dbPath, tightenedFiles);
    let closed = false;

    const selectAllStmt = db.prepare(
        'SELECT peer_user_id, state_json FROM peers ORDER BY peer_user_id ASC',
    );
    const selectOneStmt = db.prepare(
        'SELECT state_json FROM peers WHERE peer_user_id = ?',
    );
    const upsertStmt = db.prepare(`
        INSERT INTO peers (peer_user_id, state_json, updated_at)
        VALUES (?, ?, ?)
        ON CONFLICT(peer_user_id) DO UPDATE SET
            state_json = excluded.state_json,
            updated_at = excluded.updated_at
    `);

    function assertOpen(): void {
        if (closed) {
            throw new Error('ChannelWechatStore is closed');
        }
    }

    function readPeerRow(peerUserId: string): ChannelWechatPeerState | undefined {
        assertOpen();
        const row = selectOneStmt.get(peerUserId) as { state_json: string } | undefined;
        return row ? decodePeer(peerUserId, row.state_json) : undefined;
    }

    function decodePeer(peerUserId: string, raw: string): ChannelWechatPeerState {
        return parsePeerState(credentials.openValue(`peer/${peerUserId}`, raw));
    }

    function persistPeer(peerUserId: string, peer: ChannelWechatPeerState): void {
        const raw = credentials.sealValue(`peer/${peerUserId}`, JSON.stringify(peer));
        upsertStmt.run(peerUserId, raw, peer.updatedAt!);
    }

    function runInTransaction<T>(fn: () => T): T {
        assertOpen();
        db.exec('BEGIN IMMEDIATE');
        try {
            const result = fn();
            db.exec('COMMIT');
            // 首次写入或外部重建可能新生成 -wal/-shm 伴生文件（含 bot token），确保权限同样收紧为 0600；
            // tightenedFiles 记录各文件 inode，仅在 ino 变化或 mode !== 0o600 时才 chmodSync，避免高频写权限调用。
            tightenDbPermissions(dbPath, tightenedFiles);
            return result;
        } catch (error) {
            try {
                db.exec('ROLLBACK');
            } catch {
                // 事务未激活（如 BEGIN IMMEDIATE 阶段失败）时保留原始错误
            }
            throw error;
        }
    }

    function mutatePeer(
        peerUserId: string,
        mutate: (peer: ChannelWechatPeerState) => void,
    ): void {
        runInTransaction(() => {
            const peer = readPeerRow(peerUserId) ?? createEmptyPeerState();
            mutate(peer);
            peer.updatedAt = Math.max(Date.now(), (peer.updatedAt ?? 0) + 1);
            persistPeer(peerUserId, peer);
        });
    }

    return {
        async getState(): Promise<ChannelWechatState> {
            assertOpen();
            const rows = selectAllStmt.all() as Array<{ peer_user_id: string; state_json: string }>;
            const state: ChannelWechatState = {};
            for (const row of rows) {
                state[row.peer_user_id] = decodePeer(row.peer_user_id, row.state_json);
            }
            return state;
        },
        async listPeerStates(): Promise<Array<{ peerUserId: string; state: ChannelWechatPeerState }>> {
            assertOpen();
            const rows = selectAllStmt.all() as Array<{ peer_user_id: string; state_json: string }>;
            return rows.map((row) => ({
                peerUserId: row.peer_user_id,
                state: decodePeer(row.peer_user_id, row.state_json),
            }));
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
            runInTransaction(() => {
                const peer = readPeerRow(peerUserId);
                if (!peer || !(agentId in peer.peerAgentSessions)) return;
                delete peer.peerAgentSessions[agentId];
                peer.updatedAt = Math.max(Date.now(), (peer.updatedAt ?? 0) + 1);
                persistPeer(peerUserId, peer);
            });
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
            return runInTransaction(() => {
                const peer = readPeerRow(peerUserId) ?? createEmptyPeerState();
                if (peer.dedupe.includes(dedupeKey)) return true;
                peer.dedupe = [...peer.dedupe, dedupeKey].slice(-100);
                peer.updatedAt = Math.max(Date.now(), (peer.updatedAt ?? 0) + 1);
                persistPeer(peerUserId, peer);
                return false;
            });
        },
        close(): void {
            if (closed) return;
            closed = true;
            db.close();
        },
    };
}
