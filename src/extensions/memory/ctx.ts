import type { ExtensionContext } from "@seedagent/sdk";

let currentCtx: ExtensionContext | undefined;

export function setMemoryContext(ctx: ExtensionContext | undefined): void {
    currentCtx = ctx;
}

export function getMemoryContext(): ExtensionContext {
    if (!currentCtx) {
        throw new Error("[memory] ExtensionContext not initialized (activate(ctx) has not run)");
    }
    return currentCtx;
}
