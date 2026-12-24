import { afterEach, beforeAll, afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';

/**
 * ssh provider 单测（自 tunnel-service.test.ts 平移：状态机/退避/forwardIn 失败/
 * stale-client 守卫逐例保留，经由 sshProvider.start()/stop()/getState() 驱动），
 * 并收编原 server-routes.test.ts 的一键预热/stopEpoch 并发守卫用例。
 *
 * ssh2 Client 假实现：事件驱动（ready/error/close/tcp connection），
 * connect/forwardIn/end/destroy 可编程。pipe/destroy 用 EventEmitter 近似。
 * 实例注册表放 vi.hoisted（vi.mock 工厂被提升，类只能在工厂内定义）。
 */
interface FakeClientRegistry {
    last: any;
    instances: any[];
    /** 测试可编程：下一台创建的 client 在 connect() 时同步抛错（锁定重连路径的 try/catch） */
    nextConnectThrows: Error | null;
    /** 测试可编程：下一台 client 的 forwardIn 同步抛错（真实 ssh2 在 socket 不可写时的行为） */
    nextForwardInThrows: Error | null;
}
const fakeClients = vi.hoisted<FakeClientRegistry>(() => ({ last: null, instances: [], nextConnectThrows: null, nextForwardInThrows: null }));

class FakeClient extends EventEmitter {
        static last: any = null;
        static instances: any[] = [];
        connectConfig: unknown = null;
        noDelaySet: boolean | null = null;
        ended = false;
        destroyed = false;
        forwardInCalls: Array<{ addr: string; port: number }> = [];
        forwardInHandler: ((err?: Error | null, port?: number) => void) | null = null;

        constructor() {
            super();
            FakeClient.instances.push(this);
            FakeClient.last = this;
            fakeClients.instances.push(this);
            fakeClients.last = this;
        }

        connect(config: unknown) {
            this.connectConfig = config;
            if (fakeClients.nextConnectThrows) {
                const error = fakeClients.nextConnectThrows;
                fakeClients.nextConnectThrows = null;
                throw error;
            }
        }

        setNoDelay(noDelay: boolean) {
            this.noDelaySet = noDelay;
        }

        forwardIn(addr: string, port: number, callback: (err?: Error | null, port?: number) => void) {
            this.forwardInCalls.push({ addr, port });
            if (fakeClients.nextForwardInThrows) {
                const error = fakeClients.nextForwardInThrows;
                fakeClients.nextForwardInThrows = null;
                throw error;
            }
            this.forwardInHandler = callback;
        }

        end() {
            this.ended = true;
        }

        destroy() {
            this.destroyed = true;
        }
    }

// ssh2 假实现经运行时注入（setSsh2RuntimeForTests）
setSsh2RuntimeForTests({ Client: FakeClient });

import type { ExtensionContext } from '@seedagent/sdk';
import { configureTunnelRuntime } from '@/extensions/tunnel/runtime.js';

const store: { config: Record<string, unknown> } = { config: {} };
const shutdownMock = vi.hoisted(() => ({ isRestarting: false, credentialsLocked: false }));

configureTunnelRuntime({
    id: 'tunnel',
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    paths: { vendorDir: () => '/tmp/vendor/tunnel' },
    config: {
        get: () => store.config['tunnel'],
        update: (updater: (cur: Record<string, unknown>) => Record<string, unknown>) => {
            store.config['tunnel'] = updater({ ...(store.config['tunnel'] as Record<string, unknown> ?? {}) });
        },
        host: () => ({ serverHost: '0.0.0.0', serverPort: Number(process.env.PORT || 18789) }),
    },
    host: { isShuttingDown: () => shutdownMock.isRestarting, credentials: { assertReady: () => { if (shutdownMock.credentialsLocked) throw Error("locked"); } } },
} as unknown as ExtensionContext);

const netConnectMock = vi.fn();

vi.mock('node:net', async (importOriginal) => {
    const actual = await importOriginal<typeof import('node:net')>();
    return {
        ...actual,
        connect: (...args: unknown[]) => netConnectMock(...args),
    };
});

// ssh.test.ts: shutdownMock defined above

// vps-provision mock：默认成功返回分步日志（预热失败/挂起等行为按用例编程）
const provisionMock = vi.hoisted(() => ({
    provisionVps: vi.fn(async () => ['SSH 已连接', 'VPS 配置已就绪（跳过 sshd 重启）']),
    generateTunnelPassword: vi.fn(() => 'GENERATED_PW'),
}));

vi.mock('@/extensions/tunnel/providers/vps-provision.js', () => provisionMock);

import { setSsh2RuntimeForTests } from '@/extensions/tunnel/providers/ssh2-runtime.js';
import { sshProvider, tunnelService } from '@/extensions/tunnel/providers/ssh.js';
import { readHostFingerprint, readTunnelProvidersConfig, type SshProviderConfig } from '@/extensions/tunnel/config.js';

const FULL_SSH_CONFIG: SshProviderConfig = {
    host: '203.0.113.10',
    port: 22,
    username: 'tunnel',
    password: 'secret',
    remotePort: 18799,
    adminUsername: 'root',
    adminPassword: 'rootpw',
    autostart: false,
    hostFingerprint: null,
    hostFingerprintHost: null,
};

/** 种入 providers.ssh 配置切片（表单/指纹场景共用）。 */
function seedSshConfig(partial: Partial<SshProviderConfig> = {}): void {
    store.config['tunnel'] = { providers: { ssh: { ...FULL_SSH_CONFIG, ...partial } } };
}

// 环境隔离（存量失败修复）：resolveLocalServerPort 优先读 process.env.PORT，
// 宿主会话导出的 PORT（如 18088）会泄漏进测试把本地转发端口断言打红；
// 测试内固定摘除，使其落到被 mock 的 configManager 端口（18789）。
const savedPortEnv = process.env.PORT;
beforeAll(() => { delete process.env.PORT; });
afterAll(() => {
    if (savedPortEnv !== undefined) process.env.PORT = savedPortEnv;
});

function makeFakeSocket() {
    const socket = new EventEmitter() as EventEmitter & {
        pipe: ReturnType<typeof vi.fn>;
        destroy: ReturnType<typeof vi.fn>;
        end: ReturnType<typeof vi.fn>;
        destroyed: boolean;
        setTimeout: (ms: number, cb: () => void) => void;
    };
    socket.pipe = vi.fn(() => socket);
    socket.destroy = vi.fn(() => { socket.destroyed = true; });
    socket.end = vi.fn();
    socket.destroyed = false;
    socket.setTimeout = vi.fn();
    return socket;
}

function makeFakeStream() {
    const stream = new EventEmitter() as EventEmitter & {
        pipe: ReturnType<typeof vi.fn>;
        destroy: ReturnType<typeof vi.fn>;
        end: ReturnType<typeof vi.fn>;
    };
    stream.pipe = vi.fn(() => stream);
    stream.destroy = vi.fn();
    stream.end = vi.fn();
    return stream;
}

describe('sshProvider state machine', () => {
    beforeEach(() => {
        vi.useFakeTimers();
        shutdownMock.credentialsLocked = false;
        seedSshConfig();
        fakeClients.instances = [];
        fakeClients.last = null;
        fakeClients.nextConnectThrows = null;
        fakeClients.nextForwardInThrows = null;
        netConnectMock.mockReset();
        // 只清调用历史不清实现：防止新增计数类断言时被前序用例的调用残留污染
        vi.clearAllMocks();
        tunnelService.stop();
    });

    afterEach(() => {
        tunnelService.stop();
        vi.useRealTimers();
    });

    it('isConfigured：VPS 地址 + 管理密码齐备才算已配置', () => {
        seedSshConfig({ host: '1.2.3.4', adminPassword: 'p' });
        expect(sshProvider.isConfigured()).toBe(true);
        seedSshConfig({ host: '', adminPassword: 'p' });
        expect(sshProvider.isConfigured()).toBe(false);
        seedSshConfig({ host: '1.2.3.4', adminPassword: '' });
        expect(sshProvider.isConfigured()).toBe(false);
    });

    it('start → connecting（先幂等预热，再以存储凭据拨号）', async () => {
        const state = await sshProvider.start();
        expect(state.status).toBe('connecting');
        // 一键「初始化 + 连接」：预热必须真实发生（面板 start 与 autostart 共用同一条腿）
        expect(provisionMock.provisionVps).toHaveBeenCalledTimes(1);
        expect(provisionMock.provisionVps).toHaveBeenCalledWith(expect.objectContaining({
            host: '203.0.113.10',
            adminUsername: 'root',
            adminPassword: 'rootpw',
            tunnelUsername: 'tunnel',
            tunnelPassword: 'secret',
        }));

        const client = fakeClients.last;
        expect(client).not.toBeNull();
        expect(client!.connectConfig).toMatchObject({
            host: '203.0.113.10',
            port: 22,
            username: 'tunnel',
            password: 'secret',
            keepaliveInterval: 15000,
            algorithms: { compress: { append: [], prepend: [], remove: ['none'] } },
        });
        // TCP_NODELAY：ssh2 不默认开启，连接建立前显式设置（Nagle+延迟 ACK 防御）
        expect(client!.noDelaySet).toBe(true);
    });

    it('refuses cached reconnection and safely rejects asynchronous host verification after key loss', async () => {
        await sshProvider.start();
        const client = fakeClients.last!;
        const verify = (client.connectConfig as {hostVerifier:(fingerprint:string)=>boolean}).hostVerifier;
        shutdownMock.credentialsLocked = true;
        expect(verify('fixture-fingerprint')).toBe(false);
        client.emit('close');
        await vi.advanceTimersByTimeAsync(1000);
        expect(fakeClients.instances).toHaveLength(1);
        expect(sshProvider.getState()).toMatchObject({status:'failed',error:'Credential storage is locked or unreadable'});
    });

    it('ready + forwardIn success → ready with public URL and explicit 0.0.0.0 binding', async () => {
        await sshProvider.start();
        const client = fakeClients.last!;

        client.emit('ready');
        expect(client.forwardInCalls).toEqual([{ addr: '0.0.0.0', port: 18799 }]);

        client.forwardInHandler!(null, 18799);
        const state = sshProvider.getState();
        expect(state.status).toBe('ready');
        expect(state.url).toBe('http://203.0.113.10:18799');
        expect(state.error).toBeNull();
        expect(state.lastReadyAt).not.toBeNull();
    });

    it('forwardIn failure → failed + schedules exponential-backoff reconnect', async () => {
        await sshProvider.start();
        const client = fakeClients.last!;
        client.emit('ready');
        client.forwardInHandler!(new Error('administratively prohibited'));

        expect(sshProvider.getState().status).toBe('failed');
        expect(sshProvider.getState().error).toContain('forwardIn');

        // 第一次退避 1s
        await vi.advanceTimersByTimeAsync(1_000);
        const second = fakeClients.last!;
        expect(second).not.toBe(client);
        expect(sshProvider.getState().status).toBe('connecting');

        // 第二轮失败 → 退避 2s
        second.emit('ready');
        second.forwardInHandler!(new Error('still prohibited'));
        await vi.advanceTimersByTimeAsync(1_000);
        expect(fakeClients.last).toBe(second); // 2s 未到不重连
        await vi.advanceTimersByTimeAsync(1_000);
        expect(fakeClients.last).not.toBe(second);
    });

    it('connection error → failed, retry, success resets backoff', async () => {
        await sshProvider.start();
        const first = fakeClients.last!;
        first.emit('error', new Error('Connection refused'));
        expect(sshProvider.getState().status).toBe('failed');

        await vi.advanceTimersByTimeAsync(1_000);
        const second = fakeClients.last!;
        second.emit('ready');
        second.forwardInHandler!(null, 18799);
        expect(sshProvider.getState().status).toBe('ready');
        expect(sshProvider.getState().pendingReconnect).toBe(0);

        // ready 后断线 → 重新从头退避（attempts 已被成功清零）
        second.emit('close');
        expect(sshProvider.getState().status).toBe('failed');
        await vi.advanceTimersByTimeAsync(1_000);
        expect(fakeClients.last).not.toBe(second);
        expect(sshProvider.getState().status).toBe('connecting');
    });

    it('close without error → failed with disconnect reason and reconnect', async () => {
        await sshProvider.start();
        const client = fakeClients.last!;
        client.emit('ready');
        client.forwardInHandler!(null, 18799);
        expect(sshProvider.getState().status).toBe('ready');

        client.emit('close');
        const state = sshProvider.getState();
        expect(state.status).toBe('failed');
        expect(state.error).toContain('断开');
        expect(state.url).toBeNull();

        await vi.advanceTimersByTimeAsync(1_000);
        expect(fakeClients.last).not.toBe(client);
    });

    it('connect() synchronous throw does not propagate: fail + teardown + reconnect', async () => {
        await sshProvider.start();
        const first = fakeClients.last!;
        first.emit('error', new Error('boom'));
        expect(sshProvider.getState().status).toBe('failed');

        // 重连定时器触发时创建的新 client 同步抛错（真实场景：配置非法/ssh2 内部状态异常）
        fakeClients.nextConnectThrows = new Error('sync throw');
        await vi.advanceTimersByTimeAsync(1_000);
        const second = fakeClients.last!;
        expect(second).not.toBe(first);
        // 同步抛错必须被 start()/connect 的 try/catch 接住：状态进 failed 而不是带崩进程，
        // 且该条废弃连接被 teardown、下一轮退避重连照常调度
        expect(sshProvider.getState().status).toBe('failed');
        expect(sshProvider.getState().error).toContain('SSH connect 启动失败');
        expect(second.ended || second.destroyed).toBe(true);

        // 第二次失败后退避 2s：到点后第三台连接正常建立（nextConnectThrows 已消费）
        await vi.advanceTimersByTimeAsync(2_000);
        expect(fakeClients.instances.length).toBe(3);
        expect(sshProvider.getState().status).toBe('connecting');
    });

    it('stop → idle, client torn down, no reconnect after stop', async () => {
        await sshProvider.start();
        const client = fakeClients.last!;
        client.emit('ready');
        client.forwardInHandler!(null, 18799);

        const state = sshProvider.stop();
        expect(state.status).toBe('idle');
        expect(client.ended || client.destroyed).toBe(true);

        // stop 后不再重连
        await vi.advanceTimersByTimeAsync(120_000);
        expect(fakeClients.last).toBe(client);
    });

    it('tcp connection after stop is rejected', async () => {
        await sshProvider.start();
        const client = fakeClients.last!;
        client.emit('ready');
        client.forwardInHandler!(null, 18799);
        sshProvider.stop();

        const accept = vi.fn();
        const reject = vi.fn();
        const connectsBefore = netConnectMock.mock.calls.length;
        client.emit('tcp connection', {}, accept, reject);
        expect(accept).not.toHaveBeenCalled();
        expect(reject).toHaveBeenCalled();
        // 无新的 channel 本地连接（探测连接目标是 VPS，不会是 127.0.0.1）
        const localConnects = netConnectMock.mock.calls.filter(([opts]) => (opts as any)?.host === '127.0.0.1');
        expect(localConnects).toHaveLength(0);
        expect(netConnectMock.mock.calls.length).toBe(connectsBefore);
    });

    it('tcp connection pipes accept() stream to 127.0.0.1 local server port', async () => {
        await sshProvider.start();
        const client = fakeClients.last!;
        client.emit('ready');
        client.forwardInHandler!(null, 18799);

        const stream = makeFakeStream();
        const socket = makeFakeSocket();
        netConnectMock.mockImplementation((opts, cb) => {
            // 真实 net.connect 回调异步触发；同步调会在赋值完成前引用 socket（TDZ）
            if (cb) queueMicrotask(() => cb());
            return socket;
        });

        const accept = vi.fn(() => stream);
        client.emit('tcp connection', { destIP: '0.0.0.0', destPort: 18799 }, accept, vi.fn());
        await vi.advanceTimersByTimeAsync(0);

        expect(netConnectMock).toHaveBeenCalledWith(
            expect.objectContaining({ host: '127.0.0.1', port: 18789 }),
            expect.any(Function),
        );
        expect(stream.pipe).toHaveBeenCalledWith(socket);
        expect(socket.pipe).toHaveBeenCalledWith(stream);
    });

    it('stream error destroys both ends', async () => {
        await sshProvider.start();
        const client = fakeClients.last!;
        client.emit('ready');
        client.forwardInHandler!(null, 18799);

        const stream = makeFakeStream();
        const socket = makeFakeSocket();
        netConnectMock.mockImplementation((_opts, cb) => {
            if (cb) queueMicrotask(() => cb());
            return socket;
        });
        client.emit('tcp connection', {}, () => stream, vi.fn());

        stream.emit('error', new Error('ECONNRESET'));
        expect(stream.destroy).toHaveBeenCalled();
        expect(socket.destroy).toHaveBeenCalled();
    });

    it('repeated start with same config is idempotent (no second client)', async () => {
        await sshProvider.start();
        await sshProvider.start();
        expect(fakeClients.instances).toHaveLength(1);
    });

    it('ready 后公网探测：连接成功标记 urlVerified=true', async () => {
        await sshProvider.start();
        const client = fakeClients.last!;
        client.emit('ready');

        const probeSocket = makeFakeSocket();
        netConnectMock.mockImplementation(() => probeSocket);
        client.forwardInHandler!(null, 18799);

        expect(sshProvider.getState().status).toBe('ready');
        expect(sshProvider.getState().urlVerified).toBeNull(); // 探测中

        probeSocket.emit('connect');
        expect(sshProvider.getState().urlVerified).toBe(true);
    });

    it('ready 后公网探测：连接失败标记 urlVerified=false（安全组/GatewayPorts 问题）', async () => {
        await sshProvider.start();
        const client = fakeClients.last!;
        client.emit('ready');

        const probeSocket = makeFakeSocket();
        netConnectMock.mockImplementation(() => probeSocket);
        client.forwardInHandler!(null, 18799);

        probeSocket.emit('error', new Error('ECONNREFUSED'));
        expect(sshProvider.getState().urlVerified).toBe(false);
    });

    it('stale client close after config-change restart does not pollute the new attempt', async () => {
        await sshProvider.start();
        const first = fakeClients.last!;
        // 配置变化 → stop 旧连接并建立新连接
        seedSshConfig({ remotePort: 18800 });
        await sshProvider.start();
        const second = fakeClients.last!;
        expect(second).not.toBe(first);

        // 旧连接的 close 异步到达：不得污染新连接状态，也不得调度多余重连
        first.emit('close');
        expect(sshProvider.getState().status).toBe('connecting');
        expect(sshProvider.getState().error).toBeNull();
        await vi.advanceTimersByTimeAsync(5_000);
        // 未产生第三个 client（无守卫时会误调度重连，1s 后创建新连接）
        expect(fakeClients.instances).toHaveLength(2);
    });

    it('stale client error after config-change restart does not pollute the new attempt', async () => {
        // error 与 close 是两条独立的事件路径：close 守卫锁不住 error 守卫
        await sshProvider.start();
        const first = fakeClients.last!;
        seedSshConfig({ remotePort: 18800 });
        await sshProvider.start();

        first.emit('error', new Error('stale error'));
        expect(sshProvider.getState().status).toBe('connecting');
        expect(sshProvider.getState().error).toBeNull();
        await vi.advanceTimersByTimeAsync(5_000);
        expect(fakeClients.instances).toHaveLength(2);
    });

    it('forwardIn 同步抛错被接住：fail + teardown + 退避重连，绝不带崩进程', async () => {
        // 真实 ssh2 在 socket 不可写时 forwardIn 会同步 throw（Not connected）
        await sshProvider.start();
        const client = fakeClients.last!;
        fakeClients.nextForwardInThrows = new Error('Not connected');

        client.emit('ready');
        expect(client.forwardInCalls).toEqual([{ addr: '0.0.0.0', port: 18799 }]);

        expect(sshProvider.getState().status).toBe('failed');
        expect(sshProvider.getState().error).toContain('forwardIn');
        expect(client.ended || client.destroyed).toBe(true);

        await vi.advanceTimersByTimeAsync(1_000);
        expect(fakeClients.instances.length).toBe(2);
        expect(sshProvider.getState().status).toBe('connecting');
    });

    it('forwardIn failure tears the connection down before backoff (no zombie connections)', async () => {
        await sshProvider.start();
        const client = fakeClients.last!;
        client.emit('ready');
        client.forwardInHandler!(new Error('administratively prohibited'));
        // 连接必须关闭：否则退避重试会逐轮泄漏已认证的僵尸 SSH 连接
        expect(client.ended || client.destroyed).toBe(true);
    });

    it('urlVerified resets on disconnect and on a new start attempt', async () => {
        await sshProvider.start();
        const client = fakeClients.last!;
        client.emit('ready');
        const probeSocket = makeFakeSocket();
        netConnectMock.mockImplementation(() => probeSocket);
        client.forwardInHandler!(null, 18799);
        probeSocket.emit('connect');
        expect(sshProvider.getState().urlVerified).toBe(true);

        // 断线进入 failed：上次会话的探测结果不得残留
        client.emit('close');
        expect(sshProvider.getState().status).toBe('failed');
        expect(sshProvider.getState().urlVerified).toBeNull();

        // 再次 start：connecting 期间同样不残留旧值
        await sshProvider.start();
        expect(sshProvider.getState().urlVerified).toBeNull();
    });

    it('start with changed config restarts the tunnel', async () => {
        await sshProvider.start();
        const first = fakeClients.last!;
        seedSshConfig({ remotePort: 18800 });
        await sshProvider.start();
        expect(first.ended || first.destroyed).toBe(true);
        expect(fakeClients.instances).toHaveLength(2);
        expect(fakeClients.last!.forwardInCalls.map((c: { port: number }) => c.port)).toEqual([]);
        // 新连接 ready 后按新端口 forwardIn
        fakeClients.last!.emit('ready');
        fakeClients.last!.forwardInHandler!(null, 18800);
        expect(sshProvider.getState().url).toBe('http://203.0.113.10:18800');
    });

    it('stop 递增停止世代号（预热期间 stop 检测用）', async () => {
        const epoch0 = tunnelService.getStopEpoch();
        await sshProvider.start();
        expect(tunnelService.getStopEpoch()).toBe(epoch0);
        sshProvider.stop();
        expect(tunnelService.getStopEpoch()).toBe(epoch0 + 1);
        // 幂等 stop 仍自增（每次都使在途异步流程失效）
        sshProvider.stop();
        expect(tunnelService.getStopEpoch()).toBe(epoch0 + 2);
    });

    it('stop 后迟到的公网探测结果不写回 urlVerified', async () => {
        await sshProvider.start();
        const client = fakeClients.last!;
        client.emit('ready');

        const probeSocket = makeFakeSocket();
        netConnectMock.mockImplementation(() => probeSocket);
        client.forwardInHandler!(null, 18799);
        expect(sshProvider.getState().status).toBe('ready');

        // 探测在途时用户 stop：状态已回 idle 且 urlVerified 已清空
        sshProvider.stop();
        expect(sshProvider.getState().urlVerified).toBeNull();

        // 迟到的探测结果不得把 idle 状态改写成 urlVerified=true/false
        probeSocket.emit('connect');
        expect(sshProvider.getState().status).toBe('idle');
        expect(sshProvider.getState().urlVerified).toBeNull();
    });

    it('断线后迟到的公网探测结果不写回 urlVerified', async () => {
        await sshProvider.start();
        const client = fakeClients.last!;
        client.emit('ready');

        const probeSocket = makeFakeSocket();
        netConnectMock.mockImplementation(() => probeSocket);
        client.forwardInHandler!(null, 18799);

        // 探测在途时断线：fail 清空 urlVerified，进入重连周期
        client.emit('close');
        expect(sshProvider.getState().urlVerified).toBeNull();

        // 旧连接在途探测的迟到结果不得写回
        probeSocket.emit('connect');
        expect(sshProvider.getState().urlVerified).toBeNull();
    });

    it('IPv6 字面量 host 生成带方括号的合法 URL', async () => {
        seedSshConfig({ host: '2001:db8::1' });
        await sshProvider.start();
        const client = fakeClients.last!;
        client.emit('ready');
        client.forwardInHandler!(null, 18799);
        expect(sshProvider.getState().url).toBe('http://[2001:db8::1]:18799');
    });

    it('TOFU 主机密钥校验：首连固定指纹，之后严格比对', async () => {
        await sshProvider.start();
        const client = fakeClients.last!;
        const cfg = client.connectConfig as Record<string, unknown>;
        expect(cfg.hostHash).toBe('sha256');
        expect(typeof cfg.hostVerifier).toBe('function');

        const verify = cfg.hostVerifier as (fingerprint: string) => boolean;
        // 无记录 → 固定并放行（落位 providers.ssh 切片）
        expect(verify('feedface')).toBe(true);
        expect(readHostFingerprint('203.0.113.10')).toBe('feedface');
        // 已固定 → 严格比对
        expect(verify('feedface')).toBe(true);
        expect(verify('deadbeef')).toBe(false);
    });

    it('TOFU 主机密钥校验：已有指纹不匹配即拒绝且不覆盖', async () => {
        seedSshConfig({ hostFingerprint: 'feedface', hostFingerprintHost: '203.0.113.10' });
        await sshProvider.start();
        const verify = (fakeClients.last!.connectConfig as Record<string, unknown>).hostVerifier as (f: string) => boolean;
        expect(verify('feedface')).toBe(true);
        expect(verify('deadbeef')).toBe(false);
        // 拒绝路径不覆盖已固定值
        expect(readHostFingerprint('203.0.113.10')).toBe('feedface');
    });
});

describe('sshProvider 一键「初始化 + 连接」（startTunnelWithProvisioning 逻辑）', () => {
    beforeEach(() => {
        vi.useRealTimers();
        seedSshConfig();
        fakeClients.instances = [];
        fakeClients.last = null;
        fakeClients.nextConnectThrows = null;
        fakeClients.nextForwardInThrows = null;
        netConnectMock.mockReset();
        vi.clearAllMocks();
        tunnelService.stop();
        shutdownMock.isRestarting = false;
    });

    afterEach(() => {
        tunnelService.stop();
    });

    it('缺失的隧道专用凭据自动生成并落盘（providers.ssh 切片）', async () => {
        seedSshConfig({ username: '', password: '' });
        const state = await sshProvider.start();
        expect(state.status).toBe('connecting');
        expect(readTunnelProvidersConfig().ssh).toMatchObject({ username: 'tunnel', password: 'GENERATED_PW' });
        expect(provisionMock.provisionVps).toHaveBeenCalledWith(expect.objectContaining({
            tunnelUsername: 'tunnel',
            tunnelPassword: 'GENERATED_PW',
        }));
        expect((fakeClients.last!.connectConfig as Record<string, unknown>)).toMatchObject({ username: 'tunnel', password: 'GENERATED_PW' });
    });

    it('只补缺失的那一项凭据，已有项原样保留', async () => {
        // 单缺分支：只补 password，已有 username 原样保留（防止复用中的隧道凭据被整体重置）
        seedSshConfig({ username: 'tunnel', password: '' });
        await sshProvider.start();
        expect(readTunnelProvidersConfig().ssh).toMatchObject({ username: 'tunnel', password: 'GENERATED_PW' });
        expect(provisionMock.provisionVps).toHaveBeenCalledWith(expect.objectContaining({
            tunnelUsername: 'tunnel',
            tunnelPassword: 'GENERATED_PW',
        }));
    });

    it('无 VPS 地址 → 拒绝并给出指引（不预热不拨号）', async () => {
        seedSshConfig({ host: '' });
        await expect(sshProvider.start()).rejects.toThrow('VPS 地址');
        expect(provisionMock.provisionVps).not.toHaveBeenCalled();
        expect(fakeClients.instances).toHaveLength(0);
    });

    it('无管理账号密码 → 拒绝并给出指引（不预热不拨号）', async () => {
        seedSshConfig({ adminPassword: '' });
        await expect(sshProvider.start()).rejects.toThrow('管理账号密码');
        expect(provisionMock.provisionVps).not.toHaveBeenCalled();
        expect(fakeClients.instances).toHaveLength(0);
    });

    it('预热失败 → 拒绝且不拨号（不产生半配置之外的副作用）', async () => {
        provisionMock.provisionVps.mockRejectedValueOnce(new Error('All configured authentication methods failed'));
        await expect(sshProvider.start()).rejects.toThrow('All configured authentication methods failed');
        expect(fakeClients.instances).toHaveLength(0);
    });

    it('并发 start 去重：共享同一次预热（不会各自生成不同密码）', async () => {
        const [a, b] = await Promise.all([
            sshProvider.start(),
            sshProvider.start(),
        ]);
        expect(a.status).toBe('connecting');
        expect(b.status).toBe('connecting');
        // 双击共享同一次预热/启动：不会各自生成不同密码造成 VPS 与配置不一致
        expect(provisionMock.provisionVps).toHaveBeenCalledTimes(1);
        expect(fakeClients.instances).toHaveLength(1);
    });

    it('预热期间用户 stop：预热完成但放弃建立连接', async () => {
        // 竞态守卫：预热（多条 SSH 往返，秒级）进行中用户 stop（断开按钮/保存设置/服务端停机），
        // 预热结果不得覆盖停止意图把隧道拉起来
        provisionMock.provisionVps.mockImplementationOnce(async () => {
            sshProvider.stop(); // 预热进行中用户 stop（真实递增停止世代号）
            return ['SSH 已连接'];
        });
        const state = await sshProvider.start();
        expect(provisionMock.provisionVps).toHaveBeenCalledTimes(1);
        expect(fakeClients.instances).toHaveLength(0);
        expect(state.status).toBe('idle');
    });

    it('被 stop 毒化的在途轮之后新到达的 start 不被吞：排队开新一轮', async () => {
        // 旧执行的 epoch 已被 stop 作废：新到达的 start 必须排队开全新一轮，
        // 而不是复用旧 Promise 连带被废弃（旧实现返回共享 idle，用户被迫再点一次）
        provisionMock.provisionVps
            .mockImplementationOnce(async () => {
                sshProvider.stop(); // 第一轮预热期间 stop
                return ['SSH 已连接'];
            })
            .mockImplementationOnce(async () => ['SSH 已连接']); // 排队的新一轮预热
        const [a, b] = await Promise.all([
            sshProvider.start(),
            sshProvider.start(),
        ]);
        // 第一轮被废弃（无拨号），排队的新一轮真实拉起（恰好一个 client）
        expect(provisionMock.provisionVps).toHaveBeenCalledTimes(2);
        expect(fakeClients.instances).toHaveLength(1);
        expect(a.status).toBe('idle');
        expect(b.status).toBe('connecting');
    });

    it('排队轮执行期：新到达的 start 不得触发并发预热', async () => {
        // 回归锁定：旧链的 finally 无条件置 null，会在旧执行 settle 时把已指向
        // 排队轮的 startInFlight 抹成 null——本用例在排队轮预热进行中发第三个请求，
        // 修复前它会走新鲜分支与排队轮并发预热（provisionVps 被调 3 次）
        let releaseFirst!: () => void;
        const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve; });
        let releaseSecond!: () => void;
        const secondGate = new Promise<void>((resolve) => { releaseSecond = resolve; });
        provisionMock.provisionVps
            .mockImplementationOnce(async () => {
                sshProvider.stop(); // 第一轮预热期间 stop
                await firstGate;     // 挂住第一轮
                return ['first'];
            })
            .mockImplementationOnce(async () => {
                await secondGate;    // 挂住排队轮：让 p3 落在其 in-flight 窗口内
                return ['second'];
            });

        const p1 = sshProvider.start();
        await vi.waitFor(() => expect(provisionMock.provisionVps).toHaveBeenCalledTimes(1));

        const p2 = sshProvider.start(); // 漂移 → 排队

        releaseFirst();
        // 排队轮开始执行预热后再发第三个请求：此刻 startInFlight 必须仍指向排队轮
        await vi.waitFor(() => expect(provisionMock.provisionVps).toHaveBeenCalledTimes(2));
        const p3 = sshProvider.start();

        releaseSecond();
        await Promise.all([p1, p2, p3]);
        expect(provisionMock.provisionVps).toHaveBeenCalledTimes(2); // 不得新增第三轮预热
        expect(fakeClients.instances).toHaveLength(1);               // 只有排队轮真实拉起
    });

    it('排队期间再次 stop：排队轮在执行入口即废弃（最新意图优先）', async () => {
        // 排队轮的 epoch 基线在排队时快照：排队期间发生的 stop 不得被吞进基线——
        // 否则排队轮执行时会照常预热并拉起隧道，吞掉最后一次停止意图（旧实现缺陷）
        let releaseFirst!: () => void;
        const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve; });
        provisionMock.provisionVps.mockImplementationOnce(async () => {
            sshProvider.stop(); // 第一轮预热期间第一次 stop
            await firstGate;    // 挂住第一轮
            return ['first'];
        });
        // 注意：不得给排队轮再挂 mockImplementationOnce——入口废弃后它不会被消费，
        // once 队列会泄漏到后续用例（clearAllMocks 不清 once 实现）

        const p1 = sshProvider.start();
        await vi.waitFor(() => expect(provisionMock.provisionVps).toHaveBeenCalledTimes(1));

        const p2 = sshProvider.start(); // 排队（基线 epoch 快照）

        sshProvider.stop(); // 排队期间第二次 stop（最新意图：停止）

        releaseFirst();
        await Promise.all([p1, p2]);
        // 排队轮在执行入口即废弃：不跑预热（若回归为预热后废弃，此处计会是 2）
        expect(provisionMock.provisionVps).toHaveBeenCalledTimes(1);
        expect(fakeClients.instances).toHaveLength(0);
    });

    it('停机中的服务端：预热完成后取消启动', async () => {
        provisionMock.provisionVps.mockImplementationOnce(async () => {
            shutdownMock.isRestarting = true; // SIGTERM 到达（预热期间）
            return ['SSH 已连接'];
        });
        await expect(sshProvider.start()).rejects.toThrow('停机');
        expect(fakeClients.instances).toHaveLength(0);
    });

    it('停机中的服务端：入口即拒绝，不预热', async () => {
        shutdownMock.isRestarting = true;
        await expect(sshProvider.start()).rejects.toThrow('停机');
        expect(provisionMock.provisionVps).not.toHaveBeenCalled();
    });

    it('永久鉴权失败进入 failed 终态后：重新 start 能真正再拨号，不再原样递回 failed（终审 M1）', async () => {
        const first = await sshProvider.start();
        expect(first.status).toBe('connecting');
        const firstClient = fakeClients.last!;
        firstClient.emit('error', Object.assign(new Error('All configured authentication methods failed'), { level: 'client-authentication' }));
        expect(sshProvider.getState().status).toBe('failed');
        expect(fakeClients.instances).toHaveLength(1);

        // 用户修复凭据/状态后重新点「连接」
        const second = await sshProvider.start();
        expect(second.status).toBe('connecting');
        expect(fakeClients.instances).toHaveLength(2);
        expect(provisionMock.provisionVps).toHaveBeenCalledTimes(2);
    });

    it('永久鉴权失败 / hostVerifier 拒连转终态停止重连，且 stop() 立即销毁在飞 probeSocket', async () => {
        vi.useFakeTimers();
        try {
            // 1. 认证失败（client-authentication）→ failed 且不调度重连
            await sshProvider.start();
            const authClient = fakeClients.last!;
            const authErr = Object.assign(new Error('All configured authentication methods failed'), { level: 'client-authentication' });
            authClient.emit('error', authErr);
            expect(sshProvider.getState().status).toBe('failed');
            expect(sshProvider.getState().pendingReconnect).toBe(0);
            await vi.advanceTimersByTimeAsync(120_000);
            expect(fakeClients.instances).toHaveLength(1);

            // 2. hostVerifier 拒连 → failed 且不调度重连
            seedSshConfig({ hostFingerprint: 'feedface', hostFingerprintHost: '203.0.113.10' });
            await sshProvider.start();
            const hostClient = fakeClients.last!;
            const verify = (hostClient.connectConfig as { hostVerifier: (fp: string) => boolean }).hostVerifier;
            expect(verify('deadbeef')).toBe(false);
            hostClient.emit('error', new Error('Handshake failed: Host verification failed'));
            expect(sshProvider.getState().status).toBe('failed');
            expect(sshProvider.getState().pendingReconnect).toBe(0);
            await vi.advanceTimersByTimeAsync(120_000);
            expect(fakeClients.instances).toHaveLength(2);

            // 3. ready 后公网探测进行中调用 stop() → 立即 destroy probeSocket
            seedSshConfig({ hostFingerprint: null, hostFingerprintHost: null });
            const probeSocket = makeFakeSocket();
            netConnectMock.mockImplementation(() => probeSocket);
            await sshProvider.start();
            const readyClient = fakeClients.last!;
            readyClient.emit('ready');
            readyClient.forwardInHandler!(null, 18799);
            expect(probeSocket.destroy).not.toHaveBeenCalled();

            sshProvider.stop();
            expect(probeSocket.destroy).toHaveBeenCalledTimes(1);

            // 4. ready 后公网探测进行中断线进入 fail() → 立即 destroy probeSocket（cancelProbe）
            const probeSocket2 = makeFakeSocket();
            netConnectMock.mockImplementation(() => probeSocket2);
            await sshProvider.start();
            const readyClient2 = fakeClients.last!;
            readyClient2.emit('ready');
            readyClient2.forwardInHandler!(null, 18799);
            expect(probeSocket2.destroy).not.toHaveBeenCalled();

            readyClient2.emit('close');
            expect(sshProvider.getState().status).toBe('failed');
            expect(probeSocket2.destroy).toHaveBeenCalledTimes(1);
        } finally {
            vi.useRealTimers();
        }
    });
});
