import { fixtureCredentials } from "./credential-fixture.js";
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
    configureKeyRotatorRuntime,
    getKeyRotatorRuntime,
    keyRotatorConfigFile,
} from "@/extensions/key-rotator/runtime.js";

describe("key-rotator runtime singleton", () => {
    let fixtureDir: string;
    let configFile: string;

    beforeAll(() => {
        fixtureDir = mkdtempSync(join(tmpdir(), "seedagent-key-rotator-runtime-"));
        const dataDir = join(fixtureDir, "extension-data", "key-rotator");
        mkdirSync(dataDir, { recursive: true });
        configFile = join(dataDir, "key-rotator.json");
        configureKeyRotatorRuntime({
            configFile,
            credentials: fixtureCredentials(configFile),
            log: { info: vi.fn(), warn: vi.fn() },
            isDisabled: () => false,
        });
    });

    afterAll(() => {
        rmSync(fixtureDir, { recursive: true, force: true });
    });

    it("repeated calls share one config/rotator instance", () => {
        const a = getKeyRotatorRuntime();
        const b = getKeyRotatorRuntime();
        expect(b.config).toBe(a.config);
        expect(b.rotator).toBe(a.rotator);
    });

    it("resolves configured config file path", () => {
        expect(keyRotatorConfigFile()).toBe(configFile);
    });

    it("sweeps leftover .key-rotator.*.tmp files older than 1h on initialization", () => {
        const dataDir = join(fixtureDir, "extension-data", "key-rotator");
        const oldTmp = join(dataDir, `.key-rotator.123.111.definitely-old.tmp`);
        const newTmp = join(dataDir, `.key-rotator.456.${Date.now()}.recent.tmp`);
        writeFileSync(oldTmp, "{}");
        writeFileSync(newTmp, "{}");
        const twoHoursAgo = new Date(Date.now() - 2 * 3600_000);
        utimesSync(oldTmp, twoHoursAgo, twoHoursAgo);

        configureKeyRotatorRuntime({
            configFile,
            credentials: fixtureCredentials(configFile),
            log: { info: vi.fn(), warn: vi.fn() },
            isDisabled: () => false,
        });
        getKeyRotatorRuntime();
        expect(existsSync(oldTmp)).toBe(false);
        expect(existsSync(newTmp)).toBe(true);
    });
});
