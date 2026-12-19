import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SessionApprovals } from "@/extensions/permission-gate/policy.js";
import {
    RESULT_ALLOWED_ONCE,
    RESULT_ALLOWED_SESSION,
    RESULT_DENIED,
    RESULT_STALE,
} from "@/extensions/permission-gate/render.js";
import {
    MAX_SETTLED_ENTRIES,
    RESULT_ABORTED,
    awaitPermissionDecision,
    cleanupPermissionSession,
    configurePermissionPending,
    handlePermissionSubmit,
    pendingCountForTest,
} from "@/extensions/permission-gate/pending.js";

const handlers = new Map<string, { sessionKey: string; onAction: (p: any) => Promise<any[]>; onEvict?: () => void; pinned?: boolean }>();
const withAgentDocsMock = vi.fn();

function submitPayload(surfaceId: string, decision: string, note?: string): any {
    return {
        action: { name: "permission.submit", surfaceId, sourceComponentId: "btn", timestamp: new Date().toISOString(), context: { decision } },
        surfaces: note !== undefined ? { [surfaceId]: { note } } : {},
    };
}

function fakeWithAgentDocs(initialApprovals: string[] = []) {
    withAgentDocsMock.mockImplementation(async (_agentId: string, job: (h: unknown) => Promise<unknown>) => {
        const tx = {
            doc: async (token: unknown, _cid: number) => {
                expect(token).toBe(SessionApprovals);
                return { approvals: [...initialApprovals] };
            },
        };
        return job({ commit: (fn: (tx: unknown) => Promise<void>) => Promise.resolve(fn(tx)) });
    });
}

beforeEach(() => {
    handlers.clear();
    withAgentDocsMock.mockReset();
    fakeWithAgentDocs(["delete:old"]);
    configurePermissionPending({
        events: {
            onA2uiAction: (surfaceId: string, handler: any) => {
                handlers.set(surfaceId, handler);
                return () => { handlers.delete(surfaceId); };
            },
            clearA2uiActionsBySession: (sessionKey: string) => {
                for (const [id, h] of handlers.entries()) {
                    if (h.sessionKey === sessionKey) handlers.delete(id);
                }
            },
        } as never,
        sessions: { withAgentDocs: withAgentDocsMock } as never,
        log: { warn: vi.fn() } as never,
    });
});

afterEach(() => {
    cleanupPermissionSession("sess-1");
    cleanupPermissionSession("sess-2");
    handlers.clear();
});

