import { effectScope, nextTick, ref } from "vue";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useInteractivePanel, type InteractivePanel, type InteractivePanelHost } from "@/shared/ui/interactive-panel.js";

type Target = { id: string; sessionId: string };
type Panel = InteractivePanel<{ state: string }, string>;

const scopes: ReturnType<typeof effectScope>[] = [];
const originalWarn = console.warn;
let warnSpy: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
    warnSpy = vi.spyOn(console, "warn").mockImplementation((...args: unknown[]) => {
        // 组合式函数在组件外运行，onBeforeUnmount 只提示无法注册卸载钩子，不影响本测试。
        if (String(args[0]).includes("onBeforeUnmount is called")) return;
        originalWarn(...args);
    });
});

afterEach(() => {
    warnSpy.mockRestore();
    for (const scope of scopes.splice(0)) scope.stop();
    vi.useRealTimers();
});

function makeHost(sessionKey: string | undefined, respond: (path: string) => unknown) {
    const ext = vi.fn(async (path: string) => respond(path));
    const sessionListeners = new Set<(key: string | undefined) => void>();
    const eventListeners = new Map<string, Set<(data: unknown, sessionKey?: string) => void>>();
    let sharedState = { sessionKey, branchId: 1, queueRevision: 0 };
    const stateListeners = new Set<(state: ReturnType<InteractivePanelHost["state"]["get"]>) => void>();
    const changeState = (patch: Partial<typeof sharedState>) => {
        sharedState = { ...sharedState, ...patch };
        for (const fn of [...stateListeners]) fn(sharedState);
    };
    const host: InteractivePanelHost = {
        shared: new Map(),
        state: { get: () => sharedState, onChange: fn => { stateListeners.add(fn); return () => { stateListeners.delete(fn); }; } },
        events: {
            on: (event, fn) => {
                const set = eventListeners.get(event) ?? new Set();
                set.add(fn);
                eventListeners.set(event, set);
                return () => { set.delete(fn); };
            },
            onSessionChange: fn => {
                sessionListeners.add(fn);
                return () => { sessionListeners.delete(fn); };
            },
        },
        api: { ext },
        ui: { confirm: vi.fn(async () => true), attachToSession: vi.fn() },
    };
    return {
        host,
        ext,
        changeSession(key: string | undefined) {
            for (const fn of [...sessionListeners]) fn(key);
            changeState({ sessionKey: key });
        },
        changeState,
    };
}

function panelIdOf(path: string): string {
    return decodeURIComponent(path.split("/")[2]?.split("?")[0] ?? "");
}

function setup(responses: Map<string, unknown>, sessionKey = "s1") {
    const fixture = makeHost(sessionKey, path => responses.get(panelIdOf(path)));
    const target = ref<Target | undefined>({ id: "p1", sessionId: "s1" });
    const scope = effectScope();
    scopes.push(scope);
    const panel = scope.run(() => useInteractivePanel<{ state: string }, string>({
        ctx: fixture.host,
        target: () => target.value,
        eventName: "ext.test_state",
        createDraft: () => "",
        closeConfirm: { title: "t", message: "m", confirmText: "ok", cancelText: "no" },
    }))!;
    return { ...fixture, target, panel };
}

