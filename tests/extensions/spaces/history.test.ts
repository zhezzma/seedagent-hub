import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createSpacesStore, SpaceConflictError, SpaceNotFoundError, SpaceValidationError } from "@/extensions/spaces/store.js";
import { writeFileAtomicSync } from "@/shared/atomic-write.js";
import { createSpacesRoutes } from "@/extensions/spaces/server-routes.js";
import { configureSpacesEvents } from "@/extensions/spaces/events.js";
import { assembleHistoryPreview } from "@/extensions/spaces/ui-src/spaces-shared";

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "spaces-history-")); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });
const html = (n: number) => `<p>Page ${n}</p>`;

function create() {
    const store = createSpacesStore({ dataDir: dir });
    store.createApp({ id: "app", name: "Board", html: html(1) });
    return store;
}

describe("Spaces HTML version history", () => {
    it("records only changed HTML from edits/replaces, persists across reload, restores the page without changing business or metadata", () => {
        const store = create();
        expect(store.listHistory("app")).toEqual({ currentRevision: 1, versions: [] });
        store.updateApp("app", { html: html(2), expectedRevision: 1 });
        store.updateApp("app", { name: "Renamed", expectedRevision: 2 });
        store.setKv("app", "state", { active: true });
        store.createRecord("app", "cards", { title: "Keep me" }, "one");
        store.updateApp("app", { html: html(2), expectedRevision: 3 }); // same HTML, no archive
        store.updateApp("app", { edits: [{ oldText: "Page 2", newText: "Page 3" }], expectedRevision: 4 });
        const restarted = createSpacesStore({ dataDir: dir });
        expect(restarted.listHistory("app")).toMatchObject({ currentRevision: 5, versions: [{ revision: 4 }, { revision: 1 }] });
        expect(restarted.getVersion("app", 1).html).toBe(html(1));
        expect(restarted.getVersion("app", 4).html).toBe(html(2));
        expect(() => restarted.getVersion("app", 3)).toThrow(SpaceNotFoundError);
        expect(() => restarted.restoreVersion("app", 1, 4)).toThrow(SpaceConflictError);
        const recordsPath = join(dir, "app", "data", "cards.json");
        const kvPath = join(dir, "app", "data", "_kv.json");
        const records = readFileSync(recordsPath);
        const kv = readFileSync(kvPath);
        const restored = restarted.restoreVersion("app", 1, 5);
        expect(restored.html).toBe(html(1));
        expect(restored.manifest).toMatchObject({ name: "Renamed", revision: 6 });
        expect(readFileSync(recordsPath)).toEqual(records);
        expect(readFileSync(kvPath)).toEqual(kv);
        expect(restarted.getVersion("app", 5).html).toBe(html(3));
        expect(restarted.listHistory("app").versions.map(v => v.revision)).toEqual([5, 4, 1]);
        expect(() => restarted.getVersion("app", -1)).toThrow(SpaceValidationError);
        expect(() => restarted.restoreVersion("app", 1, NaN)).toThrow(SpaceValidationError);
        restarted.deleteApp("app");
        expect(existsSync(join(dir, "app", "history"))).toBe(false);
    });

    it("retains only the last twelve archived sources on disk, newest first", () => {
        const store = create();
        for (let i = 1; i <= 15; i++) store.updateApp("app", { html: html(i + 1), expectedRevision: i });
        const history = store.listHistory("app");
        expect(history.currentRevision).toBe(16);
        expect(history.versions.map(v => v.revision)).toEqual([15, 14, 13, 12, 11, 10, 9, 8, 7, 6, 5, 4]);
        expect(readdirSync(join(dir, "app", "history"))).toHaveLength(12);
        expect(() => store.getVersion("app", 1)).toThrow(SpaceNotFoundError);
    });

    it.each(["2.html", "index.html", "manifest.json"])("rolls back history and source after failed %s write", (target) => {
        let fault = "";
        const store = createSpacesStore({ dataDir: dir, writeFile: (path, content) => {
            if (fault && path.endsWith(fault)) throw Error("simulated write failure");
            writeFileAtomicSync(path, content);
        } });
        store.createApp({ id: "app", name: "Board", html: html(1) });
        store.updateApp("app", { html: html(2), expectedRevision: 1 });
        const previous = store.getApp("app");
        const previousHistory = store.listHistory("app");
        fault = target;
        expect(() => store.restoreVersion("app", 1, 2)).toThrow("simulated write failure");
        expect(store.getApp("app")).toEqual(previous);
        expect(store.listHistory("app")).toEqual(previousHistory);
        expect(readdirSync(join(dir, "app", "history"))).toEqual(["1.html"]);
        expect(store.getVersion("app", 1).html).toBe(html(1));
        fault = "";
        expect(store.restoreVersion("app", 1, 2).html).toBe(html(1));
    });

    it.each(["archive only", "index replaced", "index missing", "manifest committed"])("recovers correctly after interrupt at %s", (stage) => {
        const store = create();
        store.setKv("app", "state", { active: true });
        store.createRecord("app", "cards", { title: "Keep me" }, "one");
        const base = join(dir, "app");
        const indexFile = join(base, "index.html");
        const manifestFile = join(base, "manifest.json");
        const archive = join(base, "history", "1.html");
        const kv = readFileSync(join(base, "data", "_kv.json"));
        const cards = readFileSync(join(base, "data", "cards.json"));
        const beforeManifest = readFileSync(manifestFile);
        // Emulate the durable boundaries after each atomic write; no actual process crash needed.
        writeFileAtomicSync(archive, html(1));
        if (stage === "index replaced" || stage === "manifest committed") writeFileAtomicSync(indexFile, html(2));
        if (stage === "index missing") rmSync(indexFile);
        const committed = stage === "manifest committed";
        if (committed) {
            const manifest = JSON.parse(beforeManifest.toString());
            writeFileAtomicSync(manifestFile, JSON.stringify({ ...manifest, revision: 2 }));
        }
        const restarted = createSpacesStore({ dataDir: dir });
        const expectedRevision = committed ? 2 : 1;
        expect(restarted.getApp("app")).toMatchObject({ html: html(committed ? 2 : 1), manifest: { revision: expectedRevision } });
        expect(existsSync(archive)).toBe(committed);
        expect(restarted.listHistory("app").versions.map(v => v.revision)).toEqual(committed ? [1] : []);
        if (!committed) expect(readFileSync(manifestFile)).toEqual(beforeManifest);
        expect(readFileSync(join(base, "data", "_kv.json"))).toEqual(kv);
        expect(readFileSync(join(base, "data", "cards.json"))).toEqual(cards);
        // Re-reading is idempotent. A stale revision cannot slip through recovery.
        expect(restarted.getApp("app").html).toBe(html(committed ? 2 : 1));
        expect(() => restarted.updateApp("app", { expectedRevision: expectedRevision - 1, html: html(99) })).toThrow(SpaceConflictError);
        restarted.updateApp("app", { expectedRevision, html: html(3) });
        expect(restarted.getVersion("app", 1).html).toBe(html(1));
        expect(restarted.getApp("app").manifest.revision).toBe(expectedRevision + 1);
    });

    it("retains the marker and refuses reads or edits when recovering HTML fails, then recovers on a fresh store", () => {
        const store = create();
        const base = join(dir, "app");
        const archive = join(base, "history", "1.html");
        const index = join(base, "index.html");
        const manifest = readFileSync(join(base, "manifest.json"));
        writeFileAtomicSync(archive, html(1));
        writeFileAtomicSync(index, html(2));
        const faulty = createSpacesStore({ dataDir: dir, writeFile: (file, content) => {
            if (file === index) throw Error("simulated recovery failure");
            writeFileAtomicSync(file, content);
        } });
        expect(() => faulty.getApp("app")).toThrow(/history\/1.html/);
        expect(() => faulty.listHistory("app")).toThrow(/history\/1.html/);
        expect(() => faulty.updateApp("app", { expectedRevision: 1, name: "Rename" })).toThrow(/history\/1.html/);
        expect(readFileSync(archive, "utf8")).toBe(html(1));
        expect(readFileSync(index, "utf8")).toBe(html(2));
        expect(readFileSync(join(base, "manifest.json"))).toEqual(manifest);
        expect(store.getApp("app").html).toBe(html(1));
        expect(existsSync(archive)).toBe(false);
    });

    it("keeps the recovery marker if both manifest commit and immediate HTML rollback fail", () => {
        let failing = false;
        const index = join(dir, "app", "index.html");
        const marker = join(dir, "app", "history", "1.html");
        const store = createSpacesStore({ dataDir: dir, writeFile: (file, content) => {
            if (failing && (file.endsWith("manifest.json") || (file === index && Buffer.isBuffer(content)))) throw Error("simulated disk failure");
            writeFileAtomicSync(file, content);
        } });
        store.createApp({ id: "app", name: "Board", html: html(1) });
        failing = true;
        expect(() => store.updateApp("app", { expectedRevision: 1, html: html(2) })).toThrow(/history\/1.html/);
        expect(readFileSync(marker, "utf8")).toBe(html(1));
        expect(readFileSync(index, "utf8")).toBe(html(2));
        const restarted = createSpacesStore({ dataDir: dir });
        expect(restarted.getApp("app")).toMatchObject({ html: html(1), manifest: { revision: 1 } });
        expect(existsSync(marker)).toBe(false);
    });

    it("routes require CAS, return history summaries without HTML, and emit only one event on concurrent restore", async () => {
        const store = create();
        store.updateApp("app", { html: html(2), expectedRevision: 1 });
        const events: unknown[] = [];
        configureSpacesEvents({ broadcast: input => { events.push(input.data); } });
        const app = createSpacesRoutes(store);
        const summaries = await app.request("/apps/app/history");
        expect(summaries.status).toBe(200);
        const summariesBody = await summaries.json() as any;
        expect(summariesBody.payload).toMatchObject({ currentRevision: 2, versions: [{ revision: 1 }] });
        expect(summariesBody.payload.versions[0]).not.toHaveProperty("html");
        const preview = await app.request("/apps/app/history/1");
        expect((await preview.json() as any).payload.html).toBe(html(1));
        const restore = (body: unknown) => app.request("/apps/app/history/1/restore", {
            method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
        });
        expect((await restore({})).status).toBe(400);
        expect((await restore({ expectedRevision: 1 })).status).toBe(409);
        const results = await Promise.all([restore({ expectedRevision: 2 }), restore({ expectedRevision: 2 })]);
        expect(results.map(r => r.status).sort()).toEqual([200, 409]);
        expect(events).toEqual([expect.objectContaining({ appId: "app", kind: "ui_updated" })]);
        expect(store.getApp("app").manifest.revision).toBe(3);
        expect((await app.request("/apps/app/history/2.5")).status).toBe(400);
        expect((await app.request("/apps/app/history/999")).status).toBe(404);
    });

    it("places a restrictive static preview policy before historical markup and does not inject the space RPC", () => {
        const source = '<!DOCTYPE html><script>window.SeedApp?.kv.set("a",1)</script><img src="https://example.invalid/track">';
        const preview = assembleHistoryPreview(source, {});
        expect(preview.indexOf("Content-Security-Policy")).toBeLessThan(preview.indexOf("<script>"));
        expect(preview).toContain("default-src 'none'");
        expect(preview).toContain("script-src 'none'");
        expect(preview).not.toContain("__seed_space_bridge__");
    });
});
