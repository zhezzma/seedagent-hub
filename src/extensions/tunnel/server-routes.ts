/**
 * tunnel 扩展的 HTTP 端点（多 provider 分发层，协议无关）：
 *   GET  /state        → {serverPort, lanIps, providers: Record<id, TunnelStateEx>}
 *   POST /share-token  → {shareToken}（按需获取，Cache-Control: no-store，不随 3s 轮询暴露）
 *   POST /start/:id    → 一键拉起指定 provider（含各自预热；失败 502 带原因）
 *   POST /stop/:id     → 停止指定 provider（幂等）
 *   未知 id → 404
 * 挂载约定路径 /api/extensions/tunnel/*（客户端 TunnelPanel 消费）。
 *
 * 分发层不感知任何 provider 细节：状态聚合、in-flight 去重、退避重连、预热
 * 全在各 provider 内部（providers/*.ts），本文件只做查表分发、必填令牌校验与
 * 错误映射（设计反目标：provider 逻辑泄漏进 routes 层即失败）。
 *
 * 局域网直连始终可用（内嵌服务端本就监听全部网卡，无需开关）：/state 常驻下发本机
 * 真实局域网地址（lan-ip.ts 识别，过滤虚拟网卡），面板直接展示直连二维码。
 */
import { Hono, type Context } from "hono";
import { fail, reply } from "@seedagent/sdk";
import { providerRegistry } from "./registry.js";
import type { TunnelProvider, TunnelState } from "./tunnel-provider.js";
import { getRealLanIps } from "./lan-ip.js";
import { resolveLocalServerPort } from "./local-port.js";
import { getTunnelLog, requireTunnelBearerToken } from "./runtime.js";

export { requireTunnelBearerToken };

/** /state 与 start/stop 响应的单 provider 状态形状。 */
export interface TunnelStateEx extends TunnelState {
    /** 该 provider 凭据是否齐备（未配置时面板置灰） */
    configured: boolean;
    /** 展示名（面板行名 / 表单 tab 标题） */
    label: string;
}

function findProvider(id: string): TunnelProvider | undefined {
    return providerRegistry.find((provider) => provider.id === id);
}

/** 状态快照附加 configured/label（/state 聚合与 start/stop 响应共用同一形状）。 */
function toStateEx(provider: TunnelProvider): TunnelStateEx {
    return { ...provider.getState(), configured: provider.isConfigured(), label: provider.label };
}

const LAN_IP_CACHE_TTL_MS = 10_000;

export function createTunnelRoutes(): Hono {
    const app = new Hono();
    let lanIpCache: { ips: string[]; expiresAt: number } | null = null;
    let lanIpInflight: Promise<string[]> | null = null;

    async function getCachedLanIps(): Promise<string[]> {
        const now = Date.now();
        if (lanIpCache && now < lanIpCache.expiresAt) {
            return lanIpCache.ips;
        }
        if (!lanIpInflight) {
            lanIpInflight = getRealLanIps()
                .then((ips) => {
                    lanIpCache = { ips, expiresAt: Date.now() + LAN_IP_CACHE_TTL_MS };
                    return ips;
                })
                .finally(() => {
                    lanIpInflight = null;
                });
        }
        return lanIpInflight;
    }

    // 一键拉起指定 provider（幂等；provider 内部含预热与 in-flight 去重，
    // 前置缺失/预热失败以 reject 带出指引 → 502）
    app.post("/start/:id", async (c: Context) => {
        const id = c.req.param("id")!;
        const provider = findProvider(id);
        if (!provider) return fail(c, `未知隧道 provider: ${id}`, 404);
        // 前置必填令牌校验：所有 provider 公网暴露共用的安全边界，未配置 BEARER_TOKEN 时拒绝启动
        try {
            requireTunnelBearerToken();
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            getTunnelLog().error(`[tunnel] 拒绝启动 ${id}：${message}`);
            return fail(c, message, 500);
        }
        try {
            const state = await provider.start();
            return reply(c, { ...state, configured: provider.isConfigured(), label: provider.label });
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            getTunnelLog().warn(`[tunnel] ${id} start failed: ${message}`);
            return fail(c, message, 502);
        }
    });

    // 停止指定 provider（幂等）：断开连接/收尸子进程，远端监听随之自动释放
    app.post("/stop/:id", (c: Context) => {
        const id = c.req.param("id")!;
        const provider = findProvider(id);
        if (!provider) return fail(c, `未知隧道 provider: ${id}`, 404);
        return reply(c, { ...provider.stop(), configured: provider.isConfigured(), label: provider.label });
    });

    // 按需获取分享令牌（供二维码与复制链接使用；与 3s 轮询 /state 隔离，禁止缓存）
    app.post("/share-token", (c: Context) => {
        c.header("Cache-Control", "no-store");
        try {
            return reply(c, {
                // 服务端受鉴权端点下发已配置的非空分享令牌，客户端不向扩展裸露明文 token
                shareToken: requireTunnelBearerToken(),
            });
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            getTunnelLog().error(`[tunnel] 拒绝下发 shareToken：${message}`);
            return fail(c, message, 500);
        }
    });

    // 查询全部 provider 状态 + 配置完整性 + 局域网地址（面板轮询）
    app.get("/state", async (c: Context) => {
        const providers: Record<string, TunnelStateEx> = {};
        for (const provider of providerRegistry) {
            providers[provider.id] = toStateEx(provider);
        }
        // /state 是面板 3s 轮询的生命线：IP 识别极端失败（如 fd 耗尽导致 createSocket 同步抛）
        // 也不得把端点变 500，兜底空列表（面板退化为「未检测到局域网地址」提示）
        let lanIps: string[] = [];
        try {
            lanIps = await getCachedLanIps();
        } catch (error) {
            // 附带 stack：持续性故障（如 fd 耗尽）需要根因定位信息，不能只有 message
            getTunnelLog().warn(`[tunnel] 局域网地址识别失败: ${error instanceof Error ? error.stack ?? error.message : String(error)}`);
        }
        return reply(c, {
            serverPort: resolveLocalServerPort(),
            // 局域网直连始终可用：常驻下发真实局域网地址（面板生成直连二维码）
            lanIps,
            providers,
        });
    });

    return app;
}
