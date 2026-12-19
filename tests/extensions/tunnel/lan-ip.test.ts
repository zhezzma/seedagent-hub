import { describe, expect, it, vi, beforeEach } from 'vitest';
import type { NetworkInterfaceInfo } from 'node:os';
import { filterRealLanIps, getRealLanIps } from '@/extensions/tunnel/lan-ip.js';

// 真实 dgram 路径 mock：probeDefaultRouteIp 的生命周期（once/connect/address/close）只有
// 在走默认 probe 时才触发；其余用例通过注入 probe 绕过，不依赖此 mock
const dgramMock = vi.hoisted(() => {
    const state = {
        connectCb: null as (() => void) | null,
        errorCb: null as ((err?: Error) => void) | null,
        addressResult: { address: '192.168.4.101', family: 'IPv4', port: 53 } as { address: string; family: string; port: number } | null,
        throwOnAddress: false,
        throwOnClose: false,
    };
    return { state };
});

vi.mock('node:dgram', () => ({
    createSocket: vi.fn(() => ({
        once: (event: string, cb: (err?: Error) => void) => {
            if (event === 'error') dgramMock.state.errorCb = cb;
        },
        connect: (_port: number, _address: string, cb: () => void) => {
            dgramMock.state.connectCb = cb;
        },
        address: () => {
            if (dgramMock.state.throwOnAddress) throw new Error('address failed');
            if (!dgramMock.state.addressResult) throw new Error('no address');
            return dgramMock.state.addressResult;
        },
        close: () => {
            if (dgramMock.state.throwOnClose) throw new Error('close failed');
        },
    })),
}));

/** 构造最小 NetworkInterfaceInfo（测试只用到 address/family/internal）。 */
function iface(address: string, family: 'IPv4' | 'IPv6' = 'IPv4', internal = false): NetworkInterfaceInfo[] {
    return [{
        address,
        family,
        internal,
        mac: '00:11:22:33:44:55',
        netmask: family === 'IPv4' ? '255.255.255.0' : 'ffff:ffff:ffff:ffff::',
        cidr: null,
    } as unknown as NetworkInterfaceInfo];
}

