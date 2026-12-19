import {
    CORE_RUNTIME_EXTENSION_NAMES,
    isAgentConfigNotFoundError,
    type ExtensionContext,
} from "@seedagent/sdk";

export { CORE_RUNTIME_EXTENSION_NAMES, isAgentConfigNotFoundError };

let activeCtx: ExtensionContext | undefined;

export function setSubagentContext(ctx: ExtensionContext | undefined): void {
    activeCtx = ctx;
}

export function getSubagentContext(): ExtensionContext {
    if (!activeCtx) {
        throw new Error("[subagents] ExtensionContext not initialized (activate not called yet).");
    }
    return activeCtx;
}

export const EXTENSION_EVENT_PREFIX = "ext.";

export function normalizeExtensionId(value: string): string {
    return value.trim().toLowerCase();
}

export function normalizeExtensionIdSet(values: readonly unknown[] = []): Set<string> {
    return new Set(
        values
            .filter((value): value is string => typeof value === "string")
            .map(normalizeExtensionId)
            .filter(Boolean),
    );
}

const ABORT_ERROR_TEXT_RE = /(?:operation|request) (?:was )?aborted|\bAbortError\b|^aborted$/i;

export function normalizeAbortedAssistantMessage<T>(msg: T): T {
    if (!msg || typeof msg !== "object") return msg;
    const rec = msg as Record<string, unknown>;
    if (rec.role === "assistant" && rec.stopReason === "error" && typeof rec.errorMessage === "string" && ABORT_ERROR_TEXT_RE.test(rec.errorMessage.trim())) {
        return { ...rec, stopReason: "aborted" } as T;
    }
    return msg;
}
