/**
 * tunnel 扩展配置读写：extensions.tunnel.providers.{ssh,devbridge,cloudflare}
 * 与 notify/config.ts 同模式（configManager 扩展配置命名空间）。
 *
 * 多 provider 并发架构（2026-10-31 改造）：每个 provider 一份独立配置切片，
 * 互不感知。无迁移、无旧键回退（主人拍板）：代码只认 providers.* 新结构，
 * 旧扁平键（host/port/username/... 顶层散键）不读、不搬；writeProviderConfig
 * 写入时整体重建 {providers:{...}} 对象，旧扁平死键随之自然消失（沿旧版
 * writeTunnelConfig 清 mode 死键的卫生先例，一次性动作而非迁移逻辑）。
 *
 * 局域网直连始终可用（内嵌服务端本就监听全部网卡，面板常驻展示真实局域网地址），
 * 此处配置只针对远程隧道。
 */
import { assertTunnelCredentialsReady, getTunnelLog, requireTunnelCtx } from "./runtime.js";

/** SSH 反向隧道切片：VPS 连接参数 + 管理账号（预热）+ 自动生成的隧道专用凭据 + TOFU 指纹。 */
export interface SshProviderConfig {
    /** VPS 公网地址（SSH host） */
    host: string;
    /** SSH 端口，默认 22 */
    port: number;
    /** SSH 用户名（专用 tunnel 账号，首次连接自动生成，不在面板暴露） */
    username: string;
    /** SSH 密码（由宿主负责配置存储与保护） */
    password: string;
    /** VPS 侧监听端口（sshd PermitListen 限制该端口），默认 18799 */
    remotePort: number;
    /** 管理账号（默认 root）：仅用于连接时自动配置 VPS（幂等预热的 SSH 凭据） */
    adminUsername: string;
    /** 管理账号密码（由宿主负责配置存储与保护） */
    adminPassword: string;
    /** 服务端启动时自动拉起 */
    autostart: boolean;
    /** 已固定的主机密钥指纹（sha256 hex，TOFU）；未固定为 null */
    hostFingerprint: string | null;
    /** 指纹对应的主机地址（host 变更即失效，触发对新主机重新固定） */
    hostFingerprintHost: string | null;
}

/** DevBridge 切片（华为云开发隧道中继；provider 由 T4 接线，本任务只定形状）。 */
export interface DevbridgeProviderConfig {
    /** 华为云 API Key（X-Api-Key） */
    apiKey: string;
    /** 隧道名（按名复用/重建，全局唯一） */
    tunnelName: string;
    /** 服务端启动时自动拉起 */
    autostart: boolean;
}

/** Cloudflare 切分（cloudflared 双模式状态机：token+publicUrl 两全 = token 模式，其余 = quick 随机域名）。 */
export interface CloudflareProviderConfig {
    /** Zero Trust 面板创建隧道后复制的 token（仅与 publicUrl 同时填写时生效 → 固定域名） */
    token: string;
    /** 主人在面板绑定的公网域名（仅与 token 同时填写时生效 → 固定域名）；其余场景走 quick 模式随机域名 */
    publicUrl: string;
    /** 服务端启动时自动拉起 */
    autostart: boolean;
}

/** extensions.tunnel.providers 全量形状（三个 provider 的配置切片）。 */
export interface TunnelProvidersConfig {
    ssh: SshProviderConfig;
    devbridge: DevbridgeProviderConfig;
    cloudflare: CloudflareProviderConfig;
}

export const DEFAULT_TUNNEL_PROVIDERS_CONFIG: TunnelProvidersConfig = {
    ssh: {
        host: "",
        port: 22,
        username: "",
        password: "",
        remotePort: 18799,
        adminUsername: "root",
        adminPassword: "",
        autostart: false,
        hostFingerprint: null,
        hostFingerprintHost: null,
    },
    devbridge: {
        apiKey: "",
        tunnelName: "seedagent",
        autostart: false,
    },
    cloudflare: {
        token: "",
        publicUrl: "",
        autostart: false,
    },
};

function asRecord(value: unknown): Record<string, unknown> {
    return value != null && typeof value === "object" && !Array.isArray(value)
        ? (value as Record<string, unknown>)
        : {};
}

function asPort(value: unknown, fallback: number): number {
    const port = typeof value === "number" ? value : typeof value === "string" && /^\d+$/.test(value.trim()) ? Number(value.trim()) : NaN;
    if (Number.isInteger(port) && port > 0 && port <= 65535) return port;
    return fallback;
}