describe("awaitPermissionDecision + handlePermissionSubmit", () => {
    it("allow-once：resolve 一次性结果、回填文案、不写 approvals", async () => {
        const pending = awaitPermissionDecision("sf-1", "sess-1", { agentId: "a1", rootConversationId: 42, keys: ["read:x"] });
        const replies = await handlePermissionSubmit(submitPayload("sf-1", "allow-once"));
        await expect(pending).resolves.toEqual({ kind: "allow-once" });
        expect(replies).toHaveLength(1);
        expect(replies[0]!.updateDataModel).toMatchObject({ surfaceId: "sf-1", path: "/result", value: RESULT_ALLOWED_ONCE });
        expect(withAgentDocsMock).not.toHaveBeenCalled();
    });

    it("allow-session：withAgentDocs 写 approvals（去重追加，doc token/cid 正确）", async () => {
        let written: string[] | undefined;
        let docCall: { token: unknown; cid: number } | undefined;
        withAgentDocsMock.mockImplementation(async (agentId: string, job: (h: unknown) => Promise<unknown>) => {
            expect(agentId).toBe("a1");
            const doc = { approvals: ["delete:old", "delete:rm -rf *"] };
            await job({
                commit: (fn: (tx: unknown) => Promise<void>) =>
                    Promise.resolve(fn({
                        doc: async (token: unknown, cid: number) => {
                            docCall = { token, cid };
                            expect(token).toBe(SessionApprovals);
                            return doc;
                        },
                    })),
            });
            written = [...doc.approvals];
        });
        const pending = awaitPermissionDecision("sf-2", "sess-1", { agentId: "a1", rootConversationId: 42, keys: ["delete:rm -rf *", "execute:npm install"] });
        const replies = await handlePermissionSubmit(submitPayload("sf-2", "allow-session"));
        await expect(pending).resolves.toEqual({ kind: "allow-session" });
        expect(withAgentDocsMock).toHaveBeenCalledTimes(1);
        expect(docCall).toMatchObject({ cid: 42 });
        expect(written).toEqual(["delete:old", "delete:rm -rf *", "execute:npm install"]);
        expect(replies[0]!.updateDataModel).toMatchObject({ value: RESULT_ALLOWED_SESSION });
    });

    it("allow-session 无 approval 时不写 doc", async () => {
        const pending = awaitPermissionDecision("sf-3", "sess-1", undefined);
        await handlePermissionSubmit(submitPayload("sf-3", "allow-session"));
        await expect(pending).resolves.toEqual({ kind: "allow-session" });
        expect(withAgentDocsMock).not.toHaveBeenCalled();
    });

    it("deny + 附言：outcome.note 带附言（trim/截断 2000），回填含附言", async () => {
        const pending = awaitPermissionDecision("sf-4", "sess-1", undefined);
        const replies = await handlePermissionSubmit(submitPayload("sf-4", "deny", "  先别动，等我回来  "));
        await expect(pending).resolves.toEqual({ kind: "deny", note: "先别动，等我回来" });
        expect(replies[0]!.updateDataModel).toMatchObject({ value: `${RESULT_DENIED}：先别动，等我回来` });

        const long = awaitPermissionDecision("sf-4b", "sess-1", undefined);
        await handlePermissionSubmit(submitPayload("sf-4b", "deny", "x".repeat(3000)));
        await expect(long).resolves.toMatchObject({ note: "x".repeat(2000) });
    });

    it("双重提交：第二次回填已结算结果（幂等重显），promise 只结算一次", async () => {
        const pending = awaitPermissionDecision("sf-5", "sess-1", undefined);
        await handlePermissionSubmit(submitPayload("sf-5", "allow-once"));
        const second = await handlePermissionSubmit(submitPayload("sf-5", "deny"));
        expect(second[0]!.updateDataModel).toMatchObject({ value: RESULT_ALLOWED_ONCE });
        await expect(pending).resolves.toEqual({ kind: "allow-once" });
    });

    it("未知 surfaceId → 回填失效；非本扩展 action → [] 且不结算", async () => {
        const stale = await handlePermissionSubmit(submitPayload("sf-unknown", "allow-once"));
        expect(stale[0]!.updateDataModel).toMatchObject({ value: RESULT_STALE });

        awaitPermissionDecision("sf-6", "sess-1", undefined);
        const none = await handlePermissionSubmit({
            action: { name: "question.submit", surfaceId: "sf-6", sourceComponentId: "b", timestamp: "", context: {} },
            surfaces: {},
        });
        expect(none).toEqual([]);
        expect(pendingCountForTest()).toBeGreaterThanOrEqual(1);
        const illegal = await handlePermissionSubmit(submitPayload("sf-6", "yolo"));
        expect(illegal).toEqual([]);
        await handlePermissionSubmit(submitPayload("sf-6", "deny"));
    });
});

describe("cleanupPermissionSession", () => {
    it("同 sessionKey 全部结算 session-deleted 并回收 handler，他 session 不动", async () => {
        const p1 = awaitPermissionDecision("c-1", "sess-1", undefined);
        const p2 = awaitPermissionDecision("c-2", "sess-1", undefined);
        const p3 = awaitPermissionDecision("c-3", "sess-2", undefined);
        expect(pendingCountForTest()).toBe(3);
        expect(handlers.get("c-1")).toBeDefined();

        cleanupPermissionSession("sess-1");

        await expect(p1).resolves.toEqual({ kind: "session-deleted" });
        await expect(p2).resolves.toEqual({ kind: "session-deleted" });
        expect(pendingCountForTest()).toBe(1);
        expect(handlers.get("c-1")).toBeUndefined();
        expect(handlers.get("c-2")).toBeUndefined();
        expect(handlers.get("c-3")).toBeDefined();
        await handlePermissionSubmit(submitPayload("c-3", "deny"));
        await expect(p3).resolves.toMatchObject({ kind: "deny" });
    });
});

