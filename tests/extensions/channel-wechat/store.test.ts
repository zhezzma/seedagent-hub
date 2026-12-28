import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createChannelWechatStore, type ChannelWechatStore } from '@/extensions/channel-wechat/store.js';

function fakeCredentials(dataDir: string) {
    return {
        declareFiles: vi.fn((_paths: readonly string[]) => {}),
        readJson<T>(path: string): T | undefined {
            const file = join(dataDir, path);
            return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) as T : undefined;
        },
        writeJson(path: string, value: unknown): void {
            const file = join(dataDir, path);
            mkdirSync(dirname(file), {recursive: true});
            writeFileSync(file, JSON.stringify(value));
        },
    };
}

describe('channel-wechat independent JSON store', () => {
    let tempDir: string;
    let credentials: ReturnType<typeof fakeCredentials>;
    const openStores: ChannelWechatStore[] = [];

    function openStore(): ChannelWechatStore {
        const store = createChannelWechatStore({ dataDir: tempDir, credentials });
        openStores.push(store);
        return store;
    }
    beforeEach(() => {
        tempDir = mkdtempSync(join(tmpdir(), 'channel-wechat-store-'));
        credentials = fakeCredentials(tempDir);
    });
    afterEach(() => {
        for (const store of openStores.splice(0)) store.close();
        rmSync(tempDir, { recursive: true, force: true });
    });

    it('declares only peer files, leaves an empty store empty', async () => {
        const store = openStore();
        expect(credentials.declareFiles).toHaveBeenCalledWith(['peers/*/state.json']);
        expect(await store.getState()).toEqual({});
        expect(await store.listPeerStates()).toEqual([]);
        expect(await store.getPeerCurrentAgent('peer-1')).toBeUndefined();
        expect(readdirSync(tempDir)).toEqual([]);
        mkdirSync(join(tempDir, 'peers', '61'), {recursive:true});
        expect(await store.listPeerStates()).toEqual([]);
    });

    it('rejects old SQLite and sidecar data without writing or reading it', () => {
        for (const file of ['state.sqlite','state.sqlite-wal','state.sqlite-shm','state.sqlite-journal']) {
            const path = join(tempDir, file);
            writeFileSync(path, 'synthetic old data');
            expect(() => openStore()).toThrow('Old WeChat SQLite data');
            expect(readFileSync(path, 'utf8')).toBe('synthetic old data');
            expect(credentials.declareFiles).not.toHaveBeenCalled();
            rmSync(path);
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

        // 以全新 store 实例重开同一 JSON 文件，验证重启恢复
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

    it('uses the host credential interface for all reads and writes; preserves prior data on failure', async () => {
        const store = openStore();
        const read = vi.spyOn(credentials, 'readJson');
        const write = vi.spyOn(credentials, 'writeJson');
        await store.savePeerLoginAccount('a', {accountId: 'bot', token: 'SYNTHETIC_SECRET', baseUrl: 'https://example.test'});
        await store.setLastSeenContextToken('a', 'SYNTHETIC_CONTEXT');
        await store.setPeerAgentSession('a', 'agent', 'session');
        await store.clearPeerAgentSession('a', 'agent');
        await store.checkAndRememberProcessedMessage('a', 'message');
        expect(read).toHaveBeenCalledWith('peers/61/state.json');
        expect(write).toHaveBeenCalledTimes(5);
        expect(await store.getLastSeenContextToken('a')).toBe('SYNTHETIC_CONTEXT');
        expect((await store.listPeerStates())[0]?.state.loginAccount?.token).toBe('SYNTHETIC_SECRET');
        write.mockImplementationOnce(() => { throw Error('synthetic credential failure'); });
        await expect(store.saveGetUpdatesBuf('a', 'cursor')).rejects.toThrow('synthetic credential failure');
        expect(await store.getGetUpdatesBuf('a')).toBeUndefined();
        read.mockImplementationOnce(() => { throw Error('invalid credential file'); });
        await expect(store.getState()).rejects.toThrow('invalid credential file');
    });

    it('stores opaque peer IDs independently, including case differences and path characters', async () => {
        const store = openStore();
        for (const id of ['A', 'a', '../somewhere', '测试']) await store.setPeerCurrentAgent(id, id);
        expect(await store.getPeerCurrentAgent('A')).toBe('A');
        expect(await store.getPeerCurrentAgent('a')).toBe('a');
        expect(await store.getPeerCurrentAgent('../somewhere')).toBe('../somewhere');
        expect(await store.getPeerCurrentAgent('测试')).toBe('测试');
        expect(readdirSync(tempDir)).toEqual(['peers']);
        expect(readdirSync(join(tempDir,'peers'))).toHaveLength(4);
        expect((await store.listPeerStates()).map(x => x.peerUserId)).toEqual(['../somewhere','A','a','测试']);
    });

    it('checkAndRememberProcessedMessage 保留最近 100 条去重键并淘汰最旧条目', async () => {
        const store = openStore();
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

        // 通过 JSON BEFORE UPDATE 触发器确定性注入写失败（不受 root 权限或平台 chmod 差异影响）
        const write = vi.spyOn(credentials, 'writeJson').mockImplementation(() => {
            throw Error('simulated disk write failure');
        });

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

        write.mockRestore();
        store.close();
        const reopened = openStore();
        await expect(reopened.getPeerCurrentAgent('peer-1')).resolves.toBe('agent-a');
        expect((await reopened.getState())['peer-1']?.dedupe).toEqual([]);
    });

    it('close() 幂等释放 JSON 句柄，关闭后读写显式报错且文件可干净移除', async () => {
        const store = openStore();
        await store.setPeerCurrentAgent('peer-1', 'agent-1');

        store.close();
        // 二次调用 close() 幂等不抛
        expect(() => store.close()).not.toThrow();

        await expect(store.getState()).rejects.toThrow('ChannelWechatStore is closed');
        await expect(store.setPeerCurrentAgent('peer-1', 'agent-2')).rejects.toThrow('ChannelWechatStore is closed');

        // 释放后可无锁删除库文件及目录
        rmSync(tempDir, { recursive: true, force: true });
        expect(existsSync(tempDir)).toBe(false);
    });

    it('overlapping calls in one process keep all fields and dedupe exactly once', async () => {
        const first = openStore(), second = openStore();
        await Promise.all([first.setPeerCurrentAgent('peer', 'agent'), second.saveGetUpdatesBuf('peer', 'cursor'), first.setLastSeenContextToken('peer','context')]);
        expect(await second.getPeerCurrentAgent('peer')).toBe('agent');
        expect(await first.getGetUpdatesBuf('peer')).toBe('cursor');
        expect(await second.getLastSeenContextToken('peer')).toBe('context');
        expect(await Promise.all([first.checkAndRememberProcessedMessage('peer','one'),second.checkAndRememberProcessedMessage('peer','one')])).toEqual([false,true]);
    });
});