describe('filterRealLanIps', () => {
    it('keeps the real NIC and drops Docker/WSL/Hyper-V virtual adapters (2026-09 panel case)', () => {
        // 主人面板的实际案例：以太网 192.168.4.200 为真实局域网地址，
        // 172.20.0.1 ×2 与 172.19.0.1 全部来自虚拟网卡（WSL/Hyper-V/Docker 网桥）
        const result = filterRealLanIps({
            '以太网': iface('192.168.4.200'),
            'vEthernet (WSL)': iface('172.20.0.1'),
            'vEthernet (Default Switch)': iface('172.20.0.1'),
            'br-a1b2c3d4e5f6': iface('172.19.0.1'),
            'docker0': iface('172.17.0.1'),
            'Tailscale': iface('100.101.102.103'),
            'Loopback Pseudo-Interface 1': iface('127.0.0.1', 'IPv4', true),
        });
        expect(result).toEqual(['192.168.4.200']);
    });

    it('drops link-local, CGNAT, IPv6 and tunnel interfaces; dedupes across NICs', () => {
        const result = filterRealLanIps({
            '以太网': iface('169.254.10.2'),
            'WLAN': iface('100.64.0.9'),
            'eth0': [...iface('192.168.1.10'), ...iface('fe80::1', 'IPv6')],
            'eth1': iface('192.168.1.10'),
            'tun0': iface('10.8.0.2'),
            'utun3': iface('198.18.0.1'),
        });
        expect(result).toEqual(['192.168.1.10']);
    });

    it('drops fake-IP benchmark range 198.18.0.0/15 even on innocently-named NICs (2026-09 panel case)', () => {
        // 主人面板的实际案例：Clash/Mihomo fake-IP TUN 适配器在 Windows 上默认命名为
        // 「Clash」，名字特征一个都不命中；其 TUN 地址 198.18.0.1（RFC2544 基准段，
        // 永远不会是真实局域网）必须由 IP 网段层兜住，与适配器叫什么无关
        const result = filterRealLanIps({
            '以太网': iface('192.168.3.2'),
            'Clash': iface('198.18.0.1'),
            'Mihomo': iface('198.18.0.1'),
            'sing-box': iface('198.18.0.1'),
            '以太网 2': iface('198.19.255.255'),
        });
        expect(result).toEqual(['192.168.3.2']);
    });

    it('keeps 198.18.0.0/15 boundaries tight: 198.17.x and 198.20.x stay', () => {
        const result = filterRealLanIps({
            'eth0': iface('198.17.255.255'),
            'eth1': iface('198.18.0.0'),
            'eth2': iface('198.20.0.1'),
        });
        expect(result).toEqual(['198.17.255.255', '198.20.0.1']);
    });

    it('drops proxy TUN adapters by name even when fake-IP range is customized', () => {
        // fake-ip-range 可配置（如换成 28.0.0.0/8）：IP 网段层拦不住，靠名字特征兜底
        const result = filterRealLanIps({
            'Clash': iface('28.0.0.1'),
            'Mihomo': iface('28.0.0.2'),
            'sing-box': iface('28.0.0.3'),
            'Netch': iface('28.0.0.4'),
            'SSTap': iface('28.0.0.5'),
            'eth0': iface('192.168.1.20'),
        });
        expect(result).toEqual(['192.168.1.20']);
    });

    it('keeps 100.128.0.1 (outside CGNAT 100.64/10) but drops the 100.127.255.255 edge', () => {
        const result = filterRealLanIps({
            'eth0': iface('100.128.0.1'),
            'eth1': iface('100.127.255.255'),
        });
        expect(result).toEqual(['100.128.0.1']);
    });

    it('drops WireGuard wg0, libvirt virbr0, native bridge br0, Hamachi and Parallels vnic adapters', () => {
        // wg 高危：全隧道抢默认路由时，若漏过滤会被收敛层当成唯一结果（比不过滤更糟）；
        // 正则为裸 wg 子串，覆盖 wg0/wg-home/wg_mullvad 等默认与自定义命名
        const result = filterRealLanIps({
            'wg0': iface('10.7.0.2'),
            'wg-home': iface('10.7.0.3'),
            'ztf8ako5q2': iface('10.147.20.5'),
            'ham0': iface('25.55.12.9'),
            'virbr0': iface('192.168.122.1'),
            'br0': iface('192.168.100.1'),
            'Hamachi': iface('25.12.34.56'),
            'vnic0': iface('10.211.55.2'),
            'eth0': iface('192.168.1.20'),
        });
        expect(result).toEqual(['192.168.1.20']);
    });

    it('keeps multiple real NICs when Ethernet and WLAN are both on a LAN', () => {
        const result = filterRealLanIps({
            '以太网': iface('192.168.4.200'),
            'WLAN': iface('192.168.4.101'),
        });
        expect(result).toEqual(['192.168.4.200', '192.168.4.101']);
    });

    it('returns empty list when only virtual/loopback interfaces exist', () => {
        expect(filterRealLanIps({
            'docker0': iface('172.17.0.1'),
            'lo': iface('127.0.0.1', 'IPv4', true),
        })).toEqual([]);
    });
});

