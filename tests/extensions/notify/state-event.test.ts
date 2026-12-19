import { beforeEach, describe, expect, it, vi } from "vitest";

const state = {
    shouldAutoNotifyForTarget: vi.fn(() => true),
    emitted: [] as Array<{ sessionId: string; event: string; data: unknown }>,
};

vi.mock("@/extensions/notify/config.js", () => ({
    shouldAutoNotifyForTarget: (sid?: string | null, aid?: string | null) => state.shouldAutoNotifyForTarget(sid, aid),
}));

import {
    configureNotifyStateEvents,
    emitNotifyStateEvent,
    NOTIFY_STATE_EVENT,
    notifyStateEventSource,
} from "@/extensions/notify/state-event.js";

describe("notify 快照线", () => {
    beforeEach(() => {
        state.emitted.length = 0;
        state.shouldAutoNotifyForTarget.mockReturnValue(true);
        configureNotifyStateEvents({
            emit: (sessionId, event, data) => {
                state.emitted.push({ sessionId, event, data });
            },
        });
    });

    it("notifyStateEventSource.snapshot 携带会话开关现态", async () => {
        const events = await notifyStateEventSource.snapshot("agent-a", "sess-1");
        expect(events).toEqual([{ event: NOTIFY_STATE_EVENT, data: { sessionId: "sess-1", enabled: true } }]);
        expect(state.shouldAutoNotifyForTarget).toHaveBeenCalledWith("sess-1", "agent-a");
    });

    it("enabled=false 也发载荷（现态恢复需要显式 false，不得省略进流）", async () => {
        state.shouldAutoNotifyForTarget.mockReturnValue(false);
        const events = await notifyStateEventSource.snapshot("agent-a", "sess-1");
        expect(events).toEqual([{ event: NOTIFY_STATE_EVENT, data: { sessionId: "sess-1", enabled: false } }]);
    });

    it("空 sessionId 不产事件", async () => {
        const events = await notifyStateEventSource.snapshot("agent-a", "");
        expect(events).toBeUndefined();
    });
});

describe("notify POST toggle 扇出口", () => {
    beforeEach(() => {
        state.emitted.length = 0;
        configureNotifyStateEvents({
            emit: (sessionId, event, data) => {
                state.emitted.push({ sessionId, event, data });
            },
        });
    });

    it("emitNotifyStateEvent 按会话扇出当前有效状态", () => {
        state.shouldAutoNotifyForTarget.mockReturnValue(true);
        emitNotifyStateEvent("sess-1", "agent-a");
        expect(state.emitted).toEqual([
            { sessionId: "sess-1", event: "ext.notify_state", data: { sessionId: "sess-1", enabled: true } },
        ]);
    });
});
