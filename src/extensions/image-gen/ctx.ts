import type { ExtensionContext } from "@seedagent/sdk";

let currentCtx: ExtensionContext | undefined;

export function setImageGenContext(ctx: ExtensionContext | undefined): void {
    currentCtx = ctx;
}

export function getImageGenContext(): ExtensionContext {
    if (!currentCtx) {
        throw new Error("[image-gen] ExtensionContext not initialized (activate(ctx) has not run)");
    }
    return currentCtx;
}
