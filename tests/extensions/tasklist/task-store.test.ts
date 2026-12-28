import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { taskBarStore } from "@/extensions/tasklist/ui-src/task-store.js";

function createMemoryStorage() {
    const map = new Map<string, string>();
    return {
        getItem: (key: string) => map.get(key) ?? null,
        setItem: (key: string, value: string) => {
            map.set(key, String(value));
        },
        removeItem: (key: string) => {
            map.delete(key);
        },
        clear: () => {
            map.clear();
        },
    };
}

describe("taskBarStore rev & clearEpoch semantics (R-05)", () => {
    beforeEach(() => {
        taskBarStore.setSessionKey(`sess-${Math.random().toString(36).slice(2)}`);
    });

    afterEach(() => {
        vi.unstubAllGlobals();
    });

    it("rejects stale out-of-order stream rev, but accepts authoritative attach snapshot with lower rev", () => {
        taskBarStore.applySnapshot({
            tasks: [{ id: 1, subject: "Step 1", status: "in_progress" }],
            rev: 5,
            nextId: 2,
            clearEpoch: 0,
        });
        expect(taskBarStore.tasks.value).toHaveLength(1);

        // Non-authoritative older rev is ignored
        taskBarStore.applySnapshot({
            tasks: [{ id: 1, subject: "Old", status: "pending" }],
            rev: 3,
            nextId: 2,
            clearEpoch: 0,
        });
        expect(taskBarStore.tasks.value[0]?.subject).toBe("Step 1");

        // Authoritative snapshot (attach / branch switch) re-anchors rev and converges empty cleared state
        taskBarStore.applySnapshot({
            tasks: [],
            rev: 1,
            nextId: 1,
            clearEpoch: 1,
            authoritative: true,
        });
        expect(taskBarStore.tasks.value).toHaveLength(0);
    });

    it("reopens dismissed bar after clearEpoch advances even when new task reuses id=1", () => {
        taskBarStore.applySnapshot({
            tasks: [{ id: 1, subject: "First", status: "completed" }],
            rev: 1,
            nextId: 2,
            clearEpoch: 0,
        });
        taskBarStore.dismiss();
        expect(taskBarStore.visibleBar.value).toBe(false);

        // Offline clear + create id=1 -> clearEpoch=1
        taskBarStore.applySnapshot({
            tasks: [{ id: 1, subject: "Fresh after clear", status: "pending" }],
            rev: 3,
            nextId: 2,
            clearEpoch: 1,
            authoritative: true,
        });
        expect(taskBarStore.visibleBar.value).toBe(true);
    });

    it("does not treat deleting all tasks individually as a clear reset", () => {
        taskBarStore.applySnapshot({
            tasks: [{ id: 1, subject: "A", status: "completed" }],
            rev: 1,
            nextId: 2,
            clearEpoch: 0,
        });
        taskBarStore.dismiss();
        expect(taskBarStore.visibleBar.value).toBe(false);

        // Delete #1 -> tombstone only, nextId still 2, clearEpoch still 0
        taskBarStore.applySnapshot({
            tasks: [{ id: 1, subject: "A", status: "deleted" }],
            rev: 2,
            nextId: 2,
            clearEpoch: 0,
            action: "delete",
        });
        expect(taskBarStore.tasks.value).toHaveLength(0);

        // Re-applying same seen id #1 without clearEpoch advance keeps bar dismissed
        taskBarStore.applySnapshot({
            tasks: [{ id: 1, subject: "A", status: "completed" }],
            rev: 2,
            nextId: 2,
            clearEpoch: 0,
            authoritative: true,
        });
        expect(taskBarStore.visibleBar.value).toBe(false);
    });

    it("F23b: branch switch with lower nextId or empty nextId=1 does not reset dismissed state without clear action or clearEpoch advance", () => {
        taskBarStore.applySnapshot({
            tasks: [
                { id: 1, subject: "A", status: "completed" },
                { id: 2, subject: "B", status: "completed" },
            ],
            rev: 5,
            nextId: 3,
            clearEpoch: 0,
        });
        taskBarStore.dismiss();
        expect(taskBarStore.visibleBar.value).toBe(false);

        // Switch to an earlier branch where nextId is smaller (2 < 3), same clearEpoch
        taskBarStore.applySnapshot({
            tasks: [{ id: 1, subject: "A", status: "completed" }],
            rev: 2,
            nextId: 2,
            clearEpoch: 0,
            authoritative: true,
        });
        expect(taskBarStore.visibleBar.value).toBe(false);

        // Switch to a branch with empty tasks & nextId=1 (no clear), then back to seen task #1
        taskBarStore.applySnapshot({
            tasks: [],
            rev: 0,
            nextId: 1,
            clearEpoch: 0,
            authoritative: true,
        });
        taskBarStore.applySnapshot({
            tasks: [{ id: 1, subject: "A", status: "completed" }],
            rev: 2,
            nextId: 2,
            clearEpoch: 0,
            authoritative: true,
        });
        expect(taskBarStore.visibleBar.value).toBe(false);
    });

    it("TaskBar.vue does not prepend duplicate '正在 ' prefix before zh activeForm", () => {
        const src = readFileSync(
            resolve(import.meta.dirname, "../../../src/extensions/tasklist/ui-src/TaskBar.vue"),
            "utf-8",
        );
        expect(src).toContain('t("", "Working on ")');
        expect(src).not.toContain('t("正在 ", "Working on ")');
    });

    it("evicts oldest inactive sessions beyond MAX_CACHED_SESSIONS (64) while protecting active and target sessions", () => {
        taskBarStore.reset();
        taskBarStore.setSessionKey("active-s0");
        taskBarStore.applySnapshot({
            tasks: [{ id: 1, subject: "Active", status: "in_progress" }],
            rev: 1,
        });

        for (let i = 1; i <= 70; i++) {
            taskBarStore.applySnapshot(
                {
                    tasks: [{ id: 1, subject: `Bg ${i}`, status: "pending" }],
                    rev: 1,
                },
                `bg-${i}`,
            );
        }

        // Active session is protected from eviction
        expect(taskBarStore.tasks.value).toHaveLength(1);
        expect(taskBarStore.tasks.value[0]?.subject).toBe("Active");

        // Newest 63 background sessions (bg-8..bg-70) + active-s0 = 64 retained
        taskBarStore.setSessionKey("bg-70");
        expect(taskBarStore.tasks.value[0]?.subject).toBe("Bg 70");
        taskBarStore.setSessionKey("bg-8");
        expect(taskBarStore.tasks.value[0]?.subject).toBe("Bg 8");

        // Oldest inactive sessions (bg-1..bg-7) were evicted
        taskBarStore.setSessionKey("bg-1");
        expect(taskBarStore.tasks.value).toHaveLength(0);
        taskBarStore.setSessionKey("bg-7");
        expect(taskBarStore.tasks.value).toHaveLength(0);
    });

    it("current localStorage memory keeps dismissed on normal branch switch (clearEpoch=0)", () => {
        const storage = createMemoryStorage();
        vi.stubGlobal("localStorage", storage);
        const key = "branch-switch";
        storage.setItem("taskbar-panel:v2", JSON.stringify({ [key]: { seen: [1], dismissed: true, clearEpoch: 0 } }));

        taskBarStore.reset();
        taskBarStore.setSessionKey(key);

        // Normal branch switch with clearEpoch=0 (empty branch then seen task #1) must NOT reset dismissed
        taskBarStore.applySnapshot({
            tasks: [],
            rev: 0,
            nextId: 1,
            clearEpoch: 0,
            authoritative: true,
        });
        taskBarStore.applySnapshot({
            tasks: [{ id: 1, subject: "Task A", status: "completed" }],
            rev: 2,
            nextId: 2,
            clearEpoch: 0,
            authoritative: true,
        });
        expect(taskBarStore.visibleBar.value).toBe(false);
        expect(JSON.parse(storage.getItem("taskbar-panel:v2")!)[key]).toEqual({
            seen: [1],
            dismissed: true,
            clearEpoch: 0,
        });
    });

    it("current localStorage memory detects offline clear and clear+create", () => {
        const storage = createMemoryStorage();
        vi.stubGlobal("localStorage", storage);

        // Case 1: Offline clear (empty tasks, clearEpoch=1) resets seen/dismissed instead of poisoning clearEpoch=1 with dismissed=true
        const keyClearOnly = "offline-clear";
        storage.setItem("taskbar-panel:v2", JSON.stringify({ ...JSON.parse(storage.getItem("taskbar-panel:v2") ?? "{}"), [keyClearOnly]: { seen: [1], dismissed: true, clearEpoch: 0 } }));
        taskBarStore.reset();
        taskBarStore.setSessionKey(keyClearOnly);

        taskBarStore.applySnapshot({
            tasks: [],
            rev: 2,
            nextId: 1,
            clearEpoch: 1,
            authoritative: true,
        });
        expect(JSON.parse(storage.getItem("taskbar-panel:v2")!)[keyClearOnly]).toEqual({
            seen: [],
            dismissed: false,
            clearEpoch: 1,
        });

        // Subsequent task reusing id=1 reopens the bar
        taskBarStore.applySnapshot({
            tasks: [{ id: 1, subject: "Reborn #1", status: "pending" }],
            rev: 3,
            nextId: 2,
            clearEpoch: 1,
        });
        expect(taskBarStore.visibleBar.value).toBe(true);

        // Case 2: Offline clear + create (reused id=1 directly in authoritative attach snapshot, clearEpoch=1)
        const keyClearCreate = "offline-clear-create";
        storage.setItem("taskbar-panel:v2", JSON.stringify({ ...JSON.parse(storage.getItem("taskbar-panel:v2") ?? "{}"), [keyClearCreate]: { seen: [1], dismissed: true, clearEpoch: 0 } }));
        taskBarStore.reset();
        taskBarStore.setSessionKey(keyClearCreate);

        taskBarStore.applySnapshot({
            tasks: [{ id: 1, subject: "Fresh after offline clear", status: "in_progress" }],
            rev: 4,
            nextId: 2,
            clearEpoch: 1,
            authoritative: true,
        });
        expect(taskBarStore.visibleBar.value).toBe(true);
        expect(JSON.parse(storage.getItem("taskbar-panel:v2")!)[keyClearCreate]).toEqual({
            seen: [1],
            dismissed: false,
            clearEpoch: 1,
        });
    });

    it("ignores old per-session keys without deleting them", () => {
        const storage = createMemoryStorage();
        vi.stubGlobal("localStorage", storage);
        const key = "old-panel";
        const old = JSON.stringify({ seen: [1], dismissed: true });
        storage.setItem(`taskbar-panel:${key}`, old);
        taskBarStore.reset();
        taskBarStore.setSessionKey(key);
        taskBarStore.applySnapshot({
            tasks: [{ id: 1, subject: "Task", status: "pending" }],
            rev: 1,
            clearEpoch: 0,
        });
        expect(taskBarStore.visibleBar.value).toBe(true);
        expect(storage.getItem(`taskbar-panel:${key}`)).toBe(old);
        expect(JSON.parse(storage.getItem("taskbar-panel:v2")!)[key]).toEqual({
            seen: [1], dismissed: false, clearEpoch: 0,
        });
        taskBarStore.dismiss();
        expect(storage.getItem(`taskbar-panel:${key}`)).toBe(old);
    });

    it("caps persisted localStorage dictionary to 64 LRU entries under taskbar-panel:v2", () => {
        const storage = createMemoryStorage();
        vi.stubGlobal("localStorage", storage);
        taskBarStore.reset();

        for (let i = 1; i <= 70; i++) {
            taskBarStore.applySnapshot(
                { tasks: [{ id: 1, subject: `Task ${i}`, status: "pending" }], rev: 1 },
                `lru-s-${i}`,
            );
        }
        const dict = JSON.parse(storage.getItem("taskbar-panel:v2") ?? "{}") as Record<string, unknown>;
        expect(Object.keys(dict).length).toBeLessThanOrEqual(64);
        expect(dict["lru-s-1"]).toBeUndefined();
        expect(dict["lru-s-70"]).toBeDefined();
    });

    it("current dictionary handles v2 and prototype keys and failed writes", () => {
        const storage = createMemoryStorage();
        vi.stubGlobal("localStorage", storage);
        taskBarStore.reset();

        // A session named v2 remains a normal dictionary entry.
        taskBarStore.setSessionKey("s-keep");
        taskBarStore.applySnapshot({ tasks: [{ id: 1, subject: "Keep", status: "pending" }], rev: 1 });
        taskBarStore.dismiss();
        taskBarStore.setSessionKey("v2");
        taskBarStore.applySnapshot({ tasks: [{ id: 1, subject: "V2", status: "pending" }], rev: 1 });
        taskBarStore.dismiss();
        const dict = JSON.parse(storage.getItem("taskbar-panel:v2") ?? "{}") as Record<string, unknown>;
        expect(dict["s-keep"]).toBeDefined();
        expect(dict["v2"]).toBeDefined();

        // 2. Prototype keys must not collide with Object.prototype
        taskBarStore.setSessionKey("toString");
        taskBarStore.applySnapshot({ tasks: [{ id: 1, subject: "Proto", status: "pending" }], rev: 1 });
        expect(taskBarStore.visibleBar.value).toBe(true);
        taskBarStore.setSessionKey("constructor");
        taskBarStore.applySnapshot({ tasks: [{ id: 1, subject: "Proto2", status: "pending" }], rev: 1 });
        expect(taskBarStore.visibleBar.value).toBe(true);

        // Failed writes leave stored values untouched.
        storage.setItem("taskbar-panel:legacy-quota", JSON.stringify({ seen: [1], dismissed: true }));
        vi.stubGlobal("localStorage", {
            getItem: (k: string) => storage.getItem(k),
            setItem: () => {
                throw new Error("QuotaExceededError");
            },
            removeItem: (k: string) => storage.removeItem(k),
        });
        taskBarStore.setSessionKey("legacy-quota");
        expect(storage.getItem("taskbar-panel:legacy-quota")).not.toBeNull();
        taskBarStore.applySnapshot({ tasks: [{ id: 2, subject: "New", status: "pending" }], rev: 2 });
        expect(storage.getItem("taskbar-panel:legacy-quota")).not.toBeNull();
    });

    it("corrupt persisted blob (invalid JSON / non-object) is never overwritten: writes are skipped, legacy keys kept, warns once", () => {
        const storage = createMemoryStorage();
        vi.stubGlobal("localStorage", storage);
        const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
        try {
            for (const corrupt of ["{not-json", "[1,2,3]", "\"string\""]) {
                storage.setItem("taskbar-panel:v2", corrupt);
                storage.setItem("taskbar-panel:legacy-corrupt", JSON.stringify({ seen: [1], dismissed: true }));

                taskBarStore.reset();
                taskBarStore.setSessionKey("s-corrupt");
                // loadMem: treated as no memory (bar visible), read-only, no legacy migration
                taskBarStore.applySnapshot({ tasks: [{ id: 1, subject: "Corrupt", status: "pending" }], rev: 1 });
                expect(taskBarStore.visibleBar.value).toBe(true);
                // saveMem ×2 (applySnapshot seen + dismiss): both skipped
                taskBarStore.dismiss();
                taskBarStore.applySnapshot({ tasks: [{ id: 2, subject: "More", status: "pending" }], rev: 2 });

                expect(storage.getItem("taskbar-panel:v2")).toBe(corrupt);
                expect(storage.getItem("taskbar-panel:legacy-corrupt")).not.toBeNull();
            }
            expect(warnSpy).toHaveBeenCalledTimes(1);
            expect(warnSpy.mock.calls[0]?.[0]).toContain("taskbar-panel:v2");
        } finally {
            warnSpy.mockRestore();
        }
    });

    it("no raw blob (first use) still yields an empty dict and accepts writes", () => {
        const storage = createMemoryStorage();
        vi.stubGlobal("localStorage", storage);
        taskBarStore.reset();
        expect(storage.getItem("taskbar-panel:v2")).toBeNull();
        taskBarStore.setSessionKey("s-fresh");
        taskBarStore.applySnapshot({ tasks: [{ id: 1, subject: "Fresh", status: "pending" }], rev: 1 });
        taskBarStore.dismiss();
        expect(JSON.parse(storage.getItem("taskbar-panel:v2") ?? "{}")["s-fresh"]).toMatchObject({
            seen: [1],
            dismissed: true,
        });
    });

    it("storage read failure (no localStorage / access denied) is not treated as corrupt data: no warning, no throw", () => {
        vi.stubGlobal("localStorage", undefined);
        const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
        try {
            expect(() => {
                taskBarStore.reset();
                taskBarStore.setSessionKey("s-nostorage");
                taskBarStore.applySnapshot({ tasks: [{ id: 1, subject: "NoStorage", status: "pending" }], rev: 1 });
                taskBarStore.dismiss();
            }).not.toThrow();
            expect(taskBarStore.visibleBar.value).toBe(false);
            expect(warnSpy).not.toHaveBeenCalled();
        } finally {
            warnSpy.mockRestore();
        }
    });
});
