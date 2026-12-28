// goal ui-src goalBarStore 行为基线（对应 e591565^ 删除的 goal-snapshot/
// goalbar-clear/goal-memory-wiring/goalbar-restore-command 客户端测试中迁移至
// ui-src/goal-store.ts 的记忆语义）。
// 注意：goalBarStore 是模块级单例（内部 refs），每个用例前 reset + 重装 storage stub。
import { describe, expect, it, beforeEach, afterEach, vi } from "vitest";

let storage: Map<string, string>;

const installStorageStub = () => {
    storage = new Map();
    Object.defineProperty(globalThis, "localStorage", {
        configurable: true,
        value: {
            getItem: (k: string) => storage.get(k) ?? null,
            setItem: (k: string, v: string) => void storage.set(k, v),
            removeItem: (k: string) => void storage.delete(k),
        },
    });
};

const goalState = (startedAt = 1000) => ({
    enabled: true,
    resumable: false,
    turnCount: 1,
    maxTurns: 10,
    startMessage: "go",
    turnMessage: "next",
    startedAt,
    judgeEnabled: false,
});

beforeEach(async () => {
    installStorageStub();
    const { goalBarStore } = await import("../../../src/extensions/goal/ui-src/goal-store");
    goalBarStore.reset();
});

afterEach(() => {
    Reflect.deleteProperty(globalThis, "localStorage");
});