describe('getRealLanIps', () => {
    it('returns the single candidate without probing the default route', async () => {
        const probe = vi.fn(async () => null);
        const result = await getRealLanIps(probe, { '以太网': iface('192.168.4.200') });
        expect(result).toEqual(['192.168.4.200']);
        expect(probe).not.toHaveBeenCalled();
    });

    it('pins to the default-route source IP when multiple real NICs remain', async () => {
        const probe = vi.fn(async () => '192.168.4.101');
        const result = await getRealLanIps(
            probe,
            { '以太网': iface('192.168.4.200'), 'WLAN': iface('192.168.4.101') },
        );
        expect(result).toEqual(['192.168.4.101']);
    });

    it('falls back to the full candidate list when the probe fails (offline / no default route)', async () => {
        const probe = vi.fn(async () => null);
        const result = await getRealLanIps(
            probe,
            { '以太网': iface('192.168.4.200'), 'WLAN': iface('192.168.4.101') },
        );
        expect(result).toEqual(['192.168.4.200', '192.168.4.101']);
    });

    it('falls back to the full candidate list when the route IP is not among candidates', async () => {
        // VPN 抢占默认路由且漏过滤时，探测源 IP 不在候选内：保守保留全部真实候选
        const probe = vi.fn(async () => '10.99.99.99');
        const result = await getRealLanIps(
            probe,
            { '以太网': iface('192.168.4.200'), 'WLAN': iface('192.168.4.101') },
        );
        expect(result).toEqual(['192.168.4.200', '192.168.4.101']);
    });

    it('does not pin when the route source IP is not RFC1918 private (suspicious exit)', async () => {
        // 公网直连等非常规出口抢占默认路由：收敛成它反而藏掉真实局域网地址，宁多勿删
        const probe = vi.fn(async () => '44.44.44.44');
        const result = await getRealLanIps(
            probe,
            { 'eth0': iface('44.44.44.44'), '以太网': iface('192.168.4.200') },
        );
        expect(result).toEqual(['44.44.44.44', '192.168.4.200']);
    });

    it('pins RFC1918 boundary source IPs and rejects ones just outside 172.16/12', async () => {
        const nics = {
            'eth0': iface('172.16.0.1'),
            'eth1': iface('172.31.255.255'),
            '以太网': iface('192.168.4.200'),
        };
        // 上边界内：172.31.255.255 属于 172.16/12 → 允许收敛
        expect(await getRealLanIps(async () => '172.31.255.255', nics)).toEqual(['172.31.255.255']);
        // 上边界外一位：172.32.0.0 非私网 → 不收敛，回退全候选
        expect(await getRealLanIps(async () => '172.32.0.0', nics))
            .toEqual(['172.16.0.1', '172.31.255.255', '192.168.4.200']);
    });
});

describe('getRealLanIps (default dgram probe path)', () => {
    const TWO_NICS = { '以太网': iface('192.168.4.200'), 'WLAN': iface('192.168.4.101') };

    beforeEach(() => {
        dgramMock.state.connectCb = null;
        dgramMock.state.errorCb = null;
        dgramMock.state.addressResult = { address: '192.168.4.101', family: 'IPv4', port: 53 };
        dgramMock.state.throwOnAddress = false;
        dgramMock.state.throwOnClose = false;
    });

    it('resolves the pinned source IP through the real dgram probe path', async () => {
        const pending = getRealLanIps(undefined, TWO_NICS);
        expect(dgramMock.state.connectCb).not.toBeNull();
        dgramMock.state.connectCb!();
        await expect(pending).resolves.toEqual(['192.168.4.101']);
    });

    it('socket error event falls back to the full candidate list', async () => {
        const pending = getRealLanIps(undefined, TWO_NICS);
        dgramMock.state.errorCb!(new Error('network unreachable'));
        await expect(pending).resolves.toEqual(['192.168.4.200', '192.168.4.101']);
    });

    it('address() throwing after connect settles to null and still resolves', async () => {
        dgramMock.state.throwOnAddress = true;
        const pending = getRealLanIps(undefined, TWO_NICS);
        dgramMock.state.connectCb!();
        await expect(pending).resolves.toEqual(['192.168.4.200', '192.168.4.101']);
    });

    it('close() throwing inside settle is swallowed and the probe still resolves', async () => {
        dgramMock.state.throwOnClose = true;
        const pending = getRealLanIps(undefined, TWO_NICS);
        dgramMock.state.errorCb!(new Error('boom'));
        await expect(pending).resolves.toEqual(['192.168.4.200', '192.168.4.101']);
    });

    it('probe timeout (connect callback never fires) falls back to the full candidate list', async () => {
        vi.useFakeTimers();
        try {
            const pending = getRealLanIps(undefined, TWO_NICS);
            await vi.advanceTimersByTimeAsync(500);
            await expect(pending).resolves.toEqual(['192.168.4.200', '192.168.4.101']);
        } finally {
            vi.useRealTimers();
        }
    });

    it('createSocket throwing synchronously (fd exhaustion) resolves null and falls back', async () => {
        // 探针契约「永不 reject」的入口分支：fd 耗尽等同步抛也必须回退而非拖垮调用方
        const { createSocket } = await import('node:dgram');
        (createSocket as ReturnType<typeof vi.fn>).mockImplementationOnce(() => {
            throw new Error('EMFILE: too many open files');
        });
        await expect(getRealLanIps(undefined, TWO_NICS)).resolves.toEqual(['192.168.4.200', '192.168.4.101']);
    });
});
