/**
 * providers/devbridge.ts — 华为云 DevBridge 隧道 provider（REST 生命周期 + host 协议适配器）。
 *
 * 子进程生命周期状态机（去重、世代号守卫、guard 文件、双流扫描、超时杀树、
 * 退避重连、公网探测）委托给同目录 `subprocess-tunnel.ts`；本文件只承载
 * DevBridge 协议差异面：
 *   - 隧道按 tunnelName 复用；过期/GET 404 → delete+create，单次 start 重建 ≤1 次；
 *   - 端口对象与 serverPort 对齐（删多余、补缺失）；
 *   - host 子进程 PATH 前插 ~/.huawei/bin，解析 Tunnel URL + Ready 行；
 *   - 连接成功后续期 PUT 到 720h（失败仅日志）。
 */
import { homedir } from "node:os";
import { delimiter, join } from "node:path";

import { readTunnelProvidersConfig, type DevbridgeProviderConfig } from "../config.js";
import { readDevbridgeStatus } from "../installers/devbridge-installer.js";
import { getTunnelLog, tunnelVendorDir } from "../runtime.js";
import type { TunnelProvider, TunnelState } from "../tunnel-provider.js";
import { DevBridgeApi, DevBridgeApiError, type DbTunnel } from "./devbridge-api.js";
import {
    SubprocessTunnelService,
    TunnelTerminalError,
    URL_PROBE_ATTEMPTS,
    URL_PROBE_RETRY_DELAY_MS,
    URL_PROBE_TIMEOUT_MS,
    describeError,
    type SubprocessRuntimeDeps,
    type SubprocessTunnelAdapter,
} from "./subprocess-tunnel.js";

export { URL_PROBE_TIMEOUT_MS, URL_PROBE_ATTEMPTS, URL_PROBE_RETRY_DELAY_MS };

/** host 子进程守卫文件（<DATA_DIR>/vendor/tunnel/）。 */
export function getDevbridgeHostGuardFile(): string {
    return join(tunnelVendorDir(), "devbridge-host.guard.json");
}

/** 建隧道默认时长（小时）；连接成功后统一续期到 720h。 */
const DEVBRIDGE_CREATE_EXPIRATION_HOURS = 720;
const DEVBRIDGE_RENEW_HOURS = 720;
const DEVBRIDGE_TUNNEL_DESCRIPTION = "seedagent 远程访问隧道（自动创建）";
const PORT_PROTOCOL = "http";

/** URL 提取：必须在剥离 ANSI 后的文本上匹配。 */
const TUNNEL_URL_PATTERN = /Tunnel URL:\s*(\S+)/;
const READY_MARKER = "Ready to accept connections";

/** provider 可注入依赖（测试密封：fetch/spawn/时间源/guard 路径与清理行为）。 */
export interface DevbridgeRuntimeDeps extends SubprocessRuntimeDeps {
    /** REST base 覆盖（默认校准常量）。 */
    apiBaseUrl?: string;
    /** 家目录覆盖（PATH 前插 ~/.huawei/bin 的基准）。 */
    homeDir?: string;
    /** readDevbridgeStatus 的 version 探测超时。 */
    versionTimeoutMs?: number;
}

/** start 的配置快照（幂等比对用）。 */
interface ConfigSnapshot {
    apiKey: string;
    tunnelName: string;
}

interface PreparedTunnel {
    api: DevBridgeApi;
    tunnel: DbTunnel;
}

/** 隧道可用性：未过期（tunnelExpiration > now 秒）且 GET 仍存在（404 → gone）。 */
async function inspectTunnel(api: DevBridgeApi, tunnel: DbTunnel, nowSec: number): Promise<"ok" | "expired" | "gone"> {
    if (typeof tunnel.tunnelExpiration === "number" && tunnel.tunnelExpiration <= nowSec) return "expired";
    try {
        await api.getTunnel(tunnel.tunnelId);
        return "ok";
    } catch (error) {
        if (error instanceof DevBridgeApiError && error.isNotFound()) return "gone";
        throw error;
    }
}