describe("abort 信号与已结算条目上限", () => {
    it("挂起中 abort 立即解挂，迟到点击回填已中止文案，且不写 approvals", async () => {
        const ac = new AbortController();
        const pending = awaitPermissionDecision(
            "ab-1",
            "sess-1",
            { agentId: "a1", rootConversationId: 42, keys: ["delete:sudo *"] },
            ac.signal,
        );
        expect(handlers.get("ab-1")).toBeDefined();

        ac.abort();
        await expect(pending).resolves.toEqual({ kind: "aborted" });

        const late = await handlePermissionSubmit(submitPayload("ab-1", "allow-session"));
        expect(late).toHaveLength(1);
        expect(late[0]!.updateDataModel).toMatchObject({
            surfaceId: "ab-1",
            path: "/result",
            value: RESULT_ABORTED,
        });
        expect(withAgentDocsMock).not.toHaveBeenCalled();
    });

    it("已 aborted 的 signal 立即返回 aborted 且不挂起、不注册 handler", async () => {
        const ac = new AbortController();
        ac.abort();
        const outcome = await awaitPermissionDecision("ab-pre", "sess-1", undefined, ac.signal);
        expect(outcome).toEqual({ kind: "aborted" });
        expect(pendingCountForTest()).toBe(0);
        expect(handlers.get("ab-pre")).toBeUndefined();
    });

    it("正常提交与 cleanupPermissionSession 均移除 abort 监听防泄漏", async () => {
        const ac1 = new AbortController();
        const removeSpy1 = vi.spyOn(ac1.signal, "removeEventListener");
        const p1 = awaitPermissionDecision("ab-rm-1", "sess-1", undefined, ac1.signal);
        await handlePermissionSubmit(submitPayload("ab-rm-1", "allow-once"));
        await expect(p1).resolves.toEqual({ kind: "allow-once" });
        expect(removeSpy1).toHaveBeenCalledWith("abort", expect.any(Function));

        const ac2 = new AbortController();
        const removeSpy2 = vi.spyOn(ac2.signal, "removeEventListener");
        const p2 = awaitPermissionDecision("ab-rm-2", "sess-1", undefined, ac2.signal);
        cleanupPermissionSession("sess-1");
        await expect(p2).resolves.toEqual({ kind: "session-deleted" });
        expect(removeSpy2).toHaveBeenCalledWith("abort", expect.any(Function));
    });

    it("已结算条目超 MAX_SETTLED_ENTRIES 时按插入序仅淘汰最旧已结算项并注销 handler，不伤在飞挂起项", async () => {
        const live1 = awaitPermissionDecision("live-1", "sess-2", undefined);
        const live2 = awaitPermissionDecision("live-2", "sess-2", undefined);

        const totalSettled = MAX_SETTLED_ENTRIES + 5;
        for (let i = 0; i < totalSettled; i++) {
            const id = `settled-${i}`;
            const p = awaitPermissionDecision(id, "sess-1", undefined);
            await handlePermissionSubmit(submitPayload(id, "allow-once"));
            await expect(p).resolves.toEqual({ kind: "allow-once" });
        }

        for (let i = 0; i < 5; i++) {
            expect(handlers.get(`settled-${i}`)).toBeUndefined();
            const stale = await handlePermissionSubmit(submitPayload(`settled-${i}`, "allow-once"));
            expect(stale[0]!.updateDataModel).toMatchObject({ value: RESULT_STALE });
        }
        const lateKeep = await handlePermissionSubmit(submitPayload("settled-5", "allow-once"));
        expect(lateKeep[0]!.updateDataModel).toMatchObject({ value: RESULT_ALLOWED_ONCE });
        expect(pendingCountForTest()).toBe(MAX_SETTLED_ENTRIES + 2);

        expect(handlers.get("live-1")).toBeDefined();
        expect(handlers.get("live-2")).toBeDefined();
        await handlePermissionSubmit(submitPayload("live-1", "allow-once"));
        await handlePermissionSubmit(submitPayload("live-2", "deny"));
        await expect(live1).resolves.toEqual({ kind: "allow-once" });
        await expect(live2).resolves.toEqual({ kind: "deny" });
    });

    it("pinned 与 onEvict 回调：驱逐时 fail-closed 释放挂起工具调用", async () => {
        const live = awaitPermissionDecision("ev-1", "sess-1", undefined);
        const h = handlers.get("ev-1")!;
        expect(h.pinned).toBe(true);
        h.onEvict?.();
        await expect(live).resolves.toEqual({ kind: "aborted" });
        expect(h.pinned).toBe(false);
    });
});

