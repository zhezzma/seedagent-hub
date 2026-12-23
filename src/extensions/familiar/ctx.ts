/**
 * familiar 扩展上下文持有者（由 activate(ctx) 注入）。
 */
import type { ExtensionContext } from "@seedagent/sdk";

let activeCtx: ExtensionContext | undefined;

export function setFamiliarContext(ctx: ExtensionContext | undefined): void {
    activeCtx = ctx;
}

export function getFamiliarContext(): ExtensionContext {
    if (!activeCtx) {
        throw new Error("[familiar] ExtensionContext not initialized (activate not called yet).");
    }
    return activeCtx;
}

export function peekFamiliarContext(): ExtensionContext | undefined {
    return activeCtx;
}
