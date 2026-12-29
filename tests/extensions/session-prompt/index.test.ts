import { mkdtempSync, readFileSync, rmSync, existsSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ExtensionContext } from "@seedagent/sdk";
import { activate } from "../../../src/extensions/session-prompt/index.js";

const BASE = "/api/extensions/session-prompt";
let root: string;
beforeEach(() => { root = mkdtempSync(join(tmpdir(), "session-prompt-test-")); });
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

function fixture() {
    const warnings: string[] = [];
    const ctx = {
        log: { warn: (message: string) => warnings.push(message) },
        paths: { sessionDataDir: (id: string) => join(root, id) },
        sessions: {
            exists: async (id: string) => ["main-1", "main-2"].includes(id),
            readAgentId: async () => "main",
            resolveSessionScopeId: async (_reader: unknown, id: number) => id === 3 ? 1 : id,
        },
    } as unknown as ExtensionContext;
    const activation = activate(ctx);
    const app = new Hono();
    activation.server!.mountRoutes!(app, BASE);
    const section = activation.extension!.sections!.find(s => s.key === "session-prompt")!;
    const render = (id: number) => section.render({ conversationId: id, read: {} } as never, {} as never);
    const request = (id: string, content?: unknown) => app.request(BASE + "/sessions/" + encodeURIComponent(id),
        content === undefined ? undefined : { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ content }) });
    const file = (id: string) => join(root, id, "session-prompt", "PROMPT.md");
    return { render, request, file, activation, warnings };
}

describe("session prompt", () => {
    it("reads empty without creating a file, persists Markdown, isolates sessions, updates branch and next request", async () => {
        const { render, request, file } = fixture();
        expect(await render(1)).toBeUndefined();
        expect(await (await request("main-1")).json()).toEqual({ ok: true, payload: { content: "" } });
        expect(existsSync(file("main-1"))).toBe(false);
        expect((await request("main-1", "# Review\nOnly report bugs.")).status).toBe(200);
        expect(readFileSync(file("main-1"), "utf8")).toBe("# Review\nOnly report bugs.");
        expect(await render(1)).toContain("Only report bugs.");
        expect(await render(3)).toBe(await render(1));
        expect(await render(2)).toBeUndefined();
        expect((await request("main-1", "Updated instruction")).status).toBe(200);
        expect(await render(1)).toContain("Updated instruction");
        expect(await render(1)).not.toContain("Only report bugs");
        // A plain Markdown edit is observed too, without a session restart.
        writeFileSync(file("main-1"), "Edited on disk", "utf8");
        expect(await render(3)).toContain("Edited on disk");
        expect((await request("main-1", "  \n")).status).toBe(200);
        expect(await render(1)).toBeUndefined();
    });
    it("accepts the same character limit for ASCII, Chinese and JSON-escaped text", async () => {
        const { activation, request, file } = fixture();
        expect(activation.server!.resolveScopeTargets).toBeUndefined();
        for (const char of ["a", "中", "\u0001"]) {
            const content = char.repeat(100_000);
            expect(Buffer.byteLength(JSON.stringify({ content }))).toBeLessThanOrEqual(activation.server!.maxJsonBytes!);
            expect((await request("main-1", content)).status).toBe(200);
            expect(readFileSync(file("main-1"), "utf8")).toBe(content);
        }
        expect((await request("main-1", "中".repeat(100_001))).status).toBe(400);
    });
    it("drops unreadable instructions instead of replaying an old prompt and reports the read failure", async () => {
        const { render, request, file, warnings } = fixture();
        expect((await request("main-1", "Old prompt")).status).toBe(200);
        expect(await render(1)).toContain("Old prompt");
        writeFileSync(file("main-1"), "a".repeat(100_001), "utf8");
        expect(await render(1)).toBeUndefined();
        expect(warnings).toEqual([expect.stringContaining("Session prompt is too long")]);
        const failed = await request("main-1");
        expect(failed.status).toBe(500);
        expect(await failed.json()).toMatchObject({ ok: false, error: expect.stringContaining("Session prompt is too long") });
        expect((await request("main-1", "Fixed prompt")).status).toBe(200);
        expect(await render(1)).toContain("Fixed prompt");
    });
    it("rejects a missing session, non-string input and unsafe ID without creating a file", async () => {
        const { request, file } = fixture();
        expect((await request("main-3", "no")).status).toBe(404);
        expect((await request("main-1", {})).status).toBe(400);
        expect((await request("x/../main-1", "no")).status).toBe(404);
        expect(existsSync(file("main-1"))).toBe(false);
    });
});
