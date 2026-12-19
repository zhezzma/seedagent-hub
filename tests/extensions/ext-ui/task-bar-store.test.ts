// createDismissibleTaskBarStore 行为基线（对应 e591565^ 删除的 taskbar-snapshot/
// taskbar-memory-wiring/goal-memory-wiring/dock-bars-survive-unmount 客户端测试中
// 迁移至 ext-ui-sdk 的共享语义：seen/dismissed/activityAt 记忆与 LRU）。
import { describe, expect, it, beforeEach, afterEach, vi } from "vitest";
import { createDismissibleTaskBarStore } from "@seedagent/sdk/ui";

interface Item {
    id: string;
    activityAt: number;
    working: boolean;
}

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

const makeStore = (namespace?: () => string) =>
    createDismissibleTaskBarStore<Item>({
        storagePrefix: "task-panel",
        getStorageNamespace: namespace,
        getId: (i) => i.id,
        getActivityAt: (i) => i.activityAt,
        isWorking: (i) => i.working,
    });

const item = (id: string, activityAt = 100, working = false): Item => ({ id, activityAt, working });

beforeEach(installStorageStub);

afterEach(() => {
    Reflect.deleteProperty(globalThis, "localStorage");
});

describe("task-bar-store：显示与会话", () => {
    it("无会话/无项目：bar 不显示，toggle 面板返回 false", () => {
        const store = makeStore();
        expect(store.barVisible.value).toBe(false);
        expect(store.togglePanel()).toBe(false);
    });

    it("applyState 到活跃会话 → currentItems/barVisible/workingCount", () => {
        const store = makeStore();
        store.syncSession("s1");
        store.applyState("s1", [item("a"), item("b", 100, true)]);
        expect(store.currentItems.value).toHaveLength(2);
        expect(store.barVisible.value).toBe(true);
        expect(store.workingCount.value).toBe(1);
        // working 优先排序在前
        expect(store.sortedItems.value[0]?.id).toBe("b");
    });

    it("applyState 指向非活跃会话只更新缓存，不影响当前 bar", () => {
        const store = makeStore();
        store.syncSession("s1");
        store.applyState("s2", [item("x")]);
        expect(store.currentItems.value).toHaveLength(0);
        expect(store.barVisible.value).toBe(false);
    });

    it("syncSession 切换关闭面板并载入新会话记忆", () => {
        const store = makeStore();
        store.syncSession("s1");
        store.applyState("s1", [item("a")]);
        store.togglePanel();
        expect(store.panelOpen.value).toBe(true);
        store.syncSession("s2");
        expect(store.panelOpen.value).toBe(false);
        expect(store.currentItems.value).toHaveLength(0);
    });

    it("syncSession 同键幂等（不重复清面板）", () => {
        const store = makeStore();
        store.syncSession("s1");
        store.applyState("s1", [item("a")]);
        store.togglePanel();
        store.syncSession("s1");
        expect(store.panelOpen.value).toBe(true);
    });
});

describe("task-bar-store：dismiss 记忆与新任务复活", () => {
    it("dismissBar 记录 seen+activityAt 并持久化，toggle 恢复可见", () => {
        const store = makeStore();
        store.syncSession("s1");
        store.applyState("s1", [item("a", 100, true)]);
        store.dismissBar();
        expect(store.barVisible.value).toBe(false);
        expect(store.panelOpen.value).toBe(false);
        // 记忆已落盘
        expect(storage.get("task-panel")).toContain('"dismissed":true');
        // 恢复：dismissed 态 toggle = 复活 + 打开面板
        expect(store.togglePanel()).toBe(true);
        expect(store.panelOpen.value).toBe(true);
        expect(store.barVisible.value).toBe(true);
    });

    it("dismissed 后收到新任务（未见过 id）→ 自动解除 dismissed", () => {
        const store = makeStore();
        store.syncSession("s1");
        store.applyState("s1", [item("a")]);
        store.dismissBar();
        store.applyState("s1", [item("a"), item("b")]);
        expect(store.barVisible.value).toBe(true);
    });

    it("dismissed 后同 id activityAt 推进 → 自动解除 dismissed", () => {
        const store = makeStore();
        store.syncSession("s1");
        store.applyState("s1", [item("a", 100)]);
        store.dismissBar();
        store.applyState("s1", [item("a", 200)]);
        expect(store.barVisible.value).toBe(true);
    });

    it("dismissed 后无新无推进 → 保持 dismissed", () => {
        const store = makeStore();
        store.syncSession("s1");
        store.applyState("s1", [item("a", 100)]);
        store.dismissBar();
        store.applyState("s1", [item("a", 100)]);
        expect(store.barVisible.value).toBe(false);
    });

    it("applyState 空列表 → 清除该会话缓存与记忆，并收起 panelOpen（零残留）", () => {
        const store = makeStore();
        store.syncSession("s1");
        store.applyState("s1", [item("a", 100)]);
        store.togglePanel();
        expect(store.panelOpen.value).toBe(true);
        store.applyState("s1", []);
        expect(store.panelOpen.value).toBe(false);
        expect(store.currentItems.value).toHaveLength(0);
        expect(storage.get("task-panel")).toBeUndefined();
    });

    it("防原型链键碰撞（__proto__/constructor/toString）并清洗非法 activityAt 值", () => {
        storage.set(
            "task-panel",
            JSON.stringify({
                order: ["toString", "s1"],
                entries: {
                    s1: {
                        seen: ["a"],
                        dismissed: true,
                        activityAt: { a: 100, badStr: "200", badInf: null, badArr: [1] },
                    },
                },
            }),
        );
        const store = makeStore();
        store.syncSession("constructor");
        store.applyState("constructor", [item("a", 100)]);
        expect(store.barVisible.value).toBe(true);
        store.applyState("constructor", []);

        // 数组形态 activityAt 不应崩溃，且有限数值正常生效
        store.syncSession("s1");
        store.applyState("s1", [item("a", 100)]);
        expect(store.barVisible.value).toBe(false);
        store.applyState("s1", [item("a", 101)]);
        expect(store.barVisible.value).toBe(true);
    });

    it("记忆跨实例恢复（重开面板 Store 重建后仍记住 dismissed）", () => {
        const store1 = makeStore();
        store1.syncSession("s1");
        store1.applyState("s1", [item("a", 100)]);
        store1.dismissBar();

        const store2 = makeStore();
        store2.syncSession("s1");
        store2.applyState("s1", [item("a", 100)]);
        expect(store2.barVisible.value).toBe(false);
    });
});

