import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const root = fileURLToPath(new URL("../../src/extensions/", import.meta.url));
const allowed = new Set(["coding", "productivity", "media", "channels", "integrations", "memory", "security", "utilities"]);

describe("official extension categories", () => {
    it("every official extension declares one valid category", () => {
        const manifests = readdirSync(root, { withFileTypes: true }).filter(entry => entry.isDirectory());
        expect(manifests.length).toBeGreaterThan(0);
        for (const entry of manifests) {
            const pkg = JSON.parse(readFileSync(join(root, entry.name, "package.json"), "utf8"));
            expect(allowed.has(pkg.pi?.category), entry.name).toBe(true);
        }
    });

    it("classifies capabilities by primary user purpose rather than implementation", () => {
        const expected = {
            "action-fusion": "utilities", codemode: "utilities", subagents: "productivity",
            "agent-desktop": "productivity", notify: "productivity",
            "diagram-design": "media", rea: "coding",
            "web-fetch": "memory", "web-search": "memory", "vercel-labs-skills": "integrations",
            "project-runtime": "coding", "open-code-review": "coding",
            "voice-call": "channels", "audio-gen": "media", "secret-vault": "security",
        };
        for (const [id, category] of Object.entries(expected)) {
            const pkg = JSON.parse(readFileSync(join(root, id, "package.json"), "utf8"));
            expect(pkg.pi.category, id).toBe(category);
        }
    });
});
