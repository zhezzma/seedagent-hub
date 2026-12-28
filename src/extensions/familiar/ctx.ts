/**
 * familiar 扩展上下文持有者（由 activate(ctx) 注入）。
 */
import { decodeSessionId, type ExtensionContext } from "@seedagent/sdk";
import { FAMILIAR_AGENT_ID, FAMILIAR_EXTENSION_ID, type FamiliarConfig } from "./types.js";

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

/** Single owner check for the extension's dedicated Agent. */
export function dedicatedAgentExists(ctx: ExtensionContext): boolean {
    if (!ctx.agents.has(FAMILIAR_AGENT_ID)) return false;
    const agent = ctx.agents.load(FAMILIAR_AGENT_ID);
    return agent.managedBy === FAMILIAR_EXTENSION_ID;
}

export function isDedicatedFamiliarBinding(cfg: FamiliarConfig, ctx: ExtensionContext): boolean {
    return cfg.boundAgentId === FAMILIAR_AGENT_ID && decodeSessionId(cfg.sessionId)?.agentId === FAMILIAR_AGENT_ID && dedicatedAgentExists(ctx);
}