#!/usr/bin/env node
/**
 * sync-sdk.mjs — Copy `@seedagent/sdk` source from `seedagent` into `./packages/sdk` (gitignored).
 *
 * Resolution:
 *   1. `process.env.SEEDAGENT_DIR` (used in GitHub Actions after checking out `zhezzma/seedagent`)
 *   2. `../seedagent` (local side-by-side workspace development)
 *
 * Fails fast if the source SDK directory is missing. Skips `dist/` and `node_modules/`.
 */
import { cpSync, existsSync, mkdirSync, rmSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = resolve(fileURLToPath(new URL(".", import.meta.url)));
const hubRoot = resolve(__dirname, "..");
const seedagentDir = process.env.SEEDAGENT_DIR
    ? resolve(process.env.SEEDAGENT_DIR)
    : resolve(hubRoot, "..", "seedagent");
const srcSdkDir = join(seedagentDir, "packages", "sdk");
const destSdkDir = join(hubRoot, "packages", "sdk");

if (!existsSync(join(srcSdkDir, "package.json"))) {
    throw new Error(
        `[sync-sdk] Missing @seedagent/sdk at "${srcSdkDir}". ` +
        `Set SEEDAGENT_DIR to a valid seedagent checkout (or place seedagent next to seedagent-hub).`,
    );
}

rmSync(destSdkDir, { recursive: true, force: true });
mkdirSync(destSdkDir, { recursive: true });
cpSync(srcSdkDir, destSdkDir, {
    recursive: true,
    filter: (src) => {
        const name = basename(src);
        return name !== "dist" && name !== "node_modules";
    },
});

console.log(`[sync-sdk] Synced @seedagent/sdk from ${srcSdkDir} -> ${destSdkDir}`);
