import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SessionApprovals } from "@/extensions/permission-gate/policy.js";
import { RESULT_ALLOWED_ONCE, RESULT_ALLOWED_SESSION, RESULT_DENIED, RESULT_STALE } from "@/extensions/permission-gate/render.js";
import {
    MAX_SETTLED_ENTRIES, RESULT_ABORTED, awaitPermissionDecision, cancelPermissionRequest, cleanupPermissionSession,
    configurePermissionPending, disposePermissionPending, handlePermissionSubmit, pendingCountForTest, permissionStatus,
} from "@/extensions/permission-gate/pending.js";
import { createPermissionRequestRoutes } from "@/extensions/permission-gate/server-routes.js";

const withAgentDocsMock = vi.fn();
const broadcast = vi.fn();
let available = true;
const approve = { agentId: "sess", rootConversationId: 42 as never, keys: ["execute:fixture"] };
const submit = (id: string, decision: Parameters<typeof handlePermissionSubmit>[2], note?: string, session = "sess-1") =>
    handlePermissionSubmit(session, id, decision, note);
function fakeDocs(initialApprovals: string[] = []) {
    const doc = { approvals: [...initialApprovals] };
    const commit = vi.fn(async fn => fn({ doc: async (token: unknown, cid: number) => {
        expect(token).toBe(SessionApprovals);
        expect(cid).toBe(42);
        return doc;
    }}));
    withAgentDocsMock.mockImplementation(async (agentId: string, job) => {
        expect(agentId).toBe("sess");
        return job({ commit });
    });
    return { doc, commit };
}
beforeEach(() => {
    available = true;
    withAgentDocsMock.mockReset();
    broadcast.mockReset();
    fakeDocs(["delete:old"]);
    configurePermissionPending({ sessions: { withAgentDocs: withAgentDocsMock } as never, log: { warn: vi.fn() } as never, events: { broadcast } }, () => available);
});
afterEach(() => { disposePermissionPending(); vi.useRealTimers(); });

