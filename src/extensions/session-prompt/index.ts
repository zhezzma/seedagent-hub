import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Hono } from "hono";
import { defineExtension, section } from "@earendil-works/pi-durable";
import { definePlugin, encodeSessionId, isSafeSessionId, decodeSessionId, fail, reply, type ExtensionContext } from "@seedagent/sdk";
import { writeFileAtomicSync } from "../../shared/atomic-write.js";

const MAX_CHARS = 100_000;
const DIR = "session-prompt";
const FILE = "PROMPT.md";

function promptPath(ctx: ExtensionContext, sessionId: string): string {
    return join(ctx.paths.sessionDataDir(sessionId), DIR, FILE);
}

/** One real file owned by this extension. No cache: each prompt preparation sees the latest committed text. */
function readPrompt(ctx: ExtensionContext, sessionId: string): string {
    const file = promptPath(ctx, sessionId);
    try {
        const stat = lstatSync(file);
        if (!stat.isFile()) throw new Error("Invalid session prompt file");
        if (stat.size > MAX_CHARS * 4) throw new Error("Session prompt is too long");
        const content = readFileSync(file, "utf8");
        if (content.length > MAX_CHARS) throw new Error("Session prompt is too long");
        return content;
    } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") return "";
        throw err;
    }
}

function validSessionId(id: string): boolean {
    return isSafeSessionId(id) && Boolean(decodeSessionId(id));
}

export const activate = definePlugin((ctx: ExtensionContext) => {
    const extension = defineExtension({
        name: "session-prompt",
        sections: [
            section("session-prompt", async (input, context) => {
                const agentId = await ctx.sessions.readAgentId(input.read, context);
                if (!agentId) return undefined;
                const root = await ctx.sessions.resolveSessionScopeId(input.read, input.conversationId, context);
                const sessionId = encodeSessionId(agentId, root);
                try {
                    const prompt = readPrompt(ctx, sessionId);
                    return prompt.trim() ? "## Session instructions\n\n" + prompt : undefined;
                } catch (err) {
                    // A section exception would make pi-durable keep the old prompt. A broken file
                    // must not silently reuse stale instructions.
                    ctx.log.warn("Unable to read session prompt: " + String(err), sessionId);
                    return undefined;
                }
            }, { tag: false }),
        ],
    });
    const routes = new Hono();
    routes.get("/sessions/:sessionId", async (c) => {
        const id = c.req.param("sessionId");
        if (!validSessionId(id) || !await ctx.sessions.exists(id)) return fail(c, "Session not found", 404);
        try {
            return reply(c, { content: readPrompt(ctx, id) });
        } catch (err) {
            return fail(c, "Unable to read session prompt: " + String(err), 500);
        }
    });
    routes.put("/sessions/:sessionId", async (c) => {
        const id = c.req.param("sessionId");
        const body: unknown = await c.req.json().catch(() => undefined);
        if (!validSessionId(id) || !await ctx.sessions.exists(id)) return fail(c, "Session not found", 404);
        const content = body && typeof body === "object" && "content" in body ? body.content : undefined;
        if (typeof content !== "string" || content.length > MAX_CHARS || content.includes("\0")) {
            return fail(c, "Invalid session prompt content", 400);
        }
        // Atomic replacement avoids a partially written prompt while a model prepares its next request.
        writeFileAtomicSync(promptPath(ctx, id), content, { windowsRetry: {} });
        return reply(c, { content });
    });
    return {
        extension,
        server: {
            mountRoutes: (app, basePath) => { app.route(basePath, routes); },
            // One JS character may serialize as six JSON bytes (Unicode escapes).
            // The host already resolves /sessions/:sessionId for extension scope checks.
            maxJsonBytes: MAX_CHARS * 6 + 128,
        },
    };
});
