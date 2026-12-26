import { describe, expect, it } from "vitest";
import { Hono } from "hono";
import {
    SECRET_FIELD_MASK,
    compareProviderIds,
    groupsFromEntries,
    listAuthorizedModelGroups,
    lookupProviderModels,
    maskSecret,
    parseJsonBody,
    resolveMaskedSecret,
    validateModelSelection,
} from "../../src/shared/model-selection.js";
import { parseModelRef } from "../../src/shared/model-ref.js";

describe("model-selection helpers", () => {
    it("masks and resolves secrets strictly", () => {
        expect(maskSecret(undefined)).toBe("");
        expect(maskSecret("")).toBe("");
        expect(maskSecret("sk-123")).toBe(SECRET_FIELD_MASK);

        expect(resolveMaskedSecret(SECRET_FIELD_MASK, "sk-old")).toBe("sk-old");
        expect(resolveMaskedSecret(`  ${SECRET_FIELD_MASK}  `, "sk-old")).toBe("sk-old");
        expect(resolveMaskedSecret("  sk-new  ", "sk-old")).toBe("sk-new");
        expect(resolveMaskedSecret("  sk-new  ", "sk-old", { trim: false })).toBe("  sk-new  ");
        expect(resolveMaskedSecret("", "sk-old")).toBe("");
        expect(resolveMaskedSecret(null, "sk-old")).toBe("");
    });

    it("guards prototype keys in lookupProviderModels", () => {
        const catalog = { openai: ["gpt-5"] };
        expect(lookupProviderModels(catalog, "openai")).toEqual(["gpt-5"]);
        expect(lookupProviderModels(catalog, "__proto__")).toBeUndefined();
        expect(lookupProviderModels(catalog, "toString")).toBeUndefined();
        expect(lookupProviderModels(null, "openai")).toBeUndefined();
    });

    it("parses provider/model refs keeping slashes inside model id and trims whitespace", () => {
        expect(parseModelRef("openrouter/anthropic/claude-sonnet-4")).toEqual({
            provider: "openrouter",
            model: "anthropic/claude-sonnet-4",
        });
        expect(parseModelRef("a/b/c")).toEqual({ provider: "a", model: "b/c" });
        expect(parseModelRef("  opencode / jev-1.13-free  ")).toEqual({ provider: "opencode", model: "jev-1.13-free" });
        expect(parseModelRef("/bad")).toBeUndefined();
        expect(parseModelRef("bad/")).toBeUndefined();
        expect(parseModelRef("plain")).toBeUndefined();
        expect(parseModelRef("   /model")).toBeUndefined();
        expect(parseModelRef("provider/   ")).toBeUndefined();
        expect(parseModelRef("   ")).toBeUndefined();
        expect(parseModelRef(42)).toBeUndefined();
    });

    it("sorts providers with preferred partners first via compareProviders", () => {
        expect(["zeta", "openrouter", "anthropic", "radius"].sort(compareProviderIds)).toEqual([
            "radius",
            "openrouter",
            "anthropic",
            "zeta",
        ]);
        expect(groupsFromEntries([
            { provider: "zeta", models: ["m1"] },
            { provider: "openrouter", models: [{ id: "m2", name: "Model 2" }] },
            { provider: "radius", models: ["m3"] },
            { provider: "anthropic", models: ["m4"] },
        ]).map((group) => group.provider)).toEqual(["radius", "openrouter", "anthropic", "zeta"]);
    });

    it("sorts authorized model groups and handles empty/failing models API", async () => {
        expect(await listAuthorizedModelGroups(undefined)).toEqual([]);
        const failing = {
            listAuthorizedCatalog: async () => {
                throw new Error("boom");
            },
        };
        expect(await listAuthorizedModelGroups(failing)).toEqual([]);
        const ok = {
            listAuthorizedCatalog: async () => [
                { provider: "z-prov", models: [{ id: "m1", name: "Model 1" }] },
                { provider: "a-prov", models: ["m0"] },
            ],
        };
        expect(await listAuthorizedModelGroups(ok)).toEqual([
            { provider: "a-prov", models: [{ id: "m0", name: "m0" }] },
            { provider: "z-prov", models: [{ id: "m1", name: "Model 1" }] },
        ]);
    });

    it("validates model selection against registry and preserves unchanged previous when unavailable", async () => {
        const models = {
            listCatalog: async () => [{ provider: "openai", models: [{ id: "gpt-5" }, { id: "gpt-5-mini" }] }],
        };
        expect(await validateModelSelection("openai/gpt-5", undefined, models)).toEqual({
            ok: true,
            provider: "openai",
            model: "gpt-5",
        });
        expect(await validateModelSelection({ provider: "openai", model: "missing" }, undefined, models)).toMatchObject({
            ok: false,
        });
        expect(await validateModelSelection({ provider: "unknown", model: "x" }, undefined, models)).toMatchObject({
            ok: false,
        });
        expect(await validateModelSelection("", undefined, models)).toMatchObject({
            ok: false,
        });

        // Registry unavailable: unchanged previous allowed for standard models, rejected for edits & classifier
        expect(await validateModelSelection("openai/gpt-5", { provider: "openai", model: "gpt-5" }, undefined)).toEqual({
            ok: true,
            provider: "openai",
            model: "gpt-5",
        });
        expect(await validateModelSelection("openai/gpt-5-mini", { provider: "openai", model: "gpt-5" }, undefined)).toMatchObject({
            ok: false,
        });
        expect(
            await validateModelSelection("openai/gpt-5", { provider: "openai", model: "gpt-5" }, undefined, { type: "classifier" }),
        ).toMatchObject({ ok: false });

        // Empty catalog for chat treated as unready (preserves unchanged previous, rejects edits)
        const emptyChatModels = { listCatalog: async () => [] };
        expect(
            await validateModelSelection("openai/gpt-5", { provider: "openai", model: "gpt-5" }, emptyChatModels, { type: "chat" }),
        ).toEqual({ ok: true, provider: "openai", model: "gpt-5" });
        expect(
            await validateModelSelection("openai/other", { provider: "openai", model: "gpt-5" }, emptyChatModels, { type: "chat" }),
        ).toMatchObject({ ok: false });

        // Provider present with empty model list fails closed (no bypass)
        const emptyProviderModels = { listCatalog: async () => [{ provider: "openai", models: [] }] };
        expect(await validateModelSelection("openai/ghost", undefined, emptyProviderModels)).toMatchObject({
            ok: false,
        });
    });

    it("parses valid JSON object bodies and rejects malformed or non-object bodies", async () => {
        const app = new Hono();
        app.post("/t", async (c) => {
            const parsed = await parseJsonBody(c);
            if (!parsed.ok) return parsed.response;
            return c.json(parsed.body);
        });

        const okRes = await app.request("/t", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ a: 1 }),
        });
        expect(okRes.status).toBe(200);
        expect(await okRes.json()).toEqual({ a: 1 });

        const arrRes = await app.request("/t", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify([1, 2]),
        });
        expect(arrRes.status).toBe(400);

        const badRes = await app.request("/t", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: "{not-json",
        });
        expect(badRes.status).toBe(400);
    });
});
