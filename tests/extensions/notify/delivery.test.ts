import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
    buildAutoNotifyPayload,
    buildPendingInteractionPayload,
    configureNotifyDelivery,
    sendAutoNotify,
} from "@/extensions/notify/delivery.js";

const wsBroadcastMock = vi.fn();

beforeEach(() => {
    configureNotifyDelivery({
        events: { broadcastNotification: wsBroadcastMock },
        contracts: {
            getInteractiveTools: async () => ({
                ask_question: "问题",
                show_questionnaire: "问卷",
            }),
        },
    });
});

afterEach(() => {
    wsBroadcastMock.mockReset();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
});

describe("notify delivery", () => {
    it("buildAutoNotifyPayload 生成默认通知载荷（agent 显示名 + 任务行）", () => {
        expect(buildAutoNotifyPayload("墨渊", "修复登录 bug", "session-1")).toEqual({
            title: "墨渊 回复完成",
            message: "任务: 修复登录 bug",
            sessionId: "session-1",
            type: "info",
        });
        expect(buildAutoNotifyPayload("墨渊", undefined, "session-1")).toEqual({
            title: "墨渊 回复完成",
            message: "任务: 未命名会话",
            sessionId: "session-1",
            type: "info",
        });
    });

    it("buildPendingInteractionPayload 按 toolName 映射前缀并携带问题文本", async () => {
        await expect(buildPendingInteractionPayload("墨渊", "ask_question", "采用哪个方案？", "session-1", "agent-1")).resolves.toEqual({
            title: "墨渊 等待你的回答",
            message: "问题: 采用哪个方案？",
            sessionId: "session-1",
            type: "info",
        });
        await expect(buildPendingInteractionPayload("墨渊", "show_questionnaire", "部署配置确认", undefined, "agent-1")).resolves.toEqual({
            title: "墨渊 等待你的回答",
            message: "问卷: 部署配置确认",
            type: "info",
        });
    });

    it("buildPendingInteractionPayload 超长问题截断到 80 字符", async () => {
        const longQuestion = "长".repeat(120);
        const payload = await buildPendingInteractionPayload("墨渊", "ask_question", longQuestion, "session-1", "agent-1");
        expect(payload.message).toBe(`问题: ${"长".repeat(79)}…`);
        expect((await buildPendingInteractionPayload("墨渊", "ask_question", "短".repeat(80), undefined, "agent-1")).message)
            .toBe(`问题: ${"短".repeat(80)}`);
    });

    it("buildPendingInteractionPayload 缺 promptText 或未知 toolName 时回退兜底文案", async () => {
        expect((await buildPendingInteractionPayload("墨渊", "ask_question", undefined, "session-1", "agent-1")).message).toBe("问题: （打开面板查看）");
        expect((await buildPendingInteractionPayload("墨渊", "unknown_tool", "文本", undefined, "agent-1")).message).toBe("问题: 文本");
    });

    it("sendAutoNotify 经核心广播契约直推 notification（不走 loopback fetch）", async () => {
        const mockFetch = vi.fn();
        vi.stubGlobal("fetch", mockFetch);
        const payload = buildAutoNotifyPayload("墨渊", "修复登录 bug", "session-1");

        await sendAutoNotify(payload);

        expect(mockFetch).not.toHaveBeenCalled();
        expect(wsBroadcastMock).toHaveBeenCalledTimes(1);
        expect(wsBroadcastMock).toHaveBeenCalledWith({
            title: "墨渊 回复完成",
            message: "任务: 修复登录 bug",
            sessionId: "session-1",
            type: "info",
        });
    });

    it("sendAutoNotify 在核心广播器抛错时向外传播供调用方降级记录", async () => {
        wsBroadcastMock.mockImplementationOnce(() => {
            throw new Error("ws broadcast error");
        });
        const payload = buildAutoNotifyPayload("墨渊", "修复登录 bug");

        await expect(sendAutoNotify(payload)).rejects.toThrow("ws broadcast error");
    });
});