describe("rebind draft", () => {
    it("does not restore a stale draft when the card is already closed", async () => {
        const responses = new Map<string, unknown>([["p1", { state: "pending" }], ["p2", { state: "pending" }]]);
        const f = setup(responses);
        await vi.waitFor(() => expect(f.panel.phase.value).toBe("pending"));
        f.panel.draft.value = "typed";
        f.target.value = { id: "p2", sessionId: "s1" };
        await nextTick();
        await vi.waitFor(() => expect(f.panel.phase.value).toBe("pending"));
        responses.set("p1", { state: "closed" });
        f.target.value = { id: "p1", sessionId: "s1" };
        await nextTick();
        await vi.waitFor(() => expect(f.panel.phase.value).toBe("closed"));
        expect(f.panel.draft.value).toBe("");
    });

    it("restores the cached draft when the card is still pending", async () => {
        const responses = new Map<string, unknown>([["p1", { state: "pending" }], ["p2", { state: "pending" }]]);
        const f = setup(responses);
        await vi.waitFor(() => expect(f.panel.phase.value).toBe("pending"));
        f.panel.draft.value = "typed";
        f.target.value = { id: "p2", sessionId: "s1" };
        await nextTick();
        await vi.waitFor(() => expect(f.panel.phase.value).toBe("pending"));
        f.target.value = { id: "p1", sessionId: "s1" };
        await nextTick();
        await vi.waitFor(() => expect(f.panel.phase.value).toBe("pending"));
        expect(f.panel.draft.value).toBe("typed");
    });

    it("keeps the draft empty when switching back after a failed first GET and the retry returns closed", async () => {
        const responses = new Map<string, unknown>([["p1", { state: "pending" }], ["p2", { state: "pending" }]]);
        const f = setup(responses);
        await vi.waitFor(() => expect(f.panel.phase.value).toBe("pending"));
        f.target.value = { id: "p2", sessionId: "s1" };
        await nextTick();
        await vi.waitFor(() => expect(f.panel.phase.value).toBe("pending"));
        f.panel.draft.value = "cached";
        f.target.value = { id: "p1", sessionId: "s1" };
        await nextTick();
        await vi.waitFor(() => expect(f.panel.phase.value).toBe("pending"));

        f.ext.mockRejectedValueOnce(new Error("offline"));
        f.target.value = { id: "p2", sessionId: "s1" };
        await nextTick();
        await vi.waitFor(() => expect(f.panel.phase.value).toBe("failed"));
        const drafts = f.host.shared.get("interactive-panel-drafts") as Map<string, string>;
        expect(drafts.get("s1/p2")).toBe("cached");
        expect(f.panel.draft.value).toBe("");

        f.changeSession("s2");
        responses.set("p2", { state: "closed" });
        f.ext.mockClear();
        f.changeSession("s1");
        expect(f.ext).toHaveBeenCalledTimes(1);
        // 切回已发起 GET，但还没让出执行权给异步响应。
        expect.soft(f.panel.draft.value).toBe("");
        await vi.waitFor(() => expect(f.panel.phase.value).toBe("closed"));
        expect(drafts.has("s1/p2")).toBe(false);
        expect(f.panel.draft.value).toBe("");
    });

    it("restores the cached draft after a failed first GET and resumes persisting", async () => {
        const responses = new Map<string, unknown>([["p1", { state: "pending" }], ["p2", { state: "pending" }]]);
        const f = setup(responses);
        await vi.waitFor(() => expect(f.panel.phase.value).toBe("pending"));
        // 先在 p2 留下草稿缓存，再切走。
        f.target.value = { id: "p2", sessionId: "s1" };
        await nextTick();
        await vi.waitFor(() => expect(f.panel.phase.value).toBe("pending"));
        f.panel.draft.value = "cached";
        f.target.value = { id: "p1", sessionId: "s1" };
        await nextTick();
        await vi.waitFor(() => expect(f.panel.phase.value).toBe("pending"));
        const drafts = f.host.shared.get("interactive-panel-drafts") as Map<string, string>;
        expect(drafts.get("s1/p2")).toBe("cached");
        // rebind 回 p2 但首次 GET 失败：状态未知进入 failed，输入禁用且不写缓存。
        responses.delete("p2");
        f.target.value = { id: "p2", sessionId: "s1" };
        await nextTick();
        await vi.waitFor(() => expect(f.panel.phase.value).toBe("failed"));
        expect(f.panel.interactive.value).toBe(false);
        f.panel.draft.value = "ignored";
        expect(drafts.get("s1/p2")).toBe("cached");
        // 重试 GET 成功：恢复缓存草稿，restoringDraft 解除后输入正常持久化。
        responses.set("p2", { state: "pending" });
        await f.panel.refresh();
        await vi.waitFor(() => expect(f.panel.phase.value).toBe("pending"));
        expect(f.panel.draft.value).toBe("cached");
        f.panel.draft.value = "typed";
        expect(drafts.get("s1/p2")).toBe("typed");
    });
});

describe("session change polling", () => {
    it("stops polling when switching away from the panel session", async () => {
        vi.useFakeTimers();
        const responses = new Map<string, unknown>([["p1", { state: "submitting" }]]);
        const f = setup(responses);
        await vi.advanceTimersByTimeAsync(0);
        expect(f.panel.phase.value).toBe("submitting");
        expect(f.ext).toHaveBeenCalledTimes(1);
        f.changeSession("s2");
        await vi.advanceTimersByTimeAsync(20_000);
        expect(f.ext).toHaveBeenCalledTimes(1);
    });
});

describe("polling budget", () => {
    it("stops polling submitting after the 90s budget", async () => {
        vi.useFakeTimers();
        const responses = new Map<string, unknown>([["p1", { state: "submitting" }]]);
        const f = setup(responses);
        await vi.advanceTimersByTimeAsync(0);
        expect(f.panel.phase.value).toBe("submitting");
        await vi.advanceTimersByTimeAsync(95_000);
        const stopped = f.ext.mock.calls.length;
        expect(stopped).toBeGreaterThan(10);
        await vi.advanceTimersByTimeAsync(60_000);
        expect(f.ext.mock.calls.length).toBe(stopped);
    });

    it("refreshes queued cards on native queue changes even after a long run, without polling", async () => {
        vi.useFakeTimers();
        const responses = new Map<string, unknown>([["p1", { state: "queued" }]]);
        const f = setup(responses);
        await vi.advanceTimersByTimeAsync(0);
        expect(f.panel.phase.value).toBe("queued");
        await vi.advanceTimersByTimeAsync(155_000);
        expect(f.ext).toHaveBeenCalledTimes(1);
        responses.set("p1", { state: "pending" });
        f.changeState({ queueRevision: 1 });
        await vi.advanceTimersByTimeAsync(0);
        expect(f.panel.phase.value).toBe("pending");
        expect(f.ext).toHaveBeenCalledTimes(2);
        await vi.advanceTimersByTimeAsync(60_000);
        expect(f.ext).toHaveBeenCalledTimes(2);
    });

    it("recovers an inherited card's draft when the original branch is selected again", async () => {
        const responses = new Map<string, unknown>([["p1", { state: "pending" }]]);
        const f = setup(responses);
        await vi.waitFor(() => expect(f.panel.phase.value).toBe("pending"));
        f.panel.draft.value = "typed";
        const drafts = f.host.shared.get("interactive-panel-drafts") as Map<string, string>;
        responses.set("p1", { state: "unavailable" });
        f.changeState({ branchId: 2 });
        expect(f.panel.interactive.value).toBe(false);
        await vi.waitFor(() => expect(f.panel.phase.value).toBe("unavailable"));
        expect(f.panel.draft.value).toBe("");
        expect(drafts.get("s1/p1")).toBe("typed");
        responses.set("p1", { state: "pending" });
        f.changeState({ branchId: 1 });
        await vi.waitFor(() => expect(f.panel.phase.value).toBe("pending"));
        expect(f.panel.draft.value).toBe("typed");
    });
});