/** ensure 隧道（按 tunnelName 复用 / 过期或 404 删除重建，单次封顶）。 */
async function ensureTunnel(api: DevBridgeApi, snapshot: ConfigSnapshot, nowMs: number): Promise<DbTunnel> {
    const nowSec = Math.floor(nowMs / 1000);
    const existing = (await api.listTunnels()).find((t) => t.name === snapshot.tunnelName) ?? null;
    if (existing) {
        const inspect = await inspectTunnel(api, existing, nowSec);
        if (inspect === "ok") return existing;
        try {
            await api.deleteTunnel(existing.tunnelId);
            getTunnelLog().info(`[tunnel] devbridge 旧隧道已删除（${inspect === "expired" ? "已过期" : "已不存在"}）: ${existing.tunnelId}`);
        } catch (error) {
            getTunnelLog().warn(`[tunnel] devbridge 旧隧道删除失败（忽略，继续重建）: ${describeError(error)}`);
        }
    }
    const created = await api.createTunnel({
        name: snapshot.tunnelName,
        description: DEVBRIDGE_TUNNEL_DESCRIPTION,
        expirationHours: DEVBRIDGE_CREATE_EXPIRATION_HOURS,
    });
    const after = await inspectTunnel(api, created, nowSec);
    if (after !== "ok") {
        // 终态错误：单次 start 内删除重建 ≤1 次，不进退避重连
        throw new TunnelTerminalError(
            `重建后的新隧道 ${created.tunnelId} 仍不可用（${after === "expired" ? "已过期" : "不存在"}），本轮停止，不再重建`,
        );
    }
    getTunnelLog().info(`[tunnel] devbridge 隧道已就绪: ${created.tunnelId}（${created.name}）`);
    return created;
}

/** ensure 端口（serverPort 对齐：删多余、补缺失）。 */
async function ensurePorts(api: DevBridgeApi, tunnelId: string, serverPort: number): Promise<void> {
    const ports = await api.listPorts(tunnelId);
    for (const port of ports) {
        if (port.port === serverPort) continue;
        try {
            await api.deletePort(tunnelId, port.port);
            getTunnelLog().info(`[tunnel] devbridge 已删除隧道多余端口对象: ${port.port}`);
        } catch (error) {
            getTunnelLog().warn(`[tunnel] devbridge 删除多余端口 ${port.port} 失败（忽略）: ${describeError(error)}`);
        }
    }
    if (!ports.some((port) => port.port === serverPort)) {
        await api.createPort(tunnelId, { port: serverPort, protocol: PORT_PROTOCOL, allowAnonymous: true });
        getTunnelLog().info(`[tunnel] devbridge 端口对象已创建: ${serverPort}（${PORT_PROTOCOL}）→ 127.0.0.1:${serverPort}`);
    }
}

function isDevbridgeReadyToStart(config: DevbridgeProviderConfig): boolean {
    return config.apiKey.trim() !== "";
}

