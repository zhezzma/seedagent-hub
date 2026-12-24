/** Private, host-authenticated project terminal routes. Output cursors are raw byte offsets. */
import { Hono, type Context } from "hono";
import { fail, reply, type ExtensionContext } from "@seedagent/sdk";
import { MAX_INPUT_BYTES, TerminalError, type TerminalStore, type TerminalOpenInput } from "./terminal-store.js";

async function payload(c: Context): Promise<Record<string, unknown>> {
    const body = await c.req.json().catch(() => undefined);
    if (!body || typeof body !== "object" || Array.isArray(body)) throw new TerminalError("Invalid JSON");
    return body;
}
function bytesFromBody(body: Record<string,unknown>): string | Uint8Array {
    if (typeof body.data === "string" && body.dataBase64 === undefined) return body.data;
    if (body.data === undefined && typeof body.dataBase64 === "string" &&
        body.dataBase64.length <= Math.ceil(MAX_INPUT_BYTES/3)*4 && /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(body.dataBase64)) {
        return Buffer.from(body.dataBase64,"base64");
    }
    throw new TerminalError("Provide either data or dataBase64");
}
export function createTerminalRoutes(ctx: ExtensionContext, store: TerminalStore): Hono {
    const app = new Hono();
    app.onError((error,c)=>{
        if (error instanceof TerminalError) return fail(c,error.message,error.status);
        ctx.log.warn("[project-runtime] Terminal operation failed");
        return fail(c,"Terminal operation failed",503);
    });
    app.get("/terminal-engine/status", c=>reply(c,store.engine.status()));
    app.post("/terminal-engine/install",async c=>reply(c,await store.install()));
    app.get("/agents/:agentId/terminals", c=>reply(c,{terminals:store.list(c.req.param("agentId")), ...store.engine.status()}));
    app.post("/agents/:agentId/terminals",async c=>reply(c,await store.open(c.req.param("agentId"),await payload(c) as unknown as TerminalOpenInput),201));
    app.get("/agents/:agentId/terminals/:id/output",async c=>{
        const from=c.req.query("from");
        return reply(c,await store.output(c.req.param("agentId"),c.req.param("id"),from===undefined?0:Number(from)));
    });
    app.post("/agents/:agentId/terminals/:id/input",async c=>reply(c,
        await store.input(c.req.param("agentId"),c.req.param("id"),bytesFromBody(await payload(c)))));
    app.post("/agents/:agentId/terminals/:id/resize",async c=>{
        const body=await payload(c);
        if (typeof body.cols !== "number" || typeof body.rows !== "number") throw new TerminalError("Invalid terminal dimensions");
        return reply(c,await store.resize(c.req.param("agentId"),c.req.param("id"),body.cols,body.rows));
    });
    app.post("/agents/:agentId/terminals/:id/stop",async c=>reply(c,await store.stop(c.req.param("agentId"),c.req.param("id"))));
    app.delete("/agents/:agentId/terminals/:id",async c=>{
        await store.delete(c.req.param("agentId"),c.req.param("id"));
        return reply(c,{deleted:true});
    });
    return app;
}
