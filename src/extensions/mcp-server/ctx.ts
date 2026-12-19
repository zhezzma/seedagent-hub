import type { ExtensionContext } from "@seedagent/sdk";

let currentCtx: ExtensionContext | undefined;

export function setMcpServerContext(ctx: ExtensionContext | undefined): void {
    currentCtx = ctx;
}

export function getMcpServerContext(): ExtensionContext {
    if (!currentCtx) {
        throw new Error("[mcp-server] ExtensionContext not initialized (activate(ctx) has not run)");
    }
    return currentCtx;
}

export function stripWin32ExtendedPrefix(p: string): string {
    return p.replace(/^\\\\\?\\UNC\\/i, "\\\\").replace(/^\\\\\?\\/, "");
}
