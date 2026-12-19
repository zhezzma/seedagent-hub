/**
 * tiered-toggle-config.ts — 扩展「sessions > agents > default」三层布尔开关配置工具。
 *
 * 复用于 notify（extensions.notify.autoNotifyOnAssistantEnd，缺省关）与
 * reply-prediction（extensions["reply-prediction"].enabled，缺省开）等需要
 * 全局默认 + agent 覆盖 + session 覆盖三层布尔开关的扩展。
 */
import type { ExtensionConfigDomain, ExtensionLogger } from "@seedagent/sdk";

export interface TieredToggleConfig {
    default: boolean;
    agents: Record<string, boolean>;
    sessions: Record<string, boolean>;
}

export type TieredToggleMutationResult = "updated" | "unchanged" | "invalid_config";

export type TieredToggleConfigState =
    | { status: "unset" }
    | { status: "invalid" }
    | { status: "valid"; config: TieredToggleConfig };

export interface TieredToggleConfigOptions {
    /** 扩展 ID（如 "notify" / "reply-prediction"）。 */
    readonly extensionId: string;
    /** 扩展配置对象上的字段名（如 "autoNotifyOnAssistantEnd" / "enabled"）。 */
    readonly fieldName: string;
    /** 配置缺失时的默认开关值（notify=false，reply-prediction=true）。 */
    readonly defaultEnabled: boolean;
    /** 非法配置告警文案。 */
    readonly invalidMessage: string;
    readonly config?: Pick<ExtensionConfigDomain, "get" | "update">;
    readonly log?: Pick<ExtensionLogger, "warn">;
}

export interface TieredToggleConfigStore {
    readState(): TieredToggleConfigState;
    /** 仅合法配置返回配置对象；缺失（unset）或非法（invalid）均返回 null。 */
    read(): TieredToggleConfig | null;
    /** 合法返回配置对象；缺失返回 `{ default: defaultEnabled, agents: {}, sessions: {} }`；非法返回 null。 */
    readOrDefault(): TieredToggleConfig | null;
    write(nextConfig: TieredToggleConfig): void;
    /** sessions > agents > default 三层判定；非法配置拒绝开启（返回 false）。 */
    isEnabledForTarget(sessionId?: string | null, agentId?: string | null): boolean;
    enableSession(sessionId: string): TieredToggleMutationResult;
    disableSession(sessionId: string): TieredToggleMutationResult;
    removeSession(sessionId: string): TieredToggleMutationResult;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
    if (typeof value !== "object" || value === null) {
        return false;
    }

    const prototype = Object.getPrototypeOf(value);
    return prototype === Object.prototype || prototype === null;
}

function hasOnlyExpectedTopLevelKeys(config: Record<string, unknown>): boolean {
    const keys = Object.keys(config);
    return keys.every((key) => key === "default" || key === "agents" || key === "sessions");
}

function readBooleanRecord(value: unknown): Record<string, boolean> | null {
    if (!isPlainObject(value)) {
        return null;
    }

    const out: Record<string, boolean> = {};
    for (const [key, enabled] of Object.entries(value)) {
        if (typeof enabled !== "boolean") {
            return null;
        }
        out[key] = enabled;
    }
    return out;
}

function getSessionOverride(config: TieredToggleConfig | null, sessionId: string): boolean | undefined {
    if (!config || !Object.hasOwn(config.sessions, sessionId)) {
        return undefined;
    }
    return config.sessions[sessionId];
}

export function createTieredToggleConfig(options: TieredToggleConfigOptions): TieredToggleConfigStore {
    const { extensionId, fieldName, defaultEnabled, invalidMessage, config: configApi, log } = options;
    let lastWarnedInvalidConfig: unknown;

    function warnInvalidConfig(rawConfig: unknown): void {
        if (lastWarnedInvalidConfig !== rawConfig) {
            (log?.warn ?? console.warn)(invalidMessage);
            lastWarnedInvalidConfig = rawConfig;
        }
    }

    function getRawConfig(): unknown {
        if (!configApi) return undefined;
        return configApi.get<Record<string, unknown>>()?.[fieldName];
    }

    function buildConfigWithSessions(
        current: TieredToggleConfig | null,
        sessions: Record<string, boolean>,
    ): TieredToggleConfig {
        return {
            default: current?.default ?? defaultEnabled,
            agents: { ...(current?.agents ?? {}) },
            sessions,
        };
    }

    function readState(): TieredToggleConfigState {
        const rawConfig = getRawConfig();
        if (rawConfig === undefined) {
            lastWarnedInvalidConfig = undefined;
            return { status: "unset" };
        }

        if (
            !isPlainObject(rawConfig)
            || !hasOnlyExpectedTopLevelKeys(rawConfig)
            || typeof rawConfig.default !== "boolean"
        ) {
            warnInvalidConfig(rawConfig);
            return { status: "invalid" };
        }

        const agents = readBooleanRecord(rawConfig.agents);
        const sessions = readBooleanRecord(rawConfig.sessions);
        if (!agents || !sessions) {
            warnInvalidConfig(rawConfig);
            return { status: "invalid" };
        }

        lastWarnedInvalidConfig = undefined;
        return {
            status: "valid",
            config: {
                default: rawConfig.default,
                agents,
                sessions,
            },
        };
    }

    function read(): TieredToggleConfig | null {
        const state = readState();
        return state.status === "valid" ? state.config : null;
    }

    function readOrDefault(): TieredToggleConfig | null {
        const state = readState();
        if (state.status === "valid") return state.config;
        if (state.status === "unset") return { default: defaultEnabled, agents: {}, sessions: {} };
        return null;
    }

    function write(nextConfig: TieredToggleConfig): void {
        if (!configApi) throw new Error("[" + extensionId + "] tiered-toggle-config missing ctx.config");
        configApi.update((currentExtensionConfig) => ({
            ...currentExtensionConfig,
            [fieldName]: nextConfig,
        }));
    }

    function isEnabledForTarget(sessionId?: string | null, agentId?: string | null): boolean {
        const state = readState();
        if (state.status === "invalid") {
            return false;
        }
        if (state.status === "unset") {
            return defaultEnabled;
        }

        const config = state.config;
        if (sessionId && Object.hasOwn(config.sessions, sessionId)) {
            return config.sessions[sessionId];
        }

        if (agentId && Object.hasOwn(config.agents, agentId)) {
            return config.agents[agentId];
        }

        return config.default;
    }

    function setSessionOverride(sessionId: string, enabled: boolean): TieredToggleMutationResult {
        const state = readState();
        if (state.status === "invalid") {
            return "invalid_config";
        }

        const current = state.status === "valid" ? state.config : null;
        if (getSessionOverride(current, sessionId) === enabled) {
            return "unchanged";
        }

        write(buildConfigWithSessions(current, {
            ...(current?.sessions ?? {}),
            [sessionId]: enabled,
        }));
        return "updated";
    }

    function removeSession(sessionId: string): TieredToggleMutationResult {
        const state = readState();
        if (state.status === "invalid") {
            return "invalid_config";
        }

        const current = state.status === "valid" ? state.config : null;
        if (getSessionOverride(current, sessionId) === undefined) {
            return "unchanged";
        }

        const { [sessionId]: _removed, ...sessions } = current?.sessions ?? {};
        write(buildConfigWithSessions(current, sessions));
        return "updated";
    }

    return {
        readState,
        read,
        readOrDefault,
        write,
        isEnabledForTarget,
        enableSession: (sessionId) => setSessionOverride(sessionId, true),
        disableSession: (sessionId) => setSessionOverride(sessionId, false),
        removeSession,
    };
}
