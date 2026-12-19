import type { ExtensionConfigDomain, ExtensionLogger } from "@seedagent/sdk";
import {
    createTieredToggleConfig,
    type TieredToggleConfig,
    type TieredToggleConfigState,
    type TieredToggleConfigStore,
    type TieredToggleMutationResult,
} from "../../shared/tiered-toggle-config.js";

const INVALID_CONFIG_MESSAGE =
    "[notify] Invalid extensions.notify.autoNotifyOnAssistantEnd config; expected { default: boolean, agents: Record<string, boolean>, sessions: Record<string, boolean> }.";

export type AutoNotifyOnAssistantEndConfig = TieredToggleConfig;
export type SessionAutoNotifyMutationResult = TieredToggleMutationResult;
export type AutoNotifyConfigState = TieredToggleConfigState;

let autoNotifyToggle: TieredToggleConfigStore | undefined;

export function configureNotifyConfig(opts: {
    config: Pick<ExtensionConfigDomain, "get" | "update">;
    log?: Pick<ExtensionLogger, "warn">;
}): void {
    autoNotifyToggle = createTieredToggleConfig({
        extensionId: "notify",
        fieldName: "autoNotifyOnAssistantEnd",
        defaultEnabled: false,
        invalidMessage: INVALID_CONFIG_MESSAGE,
        config: opts.config,
        log: opts.log,
    });
}

function requireToggle(): TieredToggleConfigStore {
    if (!autoNotifyToggle) {
        autoNotifyToggle = createTieredToggleConfig({
            extensionId: "notify",
            fieldName: "autoNotifyOnAssistantEnd",
            defaultEnabled: false,
            invalidMessage: INVALID_CONFIG_MESSAGE,
        });
    }
    return autoNotifyToggle;
}

export function readAutoNotifyConfigState(): AutoNotifyConfigState {
    return requireToggle().readState();
}

export function writeAutoNotifyConfig(nextConfig: AutoNotifyOnAssistantEndConfig): void {
    requireToggle().write(nextConfig);
}

export function shouldAutoNotifyForTarget(sessionId?: string | null, agentId?: string | null): boolean {
    return requireToggle().isEnabledForTarget(sessionId, agentId);
}

export function enableSessionAutoNotify(sessionId: string): SessionAutoNotifyMutationResult {
    return requireToggle().enableSession(sessionId);
}

export function disableSessionAutoNotify(sessionId: string): SessionAutoNotifyMutationResult {
    return requireToggle().disableSession(sessionId);
}

export function removeSessionFromAutoNotify(sessionId: string): SessionAutoNotifyMutationResult {
    return requireToggle().removeSession(sessionId);
}
