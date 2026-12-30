import { existsSync } from "node:fs";
import { join } from "node:path";
import { Hono, type Context } from "hono";
import { BACKGROUND_CONTEXT as CTX, type Context as ChordContext } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import type { ConversationId, Cursor, Harness, ToolExecutionApi, Tx } from "@earendil-works/pi-durable";
import { decodeSessionId, isSafeSessionId, fail, reply, type ExtensionContext } from "@seedagent/sdk";
import { isRecord } from "./record.js";

interface Panel { id: string; sessionId: string }
type Stored<P> = P & { interaction?: { id: string; kind: "answer"; label: string; callId: string } };
type Answer = { text: string; content: string; receipt: JsonValue };
type Status = { state: "pending"; requestId: string } | { state: "queued" | "closed" | "revoked" | "unavailable" }
    | { state: "submitted"; receipt: unknown } | { state: "graded"; receipt: unknown; grade: unknown };
interface Card<P> { panel: Stored<P>; entryId: string; status: Status }
interface PanelSpec<P> {
    kind: string;
    event: string;
    title(panel: P): string;
    answer(panel: P, input: Record<string, unknown>): Answer | undefined;
    /** 识别本扩展的旧版已提交/已判分条目；共享层只扫描 transcript，不认识扩展私有 kind。 */
    legacyStatus?(kind: string, data: Record<string, unknown>): Status | undefined;
}

/** Each extension owns its own instance. The transcript owns cards/closures and the native
 * submission owns delivery (including queued/withdrawn). No per-session "latest" slot. */