const devbridgeAdapter: SubprocessTunnelAdapter<ConfigSnapshot, DevbridgeRuntimeDeps, PreparedTunnel> = {
    id: "devbridge",
    defaultGuardPath: getDevbridgeHostGuardFile,
    startFailedPrefix: "DevBridge 隧道启动失败",

    isConfigured(): boolean {
        return isDevbridgeReadyToStart(readTunnelProvidersConfig().devbridge);
    },

    sameConfig(a: ConfigSnapshot, b: ConfigSnapshot): boolean {
        return a.apiKey === b.apiKey && a.tunnelName === b.tunnelName;
    },

    async preflight(runtime: DevbridgeRuntimeDeps, isStale: () => boolean): Promise<ConfigSnapshot | null> {
        const config = readTunnelProvidersConfig().devbridge;
        if (!config.apiKey.trim()) {
            throw new Error("请先在扩展设置中填写 DevBridge API Key（在华为云 DevBridge 管理页创建）");
        }
        const cliStatus = await readDevbridgeStatus({
            spawnImpl: runtime.spawnImpl,
            timeoutMs: runtime.versionTimeoutMs,
            homeDir: runtime.homeDir,
            platform: runtime.platform,
        });
        if (isStale()) return null;
        if (!cliStatus.ok) {
            throw new Error(
                `DevBridge CLI 未安装或版本过低（需 ≥0.2，当前探测：${cliStatus.version ?? "不可用"}）：请先安装/升级 DevBridge CLI（官方安装脚本落位 ~/.huawei/bin）后重试`,
            );
        }
        return { apiKey: config.apiKey.trim(), tunnelName: config.tunnelName };
    },

    async beforeSpawn(snapshot: ConfigSnapshot, runtime: DevbridgeRuntimeDeps, serverPort: number): Promise<PreparedTunnel> {
        const api = new DevBridgeApi({ apiKey: snapshot.apiKey, fetchImpl: runtime.fetchImpl, baseUrl: runtime.apiBaseUrl });
        try {
            const tunnel = await ensureTunnel(api, snapshot, (runtime.now ?? Date.now)());
            await ensurePorts(api, tunnel.tunnelId, serverPort);
            return { api, tunnel };
        } catch (error) {
            // 401 / 403 属于永久性 API Key 失效或权限不足，转终态停止重连（避免无限退避刷中继）
            if (error instanceof DevBridgeApiError && error.isAuthError()) {
                throw new TunnelTerminalError(`DevBridge 鉴权失败（HTTP ${error.status ?? error.code}）：${describeError(error)}，请检查 API Key 后重试`);
            }
            throw error;
        }
    },

    buildSpawnSpec(snapshot: ConfigSnapshot, runtime: DevbridgeRuntimeDeps, _serverPort: number, prepared: PreparedTunnel) {
        const homeDir = runtime.homeDir ?? homedir();
        // PATH 前插官方落位目录（~/.huawei/bin），双平台兼顾长期运行的宿主进程
        const env = { ...process.env, PATH: `${join(homeDir, ".huawei", "bin")}${delimiter}${process.env.PATH ?? ""}` };
        const argv = ["devbridge", "host", prepared.tunnel.tunnelId, "--api-key", snapshot.apiKey];
        return {
            argv,
            env,
            processLabel: "devbridge host",
            exitFailLabel: "DevBridge host",
            parseReady(cleanRaw: string): string | null {
                const match = TUNNEL_URL_PATTERN.exec(cleanRaw);
                return match && cleanRaw.includes(READY_MARKER) ? match[1]! : null;
            },
            formatReadyTimeout(timeoutSec: number, tail: string): string {
                return `devbridge host ${timeoutSec}s 未就绪（未见 Ready 行），已终止子进程。日志尾: ${tail}`;
            },
        };
    },

    async afterReady(_snapshot: ConfigSnapshot, _runtime: DevbridgeRuntimeDeps, prepared: PreparedTunnel): Promise<void> {
        // 续期到 720h：失败仅日志，不重试不失败态
        try {
            await prepared.api.renewTunnel(prepared.tunnel.tunnelId, DEVBRIDGE_RENEW_HOURS);
            getTunnelLog().info(`[tunnel] devbridge 隧道已续期至 ${DEVBRIDGE_RENEW_HOURS}h`);
        } catch (error) {
            getTunnelLog().warn(`[tunnel] devbridge 隧道续期失败（忽略，不影响隧道）: ${describeError(error)}`);
        }
    },
};

// 模块级单例（单模块宇宙）。
const service = new SubprocessTunnelService(devbridgeAdapter);

// ─── TunnelProvider 封装（registry 消费）──────────────────────────────

/** DevBridge 隧道 provider：REST 生命周期 + host 子进程状态机全在内，分发层协议无关。 */
export const devbridgeProvider: TunnelProvider = {
    id: "devbridge",
    label: "DevBridge 隧道",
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

/** 测试注入口（fetch/spawn/guard 等依赖注入；传 null 恢复默认）。 */
export function setDevbridgeRuntimeForTests(deps: DevbridgeRuntimeDeps | null): void {
    service.setRuntime(deps);
}