describe("allow-session 落盘期间并发竞态防护", () => {
    it("allow-session 挂在 withAgentDocs 期间被 abort：绝不向 SessionApprovals 写入批准规则", async () => {
        let releaseLock!: () => void;
        const lockGate = new Promise<void>(resolve => { releaseLock = resolve; });
        const doc = { approvals: ["delete:old"] };
        const commitFn = vi.fn(async (fn: (tx: unknown) => Promise<void>) => fn({ doc: async () => doc }));
        withAgentDocsMock.mockImplementationOnce(async (_agentId: string, job: (h: unknown) => Promise<unknown>) => {
            await lockGate;
            return job({ commit: commitFn });
        });

        const ac = new AbortController();
        const pending = awaitPermissionDecision(
            "race-abort",
            "sess-1",
            { agentId: "a1", rootConversationId: 42, keys: ["delete:rm -rf *"] },
            ac.signal,
        );

        const allowPromise = handlePermissionSubmit(submitPayload("race-abort", "allow-session"));
        ac.abort();
        await expect(pending).resolves.toEqual({ kind: "aborted" });

        releaseLock();
        const replies = await allowPromise;
        expect(commitFn).not.toHaveBeenCalled();
        expect(doc.approvals).toEqual(["delete:old"]);
        expect(replies[0]!.updateDataModel).toMatchObject({ value: RESULT_ABORTED });
    });

    it("allow-session 挂在 withAgentDocs 期间并发 deny：settling 拦截抢跑", async () => {
        let releaseLock!: () => void;
        const lockGate = new Promise<void>(resolve => { releaseLock = resolve; });
        const doc = { approvals: ["delete:old"] };
        withAgentDocsMock.mockImplementationOnce(async (_agentId: string, job: (h: unknown) => Promise<unknown>) => {
            await lockGate;
            return job({ commit: (fn: (tx: unknown) => Promise<void>) => Promise.resolve(fn({ doc: async () => doc })) });
        });

        const pending = awaitPermissionDecision(
            "race-deny",
            "sess-1",
            { agentId: "a1", rootConversationId: 42, keys: ["execute:npm install"] },
        );

        const allowPromise = handlePermissionSubmit(submitPayload("race-deny", "allow-session"));
        const denyReplies = await handlePermissionSubmit(submitPayload("race-deny", "deny", "不要执行"));
        expect(denyReplies).toEqual([]);

        releaseLock();
        const allowReplies = await allowPromise;
        await expect(pending).resolves.toEqual({ kind: "allow-session" });
        expect(allowReplies[0]!.updateDataModel).toMatchObject({ value: RESULT_ALLOWED_SESSION });
        expect(doc.approvals).toEqual(["delete:old", "execute:npm install"]);
    });

    it("allow-session 的 withAgentDocs 抛错后不死锁，settling 正确复位且正常结算", async () => {
        withAgentDocsMock.mockRejectedValueOnce(new Error("doc write failed"));
        const pending = awaitPermissionDecision(
            "race-err",
            "sess-1",
            { agentId: "a1", rootConversationId: 42, keys: ["execute:npm install"] },
        );

        const replies = await handlePermissionSubmit(submitPayload("race-err", "allow-session"));
        await expect(pending).resolves.toEqual({ kind: "allow-session" });
        expect(replies[0]!.updateDataModel).toMatchObject({
            value: "✅ 已允许（本会话记忆写入失败，下次仍会询问）",
        });

        const late = await handlePermissionSubmit(submitPayload("race-err", "deny"));
        expect(late[0]!.updateDataModel).toMatchObject({
            value: "✅ 已允许（本会话记忆写入失败，下次仍会询问）",
        });
    });
});
