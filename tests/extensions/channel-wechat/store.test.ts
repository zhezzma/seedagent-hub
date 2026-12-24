import { chmodSync, existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { setWechatContext } from '@/extensions/channel-wechat/ctx.js';
import {
    createChannelWechatStore,
    defaultChannelWechatDbPath,
    type ChannelWechatStore,
} from '@/extensions/channel-wechat/store.js';

const FAKE_DATA_DIR = join(tmpdir(), 'seedagent-wechat-data-dir');
setWechatContext({ paths: { dataDir: FAKE_DATA_DIR } } as any);

describe('channel-wechat independent SQLite store', () => {
    let tempDir: string;
    let dbPath: string;
    const openStores: ChannelWechatStore[] = [];

    function openStore(customPath = dbPath): ChannelWechatStore {
        const store = createChannelWechatStore({ dbPath: customPath, credentials: { sealValue: (_scope, raw) => raw, openValue: (_scope, raw) => raw } });
        openStores.push(store);
        return store;
    }

    beforeEach(() => {
        tempDir = mkdtempSync(join(tmpdir(), 'channel-wechat-store-'));
        dbPath = join(tempDir, 'nested', 'state.sqlite');
    });

    afterEach(() => {
        while (openStores.length > 0) {
            openStores.pop()?.close();
        }
        rmSync(tempDir, { recursive: true, force: true });
    });

    it('defaultChannelWechatDbPath 落在 ctx.paths.dataDir/state.sqlite', () => {
        expect(defaultChannelWechatDbPath()).toBe(
            join(FAKE_DATA_DIR, 'state.sqlite'),
        );
    });

    it('自动建目录与表、启用 WAL/busy_timeout、在 POSIX 上收紧文件权限为 0600', async () => {
        const store = openStore();
        expect(existsSync(dbPath)).toBe(true);

        if (process.platform !== 'win32') {
            expect(statSync(dbPath).mode & 0o777).toBe(0o600);
            expect(statSync(join(tempDir, 'nested')).mode & 0o777).toBe(0o700);
        }

        await expect(store.getState()).resolves.toEqual({});
        await expect(store.listPeerStates()).resolves.toEqual([]);
        await expect(store.getPeerCurrentAgent('peer-1')).resolves.toBeUndefined();

        const inspectDb = new DatabaseSync(dbPath, { readOnly: true });
        try {
            const journalMode = inspectDb.prepare('PRAGMA journal_mode;').get() as { journal_mode: string };
            expect(journalMode.journal_mode.toLowerCase()).toBe('wal');
        } finally {
            inspectDb.close();
        }
    });

    it('全字段持久化并在关闭重开（模拟进程重启）后完整恢复', async () => {
        const store1 = openStore();
        await store1.savePeerLoginAccount('peer-1', {
            accountId: 'bot-1',
            token: 'secret-token',
            baseUrl: 'https://ilink.example.test',
        });
        await store1.setPeerCurrentAgent('peer-1', 'wx-a1b2c3d4');
        await store1.setPeerAgentSession('peer-1', 'wx-a1b2c3d4', 'sess-1');
        await store1.setPeerAgentSession('peer-1', 'coder', 'sess-2');
        await store1.setLastSeenContextToken('peer-1', 'ctx-tok-1');
        await store1.saveGetUpdatesBuf('peer-1', 'cursor-99');
        await expect(store1.checkAndRememberProcessedMessage('peer-1', 'msg-1')).resolves.toBe(false);
        await expect(store1.checkAndRememberProcessedMessage('peer-1', 'msg-1')).resolves.toBe(true);
        await store1.clearPeerAgentSession('peer-1', 'coder');
        store1.close();

        // 以全新 store 实例重开同一 SQLite 文件，验证重启恢复
        const store2 = openStore();
        await expect(store2.getPeerCurrentAgent('peer-1')).resolves.toBe('wx-a1b2c3d4');
        await expect(store2.getPeerAgentSession('peer-1', 'wx-a1b2c3d4')).resolves.toBe('sess-1');
        await expect(store2.getPeerAgentSession('peer-1', 'coder')).resolves.toBeUndefined();
        await expect(store2.getLastSeenContextToken('peer-1')).resolves.toBe('ctx-tok-1');
        await expect(store2.getGetUpdatesBuf('peer-1')).resolves.toBe('cursor-99');
        await expect(store2.checkAndRememberProcessedMessage('peer-1', 'msg-1')).resolves.toBe(true);
        await expect(store2.checkAndRememberProcessedMessage('peer-1', 'msg-2')).resolves.toBe(false);

        const full = await store2.getState();
        expect(full['peer-1']).toMatchObject({
            loginAccount: {
                accountId: 'bot-1',
                token: 'secret-token',
                baseUrl: 'https://ilink.example.test',
            },
            peerCurrentAgent: 'wx-a1b2c3d4',
            peerAgentSessions: { 'wx-a1b2c3d4': 'sess-1' },
            lastSeenContextToken: 'ctx-tok-1',
            getUpdatesBuf: 'cursor-99',
            dedupe: ['msg-1', 'msg-2'],
        });
        expect(typeof full['peer-1']?.updatedAt).toBe('number');
    });

    it('uses the host codec for every row read and write, including derived fields and rollback', async () => {
        const sealed = new Map<string, {scope: string; raw: string}>();
        let sequence = 0;
        let unavailable = false;
        const credentials = {
            sealValue(scope: string, raw: string) {
                if (unavailable) throw Error('synthetic credential failure');
                const token = `encrypted-${++sequence}`;
                sealed.set(token, {scope, raw});
                return token;
            },
            openValue(scope: string, raw: string) {
                const decoded = sealed.get(raw);
                if (!decoded || decoded.scope !== scope) throw Error('invalid credential row');
                return decoded.raw;
            },
        };
        const store = createChannelWechatStore({ dbPath, credentials });
        openStores.push(store);
        await store.savePeerLoginAccount('a', {accountId: 'bot', token: 'SYNTHETIC_SECRET', baseUrl: 'https://example.test'});
        await store.setLastSeenContextToken('a', 'SYNTHETIC_CONTEXT');
        await store.setPeerAgentSession('a', 'agent', 'session');
        await store.clearPeerAgentSession('a', 'agent');
        await store.checkAndRememberProcessedMessage('a', 'message');
        expect(await store.getLastSeenContextToken('a')).toBe('SYNTHETIC_CONTEXT');
        expect((await store.listPeerStates())[0]?.state.loginAccount?.token).toBe('SYNTHETIC_SECRET');
        const inspect = new DatabaseSync(dbPath);
        try {
            const disk = inspect.prepare('SELECT state_json FROM peers').get() as {state_json: string};
            expect(disk.state_json).toMatch(/^encrypted-/);
            unavailable = true;
            await expect(store.saveGetUpdatesBuf('a', 'cursor')).rejects.toThrow('synthetic credential failure');
            expect(inspect.prepare('SELECT state_json FROM peers').get()).toEqual(disk);
            inspect.prepare('UPDATE peers SET state_json=?').run('{"loginAccount":{"token":"plaintext"}}');
            await expect(store.getState()).rejects.toThrow('invalid credential row');
            await expect(store.setPeerCurrentAgent('a', 'agent')).rejects.toThrow('invalid credential row');
        } finally { inspect.close(); }
    });

    it('checkAndRememberProcessedMessage 保留最近 100 条去重键并淘汰最旧条目', async () => {
        const store = openStore(':memory:');
        for (let i = 0; i < 105; i += 1) {
            await expect(store.checkAndRememberProcessedMessage('peer-1', `k-${i}`)).resolves.toBe(false);
        }
        // 最新 100 条（k-5..k-104）命中去重；最早 5 条（k-0..k-4）已被淘汰
        await expect(store.checkAndRememberProcessedMessage('peer-1', 'k-104')).resolves.toBe(true);
        await expect(store.checkAndRememberProcessedMessage('peer-1', 'k-5')).resolves.toBe(true);
        await expect(store.checkAndRememberProcessedMessage('peer-1', 'k-0')).resolves.toBe(false);
    });

    it('多 peer 完全隔离，且 listPeerStates 按 peerUserId 升序返回防御性副本', async () => {
        const store = openStore();
        await store.setPeerCurrentAgent('peer-b', 'agent-b');
        await store.setPeerAgentSession('peer-b', 'agent-b', 'sess-b');
        await store.saveGetUpdatesBuf('peer-b', 'buf-b');

        await store.setPeerCurrentAgent('peer-a', 'agent-a');
        await store.setPeerAgentSession('peer-a', 'agent-a', 'sess-a');
        await store.saveGetUpdatesBuf('peer-a', 'buf-a');

        await store.clearPeerAgentSession('peer-b', 'agent-b');
        // 清理不存在的 peer 不制造空行
        await store.clearPeerAgentSession('peer-ghost', 'agent-x');

        const listed = await store.listPeerStates();
        expect(listed.map((entry) => entry.peerUserId)).toEqual(['peer-a', 'peer-b']);
        expect(listed[0]?.state.peerCurrentAgent).toBe('agent-a');
        expect(listed[0]?.state.peerAgentSessions).toEqual({ 'agent-a': 'sess-a' });
        expect(listed[1]?.state.peerCurrentAgent).toBe('agent-b');
        expect(listed[1]?.state.peerAgentSessions).toEqual({});

        // 外部修改返回值不得污染存储状态
        listed[0]!.state.peerCurrentAgent = 'mutated';
        listed[0]!.state.peerAgentSessions['agent-a'] = 'mutated-sess';
        await expect(store.getPeerCurrentAgent('peer-a')).resolves.toBe('agent-a');
        await expect(store.getPeerAgentSession('peer-a', 'agent-a')).resolves.toBe('sess-a');
    });

    it('持久化写失败时显式抛错，绝不静默降级或污染内存/盘面状态', async () => {
        const store = openStore();
        await store.setPeerCurrentAgent('peer-1', 'agent-a');
        await store.savePeerLoginAccount('peer-1', {
            accountId: 'bot-a',
            token: 'tok-a',
            baseUrl: 'https://a.example.test',
        });

        // 通过 SQLite BEFORE UPDATE 触发器确定性注入写失败（不受 root 权限或平台 chmod 差异影响）
        const saboteur = new DatabaseSync(dbPath);
        try {
            saboteur.exec(`
                CREATE TRIGGER fail_peers_update
                BEFORE UPDATE ON peers
                BEGIN
                    SELECT RAISE(ABORT, 'simulated disk write failure');
                END;
            `);
        } finally {
            saboteur.close();
        }

        await expect(store.setPeerCurrentAgent('peer-1', 'agent-b')).rejects.toThrow('simulated disk write failure');
        await expect(
            store.savePeerLoginAccount('peer-1', {
                accountId: 'bot-b',
                token: 'tok-b',
                baseUrl: 'https://b.example.test',
            }),
        ).rejects.toThrow('simulated disk write failure');
        await expect(store.checkAndRememberProcessedMessage('peer-1', 'msg-failed')).rejects.toThrow(
            'simulated disk write failure',
        );

        // 原实例与重启后实例均保持写失败前的一致状态，零内存污染
        await expect(store.getPeerCurrentAgent('peer-1')).resolves.toBe('agent-a');
        const stateAfterFail = await store.getState();
        expect(stateAfterFail['peer-1']?.loginAccount?.accountId).toBe('bot-a');
        expect(stateAfterFail['peer-1']?.dedupe).toEqual([]);

        store.close();
        const reopened = openStore();
        await expect(reopened.getPeerCurrentAgent('peer-1')).resolves.toBe('agent-a');
        expect((await reopened.getState())['peer-1']?.dedupe).toEqual([]);
    });

    it('close() 幂等释放 SQLite 句柄，关闭后读写显式报错且文件可干净移除', async () => {
        const store = openStore();
        await store.setPeerCurrentAgent('peer-1', 'agent-1');

        store.close();
        // 二次调用 close() 幂等不抛
        expect(() => store.close()).not.toThrow();

        await expect(store.getState()).rejects.toThrow('ChannelWechatStore is closed');
        await expect(store.setPeerCurrentAgent('peer-1', 'agent-2')).rejects.toThrow('ChannelWechatStore is closed');

        // 释放后可无锁删除库文件及目录
        rmSync(tempDir, { recursive: true, force: true });
        expect(existsSync(dbPath)).toBe(false);
    });

    it('外部放宽权限或重建伴生文件（inode 变化）后，下次事务写入自动重新收紧为 0600', async () => {
        if (process.platform === 'win32') return;
        const store = openStore();
        await store.setPeerCurrentAgent('peer-1', 'agent-1');
        expect(statSync(dbPath).mode & 0o777).toBe(0o600);

        // 1) 同 inode 权限被外部放宽为 0644 → 下次写入重新收紧为 0600
        chmodSync(dbPath, 0o644);
        expect(statSync(dbPath).mode & 0o777).toBe(0o644);
        await store.setPeerCurrentAgent('peer-1', 'agent-2');
        expect(statSync(dbPath).mode & 0o777).toBe(0o600);

        // 2) 若存在 -wal，放宽其权限并验证重收紧；即使外部用新文件替换也能按 inode/mode 捕获
        const walPath = `${dbPath}-wal`;
        if (existsSync(walPath)) {
            chmodSync(walPath, 0o644);
            await store.setPeerCurrentAgent('peer-1', 'agent-3');
            expect(statSync(walPath).mode & 0o777).toBe(0o600);
        } else {
            // 无 -wal 时放一个新伴生文件模拟外部创建
            writeFileSync(walPath, '');
            chmodSync(walPath, 0o644);
            await store.setPeerCurrentAgent('peer-1', 'agent-3');
            expect(statSync(walPath).mode & 0o777).toBe(0o600);
        }
    });
});
