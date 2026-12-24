import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { fail, reply, type ExtensionContext } from "@seedagent/sdk";
import { CONFIG_FILE, InvalidSearchSettings, readConfig, settingsPayload, updateConfig } from "./config.js";

export function createSettingsRoutes(host: Pick<ExtensionContext["host"], "credentials"|"authPrincipal">) {
    const app = new Hono();
    app.get("/settings", c => {
        c.header("Cache-Control", "no-store");
        const principal=host.authPrincipal(c.req.raw);
        if(!principal)return fail(c,"Unauthorized",401);
        try { return reply(c, settingsPayload(readConfig(host.credentials),principal.kind==="owner")); }
        catch { return fail(c, "Web-search configuration unavailable", 503); }
    });
    app.put("/settings", bodyLimit({ maxSize: 88_000, onError: c => fail(c, "Settings request too large", 413) }), async c => {
        c.header("Cache-Control", "no-store");
        const principal=host.authPrincipal(c.req.raw);
        if(!principal)return fail(c,"Unauthorized",401);
        if(principal.kind!=="owner")return fail(c,"Owner credential required",403);
        const body = await c.req.json().catch(() => null);
        // Read the current persisted configuration before applying the patch. Never overwrite an unreadable credential file.
        let current;
        try { current = readConfig(host.credentials); }
        catch { return fail(c, "Web-search configuration unavailable", 503); }
        try {
            const updated = updateConfig(current, body);
            host.credentials.writeJson(CONFIG_FILE, updated);
            return reply(c, settingsPayload(updated,true));
        } catch (error) {
            if (error instanceof InvalidSearchSettings) return fail(c, error.message, 400);
            return fail(c, "Web-search configuration unavailable", 503);
        }
    });
    return app;
}