export function createInteractionPanels<P extends Panel>(ctx: ExtensionContext, spec: PanelSpec<P>) {
    const inFlight = new Set<string>();
    const unsupportedHost = new Error("Unsupported host");
    let disposed = false;
    ctx.onDispose(() => { disposed = true; });
    function allowed(owner: string) {
        if (disposed || ctx.agents.isExtensionDisabled(ctx.id) || ctx.agents.isExtensionDisabled(ctx.id, owner)) return false;
        const own = ctx.agents.getExtensionCatalogGlobal().find(item => item.id === ctx.id);
        return !!own?.views.some(view => view.slot === "message-block" && view.match?.customTypes?.includes(spec.kind)
            && view.entry && existsSync(join(own.dirPath, view.entry)));
    }
    function changed(sessionId: string, id: string) {
        ctx.events.broadcast({ sessionId, event: spec.event, refreshMessages: "always", data: { id } });
    }
    async function publish(api: ToolExecutionApi, context: ChordContext, panel: P) {
        const interaction = { id: panel.id, kind: "answer", label: spec.title(panel).slice(0, 120), callId: api.callId };
        await api.commit(tx => tx.appendEntry(api.conversationId, {
            kind: spec.kind, data: JSON.parse(JSON.stringify({ ...panel, interaction })),
        }), context);
    }

    async function delivery(tx: Tx, branch: ConversationId, panel: Stored<P>, entryId: string): Promise<Status> {
        // Older versions tracked unanswered cards in memory only. Keep their persisted
        // receipts/grades (handled in cards), but never infer permission to answer from absence.
        if (panel.interaction?.kind !== "answer" || panel.interaction.id !== panel.id) return { state: "unavailable" };
        let requestId = `${ctx.id}:${panel.id}`;
        for (;;) {
            const row = await tx.submissionByRequest(branch, requestId);
            if (!row) return { state: "pending", requestId };
            if (row.type !== "input") return { state: "unavailable" };
            if (row.status === "queued") return { state: "queued" };
            if (row.entry !== undefined) {
                const entry = await tx.entry(row.entry);
                const data = entry?.data;
                if (!entry || entry.conversationId !== branch || !isRecord(data) || !isRecord(data.meta)
                    || !isRecord(data.meta.replyTo) || data.meta.replyTo.entryId !== entryId || !isRecord(data.replyData)) {
                    // Legacy inputs were plain pi.user: never reopen an admitted answer without a display receipt.
                    return { state: "unavailable" };
                }
                return { state: "submitted", receipt: data.replyData };
            }
            // Abort before placement is not an answer. Retrying that same native key would silently do nothing.
            // Each abort appends one ":retry:<row.id>" ring; the chain grows with the number of aborts and every
            // ring has its own row.id, so this is a finite retry chain, not an infinite loop.
            if (row.status !== "unanswered") return { state: "unavailable" };
            requestId = `${ctx.id}:${panel.id}:retry:${row.id}`;
        }
    }

    // Newest first, including pre-compaction history. A reset is a hard barrier. Never admit
    // an inherited card from a fork, even when the owning public session ID did not change.
    async function cards(tx: Tx, branch: ConversationId, sessionId: string, only?: string) {
        const result: Card<P>[] = [];
        const settled = new Map<string, Status>();
        let cursor: Cursor | undefined;
        do {
            const page = await tx.scanEntries({ conversationId: branch, order: "descending" }, 128, cursor);
            for (const entry of page.items) {
                if (entry.kind === "pi.reset" || entry.conversationId !== branch) return result;
                const data = entry.data;
                if (!isRecord(data) || typeof data.id !== "string" || (only && data.id !== only)) continue;
                const id = data.id;
                if (entry.kind === spec.kind && data.sessionId === sessionId) {
                    const panel = data as unknown as Stored<P>;
                    const entryId = String(entry.id);
                    const status = settled.get(id) ?? await delivery(tx, branch, panel, entryId);
                    result.push({ panel, entryId, status });
                    if (only) return result;
                } else if (!settled.has(id)) {
                    if (entry.kind === `${ctx.id}:closed`) settled.set(id, { state: data.revoked ? "revoked" : "closed" });
                    const legacy = spec.legacyStatus?.(entry.kind, data);
                    if (legacy) settled.set(id, legacy);
                }
            }
            cursor = page.next;
        } while (cursor !== undefined);
        return result;
    }
    function payload(card: Card<P>) {
        const { status, panel } = card;
        if (status.state === "graded" || status.state === "submitted") {
            return { state: status.state, ...(isRecord(status.receipt) ? status.receipt : {}),
                ...(status.state === "graded" ? { grade: status.grade } : {}) };
        }
        return { state: status.state === "pending" && inFlight.has(panel.id) ? "submitting" : status.state };
    }
    async function close(tx: Tx, branch: ConversationId, card: Card<P>, revoked: boolean) {
        await tx.appendEntry(branch, { kind: `${ctx.id}:closed`, data: {
            id: card.panel.id, revoked, resolvedInteraction: card.entryId,
        } });
    }
    async function revoke(api: ToolExecutionApi, context: ChordContext, sessionId: string, id: string) {
        if (!id || inFlight.has(id)) return false;
        inFlight.add(id);
        try {
            const ok = await api.commit(async tx => {
                const [card] = await cards(tx, api.conversationId, sessionId, id);
                if (card?.status.state !== "pending") return false;
                await close(tx, api.conversationId, card, true);
                return true;
            }, context);
            if (ok) changed(sessionId, id);
            return ok;
        } finally { inFlight.delete(id); }
    }

    const routes = new Hono();
    const authenticated = (c: Context) => {
        const principal = ctx.host.authPrincipal(c.req.raw);
        return Boolean(principal && ctx.host.isAuthPrincipalActive(principal));
    };
    async function active(c: Context, sessionId: string, harness: Harness, options?: { submitting?: boolean }) {
        const ref = decodeSessionId(sessionId);
        if (!ref) return false;
        const meta = await ctx.sessions.readMeta(harness, ref.conversationId as ConversationId, CTX);
        if (!meta || meta.deleted) return false;
        // Admission first: a disabled extension or unauthenticated caller is stale (410) even on an old host.
        if (!authenticated(c) || !allowed(ref.agentId)) return false;
        // A host that predates quoted replies accepts the model text but drops the display receipt.
        // Then every card would turn "unavailable" after its answer already reached the model. Refuse instead.
        if (options?.submitting && ctx.sessions.hasPendingInteraction === undefined) throw unsupportedHost;
        return true;
    }
    async function read(c: Context, sessionId: string, id?: string) {
        const ref = decodeSessionId(sessionId);
        if (!ref || !isSafeSessionId(ref.agentId) || !await ctx.sessions.exists(sessionId)) return;
        return ctx.sessions.withDockedBranchDocs(sessionId, async (harness, branch) => {
            // 只在 commit 后复查一次鉴权/可用性；路由入口已做快速 403，这里不再重复 allowed()。
            const meta = await ctx.sessions.readMeta(harness, ref.conversationId as ConversationId, CTX);
            if (!meta || meta.deleted) return;
            const found = await harness.commit(tx => cards(tx, branch, sessionId, id), CTX);
            return authenticated(c) && allowed(ref.agentId) ? found : undefined;
        });
    }
    routes.get("/sessions/:sessionId/interactions", async c => {
        if (!authenticated(c)) return fail(c, "Unauthorized", 403);
        const found = await read(c, c.req.param("sessionId"));
        return reply(c, { pending: found?.filter(card => card.status.state === "pending").map(card => card.panel.id) ?? [] });
    });
    routes.get("/panels/:id", async c => {
        if (!authenticated(c)) return fail(c, "Unauthorized", 403);
        const card = (await read(c, c.req.query("sessionId") ?? "", c.req.param("id")))?.[0];
        return reply(c, card ? payload(card) : { state: "unavailable" });
    });
    routes.post("/panels/:id", async c => {
        if (!authenticated(c)) return fail(c, "Unauthorized", 403);
        const sessionId = c.req.query("sessionId") ?? "", id = c.req.param("id");
        let body: unknown;
        try { body = await c.req.json(); } catch { return fail(c, "Invalid JSON", 400); }
        if (!isRecord(body)) return fail(c, "Invalid answer", 400);
        if (inFlight.has(id)) return fail(c, "Submission in progress", 409);
        inFlight.add(id);
        const stale = new Error("Panel unavailable");
        let notify = false;
        try {
            const card = (await read(c, sessionId, id))?.[0];
            if (!card || ["closed", "revoked", "unavailable"].includes(card.status.state)) throw stale;
            if (card.status.state !== "pending") return reply(c, payload(card));
            const { requestId } = card.status;
            const check = async (tx: Tx, branch: ConversationId) => {
                const [current] = await cards(tx, branch, sessionId, id);
                if (current?.entryId !== card.entryId || current.status.state !== "pending" || current.status.requestId !== requestId
                    || !authenticated(c) || disposed) throw stale;
            };
            if (body.action === "close") {
                notify = true;
                const closed = await ctx.sessions.withDockedBranchDocs(sessionId, async (harness, branch) => {
                    if (!await active(c, sessionId, harness, { submitting: true })) throw stale;
                    return harness.commit(async tx => {
                        await check(tx, branch);
                        await close(tx, branch, card, false);
                        return true;
                    }, CTX);
                });
                if (!closed) throw stale;
                return reply(c, { state: "closed" });
            }
            const answer = spec.answer(card.panel, body);
            if (!answer || body.action !== undefined) return fail(c, "Invalid answer", 400);
            notify = true;
            await ctx.sessions.steer(sessionId, answer.text, {
                requestId,
                replyTo: { entryId: card.entryId, quote: spec.title(card.panel), content: answer.content, data: answer.receipt },
                beforeSubmit: async (harness, branch) => {
                    if (!await active(c, sessionId, harness, { submitting: true })) throw stale;
                    await harness.commit(tx => check(tx, branch), CTX);
                },
            });
            const current = (await read(c, sessionId, id))?.[0];
            if (!current) throw stale;
            return reply(c, current.status.state === "pending" ? { state: "pending" } : payload(current));
        } catch (error) {
            if (error === stale) return fail(c, stale.message, 410);
            if (error === unsupportedHost) return fail(c, "Host does not support quoted interaction replies", 501);
            ctx.log.warn(`[${ctx.id}] panel submission failed: ${String(error)}`);
            return fail(c, "Could not confirm submission", 500);
        } finally {
            inFlight.delete(id);
            // Other clients may have observed submitting. Refresh after releasing the lock,
            // including failed admissions, so they see pending again rather than a stale lock.
            if (notify) changed(sessionId, id);
        }
    });
    return { routes, allowed, publish, cards, changed, revoke };
}
