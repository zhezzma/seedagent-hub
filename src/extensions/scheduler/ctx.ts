import type { ExtensionContext } from "@seedagent/sdk";

let currentCtx: ExtensionContext | undefined;

export function setSchedulerContext(ctx: ExtensionContext | undefined): void {
    currentCtx = ctx;
}

export function getSchedulerContext(): ExtensionContext {
    if (!currentCtx) {
        throw new Error("[scheduler] ExtensionContext not initialized (activate(ctx) has not run)");
    }
    return currentCtx;
}

export function tryGetSchedulerContext(): ExtensionContext | undefined {
    return currentCtx;
}
