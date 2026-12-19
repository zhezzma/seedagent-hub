import { beforeEach, describe, expect, it, vi } from "vitest";
import {
    configureNotifyConfig,
    disableSessionAutoNotify,
    enableSessionAutoNotify,
    readAutoNotifyConfigState,
    removeSessionFromAutoNotify,
    shouldAutoNotifyForTarget,
} from "@/extensions/notify/config.js";

const state: Record<string, any> = {};
const mockWarn = vi.fn();
const updateExtensionConfig = vi.fn((_extensionName: string, updater: (current: Record<string, unknown>) => Record<string, unknown>) => {
    const current = (state.extensions?.notify ?? {}) as Record<string, unknown>;
    const next = updater({ ...current });
    state.extensions = {
        ...(state.extensions ?? {}),
        notify: next,
    };
});

const INVALID_CONFIG_MESSAGE =
    "[notify] Invalid extensions.notify.autoNotifyOnAssistantEnd config; expected { default: boolean, agents: Record<string, boolean>, sessions: Record<string, boolean> }.";

function setAutoNotifyConfig(value: unknown): void {
    state.extensions = {
        notify: {
            autoNotifyOnAssistantEnd: value,
        },
    };
}

describe("notify config", () => {
    beforeEach(() => {
        state.extensions = undefined;
        mockWarn.mockReset();
        updateExtensionConfig.mockClear();
        configureNotifyConfig({
            config: {
                get: () => {
                    const raw = state.extensions?.notify;
                    return raw != null && typeof raw === "object" ? raw : undefined;
                },
                update: (updater) => {
                    updateExtensionConfig("notify", updater);
                    return state.extensions?.notify;
                },
            } as never,
            log: { warn: mockWarn },
        });
    });

    it("readAutoNotifyConfigState 区分 unset / invalid / valid", () => {
        expect(readAutoNotifyConfigState()).toEqual({ status: "unset" });
        expect(shouldAutoNotifyForTarget("session-1", "agent-a")).toBe(false);

        setAutoNotifyConfig({ default: "bad", agents: {}, sessions: { s1: true } });
        expect(readAutoNotifyConfigState()).toEqual({ status: "invalid" });

        const valid = { default: true, agents: { coder: false }, sessions: { s1: true } };
        setAutoNotifyConfig(valid);
        expect(readAutoNotifyConfigState()).toEqual({ status: "valid", config: valid });
    });

    it("支持对象形态归一化", () => {
        setAutoNotifyConfig({
            default: false,
            agents: {
                agentA: true,
                agentB: false,
            },
            sessions: {
                "session-1": true,
                "session-2": false,
            },
        });

        expect(readAutoNotifyConfigState()).toEqual({
            status: "valid",
            config: {
                default: false,
                agents: {
                    agentA: true,
                    agentB: false,
                },
                sessions: {
                    "session-1": true,
                    "session-2": false,
                },
            },
        });
    });

    it("sessions 必须是布尔对象，不兼容旧字符串数组", () => {
        setAutoNotifyConfig({
            default: false,
            agents: {},
            sessions: ["session-1", "session-2"],
        });

        expect(readAutoNotifyConfigState()).toEqual({ status: "invalid" });
        expect(mockWarn).toHaveBeenCalledWith(INVALID_CONFIG_MESSAGE);
    });

    it("session 覆盖优先于 agent 与 default", () => {
        setAutoNotifyConfig({
            default: true,
            agents: {
                coder: true,
            },
            sessions: {
                "session-1": false,
                "session-2": true,
            },
        });

        expect(shouldAutoNotifyForTarget("session-1", "coder")).toBe(false);
        expect(shouldAutoNotifyForTarget("session-2", "coder")).toBe(true);
    });

    it("agent 优先于 default", () => {
        setAutoNotifyConfig({
            default: false,
            agents: {
                writer: true,
            },
            sessions: {},
        });

        expect(shouldAutoNotifyForTarget("session-2", "writer")).toBe(true);
        expect(shouldAutoNotifyForTarget("session-2", "reviewer")).toBe(false);
    });

    it("sessions 非布尔对象时 warn 并返回 invalid", () => {
        setAutoNotifyConfig({
            default: false,
            agents: {},
            sessions: ["session-1", 2],
        });

        expect(readAutoNotifyConfigState()).toEqual({ status: "invalid" });
        expect(mockWarn).toHaveBeenCalledWith(INVALID_CONFIG_MESSAGE);
    });

    it("sessions 对象值非 boolean 时 warn 并返回 invalid", () => {
        setAutoNotifyConfig({
            default: false,
            agents: {},
            sessions: { "session-1": "yes" },
        });

        expect(readAutoNotifyConfigState()).toEqual({ status: "invalid" });
        expect(mockWarn).toHaveBeenCalledWith(INVALID_CONFIG_MESSAGE);
    });

    it("额外顶层字段时 warn 并返回 invalid", () => {
        setAutoNotifyConfig({
            default: false,
            agents: {},
            sessions: {},
            extra: true,
        });

        expect(readAutoNotifyConfigState()).toEqual({ status: "invalid" });
        expect(mockWarn).toHaveBeenCalledWith(INVALID_CONFIG_MESSAGE);
        expect(mockWarn).toHaveBeenCalledTimes(1);
    });

    it("enableSessionAutoNotify 写入 true 覆盖，并保留已有 default/agents", () => {
        setAutoNotifyConfig({
            default: true,
            agents: { writer: false },
            sessions: { "session-1": false },
        });

        expect(enableSessionAutoNotify("session-2")).toBe("updated");
        expect(state.extensions.notify.autoNotifyOnAssistantEnd).toEqual({
            default: true,
            agents: { writer: false },
            sessions: { "session-1": false, "session-2": true },
        });
        expect(updateExtensionConfig).toHaveBeenCalledTimes(1);

        expect(enableSessionAutoNotify("session-2")).toBe("unchanged");
        expect(updateExtensionConfig).toHaveBeenCalledTimes(1);

        expect(enableSessionAutoNotify("session-1")).toBe("updated");
        expect(state.extensions.notify.autoNotifyOnAssistantEnd.sessions["session-1"]).toBe(true);
        expect(updateExtensionConfig).toHaveBeenCalledTimes(2);
    });

    it("disableSessionAutoNotify 写入 false 覆盖，并阻止回退到 agent/default", () => {
        setAutoNotifyConfig({
            default: false,
            agents: { coder: true, writer: false },
            sessions: { "session-1": true },
        });

        expect(shouldAutoNotifyForTarget("session-1", "writer")).toBe(true);
        expect(disableSessionAutoNotify("session-1")).toBe("updated");
        expect(state.extensions.notify.autoNotifyOnAssistantEnd).toEqual({
            default: false,
            agents: { coder: true, writer: false },
            sessions: { "session-1": false },
        });
        expect(shouldAutoNotifyForTarget("session-1", "coder")).toBe(false);
        expect(shouldAutoNotifyForTarget("session-1", "writer")).toBe(false);

        expect(disableSessionAutoNotify("session-1")).toBe("unchanged");
        expect(updateExtensionConfig).toHaveBeenCalledTimes(1);
    });

    it("removeSessionFromAutoNotify 删除 session 覆盖", () => {
        setAutoNotifyConfig({
            default: true,
            agents: { writer: false },
            sessions: { "session-1": true, "session-2": false },
        });

        expect(removeSessionFromAutoNotify("session-1")).toBe("updated");
        expect(state.extensions.notify.autoNotifyOnAssistantEnd).toEqual({
            default: true,
            agents: { writer: false },
            sessions: { "session-2": false },
        });
        expect(updateExtensionConfig).toHaveBeenCalledTimes(1);

        expect(removeSessionFromAutoNotify("missing-session")).toBe("unchanged");
        expect(updateExtensionConfig).toHaveBeenCalledTimes(1);
    });

    it("缺失配置时 enableSessionAutoNotify 可按默认配置创建 sessions", () => {
        expect(enableSessionAutoNotify("session-1")).toBe("updated");

        expect(state.extensions.notify.autoNotifyOnAssistantEnd).toEqual({
            default: false,
            agents: {},
            sessions: { "session-1": true },
        });
        expect(updateExtensionConfig).toHaveBeenCalledTimes(1);
    });

    it("非法配置时 session helper 返回 invalid_config 且不做破坏性写回", () => {
        setAutoNotifyConfig({
            default: false,
            agents: {},
            sessions: { "session-1": true },
            extra: true,
        });

        expect(enableSessionAutoNotify("session-2")).toBe("invalid_config");
        expect(disableSessionAutoNotify("session-1")).toBe("invalid_config");

        expect(state.extensions.notify.autoNotifyOnAssistantEnd).toEqual({
            default: false,
            agents: {},
            sessions: { "session-1": true },
            extra: true,
        });
        expect(updateExtensionConfig).not.toHaveBeenCalled();
        expect(mockWarn).toHaveBeenCalledWith(INVALID_CONFIG_MESSAGE);
    });
});
