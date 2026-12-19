import type { ExtensionContext } from "@seedagent/sdk";

let currentCtx: ExtensionContext | undefined;

export function setAcpContext(ctx: ExtensionContext | undefined): void {
    currentCtx = ctx;
}

export function getAcpContext(): ExtensionContext {
    if (!currentCtx) {
        throw new Error("[acp-agents] ExtensionContext not initialized (activate(ctx) has not run)");
    }
    return currentCtx;
}