/** 读取全部 provider 配置；缺失字段回退默认值（表单 render 与 autostart/isConfigured 判定共用）。 */
export function readTunnelProvidersConfig(): TunnelProvidersConfig {
    const raw = requireTunnelCtx().config.get<Record<string, unknown>>() ?? {};
    const providers = asRecord(raw.providers);
    const sshRaw = asRecord(providers.ssh);
    const devbridgeRaw = asRecord(providers.devbridge);
    const cloudflareRaw = asRecord(providers.cloudflare);
    const defaults = DEFAULT_TUNNEL_PROVIDERS_CONFIG;
    return {
        ssh: {
            host: typeof sshRaw.host === "string" ? sshRaw.host.trim() : "",
            port: asPort(sshRaw.port, defaults.ssh.port),
            username: typeof sshRaw.username === "string" ? sshRaw.username.trim() : "",
            password: typeof sshRaw.password === "string" ? sshRaw.password : "",
            remotePort: asPort(sshRaw.remotePort, defaults.ssh.remotePort),
            autostart: sshRaw.autostart === true,
            adminUsername: typeof sshRaw.adminUsername === "string" && sshRaw.adminUsername.trim() ? sshRaw.adminUsername.trim() : "root",
            adminPassword: typeof sshRaw.adminPassword === "string" ? sshRaw.adminPassword : "",
            hostFingerprint: typeof sshRaw.hostFingerprint === "string" ? sshRaw.hostFingerprint : null,
            hostFingerprintHost: typeof sshRaw.hostFingerprintHost === "string" ? sshRaw.hostFingerprintHost : null,
        },
        devbridge: {
            apiKey: typeof devbridgeRaw.apiKey === "string" ? devbridgeRaw.apiKey : "",
            tunnelName: typeof devbridgeRaw.tunnelName === "string" && devbridgeRaw.tunnelName.trim()
                ? devbridgeRaw.tunnelName.trim()
                : defaults.devbridge.tunnelName,
            autostart: devbridgeRaw.autostart === true,
        },
        cloudflare: {
            token: typeof cloudflareRaw.token === "string" ? cloudflareRaw.token : "",
            publicUrl: typeof cloudflareRaw.publicUrl === "string" ? cloudflareRaw.publicUrl.trim() : "",
            autostart: cloudflareRaw.autostart === true,
        },
    };
}

/**
 * 写入单个 provider 的配置切片（settings-routes.ts PUT /settings 与自动生成凭据/固定指纹时调用；
 * 已通过校验）。扩展配置整体重建为 {providers:{...}}：兄弟切片保留、旧扁平键
 * （含历史遗留死键）随重建自然消失——无迁移，不读不搬。
 */
export function writeProviderConfig<K extends keyof TunnelProvidersConfig>(id: K, config: TunnelProvidersConfig[K]): void {
    requireTunnelCtx().config.update((current) => ({
        providers: { ...asRecord(current.providers), [id]: config },
    }));
}

/**
 * 一次性写入全部三个 provider 的配置切片（settings-routes.ts PUT /settings 使用，
 * 避免三次独立 config.update 触发三次磁盘写入）。
 */
export function writeTunnelProvidersConfig(all: TunnelProvidersConfig): void {
    requireTunnelCtx().config.update(() => ({
        providers: {
            ssh: all.ssh,
            devbridge: all.devbridge,
            cloudflare: all.cloudflare,
        },
    }));
}

// ─── SSH 主机密钥 TOFU（Trust-On-First-Use）──────────────────
// 不做主机密钥校验时，root 管理密码会发给任意劫持了 DNS/路由的中间人。
// 首次连接固定指纹（sha256 hex），之后严格比对；host 变更自动重新固定。

/** 读取已固定的主机指纹；无记录或 host 不匹配（换了 VPS）返回 null。 */
export function readHostFingerprint(host: string): string | null {
    const { ssh } = readTunnelProvidersConfig();
    if (!ssh.hostFingerprint || ssh.hostFingerprintHost !== host) return null;
    return ssh.hostFingerprint;
}

/**
 * 主机密钥校验（ssh2 hostVerifier 回调体）：无记录则固定并放行（TOFU），
 * 有记录则严格比对（不匹配返回 false → ssh2 握手报 Host denied）。
 * 预热腿（admin 账号）与隧道腿（tunnel 账号）共用同一指纹。
 * 指纹在调用时实时读取：并发首连的两条腿中先完成握手的一方为另一方建立信任锚。
 */
export function verifyAndPinHostFingerprint(host: string, fingerprint: string): boolean {
    try {
        assertTunnelCredentialsReady();
        const expected = readHostFingerprint(host);
        if (!expected) {
            const { ssh } = readTunnelProvidersConfig();
            writeProviderConfig("ssh", { ...ssh, hostFingerprintHost: host, hostFingerprint: fingerprint });
            getTunnelLog().info(`[tunnel] 已固定 VPS 主机密钥指纹（sha256）: ${fingerprint}`);
            return true;
        }
        if (fingerprint !== expected) {
            // 零可观测性会让用户把「VPS 重装/换机后的指纹失配」误判为配置损坏而反复预热
            //（预热腿同样被拒，连 SSH 都进不去）；处置方式必须写进日志
            getTunnelLog().warn(`[tunnel] VPS 主机密钥指纹不匹配（可能为 VPS 重装/换机，也可能存在中间人）：${host}\n`
                + `请先通过可信渠道核对 VPS 新指纹。若确认属预期，请停止服务端，通过宿主支持的配置管理方式清除 SSH 的 hostFingerprint 和 hostFingerprintHost（加密配置不可直接编辑），`
                + `然后启动并重新连接固定（运行中删除无效；不要通过更改地址或关闭校验绕过指纹失配）`);
        }
        return fingerprint === expected;
    } catch {
        getTunnelLog().warn("[tunnel] SSH fingerprint verification failed; connection refused");
        return false;
    }
}
