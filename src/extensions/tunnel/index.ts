/**
 * tunnel 扩展入口（SeedAgent Extension Hub v16）。
 */
import { defineExtension } from "@earendil-works/pi-durable";
import type {
    ExtensionActivation,
    ExtensionContext,
    PublicEndpointInfo,
} from "@seedagent/sdk";
import { readTunnelProvidersConfig, type TunnelProvidersConfig } from "./config.js";
import { providerRegistry } from "./registry.js";
import { configureTunnelRuntime } from "./runtime.js";
import { createTunnelRoutes, requireTunnelBearerToken } from "./server-routes.js";
import { createTunnelSettingsRoutes } from "./settings-routes.js";

function listPublicEndpoints(): PublicEndpointInfo[] {
    const endpoints: PublicEndpointInfo[] = [];
    for (const provider of providerRegistry) {
        const state = provider.getState();
        if (state.status !== "ready" || !state.url) continue;
        endpoints.push({
            id: provider.id,
            label: provider.label,
            url: state.url,
            protocol: state.url.toLowerCase().startsWith("https://") ? "https" : "http",
            ...(provider.trustsProxyHeaders?.length ? { trustsProxyHeaders: provider.trustsProxyHeaders } : {}),
        });
    }
    return endpoints;
}

export function activate(ctx: ExtensionContext): ExtensionActivation {
    configureTunnelRuntime(ctx);
    ctx.onDispose(() => {
        for (const provider of providerRegistry) {
            try {
                provider.stop();
            } catch (error) {
                ctx.log.warn(`[tunnel] ${provider.id} stop 失败（忽略，继续其余 provider）: ${error instanceof Error ? error.message : String(error)}`);
            }
        }
    });

    return {
        extension: defineExtension({ name: "tunnel" }),
        contributions: {
            publicEndpoints: listPublicEndpoints,
        },
        server: {
            mountRoutes: (app, basePath) => {
                app.route(basePath, createTunnelRoutes());
                app.route(basePath, createTunnelSettingsRoutes());
            },
            onStart: async () => {
                let config: TunnelProvidersConfig;
                try {
                    config = readTunnelProvidersConfig();
                } catch (error) {
                    ctx.log.warn(`[tunnel] 读取隧道配置失败，跳过本轮 autostart: ${error instanceof Error ? error.message : String(error)}`);
                    return;
                }
                for (const provider of providerRegistry) {
                    const slice = config[provider.id as keyof TunnelProvidersConfig];
                    if (!slice?.autostart) continue;
                    if (!provider.isConfigured()) {
                        ctx.log.warn(`[tunnel] ${provider.id} autostart 已启用但配置不完整，本次启动跳过自动连接（请在扩展设置补全凭据）`);
                        continue;
                    }
                    try {
                        requireTunnelBearerToken();
                    } catch (error) {
                        const message = error instanceof Error ? error.message : String(error);
                        ctx.log.error(`[tunnel] ${provider.id} autostart 已拒绝：${message}`);
                        continue;
                    }
                    ctx.log.info(`[tunnel] ${provider.id} autostart: 初始化并连接远程隧道 on server start`);
                    void provider.start().catch((error) => {
                        ctx.log.warn(`[tunnel] ${provider.id} autostart failed: ${error instanceof Error ? error.message : String(error)}`);
                    });
                }
            },
            onStop: async () => {
                for (const provider of providerRegistry) {
                    try {
                        provider.stop();
                    } catch (error) {
                        ctx.log.warn(`[tunnel] ${provider.id} stop 失败（忽略，继续其余 provider）: ${error instanceof Error ? error.message : String(error)}`);
                    }
                }
            },
        },
    };
}