describe("permission pending and submit", () => {
    it("allows once without writing approval and preserves duplicate result", async () => {
        const pending = awaitPermissionDecision("one", "sess-1", approve);
        expect(permissionStatus("sess-1", "one")).toEqual({ pending: true, settling: false, result: "" });
        expect((await submit("one", "allow-once")).result).toBe(RESULT_ALLOWED_ONCE);
        expect((await submit("one", "deny")).result).toBe(RESULT_ALLOWED_ONCE);
        await expect(pending).resolves.toEqual({ kind: "allow-once" });
        expect(withAgentDocsMock).not.toHaveBeenCalled();
    });
    it("allows this session by writing only trusted recorded keys, deduplicating existing keys", async () => {
        const { doc, commit } = fakeDocs(["delete:old", "execute:fixture"]);
        const pending = awaitPermissionDecision("session", "sess-1", approve);
        expect((await submit("session", "allow-session")).result).toBe(RESULT_ALLOWED_SESSION);
        await expect(pending).resolves.toEqual({ kind: "allow-session" });
        expect(doc.approvals).toEqual(["delete:old", "execute:fixture"]);
        expect(commit).toHaveBeenCalledTimes(1);
    });
    it("allow-session without a recorded approval does not write a doc", async () => {
        const pending = awaitPermissionDecision("none", "sess-1", undefined);
        await submit("none", "allow-session");
        await expect(pending).resolves.toEqual({ kind: "allow-session" });
        expect(withAgentDocsMock).not.toHaveBeenCalled();
    });
    it("deny carries trimmed note and bounds it", async () => {
        const pending = awaitPermissionDecision("deny", "sess-1", approve);
        expect((await submit("deny", "deny", "  请取消  ")).result).toBe(RESULT_DENIED + "：请取消");
        await expect(pending).resolves.toEqual({ kind: "deny", note: "请取消" });
        const long = awaitPermissionDecision("long", "sess-1", approve);
        await submit("long", "deny", "x".repeat(3000));
        await expect(long).resolves.toEqual({ kind: "deny", note: "x".repeat(2000) });
        expect(withAgentDocsMock).not.toHaveBeenCalled();
    });
    it("explicit cancel cannot approve the operation", async () => {
        const pending = awaitPermissionDecision("cancel", "sess-1", approve);
        expect((await submit("cancel", "cancel")).result).toBe(RESULT_ABORTED);
        await expect(pending).resolves.toEqual({ kind: "aborted" });
        expect(withAgentDocsMock).not.toHaveBeenCalled();
    });
    it("broadcasts permission state with refreshMessages after each settlement path", async () => {
        const allowed = awaitPermissionDecision("b1", "sess-1", approve);
        await submit("b1", "allow-once");
        await allowed;
        expect(broadcast).toHaveBeenLastCalledWith({ sessionId: "sess-1", event: "ext.permission_state", refreshMessages: "always", data: { id: "b1" } });
        const cancelled = awaitPermissionDecision("b2", "sess-1", approve);
        cancelPermissionRequest("sess-1", "b2");
        await cancelled;
        expect(broadcast).toHaveBeenLastCalledWith({ sessionId: "sess-1", event: "ext.permission_state", refreshMessages: "always", data: { id: "b2" } });
        const deleted = awaitPermissionDecision("b3", "sess-1", approve);
        cleanupPermissionSession("sess-1");
        await deleted;
        expect(broadcast).toHaveBeenLastCalledWith({ sessionId: "sess-1", event: "ext.permission_state", refreshMessages: "always", data: { id: "b3" } });
    });
    it("broadcasts permission state when handlePermissionSubmit cancels", async () => {
        const cancelled = awaitPermissionDecision("b4", "sess-1", approve);
        await submit("b4", "cancel");
        await cancelled;
        expect(broadcast).toHaveBeenLastCalledWith({ sessionId: "sess-1", event: "ext.permission_state", refreshMessages: "always", data: { id: "b4" } });
    });
    it("missing, invalid and wrong-session requests cannot settle real pending entries", async () => {
        const pending = awaitPermissionDecision("real", "sess-1", approve);
        expect((await submit("unknown", "allow-once")).result).toBe(RESULT_STALE);
        expect((await submit("real", "allow-session", undefined, "sess-2")).result).toBe(RESULT_STALE);
        expect((await submit("real", "invalid" as never)).pending).toBe(true);
        expect(permissionStatus("sess-1", "real").pending).toBe(true);
        await submit("real", "deny");
        await expect(pending).resolves.toEqual({ kind: "deny" });
        expect(withAgentDocsMock).not.toHaveBeenCalled();
    });
    it("session cleanup resolves and deletes only that session", async () => {
        const p1 = awaitPermissionDecision("a", "sess-1", approve);
        const p2 = awaitPermissionDecision("b", "sess-1", approve);
        const p3 = awaitPermissionDecision("c", "sess-2", approve);
        cleanupPermissionSession("sess-1");
        await expect(p1).resolves.toEqual({ kind: "session-deleted" });
        await expect(p2).resolves.toEqual({ kind: "session-deleted" });
        expect(pendingCountForTest()).toBe(1);
        expect(permissionStatus("sess-2", "c").pending).toBe(true);
        await submit("c", "deny", undefined, "sess-2");
        await expect(p3).resolves.toEqual({ kind: "deny" });
    });
    it("abort or pre-aborted signal cannot subsequently approve", async () => {
        const ac = new AbortController();
        const pending = awaitPermissionDecision("abort", "sess-1", approve, ac.signal);
        ac.abort();
        await expect(pending).resolves.toEqual({ kind: "aborted" });
        expect((await submit("abort", "allow-session")).result).toBe(RESULT_ABORTED);
        await expect(awaitPermissionDecision("pre", "sess-1", approve, ac.signal)).resolves.toEqual({ kind: "aborted" });
        expect(pendingCountForTest()).toBe(1);
        expect(withAgentDocsMock).not.toHaveBeenCalled();
    });
    it("removes listeners after completion or cleanup", async () => {
        const ac1 = new AbortController(), ac2 = new AbortController();
        const remove1 = vi.spyOn(ac1.signal, "removeEventListener"), remove2 = vi.spyOn(ac2.signal, "removeEventListener");
        const p1 = awaitPermissionDecision("ab1", "sess-1", approve, ac1.signal);
        await submit("ab1", "allow-once");
        await p1;
        const p2 = awaitPermissionDecision("ab2", "sess-1", approve, ac2.signal);
        cleanupPermissionSession("sess-1");
        await p2;
        expect(remove1).toHaveBeenCalledWith("abort", expect.any(Function));
        expect(remove2).toHaveBeenCalledWith("abort", expect.any(Function));
    });
    it("evicts only oldest settled entries, keeping live requests", async () => {
        const live1 = awaitPermissionDecision("live1", "sess-2", approve);
        const live2 = awaitPermissionDecision("live2", "sess-2", approve);
        for (let i = 0; i < MAX_SETTLED_ENTRIES + 5; i++) {
            const id = "settled-" + i, pending = awaitPermissionDecision(id, "sess-1", undefined);
            await submit(id, "allow-once");
            await pending;
        }
        expect(permissionStatus("sess-1", "settled-0").result).toBe(RESULT_STALE);
        expect(permissionStatus("sess-1", "settled-5").result).toBe(RESULT_ALLOWED_ONCE);
        expect(pendingCountForTest()).toBe(MAX_SETTLED_ENTRIES + 2);
        await submit("live1", "allow-once", undefined, "sess-2");
        await submit("live2", "deny", undefined, "sess-2");
        await expect(live1).resolves.toEqual({ kind: "allow-once" });
        await expect(live2).resolves.toEqual({ kind: "deny" });
    });
    it("bounds live requests and refuses duplicates without evicting them", async () => {
        const lives = Array.from({length: 64}, (_, i) => awaitPermissionDecision("live-"+i,"sess-1",approve));
        await expect(awaitPermissionDecision("overflow", "sess-1", approve)).resolves.toEqual({kind:"aborted"});
        await expect(awaitPermissionDecision("live-0", "sess-1", approve)).resolves.toEqual({kind:"aborted"});
        expect(permissionStatus("sess-1", "live-0").pending).toBe(true);
        disposePermissionPending();
        expect(await Promise.all(lives)).toEqual(Array.from({length:64},()=>({kind:"aborted"})));
    });
    it("view loss / disabled state aborts waiting request and prevents approval", async () => {
        vi.useFakeTimers();
        const pending = awaitPermissionDecision("lost", "sess-1", approve);
        available = false;
        await vi.advanceTimersByTimeAsync(1000);
        await expect(pending).resolves.toEqual({ kind:"aborted" });
        expect((await submit("lost", "allow-session")).result).toBe(RESULT_STALE);
        await expect(awaitPermissionDecision("missing", "sess-1", approve)).resolves.toEqual({kind:"aborted"});
        expect(withAgentDocsMock).not.toHaveBeenCalled();
    });
    it("abort during lock wait prevents approval doc commit", async () => {
        let release!: () => void;
        const lock = new Promise<void>(r => { release = r; });
        const commit = vi.fn();
        withAgentDocsMock.mockImplementationOnce(async (_a, job) => { await lock; return job({commit}); });
        const ac = new AbortController(), pending = awaitPermissionDecision("race", "sess-1", approve, ac.signal);
        const submission = submit("race", "allow-session");
        ac.abort();
        await expect(pending).resolves.toEqual({kind:"aborted"});
        release();
        expect((await submission).result).toBe(RESULT_ABORTED);
        expect(commit).not.toHaveBeenCalled();
    });
    it("concurrent submission during approval write reports settling; no second decision", async () => {
        let release!: () => void;
        const lock = new Promise<void>(r => { release = r; });
        const doc = { approvals: ["delete:old"] };
        withAgentDocsMock.mockImplementationOnce(async (_a, job) => { await lock; return job({commit:async (fn: any)=>fn({doc:async()=>doc})}); });
        const pending = awaitPermissionDecision("race2", "sess-1", approve);
        const submission = submit("race2", "allow-session");
        expect(await submit("race2", "deny")).toMatchObject({ pending:true, settling:true });
        release();
        expect((await submission).result).toBe(RESULT_ALLOWED_SESSION);
        await expect(pending).resolves.toEqual({kind:"allow-session"});
        expect(doc.approvals).toEqual(["delete:old","execute:fixture"]);
    });
    it("approval write failure still honors the user's one-time permission, reports failed memory", async () => {
        withAgentDocsMock.mockRejectedValueOnce(new Error("synthetic doc failure"));
        const pending = awaitPermissionDecision("race3", "sess-1", approve);
        const result = await submit("race3","allow-session");
        expect(result.result).toBe("✅ 已允许（本会话记忆写入失败，下次仍会询问）");
        await expect(pending).resolves.toEqual({kind:"allow-session"});
        expect(await submit("race3","deny")).toEqual(result);
    });
    it("real extension-owned REST route validates malformed and cross-session decisions", async () => {
        const app = createPermissionRequestRoutes();
        const pending = awaitPermissionDecision("req", "sess-1", approve);
        const url = "/sessions/sess-1/permissions/req";
        const list = async (session: string) => (await (await app.request(`/sessions/${session}/interactions`)).json()).payload.pending;
        expect(await list("sess-1")).toEqual(["req"]);
        expect(await list("sess-2")).toEqual([]);
        const post = (path:string, decision: unknown) => app.request(path, {method:"POST",headers:{"Content-Type":"application/json"}, body:JSON.stringify({decision})});
        expect((await post(url, "invalid")).status).toBe(400);
        const wrong = await post("/sessions/sess-2/permissions/req","allow-session");
        expect((await wrong.json()).payload).toEqual({pending:false,settling:false,result:RESULT_STALE});
        expect((await (await app.request(url)).json()).payload.pending).toBe(true);
        expect((await post(url,"deny")).status).toBe(200);
        expect(await list("sess-1")).toEqual([]);
        await expect(pending).resolves.toEqual({kind:"deny"});
    });
});