describe("task-bar-store：LRU 与命名空间", () => {
    it("超过 64 会话逐出最旧；活跃会话的内存缓存不被逐出（持久层按 LRU 正常淘汰）", () => {
        const store = makeStore();
        for (let i = 0; i < 70; i++) {
            store.syncSession(`s${i}`);
            store.applyState(`s${i}`, [item("a")]);
            store.dismissBar();
        }
        const index = JSON.parse(storage.get("task-panel")!) as { order: string[] };
        expect(index.order.length).toBeLessThanOrEqual(64);
        expect(index.order).not.toContain("s0");
        expect(index.order).toContain("s69");

        // 活跃会话是最旧项：内存缓存受保护（itemsBySession 跳过 active），bar 仍可见
        const store2 = makeStore();
        store2.syncSession("s0");
        store2.applyState("s0", [item("a")]);
        for (let i = 1; i <= 70; i++) {
            store2.applyState(`s${i}`, [item("a")]);
        }
        expect(store2.currentItems.value).toHaveLength(1);
        expect(store2.barVisible.value).toBe(true);
    });

    it("getStorageNamespace 隔离不同网关的记忆", () => {
        const storeA = makeStore(() => "gw-a");
        storeA.syncSession("s1");
        storeA.applyState("s1", [item("a")]);
        storeA.dismissBar();

        const storeB = makeStore(() => "gw-b");
        storeB.syncSession("s1");
        storeB.applyState("s1", [item("a", 100)]);
        // B 命名空间下无 dismissed 记忆 → 可见
        expect(storeB.barVisible.value).toBe(true);
    });

    it("reset 清空运行态", () => {
        const store = makeStore();
        store.syncSession("s1");
        store.applyState("s1", [item("a")]);
        store.reset();
        expect(store.activeSessionKey.value).toBeUndefined();
        expect(store.barVisible.value).toBe(false);
    });

    it("内存索引缓存命中减少 localStorage.getItem 与 JSON.parse 次数，reset 与命名空间切换自动失效", () => {
        storage.set(
            "task-panel:gw-a",
            JSON.stringify({
                order: ["s1"],
                entries: { s1: { seen: ["a"], dismissed: false } },
            }),
        );
        const getItemSpy = vi.spyOn(globalThis.localStorage, "getItem");
        const parseSpy = vi.spyOn(JSON, "parse");
        try {
            let ns = "gw-a";
            const store = makeStore(() => ns);

            // 首次 syncSession 触发一次冷读 + 解析
            store.syncSession("s1");
            expect(getItemSpy).toHaveBeenCalledTimes(1);
            expect(parseSpy).toHaveBeenCalledTimes(1);

            // 连续 applyState（含后台会话）、dismissBar、togglePanel 均命中缓存，不再重复 getItem / JSON.parse
            store.applyState("s1", [item("a", 100), item("b", 200)]);
            store.applyState("s2", [item("x", 100)]);
            store.applyState("s3", [item("y", 100)]);
            store.dismissBar();
            store.togglePanel();
            expect(getItemSpy).toHaveBeenCalledTimes(1);
            expect(parseSpy).toHaveBeenCalledTimes(1);

            // reset 清空缓存，再次同步重新读取一次
            store.reset();
            store.syncSession("s1");
            expect(getItemSpy).toHaveBeenCalledTimes(2);
            expect(parseSpy).toHaveBeenCalledTimes(2);

            // 切换命名空间使用独立 storageKey，不复用旧命名空间缓存
            ns = "gw-b";
            store.syncSession("s2");
            expect(getItemSpy).toHaveBeenCalledTimes(3);
            expect(getItemSpy).toHaveBeenLastCalledWith("task-panel:gw-b");
        } finally {
            getItemSpy.mockRestore();
            parseSpy.mockRestore();
        }
    });
});
