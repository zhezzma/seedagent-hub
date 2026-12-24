import { Hono } from "hono";
import { reply, fail, type ExtensionContext } from "@seedagent/sdk";
import { listRunningProcesses } from "./terminal-store.js";
import { listProjectPorts, type ManagedPortProcess, type ListenerSnapshot } from "./ports.js";

/** Extension routes receive an authenticated host request; only agent-owned running
 * terminal identities are used, never a caller-supplied PID, address or port. */
export function createPortRoutes(ctx: ExtensionContext, options?: {
    processes?: (agentId: string) => Promise<ManagedPortProcess[]>;
    inspect?: () => Promise<ListenerSnapshot>;
    platform?: NodeJS.Platform;
}): Hono {
    const app = new Hono();
    app.get("/agents/:agentId/ports", async c => {
        const agentId = c.req.param("agentId");
        if (!agentId || /[\\/:]/.test(agentId) || agentId.includes("\0") || agentId === "." || agentId === ".."
            || /[. ]$/.test(agentId) || !ctx.agents.has(agentId)) return fail(c, "Agent not found", 404);
        if (ctx.agents.isExtensionDisabled(ctx.id, agentId)) return fail(c, "Project runtime is disabled", 403);
        try {
            const getProcesses = options?.processes ?? listRunningProcesses;
            const terminals = (await getProcesses(agentId)).filter(item => item.agentId === agentId);
            const result = await listProjectPorts(terminals, ctx.config.host().serverPort, options?.inspect, options?.platform);
            // The native OS inspection can take seconds. Recheck the agent scope and
            // live terminal identity before returning any listener that may have ended.
            if (!ctx.agents.has(agentId)) return fail(c, "Agent not found", 404);
            if (ctx.agents.isExtensionDisabled(ctx.id, agentId)) return fail(c, "Project runtime is disabled", 403);
            if (!result.available || !result.ports.length) return reply(c, result);
            const before = new Map(terminals.map(t => [t.id, t]));
            const live = new Set((await getProcesses(agentId)).filter(t => {
                const old = before.get(t.id);
                return t.agentId === agentId && old && t.pid === old.pid && t.startedAt === old.startedAt
                    && t.cwd === old.cwd && t.sessionId === old.sessionId;
            }).map(t => t.id));
            return reply(c, { ...result, ports: result.ports.filter(port => live.has(port.terminalId)) });
        } catch {
            return reply(c, { available: false, reason: "inspection_unavailable", ports: [] });
        }
    });
    return app;
}
