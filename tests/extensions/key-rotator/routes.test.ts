import { fixtureCredentials } from "./credential-fixture.js";
import { join } from "node:path";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { activate } from "@/extensions/key-rotator/index.js";
import { createMockExtensionContext } from "../../helpers/mock-ctx.js";

const baseStore = {
    read: async () => ({ type: "api_key", key: "original" }),
    list: async () => [],
    modify: async () => undefined,
    delete: async () => undefined,
} as never;

describe("key-rotator activate registration", () => {
    let root: string;

    beforeEach(() => {
        root = mkdtempSync(join(tmpdir(), "kr-routes-test-"));
    });

    afterEach(() => {
        rmSync(root, { recursive: true, force: true });
    });

    it("activate 注册 settings REST 路由与 credential.store.wrap 钩子", async () => {
        const activation = activate(createMockExtensionContext({
            id: "key-rotator",
            dataRoot: root,
            overrides: {
                host: { credentials: fixtureCredentials(join(root, "data", "key-rotator", "key-rotator.json")) },
                paths: { dataDir: join(root, "data", "key-rotator") },
                models: { readProviderConfigs: () => ({ readable: true, providers: {} }) },
            },
        }));

        expect(activation.extension.name).toBe("key-rotator");
        expect(activation.settings).toBeUndefined();
        expect(typeof activation.server?.mountRoutes).toBe("function");
        expect(typeof activation.hooks?.["credential.store.wrap"]).toBe("function");

        const app = new Hono();
        activation.server!.mountRoutes!(app, "/api/extensions/key-rotator");
        const res = await app.request("/api/extensions/key-rotator/settings");
        expect(res.status).toBe(200);
        const json = await res.json();
        expect(json.ok).toBe(true);
        expect(json.payload.modelsReadable).toBe(true);
        expect(json.payload.providers).toEqual([]);

        const wrapped = activation.hooks!["credential.store.wrap"]!({ store: baseStore }) as typeof baseStore;
        expect(wrapped).not.toBe(baseStore);
        await expect((wrapped as { read: (id: string) => Promise<unknown> }).read("unconfigured-provider"))
            .resolves.toEqual({ type: "api_key", key: "original" });
    });
});
