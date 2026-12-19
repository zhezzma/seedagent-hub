import type { ExtensionContext } from "@seedagent/sdk";

let currentCtx: ExtensionContext | undefined;

export function setWechatContext(ctx: ExtensionContext | undefined): void {
    currentCtx = ctx;
}

export function getWechatContext(): ExtensionContext {
    if (!currentCtx) {
        throw new Error("[channel-wechat] ExtensionContext not initialized (activate(ctx) has not run)");
    }
    return currentCtx;
}
