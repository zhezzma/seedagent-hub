import type { ExtensionContext } from "@seedagent/sdk";
import { ChannelWechatError } from "./types.js";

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

/** A fresh outbound operation must not use cached secrets after the host key becomes unavailable. */
export function assertWechatCredentialsReady(): void {
    try { getWechatContext().host.credentials.assertReady(); }
    catch { throw new ChannelWechatError(503, "Credential storage is locked or unreadable"); }
}
