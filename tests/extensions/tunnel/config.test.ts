import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ExtensionContext } from '@seedagent/sdk';
import { configureTunnelRuntime } from '@/extensions/tunnel/runtime.js';
import {
    DEFAULT_TUNNEL_PROVIDERS_CONFIG,
    readHostFingerprint,
    readTunnelProvidersConfig,
    verifyAndPinHostFingerprint,
    writeProviderConfig,
} from '@/extensions/tunnel/config.js';

const store: { config: Record<string, unknown> } = { config: {} };

function installTunnelCtx() {
    configureTunnelRuntime({
        id: 'tunnel',
        log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
        paths: { vendorDir: () => '/tmp/vendor/tunnel' },
        config: {
            get: vi.fn(() => store.config['tunnel']),
            update: vi.fn((updater: (cur: Record<string, unknown>) => Record<string, unknown>) => {
                store.config['tunnel'] = updater({ ...(store.config['tunnel'] as Record<string, unknown> ?? {}) });
            }),
            host: vi.fn(() => ({ serverHost: '0.0.0.0', serverPort: 18789 })),
        },
        host: { isShuttingDown: () => false, credentials: { assertReady: () => {} } },
    } as unknown as ExtensionContext);
}

describe('tunnel providers config', () => {
    beforeEach(() => {
        store.config = {};
        vi.clearAllMocks();
        installTunnelCtx();
    });

    it('readTunnelProvidersConfig：空配置回退全量默认值（三 provider 切片）', () => {
        expect(readTunnelProvidersConfig()).toEqual(DEFAULT_TUNNEL_PROVIDERS_CONFIG);
    });

    it('readTunnelProvidersConfig：旧扁平结构视同未配置（不读不搬，全部默认值）', () => {
        // 升级前的旧扁平残留不得被解释成 ssh 配置（无迁移裁定）
        store.config['tunnel'] = { host: 'old-flat-host', port: 2222, username: 'legacy', autostart: true };
        expect(readTunnelProvidersConfig()).toEqual(DEFAULT_TUNNEL_PROVIDERS_CONFIG);
    });

    it('writeProviderConfig("ssh") 后读回一致，且旧扁平键随整体重建消失', () => {
        store.config['tunnel'] = { host: 'old-flat-host', port: 2222, someLegacyKey: true };
        const slice = {
            ...DEFAULT_TUNNEL_PROVIDERS_CONFIG.ssh,
            host: '1.2.3.4',
            remotePort: 18800,
            adminPassword: 'p',
        };
        writeProviderConfig('ssh', slice);

        // 扩展配置整体被重建为 {providers:{...}}：旧扁平键（含未知遗留键）不复存在
        const raw = store.config['tunnel'] as Record<string, unknown>;
        expect(raw).toEqual({ providers: { ssh: slice } });
        expect(raw.host).toBeUndefined();
        expect(raw.someLegacyKey).toBeUndefined();

        // 读回一致（经默认值回退归一化）
        expect(readTunnelProvidersConfig().ssh).toEqual(slice);
    });

    it('writeProviderConfig 只动指定切片，兄弟 provider 切片原样保留', () => {
        writeProviderConfig('ssh', DEFAULT_TUNNEL_PROVIDERS_CONFIG.ssh);
        writeProviderConfig('devbridge', { apiKey: 'k', tunnelName: 'my-tunnel', autostart: true });
        expect(store.config['tunnel']).toEqual({
            providers: {
                ssh: DEFAULT_TUNNEL_PROVIDERS_CONFIG.ssh,
                devbridge: { apiKey: 'k', tunnelName: 'my-tunnel', autostart: true },
            },
        });

        writeProviderConfig('cloudflare', { token: 't', publicUrl: 'https://x.example.com', autostart: false });
        expect(readTunnelProvidersConfig().devbridge).toEqual({ apiKey: 'k', tunnelName: 'my-tunnel', autostart: true });
        expect(readTunnelProvidersConfig().cloudflare).toEqual({ token: 't', publicUrl: 'https://x.example.com', autostart: false });
    });

    it('readTunnelProvidersConfig：非法端口/类型回退默认值，字符串数字端口可读', () => {
        store.config['tunnel'] = {
            providers: {
                ssh: { port: 'x', remotePort: '18800' },
                devbridge: { tunnelName: '   ' },
                cloudflare: { autostart: 'yes' },
            },
        };
        const config = readTunnelProvidersConfig();
        expect(config.ssh.port).toBe(22);
        expect(config.ssh.remotePort).toBe(18800);
        expect(config.ssh.adminUsername).toBe('root');
        expect(config.devbridge.tunnelName).toBe('seedagent');
        expect(config.cloudflare.autostart).toBe(false);
    });
});

describe('TOFU 主机密钥指纹（providers.ssh 切片）', () => {
    beforeEach(() => {
        store.config = {};
        vi.clearAllMocks();
        installTunnelCtx();
    });

    it('首连固定：verifyAndPin 写入 providers.ssh.hostFingerprint 并放行', () => {
        expect(readHostFingerprint('1.2.3.4')).toBeNull();
        expect(verifyAndPinHostFingerprint('1.2.3.4', 'feedface')).toBe(true);

        expect(readHostFingerprint('1.2.3.4')).toBe('feedface');
        // 固定动作落在 providers.ssh 切片（而非旧扁平键位）
        expect(store.config['tunnel']).toMatchObject({
            providers: { ssh: { hostFingerprint: 'feedface', hostFingerprintHost: '1.2.3.4' } },
        });
    });

    it('已有指纹严格比对：匹配放行、不匹配拒绝且不覆盖', () => {
        verifyAndPinHostFingerprint('1.2.3.4', 'feedface');
        expect(verifyAndPinHostFingerprint('1.2.3.4', 'feedface')).toBe(true);
        expect(verifyAndPinHostFingerprint('1.2.3.4', 'deadbeef')).toBe(false);
        // 拒绝路径不得覆盖已固定值
        expect(readHostFingerprint('1.2.3.4')).toBe('feedface');
    });

    it('host 变更后旧指纹不适用（返回 null 触发重新固定）', () => {
        verifyAndPinHostFingerprint('10.0.0.1', 'aa');
        expect(readHostFingerprint('10.0.0.1')).toBe('aa');
        // 换 VPS：旧指纹不适用，返回 null → verifyAndPinHostFingerprint 会重新固定
        expect(readHostFingerprint('10.0.0.2')).toBeNull();
        expect(verifyAndPinHostFingerprint('10.0.0.2', 'bb')).toBe(true);
        expect(readHostFingerprint('10.0.0.2')).toBe('bb');
    });

    it('writeProviderConfig 重写连接字段不丢指纹（保存表单场景）', () => {
        verifyAndPinHostFingerprint('1.2.3.4', 'feedface');
        const current = readTunnelProvidersConfig().ssh;
        writeProviderConfig('ssh', { ...current, host: '5.6.7.8', remotePort: 18800 });
        // host 变更后旧指纹对不上新 host（重新固定语义），但值本身仍随切片保留
        expect(store.config['tunnel']).toMatchObject({
            providers: { ssh: { hostFingerprint: 'feedface', hostFingerprintHost: '1.2.3.4' } },
        });
    });
});
