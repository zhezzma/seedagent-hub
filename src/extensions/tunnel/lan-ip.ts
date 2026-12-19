/**
 * lan-ip.ts — 局域网真实 IP 识别（面板直连地址用）。
 *
 * 背景：PC 普遍存在大量虚拟网卡（Docker / WSL / Hyper-V / VMware / Tailscale / VPN…），
 * os.networkInterfaces() 会把它们的网段一并吐出（如 172.19.0.1、172.20.0.1），
 * 手机扫码后根本访问不了这些地址。识别分两层：
 *
 *   1) 过滤（纯函数 filterRealLanIps，可单测）：
 *      - 只要 IPv4 且非 internal；
 *      - 剔除链路本地 169.254/16（未拿到 DHCP 的自配地址）、CGNAT 100.64/10
 *        （Tailscale / 运营商级 NAT 占用，非局域网网段）与基准测试段 198.18/15
 *        （RFC2544 保留，Clash/Mihomo/sing-box fake-IP TUN 的默认网段，永远不会
 *        是真实局域网）；
 *      - 按接口名剔除常见虚拟/隧道网卡（Windows/Linux/macOS 命名并集，含代理类
 *        TUN：Clash/Mihomo/sing-box 等——fake-ip-range 可配置成任意网段，自定义
 *        网段时 IP 层拦不住，只能靠名字层）。
 *   2) 默认路由收敛（getRealLanIps）：对公共地址做 UDP connect（内核只查路由表、
 *      不发任何数据包）取源地址——它就是系统真实出网网卡的局域网 IP；命中候选列表
 *      且为 RFC1918 私网地址时收敛为这一个。收敛不可用（探测失败 / 源 IP 非私网 /
 *      不在候选）时保守回退全量候选，面板可切换；已知限制：① PC 开热点给手机、
 *      默认路由被上联而非热点网卡持有时，收敛会选上联网卡而非热点网段地址；
 *      ② 隧道接口为任意自定义名（如 wg-quick 以配置文件命名）时名字过滤失效，
 *      若其地址为 RFC1918 且抢了默认路由，收敛无法拦截，只能靠面板多候选手选。
 */
import * as dgram from "node:dgram";
import { networkInterfaces, type NetworkInterfaceInfo } from "node:os";

/** 常见虚拟/隧道网卡命名特征（不区分大小写，接口名包含即命中）。 */
const VIRTUAL_IFACE_PATTERN =
    /docker|br-|br[0-9]|virbr|veth|wsl|hyper-v|virtual|vmware|vmnet|vbox|loopback|tailscale|zerotier|zt|wireguard|wg|openvpn|warp|hamachi|ham[0-9]|vnic|tun|tap|ppp|bridge|awdl|utun|anpi|llw|clash|mihomo|sing-?box|netch|sstap/i;

function ipToUint32(ip: string): number | null {
    const parts = ip.split(".");
    if (parts.length !== 4) return null;
    let value = 0;
    for (const part of parts) {
        if (!/^\d+$/.test(part)) return null;
        const octet = Number(part);
        if (octet > 255) return null;
        value = value * 256 + octet;
    }
    return value >>> 0;
}

/** 判断 ip 是否落在 base/prefixBits 网段内（仅支持 IPv4 点分十进制）。 */
function inCidr(ip: string, base: string, prefixBits: number): boolean {
    const ipValue = ipToUint32(ip);
    const baseValue = ipToUint32(base);
    if (ipValue === null || baseValue === null) return false;
    const mask = prefixBits === 0 ? 0 : (0xffffffff << (32 - prefixBits)) >>> 0;
    return (ipValue & mask) === (baseValue & mask);
}

/** RFC1918 私网段（10/8、172.16/12、192.168/16）：局域网地址的必要条件。 */
function isRfc1918(ip: string): boolean {
    return inCidr(ip, "10.0.0.0", 8) || inCidr(ip, "172.16.0.0", 12) || inCidr(ip, "192.168.0.0", 16);
}

