import { fixtureCredentials } from "./credential-fixture.js";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";

const fixtureDir = vi.hoisted(() => `/tmp/key-rotator-routes-test-${process.pid}`);

import { createKeyRotatorSettingsRoutes } from "@/extensions/key-rotator/settings-routes.js";
import { configureKeyRotatorRuntime, getKeyRotatorRuntime } from "@/extensions/key-rotator/runtime.js";
import type { KeyRotatorConfigShape } from "@/extensions/key-rotator/config.js";

const CONFIG_FILE = join(fixtureDir, "extension-data", "key-rotator", "key-rotator.json");

function readTestProviderConfigs() {
    try {
        const raw = JSON.parse(readFileSync(join(fixtureDir, "models.json"), "utf-8"));
        const providers: Record<string, { authMode?: string; hasApiKey: boolean }> = {};
        for (const [k, v] of Object.entries((raw?.providers ?? {}) as Record<string, Record<string, unknown>>)) {
            const hasApiKey = typeof v?.apiKey === "string" && v.apiKey.trim().length > 0;
            providers[k] = { hasApiKey, ...(typeof v?.authMode === "string" ? { authMode: v.authMode } : {}) };
        }
        return { readable: true, providers };
    } catch {
        return { readable: false, providers: {} };
    }
}

function createApp() {
    const app = new Hono();
    app.route("/", createKeyRotatorSettingsRoutes(readTestProviderConfigs));
    return app;
}

async function getSettings(app = createApp()) {
    const res = await app.request("/settings");
    const json = await res.json();
    return { status: res.status, json };
}

async function putSettings(providers: unknown, app = createApp()) {
    const res = await app.request("/settings", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ providers }),
    });
    const json = await res.json();
    return { status: res.status, json };
}

function writeConfigFile(shape: KeyRotatorConfigShape) {
    getKeyRotatorRuntime().config.save(shape);
}

function readConfigFile(): any {
    return JSON.parse(readFileSync(CONFIG_FILE, "utf-8"));
}

function writeModels(providers: Record<string, unknown>) {
    mkdirSync(fixtureDir, { recursive: true });
    writeFileSync(join(fixtureDir, "models.json"), JSON.stringify({ providers }), "utf-8");
}

beforeEach(() => {
    configureKeyRotatorRuntime({
        configFile: CONFIG_FILE,
        credentials: fixtureCredentials(CONFIG_FILE),
        log: { info: vi.fn(), warn: vi.fn() },
        isDisabled: () => false,
    });
});

afterAll(() => {
    rmSync(fixtureDir, { recursive: true, force: true });
});

