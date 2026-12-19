import { EventEmitter } from 'node:events';
import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * vps-provision 单测：ssh2 Client mock，捕获 connect 配置与 exec 命令序列，
 * 校验认证配置、命令幂等结构、单引号转义与失败传播。
 */
const harness = vi.hoisted<{
    commands: string[];
    stdinInputs: string[];
    connectBehavior: 'ready' | 'error';
    failOn: string | null;
    stdoutFor: ((command: string) => string) | null;
    lastClient: { connectConfig: unknown } | null;
}>(() => ({ commands: [], stdinInputs: [], connectBehavior: 'ready', failOn: null, stdoutFor: null, lastClient: null }));

class FakeClient extends EventEmitter {
        connectConfig: unknown = null;

        constructor() {
            super();
            harness.lastClient = this;
        }

        connect(config: unknown) {
            this.connectConfig = config;
            queueMicrotask(() => {
                if (harness.connectBehavior === 'error') {
                    this.emit('error', new Error('Connection refused'));
                } else {
                    this.emit('ready');
                }
            });
        }

        exec(command: string, callback: (err: null, stream: unknown) => void) {
            harness.commands.push(command);
            const stream = new EventEmitter() as EventEmitter & { stderr: EventEmitter; end: (data?: string) => void };
            stream.stderr = new EventEmitter();
            stream.end = (data?: string) => {
                if (data !== undefined) harness.stdinInputs.push(data);
            };
            const stdout = harness.stdoutFor ? harness.stdoutFor(command) : '';
            queueMicrotask(() => {
                if (harness.failOn && command.includes(harness.failOn)) {
                    stream.stderr.emit('data', Buffer.from('simulated failure'));
                    stream.emit('close', 1);
                } else {
                    if (stdout) stream.emit('data', Buffer.from(stdout));
                    stream.emit('close', 0);
                }
            });
            callback(null, stream);
        }

        end() { /* noop */ }
        destroy() { /* noop */ }
    }
// ssh2 假实现经运行时注入（setSsh2RuntimeForTests）
setSsh2RuntimeForTests({ Client: FakeClient });

import type { ExtensionContext } from '@seedagent/sdk';
import { configureTunnelRuntime } from '@/extensions/tunnel/runtime.js';
import { setSsh2RuntimeForTests } from '@/extensions/tunnel/providers/ssh2-runtime.js';
import { provisionVps, shQuote, generateTunnelPassword, buildTunnelMatchBlock } from '@/extensions/tunnel/providers/vps-provision.js';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const configStore = {
    get: vi.fn<() => Record<string, unknown>>(() => ({})),
    update: vi.fn<(updater: (cur: Record<string, unknown>) => Record<string, unknown>) => void>(),
};

function installTunnelCtx() {
    configureTunnelRuntime({
        id: 'tunnel',
        log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
        paths: { vendorDir: () => '/tmp/vendor/tunnel' },
        config: {
            get: () => configStore.get(),
            update: (updater: (cur: Record<string, unknown>) => Record<string, unknown>) => configStore.update(updater),
            host: () => ({ serverHost: '0.0.0.0', serverPort: 18789 }),
        },
        host: { isShuttingDown: () => false, requireBearerToken: () => 'test-token' },
    } as unknown as ExtensionContext);
}

const CONFIG = {
    host: '159.138.99.139',
    sshPort: 22,
    adminUsername: 'root',
    adminPassword: 'rootpw',
    remotePort: 18799,
    tunnelUsername: 'tunnel',
    tunnelPassword: "Tun'pw\"ok",
};

describe('shQuote', () => {
    it('wraps in single quotes and escapes embedded quotes', () => {
        expect(shQuote('plain')).toBe("'plain'");
        expect(shQuote("it's")).toBe("'it'\\''s'");
    });
});

