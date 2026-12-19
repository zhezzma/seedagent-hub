import { mkdirSync, readFileSync, rmSync, existsSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";

const tempRoot = vi.hoisted(() => {
    const fs = require("node:fs");
    const os = require("node:os");
    const path = require("node:path");
    return fs.mkdtempSync(path.join(os.tmpdir(), "external-links-settings-routes-test-"));
});

import { createExternalLinksSettingsRoutes } from "@/extensions/external-links/settings-routes.js";
import {
    configureExternalLinks,
    loadExternalLinks,
    saveExternalLinks,
} from "@/extensions/external-links/links.js";

const linksDir = join(tempRoot, "extension-data", "external-links");
const linksFile = join(linksDir, "external-links.json");
configureExternalLinks({ dataDir: linksDir, warn: vi.fn() });

function buildApp(): Hono {
    const app = new Hono();
    app.route("/api/extensions/external-links", createExternalLinksSettingsRoutes());
    return app;
}

function seed(links: Array<{ id: string; name: string; url: string; createdAt: number }>) {
    saveExternalLinks(links);
}

beforeEach(() => {
    if (existsSync(linksFile)) rmSync(linksFile);
});

afterAll(() => {
    rmSync(tempRoot, { recursive: true, force: true });
});

describe("external-links settings routes", () => {
    it("GET /settings returns current links and corrupt=false", async () => {
        const seeded = [
            { id: "id-1", name: "A", url: "https://a.com", createdAt: 1 },
            { id: "id-2", name: "", url: "https://b.com", createdAt: 2 },
        ];
        seed(seeded);

        const res = await buildApp().request("/api/extensions/external-links/settings");
        expect(res.status).toBe(200);
        await expect(res.json()).resolves.toEqual({
            ok: true,
            payload: { links: seeded, corrupt: false },
        });
    });

    it("POST /settings/links appends new link without overwriting existing ones", async () => {
        seed([{ id: "old-1", name: "A", url: "https://a.com", createdAt: 111 }]);
        const res = await buildApp().request("/api/extensions/external-links/settings/links", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ name: "生产 | 监控", url: "https://monitor.example.com" }),
        });
        expect(res.status).toBe(200);
        const body = await res.json() as { ok: boolean; payload: { link: Record<string, any>; links: Array<Record<string, any>> } };
        expect(body.ok).toBe(true);
        expect(body.payload.link).toMatchObject({ name: "生产 | 监控", url: "https://monitor.example.com" });
        expect(body.payload.links).toHaveLength(2);
        expect(body.payload.links[0]).toMatchObject({ id: "old-1", name: "A", url: "https://a.com", createdAt: 111 });

        const saved = loadExternalLinks();
        expect(saved).toHaveLength(2);
        expect(saved[0].id).toBe("old-1");
        expect(saved[1].name).toBe("生产 | 监控");
    });

    it("POST /settings/links rejects invalid URL, duplicate URL, and >100 links", async () => {
        const app = buildApp();
        for (const bad of [{ name: "X", url: "" }, { name: "X", url: "javascript:alert(1)" }, {}]) {
            const res = await app.request("/api/extensions/external-links/settings/links", {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify(bad),
            });
            expect(res.status).toBe(400);
        }
        expect(loadExternalLinks()).toEqual([]);

        seed([{ id: "id-1", name: "A", url: "https://a.com", createdAt: 1 }]);
        const dup = await app.request("/api/extensions/external-links/settings/links", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ name: "A2", url: "https://a.com" }),
        });
        expect(dup.status).toBe(409);
        expect(((await dup.json()) as { error: string }).error).toContain("已存在");

        seed(Array.from({ length: 100 }, (_, i) => ({ id: `id-${i}`, name: "", url: `https://e.com/${i}`, createdAt: i })));
        const full = await app.request("/api/extensions/external-links/settings/links", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ name: "", url: "https://new.com" }),
        });
        expect(full.status).toBe(400);
        expect(((await full.json()) as { error: string }).error).toContain("100");
    });

    it("DELETE /settings/links/:id removes link and returns 404 for unknown id", async () => {
        seed([
            { id: "id-1", name: "A", url: "https://a.com", createdAt: 1 },
            { id: "id-2", name: "B", url: "https://b.com", createdAt: 2 },
        ]);
        const app = buildApp();
        const del = await app.request("/api/extensions/external-links/settings/links/id-1", { method: "DELETE" });
        expect(del.status).toBe(200);
        const body = await del.json() as { ok: boolean; payload: { links: Array<{ id: string }> } };
        expect(body.payload.links.map((l) => l.id)).toEqual(["id-2"]);
        expect(loadExternalLinks().map((l) => l.id)).toEqual(["id-2"]);

        const missing = await app.request("/api/extensions/external-links/settings/links/nope", { method: "DELETE" });
        expect(missing.status).toBe(404);
    });

    it("PUT /settings updates inline edits preserving id/createdAt and ignores legacy body.new", async () => {
        seed([{ id: "old-1", name: "A", url: "https://a.com", createdAt: 111 }]);
        const res = await buildApp().request("/api/extensions/external-links/settings", {
            method: "PUT",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
                items: [{ name: "文档 | Wiki", url: "https://a.com" }],
                new: { name: "告警 | P0", url: "https://alert.example.com" },
            }),
        });
        expect(res.status).toBe(200);
        const body = await res.json() as { ok: boolean; payload: { links: Array<Record<string, any>> } };
        expect(body.payload.links).toEqual([
            { id: "old-1", name: "文档 | Wiki", url: "https://a.com", createdAt: 111 },
        ]);
    });

    it("PUT /settings rejects invalid items or non-array items", async () => {
        const app = buildApp();
        const badItem = await app.request("/api/extensions/external-links/settings", {
            method: "PUT",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ items: [{ name: "", url: "javascript:x" }] }),
        });
        expect(badItem.status).toBe(400);

        const nonArray = await app.request("/api/extensions/external-links/settings", {
            method: "PUT",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ items: "nope" }),
        });
        expect(nonArray.status).toBe(400);
        expect(loadExternalLinks()).toEqual([]);
    });

    it("corrupt JSON file is reported by GET /settings and protected against PUT/POST/DELETE", async () => {
        mkdirSync(dirname(linksFile), { recursive: true });
        const corruptRaw = "{ broken json payload";
        writeFileSync(linksFile, corruptRaw, "utf8");
        const app = buildApp();

        const getRes = await app.request("/api/extensions/external-links/settings");
        expect(getRes.status).toBe(200);
        const getBody = await getRes.json() as { ok: boolean; payload: { corrupt: boolean; error: string } };
        expect(getBody.payload.corrupt).toBe(true);
        expect(getBody.payload.error).toContain("JSON 损坏");

        const putRes = await app.request("/api/extensions/external-links/settings", {
            method: "PUT",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ items: [{ name: "A", url: "https://a.com" }] }),
        });
        expect(putRes.status).toBe(409);
        expect(readFileSync(linksFile, "utf8")).toBe(corruptRaw);

        const postRes = await app.request("/api/extensions/external-links/settings/links", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ name: "A", url: "https://a.com" }),
        });
        expect(postRes.status).toBe(409);
        expect(readFileSync(linksFile, "utf8")).toBe(corruptRaw);

        const delRes = await app.request("/api/extensions/external-links/settings/links/id-1", { method: "DELETE" });
        expect(delRes.status).toBe(409);
        expect(readFileSync(linksFile, "utf8")).toBe(corruptRaw);
    });
});
