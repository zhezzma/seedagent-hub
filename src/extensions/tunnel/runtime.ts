/**
 * tunnel 扩展运行时上下文桥：由 activate(ctx) 注入单个 ExtensionContext，
 * 供 config / local-port / process-guard / installers / providers 消费。
 */
import { dirname } from "node:path";
import type { ExtensionContext, ExtensionLogger } from "@seedagent/sdk";
import { configureVendorInstall } from "../../shared/vendor-install.js";

const fallbackLog: ExtensionLogger = {
    debug: (m) => console.debug(m),
    info: (m) => console.info(m),
    warn: (m) => console.warn(m),
    error: (m) => console.error(m),
};

let activeCtx: ExtensionContext | undefined;

export function configureTunnelRuntime(ctx: ExtensionContext | undefined): void {
    activeCtx = ctx;
    if (ctx) {
        configureVendorInstall({
            vendorRoot: dirname(ctx.paths.vendorDir()),
            warn: (msg) => ctx.log.warn(msg),
        });
    }
}

export function getTunnelCtx(): ExtensionContext | undefined {
    return activeCtx;
}

export function requireTunnelCtx(): ExtensionContext {
    if (!activeCtx) {
        throw new Error("[tunnel] ExtensionContext not configured — activate(ctx) must run first");
    }
    return activeCtx;
}

export function getTunnelLog(): ExtensionLogger {
    return activeCtx?.log ?? fallbackLog;
}

export function tunnelVendorDir(sub?: string): string {
    return requireTunnelCtx().paths.vendorDir(sub);
}

export function getTunnelServerPort(): number {
    return activeCtx ? activeCtx.config.host().serverPort : Number(process.env.PORT || 3000);
}

export function isHostShuttingDown(): boolean {
    return activeCtx?.host.isShuttingDown() ?? false;
}

/** Refuse a new cached-credential connection when host protection is locked. */
export function assertTunnelCredentialsReady(): void {
    try { requireTunnelCtx().host.credentials.assertReady(); }
    catch { throw new Error("Credential storage is locked or unreadable"); }
}