/**
 * 从接口表过滤出候选局域网 IPv4（保持出现顺序、跨接口去重）。
 * 注意 100.64.0.0/10 的覆盖范围是 100.64.0.0 – 100.127.255.255（/10 掩码）；
 * 198.18.0.0/15 的覆盖范围是 198.18.0.0 – 198.19.255.255（RFC2544 基准段）。
 */
export function filterRealLanIps(
    // 与 os.networkInterfaces() 的返回类型对齐：值允许 undefined（list ?? [] 兜底）
    interfaces: Record<string, readonly NetworkInterfaceInfo[] | undefined>,
): string[] {
    const ips = new Set<string>();
    for (const [name, list] of Object.entries(interfaces)) {
        if (VIRTUAL_IFACE_PATTERN.test(name)) continue;
        for (const info of list ?? []) {
            if (info.family !== "IPv4" || info.internal) continue;
            const address = info.address;
            if (inCidr(address, "169.254.0.0", 16) || inCidr(address, "100.64.0.0", 10)
                || inCidr(address, "198.18.0.0", 15)) continue;
            ips.add(address);
        }
    }
    return [...ips];
}

/** 路由探测目标：UDP connect 不发包，任何可路由的公共地址都行，取 DNS 53 端口。 */
const ROUTE_PROBE_HOST = "8.8.8.8";
const ROUTE_PROBE_PORT = 53;
const ROUTE_PROBE_TIMEOUT_MS = 500;

/** 取默认路由源 IP；离线 / 无默认路由 / 超时返回 null。永不 reject（内部全兜）。 */
function probeDefaultRouteIp(timeoutMs = ROUTE_PROBE_TIMEOUT_MS): Promise<string | null> {
    return new Promise((resolve) => {
        let socket: dgram.Socket;
        try {
            socket = dgram.createSocket("udp4");
        } catch {
            // fd 耗尽等同步抛：探针契约是永不 reject，由调用方的兜底回退处理
            resolve(null);
            return;
        }
        let settled = false;
        const settle = (ip: string | null) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            // close 在未连接/已关闭时可能抛错：探测收尾永不向上抛
            try { socket.close(); } catch { /* ignore */ }
            resolve(ip);
        };
        const timer = setTimeout(() => settle(null), timeoutMs);
        timer.unref?.();
        socket.once("error", () => settle(null));
        try {
            socket.connect(ROUTE_PROBE_PORT, ROUTE_PROBE_HOST, () => {
                let local: { address: string } | null = null;
                try { local = socket.address(); } catch { /* ignore */ }
                settle(typeof local === "object" && local ? local.address : null);
            });
        } catch {
            // connect 同步抛（参数/状态异常）：与「永不 reject」契约一致，按探测失败回退
            settle(null);
        }
    });
}

/**
 * 真实局域网 IP 列表：单候选直接返回（不探测）；多候选时用默认路由源 IP 收敛为一个。
 * 收敛仅在源 IP 是 RFC1918 私网地址时执行——若系统默认路由被非常规出口（公网直连、
 * 漏过滤的 VPN 隧道）抢占，把候选收敛成它反而会藏掉真实局域网地址，此时宁多勿删。
 * probe/interfaces 参数仅供测试注入，生产调用方无参使用。
 */
export async function getRealLanIps(
    probe: () => Promise<string | null> = probeDefaultRouteIp,
    interfaces: Record<string, readonly NetworkInterfaceInfo[] | undefined> = networkInterfaces(),
): Promise<string[]> {
    const candidates = filterRealLanIps(interfaces);
    if (candidates.length <= 1) return candidates;
    let routeIp: string | null = null;
    try {
        routeIp = await probe();
    } catch {
        // 注入探针（默认探针已内部全兜）若仍抛错：与回退语义对齐，视为探测失败
        routeIp = null;
    }
    if (routeIp && isRfc1918(routeIp) && candidates.includes(routeIp)) return [routeIp];
    return candidates;
}
