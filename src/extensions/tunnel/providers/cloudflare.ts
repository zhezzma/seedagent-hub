/**
 * providers/cloudflare.ts — Cloudflare Tunnel provider（cloudflared 双模式协议适配器）。
 *
 * 子进程生命周期状态机（去重、世代号守卫、guard 文件、双流扫描、超时杀树、
 * 退避重连、公网探测）委托给同目录 `subprocess-tunnel.ts`；本文件只承载
 * cloudflared 协议差异面：
 *   - 模式二分：token 与 publicUrl 同时非空 → token 模式（固定 publicUrl）；
 *     其余一律 quick 模式（零配置随机 *.trycloudflare.com 域名）；
 *   - 强制 `--protocol http2` 规避 fake-ip TUN 下 QUIC 拨边缘超时；
 *   - 可自愈连接报错行仅进日志不失败；ready 信号 = Registered tunnel connection
 *     （quick 模式额外要求已解析出 trycloudflare 域名）。
 */
import { join } from "node:path";

import { readTunnelProvidersConfig } from "../config.js";
import {
    cloudflaredBinaryPath,
    readCloudflaredStatus,
} from "../installers/cloudflared-installer.js";
import { getTunnelLog, tunnelVendorDir } from "../runtime.js";
import type { TunnelProvider, TunnelState } from "../tunnel-provider.js";
import {
    SubprocessTunnelService,
    URL_PROBE_ATTEMPTS,
    URL_PROBE_RETRY_DELAY_MS,
    type SubprocessRuntimeDeps,
    type SubprocessTunnelAdapter,
} from "./subprocess-tunnel.js";

export { URL_PROBE_ATTEMPTS, URL_PROBE_RETRY_DELAY_MS };

/** cloudflared 子进程守卫文件（<DATA_DIR>/vendor/tunnel/）。 */
export function getCloudflaredGuardFile(): string {
    return join(tunnelVendorDir(), "cloudflared.guard.json");
}

/** ready 标记（stdout 或 stderr 任一出现即算）。 */
const READY_MARKER = "Registered tunnel connection";
/** quick 模式 URL 提取：剥离 ANSI 后的累计缓冲上解析首个随机域名（绝不自拼域名）。 */
const QUICK_URL_PATTERN = /https:\/\/[a-z0-9-]+\.trycloudflare\.com/i;
/** 可自愈错误行标记：只进日志，cloudflared 自重试，不触发 failed。 */
const SELF_RETRY_ERROR_PATTERN = /failed to connect|connection closed|unable to reach/i;
/** 边缘接入协议强制 http2（TCP）：规避 Clash/mihomo TUN fake-ip 下默认 QUIC(UDP) 超时。 */
const EDGE_PROTOCOL_ARGS = ["--protocol", "http2"];

/** provider 可注入依赖（测试密封：spawn/fetch/时间源/guard 路径与清理行为/安装目录）。 */
export interface CloudflareRuntimeDeps extends SubprocessRuntimeDeps {
    /** readCloudflaredStatus 的 --version 探测超时。 */
    versionTimeoutMs?: number;
    /** cloudflared 安装目录覆盖（默认 paths.vendorRoot/tunnel，bin/ 为其载荷）。 */
    installDir?: string;
}

/** start 的配置快照（幂等比对用）。 */
interface ConfigSnapshot {
    token: string;
    publicUrl: string;
}

const cloudflareAdapter: SubprocessTunnelAdapter<ConfigSnapshot, CloudflareRuntimeDeps> = {
    id: "cloudflare",
    defaultGuardPath: getCloudflaredGuardFile,
    startFailedPrefix: "Cloudflare 隧道启动失败",
    probeFailSuffix: "，手机可能无法访问",

    isConfigured(): boolean {
        return true;
    },

    sameConfig(a: ConfigSnapshot, b: ConfigSnapshot): boolean {
        return a.token === b.token && a.publicUrl === b.publicUrl;
    },

    async preflight(runtime: CloudflareRuntimeDeps, isStale: () => boolean): Promise<ConfigSnapshot | null> {
        const config = readTunnelProvidersConfig().cloudflare;
        const status = await readCloudflaredStatus({
            spawnImpl: runtime.spawnImpl,
            timeoutMs: runtime.versionTimeoutMs,
            platform: runtime.platform,
            installDir: runtime.installDir,
        });
        if (isStale()) return null;
        if (!status.installed) {
            throw new Error("cloudflared 未安装：请先在扩展设置中安装 cloudflared 后重试");
        }
        return { token: config.token.trim(), publicUrl: config.publicUrl };
    },

    buildSpawnSpec(snapshot: ConfigSnapshot, runtime: CloudflareRuntimeDeps, serverPort: number) {
        const platform = runtime.platform ?? process.platform;
        const binPath = cloudflaredBinaryPath(runtime.installDir, platform);
        // 模式二分：token && publicUrl 两全 = token 模式；其余一律 quick 模式
        const isQuick = !(snapshot.token.trim() !== "" && snapshot.publicUrl.trim() !== "");
        const argv = isQuick
            ? [binPath, "--url", `http://localhost:${serverPort}`, ...EDGE_PROTOCOL_ARGS]
            : [binPath, "tunnel", "run", "--token", snapshot.token, ...EDGE_PROTOCOL_ARGS];

        // quick 模式：锁存累计缓冲中首次解析出的随机域名（防后续滚存冲掉）
        let quickUrl: string | null = null;
        return {
            argv,
            processLabel: "cloudflared",
            onLine(cleanLine: string): void {
                if (SELF_RETRY_ERROR_PATTERN.test(cleanLine)) {
                    getTunnelLog().warn(`[tunnel] cloudflare 连接报错（等待自愈/重试）: ${cleanLine}`);
                }
            },
            parseReady(cleanRaw: string): string | null {
                if (isQuick && quickUrl === null) {
                    quickUrl = QUICK_URL_PATTERN.exec(cleanRaw)?.[0] ?? null;
                }
                if (cleanRaw.includes(READY_MARKER) && (!isQuick || quickUrl !== null)) {
                    return isQuick ? quickUrl! : snapshot.publicUrl;
                }
                return null;
            },
            formatReadyTimeout(timeoutSec: number, tail: string): string {
                const readyHint = isQuick
                    ? "未见 trycloudflare 域名或 Registered tunnel connection 行"
                    : "未见 Registered tunnel connection 行";
                return `cloudflared ${timeoutSec}s 未就绪（${readyHint}），已终止子进程。日志尾: ${tail}`;
            },
        };
    },
};

// 模块级单例（单模块宇宙）。
const service = new SubprocessTunnelService(cloudflareAdapter);

// ─── TunnelProvider 封装（registry 消费）──────────────────────────────

/** Cloudflare Tunnel provider：cloudflared 子进程状态机全在内，分发层协议无关。 */
export const cloudflareProvider: TunnelProvider = {
    id: "cloudflare",
    label: "Cloudflare Tunnel",
    trustsProxyHeaders: ["cf-ray"],
    isConfigured(): boolean {
        return service.isConfigured();
    },
    getState(): TunnelState {
        return service.getState();
    },
    start(): Promise<TunnelState> {
        return service.start();
    },
    stop(): TunnelState {
        return service.stop();
    },
};

/** 测试注入口（spawn/fetch/guard 等依赖注入；传 null 恢复默认）。 */
export function setCloudflareRuntimeForTests(deps: CloudflareRuntimeDeps | null): void {
    service.setRuntime(deps);
}
