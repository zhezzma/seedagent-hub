import {
    CORE_RUNTIME_EXTENSION_NAMES,
    isAgentConfigNotFoundError,
    type ExtensionContext,
} from "@seedagent/sdk";

export { CORE_RUNTIME_EXTENSION_NAMES, isAgentConfigNotFoundError };

let activeCtx: ExtensionContext | undefined;

export function setTeamChatContext(ctx: ExtensionContext | undefined): void {
    activeCtx = ctx;
}

export function getTeamChatContext(): ExtensionContext {
    if (!activeCtx) {
        throw new Error("[team-chat] ExtensionContext not initialized (activate not called yet).");
    }
    return activeCtx;
}

export const SEED_MESSAGE_KIND = "seed.message";

export interface SeedAttributedMessageData {
    role: "user" | "assistant" | "system";
    content: string;
    sender?: { key: string; name: string };
    ts: number;
    meta?: Record<string, unknown>;
}

export function normalizeExtensionId(value: string): string {
    return value.trim().toLowerCase();
}
