import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import { serve } from "@hono/node-server";
import type { ServerType } from "@hono/node-server";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { activate, createWebSearchTool } from "../../../src/extensions/web-search/index.js";
import { CONFIG_FILE, type SearchConfig } from "../../../src/extensions/web-search/config.js";
import { createMockExtensionContext } from "../../helpers/mock-ctx.js";

const TAVILY = "https://api.tavily.com/search";
const KEENABLE = "https://api.keenable.ai/v1/search";
const textOf = (result: { output?: Array<{type:string; text?:string}> }) =>
    (result.output ?? []).map(block => block.text ?? "").join("\n");
const config = (mode: SearchConfig["mode"] = "tavily"): SearchConfig => ({
    mode, keenableMode: "realtime", apiKeys: { tavily: ["tavily-test-key-1", "tavily-test-key-2"], keenable: ["keenable-test-key"] },
});
const execute = (tool: ReturnType<typeof createWebSearchTool>, signal?: AbortSignal, maxResults = 4) =>
    tool.execute({ query: "fixture query", maxResults }, {} as never, { abortSignal: signal } as never);

describe("web-search extension (real local provider HTTP fixture)", () => {
    let root: string;
    let ctx: ReturnType<typeof createMockExtensionContext>;
    let app: Hono;
    let server: ServerType;
    let hits: Array<{ provider: string; auth: string | undefined; key: string | undefined; body: any }>;
    let status: Record<"tavily"|"keenable",number>;
    let result: Record<"tavily"|"keenable",unknown>;
    let delay: number;
    let both: boolean;
    let bothArrived: () => void;
    let gate: Promise<void>;
    const originalFetch = globalThis.fetch;
    const settings = () => "/api/extensions/web-search/settings";

    beforeEach(async () => {
        root = mkdtempSync(join(tmpdir(), "web-search-test-"));
        ctx = createMockExtensionContext({ id: "web-search", dataRoot: root });
        const declare=vi.spyOn(ctx.host.credentials,"declareFiles");
        const activation = activate(ctx);
        expect(declare).toHaveBeenCalledExactlyOnceWith(["config.json"]);
        expect(activation.extension?.name).toBe("web-search");
        expect(activation.extension?.tools?.map(tool => tool.name)).toEqual(["web_search"]);
        expect(activation.contributions?.toolCapabilities?.["public-web-search"]).toEqual(["web_search"]);
        app = new Hono();
        activation.server!.mountRoutes!(app, "/api/extensions/web-search");
        hits = [];
        status = { tavily: 200, keenable: 200 };
        result = {
            tavily: { results: [
                { title: "Shared Tavily", url: "https://example.com/a?utm_source=tracker#heading", content: "Tavily snippet" },
                { title: "Tavily unique", url: "https://example.com/t", content: "T unique" },
            ] },
            keenable: { results: [
                { title: "Shared Keenable", url: "https://example.com/a", snippet: "Keenable shared snippet" },
                { title: "Keenable unique", url: "https://example.com/k", snippet: "K unique" },
                { title: "Unsafe", url: "javascript:foo" },
            ] },
        };
        delay = 0; both = false;
        gate = new Promise<void>(resolve => { bothArrived = resolve; });
        const providerApp = new Hono();
        providerApp.post("/:provider", async c => {
            const provider = c.req.param("provider") as "tavily"|"keenable";
            hits.push({ provider, auth: c.req.header("Authorization"), key: c.req.header("X-API-Key"), body: await c.req.json() });
            if (hits.length >= 2) bothArrived();
            if (both) await gate; // Sequential execution cannot reach the second provider.
            if (delay) await new Promise(resolve => setTimeout(resolve, delay));
            if (status[provider] !== 200) return new Response("upstream-secret-should-never-appear", { status: status[provider] });
            return c.json(result[provider]);
        });
        server = serve({ fetch: providerApp.fetch, port: 0, hostname: "127.0.0.1" });
        if (!server.listening) await once(server, "listening");
        const port = (server.address() as { port: number }).port;
        vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
            const url = String(input);
            if (url !== TAVILY && url !== KEENABLE) throw new Error("Unexpected external request");
            expect(init?.redirect).toBe("error");
            return originalFetch(`http://127.0.0.1:${port}/${url === TAVILY ? "tavily" : "keenable"}`, init);
        });
    });
    afterEach(async () => {
        bothArrived?.();
        vi.restoreAllMocks();
        if (server) {
            server.closeAllConnections?.();
            await new Promise<void>(resolve => server.close(() => resolve()));
        }
        if (root) rmSync(root, { recursive: true, force: true });
    });

    it("uses the registered tool in single Tavily mode and rotates only configured key pool", async () => {
        ctx.host.credentials.writeJson(CONFIG_FILE, config());
        vi.spyOn(Math, "random").mockReturnValue(0.9);
        const tool = activate(ctx).extension!.tools![0] as ReturnType<typeof createWebSearchTool>;
        const output = await execute(tool);
        expect(hits).toEqual([{ provider: "tavily", auth: "Bearer tavily-test-key-2", key: undefined,
            body: { query: "fixture query", max_results: 4, search_depth: "basic", include_answer: false } }]);
        expect(textOf(output)).toContain("Tavily snippet");
        expect(output.details).toMatchObject({ mode: "tavily", resultCount: 2, providers: ["tavily"], errors: [] });
    });

    it("uses only Keenable with official X-API-Key and search mode, filters invalid URL", async () => {
        ctx.host.credentials.writeJson(CONFIG_FILE, config("keenable"));
        const output = await execute(createWebSearchTool(ctx.host.credentials));
        expect(hits).toEqual([{ provider: "keenable", auth: undefined, key: "keenable-test-key",
            body: { query: "fixture query", max_results: 4, mode: "realtime" } }]);
        expect(output.details).toMatchObject({ mode: "keenable", resultCount: 2, providers: ["keenable"], errors: [] });
        expect(textOf(output)).toContain("K unique");
        expect(textOf(output)).not.toContain("Unsafe");
    });

    it("runs mixed concurrently, intersects URL attribution and caps combined unique results", async () => {
        ctx.host.credentials.writeJson(CONFIG_FILE, config("mixed"));
        both = true;
        const output = await execute(createWebSearchTool(ctx.host.credentials, 1000), undefined, 3);
        expect(hits.map(x => x.provider).sort()).toEqual(["keenable", "tavily"]);
        expect(output.details).toMatchObject({ resultCount: 3, providers: ["tavily", "keenable"], results: [
            { title: "Shared Tavily", sources: ["tavily", "keenable"] },
            { title: "Tavily unique", sources: ["tavily"] },
            { title: "Keenable unique", sources: ["keenable"] },
        ] });
        expect(textOf(output)).toContain("[Tavily / Keenable]");
    });

    it("reports partial and total failures without retries or upstream error-body disclosure", async () => {
        ctx.host.credentials.writeJson(CONFIG_FILE, config("mixed"));
        status.tavily = 429;
        const mixed = await execute(createWebSearchTool(ctx.host.credentials));
        expect(mixed.details).toMatchObject({ resultCount: 2, errors: [{ provider: "tavily", message: "Rate limited (429)" }] });
        expect(textOf(mixed)).not.toContain("upstream-secret");
        expect(hits).toHaveLength(2);
        status.keenable = 402;
        hits = [];
        await expect(execute(createWebSearchTool(ctx.host.credentials))).rejects.toThrow("Keenable: Insufficient balance (402)");
        expect(hits).toHaveLength(2);
        ctx.host.credentials.writeJson(CONFIG_FILE, config("tavily"));
        hits = [];
        await expect(execute(createWebSearchTool(ctx.host.credentials))).rejects.toThrow("Tavily: Rate limited (429)");
        expect(hits).toHaveLength(1);
    });

    it("never calls another platform when a selected key is missing, and treats malformed upstream data as a failure", async () => {
        await expect(execute(createWebSearchTool(ctx.host.credentials))).rejects.toThrow("Configure API keys");
        const c = config("mixed"); c.apiKeys.keenable = [];
        ctx.host.credentials.writeJson(CONFIG_FILE, c);
        await expect(execute(createWebSearchTool(ctx.host.credentials))).rejects.toThrow("Keenable");
        expect(hits).toHaveLength(0);
        ctx.host.credentials.writeJson(CONFIG_FILE, config("tavily"));
        result.tavily = { notResults: [] };
        await expect(execute(createWebSearchTool(ctx.host.credentials))).rejects.toThrow("Invalid search response");
        result.tavily = { results: [] };
        expect((await execute(createWebSearchTool(ctx.host.credentials))).details).toMatchObject({ resultCount: 0, errors: [] });
    });

    it("bounds untrusted response bodies before parsing", async () => {
        ctx.host.credentials.writeJson(CONFIG_FILE, config("tavily"));
        result.tavily = { results: [{ title: "Oversized", url: "https://example.com", content: "X".repeat(2 * 1024 * 1024) }] };
        await expect(execute(createWebSearchTool(ctx.host.credentials))).rejects.toThrow("Search response too large");
        expect(hits).toHaveLength(1);
    });

    it("honors timeout and cancellation, does not retry", async () => {
        ctx.host.credentials.writeJson(CONFIG_FILE, config("tavily"));
        delay = 250;
        await expect(execute(createWebSearchTool(ctx.host.credentials, 50))).rejects.toThrow("Search timed out");
        expect(hits.length).toBeLessThanOrEqual(1);
        hits = [];
        const controller = new AbortController();
        const pending = execute(createWebSearchTool(ctx.host.credentials), controller.signal);
        await vi.waitFor(() => expect(hits).toHaveLength(1), { timeout: 1000, interval: 10 });
        controller.abort();
        expect((await pending).details).toMatchObject({ aborted: true, results: [] });
        expect((await execute(createWebSearchTool(ctx.host.credentials), controller.signal)).details).toMatchObject({ aborted: true });
        expect(hits).toHaveLength(1);
    });

    it("mounts native settings API, stores credentials via SDK and returns only key counts", async () => {
        const body = { mode: "mixed", keenableMode: "pro", apiKeys: { tavily: "T-1:T-2", keenable: "K-1" } };
        const owner = { Authorization:"Bearer test-token" };
        const auth=ctx.host.authPrincipal;
        ctx.host.authPrincipal=request=>request.headers.get("Authorization")==="Bearer paired" ? {kind:"device",id:"fixture-device",label:"Fixture"} : auth(request);
        const put = (input:unknown, token="test-token") => app.request(settings(), { method: "PUT", headers: { "Content-Type":"application/json",Authorization:"Bearer "+token }, body: JSON.stringify(input) });
        expect((await app.request(settings())).status).toBe(401);
        const initial = await (await app.request(settings(),{headers:owner})).json();
        expect(initial.payload).toEqual({ mode: "tavily", keenableMode: "pro", keyCounts: { tavily: 0, keenable: 0 }, canEdit:true });
        const device=await app.request(settings(),{headers:{Authorization:"Bearer paired"}});
        expect((await device.json()).payload).toEqual({...initial.payload,canEdit:false});
        expect((await put(body,"paired")).status).toBe(403);
        expect(ctx.host.credentials.readJson(CONFIG_FILE)).toBeUndefined();
        const res = await put(body);
        expect(res.status).toBe(200);
        expect(res.headers.get("Cache-Control")).toBe("no-store");
        const raw = await res.text();
        expect(raw).not.toContain("T-1");
        expect(raw).not.toContain("K-1");
        expect((await put({mode:"keenable",keenableMode:"pro",apiKeys:{tavily:null}},"paired")).status).toBe(403);
        expect(ctx.host.credentials.readJson(CONFIG_FILE)).toEqual({ mode: "mixed", keenableMode: "pro", apiKeys: { tavily: ["T-1","T-2"], keenable: ["K-1"] } });
        expect((await put({ mode: "keenable", keenableMode: "realtime", apiKeys: { tavily: null } })).status).toBe(200);
        expect(ctx.host.credentials.readJson(CONFIG_FILE)).toMatchObject({ apiKeys: { tavily: [], keenable: ["K-1"] } });
        expect((await put({ mode: "mixed", keenableMode: "pro", apiKeys: { keenable: "" } })).status).toBe(400);
        expect(ctx.host.credentials.readJson(CONFIG_FILE)).toMatchObject({ mode: "keenable", apiKeys: { keenable: ["K-1"] } });
        ctx.host.credentials.writeJson(CONFIG_FILE, { corrupted: true });
        expect((await app.request(settings(),{headers:owner})).status).toBe(503);
        expect((await put(body)).status).toBe(503);
        expect(ctx.host.credentials.readJson(CONFIG_FILE)).toEqual({ corrupted: true });
        expect(hits).toHaveLength(0);
    });
});