describe("key-rotator settings REST routes", () => {
    beforeAll(() => {
        writeModels({
            "glm-coding": { apiKey: "base-key", baseUrl: "https://x", api: "openai-completions" },
            anthropic: { headers: {} },
            empty: { apiKey: "", baseUrl: "https://y" },
        });
    });

    beforeEach(() => {
        rmSync(CONFIG_FILE, { force: true });
    });

    it("GET /settings lists only rotation-capable providers with empty defaults", async () => {
        const { status, json } = await getSettings();
        expect(status).toBe(200);
        expect(json.ok).toBe(true);
        expect(json.payload.corrupted).toBe(false);
        expect(json.payload.modelsReadable).toBe(true);
        expect(json.payload.providers.map((p: any) => p.id)).toEqual(["glm-coding"]);
        expect(json.payload.providers[0]).toMatchObject({
            id: "glm-coding",
            keys: "",
            strategy: "round-robin",
            matchText: "",
            recover: "until-midnight",
            fixedMinutes: 30,
            keyStatuses: [],
        });
    });

    it("GET /settings pre-fills existing config and masks key statuses", async () => {
        writeConfigFile({
            providers: {
                "glm-coding": {
                    strategy: "random",
                    autoDisable: { matchText: "429", recover: "fixed", fixedMinutes: 15 },
                    keys: [
                        { key: "k1", disabled: false, recoverAt: null },
                        { key: "abcdefghi", disabled: true, recoverAt: 1726032000000 },
                        { key: "abcdefghijklm", disabled: true, recoverAt: null },
                    ],
                },
            },
        });
        const { json } = await getSettings();
        const card = json.payload.providers[0];
        expect(card.keys).toBe("k1,abcdefghi,abcdefghijklm");
        expect(card.strategy).toBe("random");
        expect(card.matchText).toBe("429");
        expect(card.recover).toBe("fixed");
        expect(card.fixedMinutes).toBe(15);
        expect(card.keyStatuses[1].masked).toBe("a****");
        expect(card.keyStatuses[1].statusText).toContain("禁用");
        expect(card.keyStatuses[2].masked).toBe("abcd****jklm");
        expect(card.keyStatuses[2].statusText).toContain("手动禁用");
        expect(card.keyStatuses[2].statusText).not.toContain("1970");
    });

    it("PUT /settings creates key entries, preserves disabled state, dedupes, and drops empty provider", async () => {
        const res = await putSettings({
            "glm-coding": {
                keys: "k1, k2；k3",
                strategy: "round-robin",
                matchText: "429",
                recover: "until-midnight",
                fixedMinutes: 30,
            },
        });
        expect(res.status).toBe(200);
        expect(readConfigFile().providers["glm-coding"].keys).toEqual([
            { key: "k1", disabled: false, recoverAt: null },
            { key: "k2", disabled: false, recoverAt: null },
            { key: "k3", disabled: false, recoverAt: null },
        ]);

        writeConfigFile({
            providers: {
                "glm-coding": {
                    strategy: "round-robin",
                    autoDisable: { matchText: "429", recover: "fixed", fixedMinutes: 10 },
                    keys: [
                        { key: "k1", disabled: true, recoverAt: 123456 },
                        { key: "k2", disabled: false, recoverAt: null },
                        { key: "k3", disabled: false, recoverAt: null },
                    ],
                },
            },
        });

        await putSettings({
            "glm-coding": {
                keys: "k2,k1,k1,,",
                strategy: "round-robin",
                matchText: "",
                recover: "fixed",
                fixedMinutes: 10,
            },
        });
        const merged = readConfigFile().providers["glm-coding"];
        expect(merged.keys).toEqual([
            { key: "k2", disabled: false, recoverAt: null },
            { key: "k1", disabled: true, recoverAt: 123456 },
        ]);
        expect(merged.autoDisable).toBeUndefined();

        await putSettings({
            "glm-coding": { keys: "", strategy: "round-robin", matchText: "429", recover: "until-midnight", fixedMinutes: 30 },
        });
        expect(readConfigFile().providers["glm-coding"]).toBeUndefined();
    });

    it("rejects invalid keys type, bad fixedMinutes, ! command-style keys, invisible chars cleaned", async () => {
        expect((await putSettings({ "glm-coding": { strategy: "round-robin" } })).status).toBe(400);
        expect((await putSettings({ "glm-coding": { keys: 42 } })).status).toBe(400);
        expect((await putSettings({ "glm-coding": { keys: "k1", matchText: "429", recover: "fixed", fixedMinutes: "abc" } })).status).toBe(400);
        expect((await putSettings({ "glm-coding": { keys: "k1", matchText: "429", recover: "fixed", fixedMinutes: 0 } })).status).toBe(400);
        expect((await putSettings({ "glm-coding": { keys: "k1", matchText: "429", recover: "fixed", fixedMinutes: 0.5 } })).status).toBe(400);
        expect((await putSettings({ "glm-coding": { keys: "k1", matchText: "429", recover: "fixed", fixedMinutes: 1e308 } })).status).toBe(400);
        expect((await putSettings({ "glm-coding": { keys: "k1", matchText: "429", recover: "fixed", fixedMinutes: ["10"] } })).status).toBe(400);
        expect((await putSettings({ "glm-coding": { keys: "k1,!echo-secret" } })).status).toBe(400);
        expect((await putSettings({ "glm-coding": null })).status).toBe(400);
        expect((await putSettings({ "glm-coding": [] })).status).toBe(400);
        expect((await putSettings({ "glm-coding": { keys: "k1", strategy: "invalid" } })).status).toBe(400);
        expect((await putSettings({ "glm-coding": { keys: "k1", matchText: "429", recover: "invalid" } })).status).toBe(400);

        // until-midnight backfills default fixedMinutes when blank
        const midnightRes = await putSettings({
            "glm-coding": { keys: "k\u200B1", strategy: "random", matchText: "429\u200B", recover: "until-midnight", fixedMinutes: "" },
        });
        expect(midnightRes.status).toBe(200);
        expect(readConfigFile().providers["glm-coding"]).toMatchObject({
            strategy: "random",
            keys: [{ key: "k1", disabled: false, recoverAt: null }],
            autoDisable: { matchText: "429", recover: "until-midnight", fixedMinutes: 30 },
        });
    });

    it("enforces limits (100 keys, 4096-char key, 1024-char matchText)", async () => {
        const tooManyKeys = Array.from({ length: 101 }, (_, i) => `key-${i}`).join(",");
        expect((await putSettings({ "glm-coding": { keys: tooManyKeys } })).status).toBe(400);
        expect((await putSettings({ "glm-coding": { keys: `k1,${"x".repeat(4097)}` } })).status).toBe(400);
        expect((await putSettings({ "glm-coding": { keys: "k1", matchText: "x".repeat(1025), recover: "fixed", fixedMinutes: 10 } })).status).toBe(400);

        const exactKeys = Array.from({ length: 99 }, (_, i) => `key-${i}`).join(",");
        const exactRes = await putSettings({
            "glm-coding": {
                keys: `${exactKeys},${"x".repeat(4096)}`,
                strategy: "round-robin",
                matchText: "m".repeat(1024),
                recover: "fixed",
                fixedMinutes: 30,
            },
        });
        expect(exactRes.status).toBe(200);
        expect(readConfigFile().providers["glm-coding"].keys).toHaveLength(100);
    });

    it("filters unsafe/authMode=none/numeric/empty ids and ignores unknown providers", async () => {
        writeModels({
            "b-provider": { apiKey: "k2" },
            "a-provider": { apiKey: "k1" },
            "a/b": { apiKey: "slash" },
            "wei~rd": { apiKey: "tilde" },
            "local-ollama": { authMode: "none", apiKey: "dummy" },
            "123": { apiKey: "num" },
            "": { apiKey: "empty" },
            toString: { apiKey: "sneaky" },
        });

        const { json } = await getSettings();
        expect(json.payload.providers.map((p: any) => p.id)).toEqual(["a-provider", "b-provider", "toString"]);

        const saveRes = await putSettings({
            "a-provider": { keys: "k1" },
            "evil-provider": { keys: "x" },
            __proto__: { keys: "y" },
            constructor: { keys: "z" },
            toString: { keys: "k9" },
        });
        expect(saveRes.status).toBe(200);
        expect(Object.keys(readConfigFile().providers).sort()).toEqual(["a-provider", "toString"]);
    });

    it("orders rotation-capable providers with preferred partners first", async () => {
        writeModels({
            "zeta-provider": { apiKey: "k-z" },
            "openrouter": { apiKey: "k-o" },
            "anthropic": { apiKey: "k-a" },
            "radius": { apiKey: "k-r" },
        });
        const { json } = await getSettings();
        expect(json.payload.providers.map((p: any) => p.id)).toEqual([
            "radius",
            "openrouter",
            "anthropic",
            "zeta-provider",
        ]);
    });

    it("locks saves when key-rotator.json is corrupted (409) and preserves original file", async () => {
        writeModels({ "a-provider": { apiKey: "k1" } });
        const corruptRaw = '{ "providers": { "other": { "keys": [{ "key": "secret-keep" }] } }, BROKEN';
        mkdirSync(dirname(CONFIG_FILE), { recursive: true });
        writeFileSync(CONFIG_FILE, corruptRaw, "utf-8");

        const { json: getJson } = await getSettings();
        expect(getJson.payload.corrupted).toBe(true);

        const putRes = await putSettings({ "a-provider": { keys: "k-new" } });
        expect(putRes.status).toBe(409);
        expect(putRes.json.error).toContain("损坏");
        expect(readFileSync(CONFIG_FILE, "utf-8")).toBe(corruptRaw);
    });

    it("fails closed when models.json is unreadable (409) but cleans stale entries when readable & empty", async () => {
        writeConfigFile({
            providers: {
                "glm-coding": { strategy: "round-robin", keys: [{ key: "k1", disabled: false, recoverAt: null }] },
            },
        });
        rmSync(join(fixtureDir, "models.json"));

        const unreadableGet = await getSettings();
        expect(unreadableGet.json.payload.modelsReadable).toBe(false);

        const blockedPut = await putSettings({ "glm-coding": { keys: "k1" } });
        expect(blockedPut.status).toBe(409);
        expect(readConfigFile().providers["glm-coding"]).toBeDefined();

        // Even with empty existing config and empty payload, unreadable models.json returns 409
        rmSync(CONFIG_FILE, { force: true });
        const emptyUnreadablePut = await putSettings({});
        expect(emptyUnreadablePut.status).toBe(409);
        expect(emptyUnreadablePut.json.error).toContain("无法读取 models.json 中的提供商列表，已拒绝保存");

        // Readable but zero qualifying providers → stale cleanup runs
        writeModels({
            "moved-provider": { authMode: "none", apiKey: "base-key" },
        });
        const cleanPut = await putSettings({});
        expect(cleanPut.status).toBe(200);
        expect(readConfigFile().providers).toEqual({});
    });

    it("fails closed with 503 when protected save is unavailable", async () => {
        writeModels({ "glm-coding": { apiKey: "base-key" } });
        const spy = vi.spyOn(getKeyRotatorRuntime().config, "save").mockImplementation(() => {
            throw new Error("EACCES: read-only filesystem");
        });
        try {
            const res = await putSettings({ "glm-coding": { keys: "k1" } });
            expect(res.status).toBe(503);
            expect(res.json.error).toContain("凭据存储不可用");
        } finally {
            spy.mockRestore();
        }
    });

    it("enforces MAX_PROVIDERS=1000 boundary", async () => {
        const providers: Record<string, unknown> = {};
        const body: Record<string, unknown> = {};
        for (let i = 0; i < 1000; i += 1) {
            providers[`p${i}`] = { apiKey: `k${i}` };
            body[`p${i}`] = { keys: `k${i}` };
        }
        writeModels(providers);
        expect((await putSettings(body)).status).toBe(200);

        providers["p1000"] = { apiKey: "k1000" };
        body["p1000"] = { keys: "k1000" };
        writeModels(providers);
        expect((await putSettings(body)).status).toBe(400);
    });
});