describe('buildTunnelMatchBlock', () => {
    it('块内必须是真实换行符，绝不能出现字面量反斜杠+n（printf %s 不解释转义）', () => {
        const block = buildTunnelMatchBlock(18799, 'tunnel');
        // 回归锁定：块必须以真实换行落盘——printf %s 参数不解释 \n 转义，字面量反斜杠+n
        // 会把整块写成单行垃圾，全新 VPS 一键初始化必然 sshd -t 失败
        expect(block).toContain('\n');
        expect(block).not.toContain('\\n');
        const lines = block.split('\n');
        expect(lines).toHaveLength(11);
        expect(lines[1]).toBe('# seedcode 移动端隧道（由 tunnel 扩展自动配置）');
        expect(lines[2]).toBe('Match User tunnel');
        expect(lines[3]).toBe('    PermitListen 0.0.0.0:18799');
        expect(lines).toContain('    PermitOpen none');
        expect(lines).toContain('    PasswordAuthentication yes');
        expect(lines.at(-1)).toBe('    ForceCommand /bin/false');
        // 用户名来自配置，必须代入
        expect(buildTunnelMatchBlock(18800, 'alice')).toContain('Match User alice');
        expect(buildTunnelMatchBlock(18800, 'alice')).toContain('0.0.0.0:18800');
    });

    it.skipIf(process.platform === 'win32')('printf %s 参数里的换行经 shQuote 后原样落盘（真实 shell 语义）', () => {
        const dir = mkdtempSync(join(tmpdir(), 'tunnel-provision-'));
        try {
            const file = join(dir, 'sshd_config');
            const block = buildTunnelMatchBlock(18799, 'tunnel');
            execFileSync('sh', ['-c', `printf '%s\\n' ${shQuote(block)} >> ${shQuote(file)}`]);
            const written = readFileSync(file, 'utf8');
            expect(written).toBe(block + '\n');
            // 首个非空行必须是行首注释（sshd 语法要求 # 在行首），而非嵌入 \\n 的垃圾行
            const lines = written.split('\n');
            expect(lines[0]).toBe('');
            expect(lines[1].startsWith('# seedcode')).toBe(true);
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });
});

describe('generateTunnelPassword', () => {
    it('generates 24-char password without ambiguous characters', () => {
        const pw = generateTunnelPassword();
        expect(pw).toHaveLength(24);
        // 排除易混淆字符 I O l 0 1
        expect(pw).not.toMatch(/[IOl01]/);
        expect(pw).toMatch(/^[A-Za-z0-9]+$/);
    });
});

describe('provisionVps', () => {
    beforeEach(() => {
        harness.commands = [];
        harness.stdinInputs = [];
        harness.connectBehavior = 'ready';
        harness.failOn = null;
        harness.stdoutFor = null;
        harness.lastClient = null;
        vi.clearAllMocks();
        installTunnelCtx();
    });

    it('connects with admin credentials and runs the full idempotent sequence', async () => {
        const steps = await provisionVps(CONFIG);

        // 管理账号密码认证 + TOFU 主机密钥校验（sha256 指纹）
        expect(harness.lastClient?.connectConfig).toMatchObject({
            host: '159.138.99.139',
            port: 22,
            username: 'root',
            password: 'rootpw',
            hostHash: 'sha256',
        });
        expect(typeof (harness.lastClient?.connectConfig as Record<string, unknown>).hostVerifier).toBe('function');

        // 预热腿 TOFU：hostVerifier 必须真的被验证行为（而非仅存在）——
        // 无记录 → 固定并放行（共用 verifyAndPinHostFingerprint）
        const verifier = (harness.lastClient?.connectConfig as Record<string, unknown>).hostVerifier as (f: string) => boolean;
        expect(verifier('cafef00d')).toBe(true);
        expect(configStore.update).toHaveBeenCalledWith(expect.any(Function));

        // 命令序列：账号 / 密码 / 预热检查 / GatewayPorts / Match / 校验 / 重启 / 只读自检
        const [useradd, chpasswd, , gateway, match, sshdCheck, restart] = harness.commands;
        expect(useradd).toMatch(/^id /);
        expect(useradd).toContain('useradd -m -s /usr/sbin/nologin');
        // chpasswd 走 stdin：命令行不含密码（超时/失败的错误消息与日志不会带出明文）
        // chpasswd 在 sbin 下，同样需要 PATH 前缀（命令行不含密码：错误消息与日志不带明文）
        expect(chpasswd).toBe('PATH="/usr/local/sbin:/usr/sbin:$PATH" chpasswd');
        expect(harness.stdinInputs).toEqual(['tunnel:Tun\'pw"ok\n']);
        expect(harness.commands.join('\n')).not.toContain('Tun');
        expect(gateway).toContain('40-tunnel.conf');
        expect(gateway).toContain('GatewayPorts yes');
        expect(gateway).toContain('Compression yes');
        // 无条件覆盖：残留内容漂移（如手写 GatewayPorts no）会让 forwardIn 永久失败
        expect(gateway).not.toContain('test -f');
        expect(match).toContain('sed -i');
        expect(match).not.toContain('grep -q');
        expect(match).toContain('Match User tunnel');
        expect(match).toContain('PermitListen 0.0.0.0:18799');
        expect(match).toContain('PermitOpen none');
        expect(match).toContain('PasswordAuthentication yes');
        expect(match).toContain('>> /etc/ssh/sshd_config');
        // PATH 前缀：非交互 exec 的 PATH 不保证含 sbin
        expect(sshdCheck).toContain('sshd -t');
        expect(sshdCheck).toContain('/usr/sbin');
        expect(restart).toBe('systemctl restart sshd');
        expect(harness.commands.at(-1)).toContain('sshd -T');
        // 分步日志
        expect(steps.some((s) => s.includes('sshd'))).toBe(true);
    });

    it('skips sshd restart when effective config already matches (fast path on reconnect)', async () => {
        harness.stdoutFor = (command) => {
            if (command.includes("grep -E '^gatewayports|^permitlisten|^permitopen|^forcecommand|^compression'")) {
                return 'gatewayports yes\npermitlisten 0.0.0.0:18799\npermitopen none\nforcecommand /bin/false\ncompression yes\n';
            }
            return '';
        };
        const steps = await provisionVps(CONFIG);

        // 快速路径：不写配置文件、不重启 sshd
        expect(harness.commands.some((c) => c.includes('40-tunnel.conf'))).toBe(false);
        expect(harness.commands.some((c) => c.includes('systemctl restart sshd'))).toBe(false);
        expect(steps.some((s) => s.includes('跳过 sshd 重启'))).toBe(true);
        // 账号与密码仍然每次确保（幂等、便宜）
        expect(harness.commands.some((c) => c.includes('chpasswd'))).toBe(true);
    });

    it('GatewayPorts clientspecified also counts as ready (fast path)', async () => {
        // forwardIn("0.0.0.0") 在 clientspecified 下同样可用：不得反复改配置重启 sshd
        harness.stdoutFor = (command) => {
            if (command.includes("grep -E '^gatewayports|^permitlisten|^permitopen|^forcecommand|^compression'")) {
                return 'gatewayports clientspecified\npermitlisten 0.0.0.0:18799\npermitopen none\nforcecommand /bin/false\ncompression yes\n';
            }
            return '';
        };
        const steps = await provisionVps(CONFIG);
        expect(harness.commands.some((c) => c.includes('systemctl restart sshd'))).toBe(false);
        expect(steps.some((s) => s.includes('跳过 sshd 重启'))).toBe(true);
    });

    it('legacy Match block without PermitOpen none must be upgraded (not fast-pathed)', async () => {
        // 旧版部署的 Match 块缺 PermitOpen none：快速路径不得命中，
        // 否则已部署 VPS 永远不会获得收紧后的块
        harness.stdoutFor = (command) => {
            if (command.includes("grep -E '^gatewayports|^permitlisten|^permitopen|^forcecommand|^compression'")) {
                return 'gatewayports yes\npermitlisten 0.0.0.0:18799\npermitopen any\n';
            }
            return '';
        };
        await provisionVps(CONFIG);
        expect(harness.commands.some((c) => c.includes('systemctl restart sshd'))).toBe(true);
        expect(harness.commands.some((c) => c.includes('PermitOpen none'))).toBe(true);
    });

    it('port-prefix probes must NOT hit the fast path (18799 configured, 1879 requested)', async () => {
        // 探测正则若无结尾边界，已配 18799 时请求 1879 会误判已就绪 → 隧道按错误端口监听
        harness.stdoutFor = (command) => {
            if (command.includes("grep -E '^gatewayports|^permitlisten|^permitopen|^forcecommand|^compression'")) {
                return 'gatewayports yes\npermitlisten 0.0.0.0:18799\n';
            }
            return '';
        };
        await provisionVps({ ...CONFIG, remotePort: 1879 });

        // 必须走慢路径重写配置并重启
        expect(harness.commands.some((c) => c.includes('systemctl restart sshd'))).toBe(true);
        expect(harness.commands.some((c) => c.includes('PermitListen 0.0.0.0:1879'))).toBe(true);
    });

    it('rewrites the Match block via sed when remotePort changed (old block must not linger)', async () => {
        // VPS 上生效配置还是旧端口 18799，请求的新端口是 18800：
        // 若幂等键只看「Match User 存在」，旧端口的 PermitListen 会永远生效（隧道损坏且日志谎报）
        harness.stdoutFor = (command) => {
            if (command.includes("grep -E '^gatewayports|^permitlisten|^permitopen|^forcecommand|^compression'")) {
                return 'gatewayports yes\npermitlisten 0.0.0.0:18799\n';
            }
            return '';
        };
        await provisionVps({ ...CONFIG, remotePort: 18800 });

        const match = harness.commands.find((c) => c.includes('ForceCommand'));
        expect(match).toBeDefined();
        expect(match).toContain('sed -i');
        expect(match).toContain('PermitListen 0.0.0.0:18800');
        expect(match).not.toContain('18799');
        expect(harness.commands.some((c) => c.includes('systemctl restart sshd'))).toBe(true);
    });

    it('sed 删除范围的首尾模式必须与块首尾行一致（改块不改 sed 会静默残留旧块）', async () => {
        await provisionVps(CONFIG);
        const match = harness.commands.find((c) => c.includes('sed -i'));
        expect(match).toBeDefined();
        const block = buildTunnelMatchBlock(18799, 'tunnel');
        const lines = block.split('\n');
        const first = lines[1]; // '# seedcode 移动端隧道…'（无斜杠，可原样断言）
        // 尾行 '    ForceCommand /bin/false' 在 sed 里以 \/ 转义斜杠出现
        const escapedLast = lines.at(-1)!.split('/').join('\\/');
        expect(match).toContain(`/^${first}$/`);
        expect(match).toContain(`/^${escapedLast}$/`);
    });

    it('rejects unsafe tunnel usernames before connecting', async () => {
        await expect(provisionVps({ ...CONFIG, tunnelUsername: "tu'nel" })).rejects.toThrow('用户名不合法');
        await expect(provisionVps({ ...CONFIG, tunnelUsername: 'tu nel' })).rejects.toThrow('用户名不合法');
        await expect(provisionVps({ ...CONFIG, tunnelUsername: 'tu;nel' })).rejects.toThrow('用户名不合法');
        // SSH 连接建立之前即拒绝，无任何命令下发
        expect(harness.commands).toHaveLength(0);
    });

    it('propagates exec failure with stderr content', async () => {
        harness.failOn = 'sshd -t';
        await expect(provisionVps(CONFIG)).rejects.toThrow(/simulated failure/);
    });

    it('propagates connect errors with friendly message', async () => {
        harness.connectBehavior = 'error';
        await expect(provisionVps(CONFIG)).rejects.toThrow('SSH 连接失败');
    });

    it('provision leg TOFU: mismatched fingerprint is rejected without re-pinning', async () => {
        configStore.get.mockReturnValue({
            providers: { ssh: { hostFingerprint: 'cafef00d', hostFingerprintHost: '159.138.99.139' } },
        });
        try {
            await provisionVps(CONFIG);
            const verifier = (harness.lastClient?.connectConfig as Record<string, unknown>).hostVerifier as (f: string) => boolean;
            expect(verifier('cafef00d')).toBe(true);
            expect(verifier('deadbeef')).toBe(false);
            // 有记录时不再写入
            expect(configStore.update).not.toHaveBeenCalled();
        } finally {
            configStore.get.mockImplementation(() => ({}));
        }
    });
});