describe("goalBarStore", () => {
    it("无状态会话：bar 不可见，restore 返回 false", async () => {
        const { goalBarStore } = await import("../../../src/extensions/goal/ui-src/goal-store");
        goalBarStore.setSessionKey("s1");
        expect(goalBarStore.visibleBar.value).toBe(false);
        expect(goalBarStore.restore()).toBe(false);
    });

    it("applyState 启用态 → bar 可见；首次 seen 后可 dismiss 并持久化", async () => {
        const { goalBarStore } = await import("../../../src/extensions/goal/ui-src/goal-store");
        goalBarStore.setSessionKey("s1");
        goalBarStore.applyState(goalState(1000), "s1");
        expect(goalBarStore.visibleBar.value).toBe(true);

        goalBarStore.dismiss();
        expect(goalBarStore.visibleBar.value).toBe(false);
        const persistedAfterDismiss = JSON.parse(storage.get("goal-panel:v2") ?? "{}");
        expect(persistedAfterDismiss["s1"]).toEqual({ seenStartedAt: 1000, dismissed: true });

        // 同一 startedAt 重推 → dismissed 保持（不重复弹）
        goalBarStore.applyState(goalState(1000), "s1");
        expect(goalBarStore.visibleBar.value).toBe(false);
    });

    it("新一轮目标（startedAt 推进）→ 自动解除 dismissed", async () => {
        const { goalBarStore } = await import("../../../src/extensions/goal/ui-src/goal-store");
        goalBarStore.setSessionKey("s1");
        goalBarStore.applyState(goalState(1000), "s1");
        goalBarStore.dismiss();
        goalBarStore.applyState(goalState(2000), "s1");
        expect(goalBarStore.visibleBar.value).toBe(true);
    });

    it("restore：dismissed 态恢复可见并触发 expand；非 dismissed 态 restore 仅 expand 不改记忆", async () => {
        const { goalBarStore } = await import("../../../src/extensions/goal/ui-src/goal-store");
        goalBarStore.setSessionKey("s1");
        goalBarStore.applyState(goalState(1000), "s1");
        const expandedBefore = goalBarStore.expandRequest.value;
        goalBarStore.dismiss();
        expect(goalBarStore.restore()).toBe(true);
        expect(goalBarStore.visibleBar.value).toBe(true);
        expect(JSON.parse(storage.get("goal-panel:v2") ?? "{}")["s1"]).toEqual({ seenStartedAt: 1000, dismissed: false });
        expect(goalBarStore.expandRequest.value).toBe(expandedBefore + 1);
        // 非 dismissed 态再 restore：仍 expand（前端展开面板），记忆不变
        expect(goalBarStore.restore()).toBe(true);
        expect(goalBarStore.expandRequest.value).toBe(expandedBefore + 2);
        expect(JSON.parse(storage.get("goal-panel:v2") ?? "{}")["s1"]).toEqual({ seenStartedAt: 1000, dismissed: false });
    });

    it("切换会话保留原会话内存缓存（流式切回不丢状态条），记忆持久层保留，显式 null/cleared 清除", async () => {
        const { goalBarStore } = await import("../../../src/extensions/goal/ui-src/goal-store");
        goalBarStore.setSessionKey("s1");
        goalBarStore.applyState(goalState(1000), "s1");
        expect(goalBarStore.visibleBar.value).toBe(true);

        // 切走再切回（活跃流式会话跳过 attach）：内存缓存仍在，GoalBar 保持可见
        goalBarStore.setSessionKey("s2");
        expect(goalBarStore.state.value).toBeNull();
        goalBarStore.setSessionKey("s1");
        expect(goalBarStore.state.value?.startedAt).toBe(1000);
        expect(goalBarStore.visibleBar.value).toBe(true);

        // dismissed 后切走再切回：dismiss 记忆仍生效保持隐藏
        goalBarStore.dismiss();
        goalBarStore.setSessionKey("s2");
        goalBarStore.setSessionKey("s1");
        expect(goalBarStore.visibleBar.value).toBe(false);
        // 权威快照重推同 startedAt → dismissed 记忆生效保持隐藏
        goalBarStore.applyState(goalState(1000), "s1");
        expect(goalBarStore.visibleBar.value).toBe(false);
    });

    it("disabled/空推送 → 会话状态置 null，bar 不可见", async () => {
        const { goalBarStore } = await import("../../../src/extensions/goal/ui-src/goal-store");
        goalBarStore.setSessionKey("s1");
        goalBarStore.applyState(goalState(1000), "s1");
        goalBarStore.applyState(null, "s1");
        expect(goalBarStore.visibleBar.value).toBe(false);
    });

    it("超过 64 会话逐出最早的非活跃会话，保护活跃与目标会话，且 null 清除槽位不占额度", async () => {
        const { goalBarStore } = await import("../../../src/extensions/goal/ui-src/goal-store");
        goalBarStore.setSessionKey("s0");
        goalBarStore.applyState(goalState(1000), "s0");

        for (let i = 1; i <= 70; i++) {
            goalBarStore.applyState(goalState(1000 + i), `s${i}`);
        }

        // 活跃会话 s0 受保护未被逐出
        expect(goalBarStore.state.value?.startedAt).toBe(1000);
        expect(goalBarStore.visibleBar.value).toBe(true);

        // 最近写入的 s70 仍在缓存中，且边界 s8 保留（s0 + s8..s70 = 64）
        goalBarStore.setSessionKey("s70");
        expect(goalBarStore.state.value?.startedAt).toBe(1070);
        goalBarStore.setSessionKey("s8");
        expect(goalBarStore.state.value?.startedAt).toBe(1008);

        // 最早非活跃会话 s1..s7 已被逐出
        goalBarStore.setSessionKey("s1");
        expect(goalBarStore.state.value).toBeNull();
        goalBarStore.setSessionKey("s7");
        expect(goalBarStore.state.value).toBeNull();

        // applyState(null) 删除槽位后释放额度：再写入新会话不逐出 s0
        goalBarStore.setSessionKey("s70");
        goalBarStore.applyState(null, "s70");
        expect(goalBarStore.state.value).toBeNull();
        goalBarStore.applyState(goalState(2000), "s71");
        goalBarStore.setSessionKey("s0");
        expect(goalBarStore.state.value?.startedAt).toBe(1000);
    });

    it("ignores old panel keys and keeps the current LRU dictionary bounded", async () => {
        const { goalBarStore } = await import("../../../src/extensions/goal/ui-src/goal-store");
        storage.set("goal-panel:legacy-s1", JSON.stringify({ seenStartedAt: 1000, dismissed: true }));
        goalBarStore.setSessionKey("legacy-s1");
        goalBarStore.applyState(goalState(1000), "legacy-s1");
        expect(goalBarStore.visibleBar.value).toBe(true);
        expect(storage.get("goal-panel:legacy-s1")).toBe(JSON.stringify({ seenStartedAt: 1000, dismissed: true }));
        expect(JSON.parse(storage.get("goal-panel:v2") ?? "{}")["legacy-s1"]).toEqual({
            seenStartedAt: 1000,
            dismissed: false,
        });

        // 超过 64 条时淘汰最久未用的条目
        for (let i = 1; i <= 70; i++) {
            goalBarStore.applyState(goalState(3000 + i), `lru-${i}`);
        }
        const dict = JSON.parse(storage.get("goal-panel:v2") ?? "{}") as Record<string, unknown>;
        expect(Object.keys(dict).length).toBeLessThanOrEqual(64);
        expect(dict["legacy-s1"]).toBeUndefined();
        expect(dict["lru-70"]).toBeDefined();
    });

    it("current dictionary handles v2 and prototype keys and failed writes", async () => {
        const { goalBarStore } = await import("../../../src/extensions/goal/ui-src/goal-store");

        // A session named v2 remains a normal dictionary entry.
        goalBarStore.setSessionKey("s-keep");
        goalBarStore.applyState(goalState(1000), "s-keep");
        goalBarStore.dismiss();
        goalBarStore.setSessionKey("v2");
        goalBarStore.applyState(goalState(2000), "v2");
        goalBarStore.dismiss();
        expect(storage.has("goal-panel:v2")).toBe(true);
        const afterV2 = JSON.parse(storage.get("goal-panel:v2") ?? "{}") as Record<string, unknown>;
        expect(afterV2["s-keep"]).toEqual({ seenStartedAt: 1000, dismissed: true });
        expect(afterV2["v2"]).toEqual({ seenStartedAt: 2000, dismissed: true });

        // 2. 原型链键（toString / constructor）不命中 Object.prototype
        goalBarStore.setSessionKey("toString");
        goalBarStore.applyState(goalState(3000), "toString");
        expect(goalBarStore.visibleBar.value).toBe(true);
        goalBarStore.setSessionKey("constructor");
        goalBarStore.applyState(goalState(4000), "constructor");
        expect(goalBarStore.visibleBar.value).toBe(true);

        // Failed writes must leave stored values untouched.
        storage.set("goal-panel:legacy-fail", JSON.stringify({ seenStartedAt: 5000, dismissed: true }));
        Object.defineProperty(globalThis, "localStorage", {
            configurable: true,
            value: {
                getItem: (k: string) => storage.get(k) ?? null,
                setItem: () => {
                    throw new Error("QuotaExceededError");
                },
                removeItem: (k: string) => void storage.delete(k),
            },
        });
        goalBarStore.setSessionKey("legacy-fail");
        expect(storage.has("goal-panel:legacy-fail")).toBe(true);
        goalBarStore.applyState(goalState(6000), "legacy-fail");
        expect(storage.has("goal-panel:legacy-fail")).toBe(true);
    });

    it("损坏 blob（非法 JSON / 非对象）不被覆写：saveMem 放弃写入、loadMem 只读不写、不删 legacy key，仅 console.warn 一次", async () => {
        const { goalBarStore } = await import("../../../src/extensions/goal/ui-src/goal-store");
        const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
        try {
            for (const corrupt of ["{not-json", "[1,2,3]", "\"string\""]) {
                storage.set("goal-panel:v2", corrupt);
                storage.set("goal-panel:legacy-corrupt", JSON.stringify({ seenStartedAt: 7000, dismissed: true }));

                goalBarStore.reset();
                goalBarStore.setSessionKey("s-corrupt");
                // loadMem：按无记忆处理（bar 可见），不写不迁移
                goalBarStore.applyState(goalState(1000), "s-corrupt");
                expect(goalBarStore.visibleBar.value).toBe(true);
                // saveMem ×2（applyState 首次 seen + dismiss）：全部放弃写入
                goalBarStore.dismiss();
                goalBarStore.applyState(goalState(2000), "s-corrupt");

                expect(storage.get("goal-panel:v2")).toBe(corrupt);
                expect(storage.has("goal-panel:legacy-corrupt")).toBe(true);
            }
            // 进程内仅留痕一次，不随高频 applyState 刷屏
            expect(warnSpy).toHaveBeenCalledTimes(1);
            expect(warnSpy.mock.calls[0]?.[0]).toContain("goal-panel:v2");
        } finally {
            warnSpy.mockRestore();
        }
    });

    it("无 raw（首次使用）仍正常返回空字典并可写入", async () => {
        const { goalBarStore } = await import("../../../src/extensions/goal/ui-src/goal-store");
        expect(storage.has("goal-panel:v2")).toBe(false);
        goalBarStore.setSessionKey("s-fresh");
        goalBarStore.applyState(goalState(1000), "s-fresh");
        goalBarStore.dismiss();
        expect(JSON.parse(storage.get("goal-panel:v2") ?? "{}")["s-fresh"]).toEqual({ seenStartedAt: 1000, dismissed: true });
    });
});
