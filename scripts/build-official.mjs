#!/usr/bin/env node
/**
 * build-official.mjs — Compile official extensions and pack deterministic `<id>-<ver>.tgz` archives.
 *
 * Determinism invariants (v16 §4.6):
 * - Sorted tar entries prefixed with `package/`
 * - `mtime = new Date(0)`, `uid = 0`, `gid = 0`, `uname = ""`, `gname = ""`
 * - Safe POSIX modes (`0o755` / `0o644`)
 * - Gzip header `mtime = 0` and OS byte `[9] = 0x03` (Unix)
 * - Every archive verified `< 15 MB` with `sha256-<base64>` SRI recorded in `dist/official-manifest.json`
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { gzip } from "node:zlib";
import tar from "tar-stream";
const gzipAsync = promisify(gzip);
import { buildExtension } from "../packages/sdk/bin/build-ext.mjs";
import { resolveManifestId } from "../packages/sdk/dist/index.js";

const __dirname = resolve(fileURLToPath(new URL(".", import.meta.url)));
const hubRoot = resolve(__dirname, "..");
const srcExtensionsDir = join(hubRoot, "src", "extensions");
const distDir = join(hubRoot, "dist");
const distExtensionsDir = join(distDir, "extensions");
const manifestPath = join(distDir, "official-manifest.json");
const ARCHIVE_MAX_BYTES = 15 * 1024 * 1024;
const BUILD_CONCURRENCY = Math.min(6, Math.max(1, availableParallelism()));

function collectFilesSorted(rootDir, currentDir = rootDir, out = []) {
    for (const ent of readdirSync(currentDir, { withFileTypes: true })) {
        const full = join(currentDir, ent.name);
        if (ent.isDirectory()) {
            collectFilesSorted(rootDir, full, out);
        } else if (ent.isFile()) {
            out.push(relative(rootDir, full).replace(/\\/g, "/"));
        }
    }
    return out.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

async function packDeterministicTgz(extOutDir) {
    const pack = tar.pack();
    const chunks = [];
    const done = new Promise((res, rej) => {
        pack.on("data", (c) => chunks.push(c));
        pack.on("error", rej);
        pack.on("end", () => res(Buffer.concat(chunks)));
    });

    const files = collectFilesSorted(extOutDir);
    for (const rel of files) {
        const full = join(extOutDir, rel);
        const buf = readFileSync(full);
        const st = statSync(full);
        const mode = (st.mode & 0o111) !== 0 ? 0o755 : 0o644;
        await new Promise((res, rej) => {
            pack.entry(
                {
                    name: `package/${rel}`,
                    size: buf.byteLength,
                    mode,
                    uid: 0,
                    gid: 0,
                    uname: "",
                    gname: "",
                    mtime: new Date(0),
                    type: "file",
                },
                buf,
                (err) => (err ? rej(err) : res()),
            );
        });
    }
    pack.finalize();
    const tarBuf = await done;
    const gzBuf = await gzipAsync(tarBuf, { level: 9, mtime: 0 });
    // Normalize gzip header mtime (bytes 4..7) = 0 and OS byte (byte 9) = 0x03 (Unix).
    gzBuf[4] = 0;
    gzBuf[5] = 0;
    gzBuf[6] = 0;
    gzBuf[7] = 0;
    gzBuf[9] = 0x03;
    return gzBuf;
}

function parseOnlyArg(argv) {
    const idx = argv.indexOf("--only");
    if (idx === -1) return null;
    const raw = argv[idx + 1];
    if (raw === undefined || raw.startsWith("--")) {
        throw new Error("--only requires a non-empty comma-separated list of extension names");
    }
    const items = raw
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
    if (items.length === 0) {
        throw new Error("--only requires at least one extension name");
    }
    return new Set(items);
}

async function runWithConcurrency(items, concurrency, worker) {
    const results = new Array(items.length);
    let nextIdx = 0;
    const runners = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
        while (nextIdx < items.length) {
            const current = nextIdx++;
            results[current] = await worker(items[current], current);
        }
    });
    await Promise.all(runners);
    return results;
}

const onlySet = parseOnlyArg(process.argv.slice(2));

if (!onlySet) {
    rmSync(distExtensionsDir, { recursive: true, force: true });
}
mkdirSync(distExtensionsDir, { recursive: true });

const allExtDirs = readdirSync(srcExtensionsDir, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name)
    .sort((a, b) => a.localeCompare(b));

if (onlySet) {
    const available = new Set(allExtDirs);
    const missing = [...onlySet].filter((name) => !available.has(name));
    if (missing.length > 0) {
        throw new Error(`--only references unknown extension(s): ${missing.join(", ")}`);
    }
}

const extDirs = allExtDirs.filter((name) => !onlySet || onlySet.has(name));

const builtEntries = await runWithConcurrency(extDirs, BUILD_CONCURRENCY, async (extName) => {
    const extSrc = join(srcExtensionsDir, extName);
    const pkgPath = join(extSrc, "package.json");
    if (!existsSync(pkgPath)) {
        throw new Error(`Extension "${extName}" missing package.json`);
    }
    const srcPkg = JSON.parse(readFileSync(pkgPath, "utf8"));
    const id = resolveManifestId(srcPkg);
    const extOut = join(distExtensionsDir, id);

    console.log(`[build-official] Building ${extName} -> ${id}...`);
    await buildExtension({ extDir: extSrc, outDir: extOut });

    const builtPkg = JSON.parse(readFileSync(join(extOut, "package.json"), "utf8"));
    const builtId = resolveManifestId(builtPkg);
    const version = String(builtPkg.version);
    const tgzName = `${builtId}.tgz`;
    const tgzPath = join(distDir, tgzName);
    const tgzBuf = await packDeterministicTgz(extOut);
    if (tgzBuf.byteLength > ARCHIVE_MAX_BYTES) {
        throw new Error(`Archive ${tgzName} exceeds 15 MB limit (${tgzBuf.byteLength} bytes)`);
    }
    writeFileSync(tgzPath, tgzBuf);
    const integrity = `sha256-${createHash("sha256").update(tgzBuf).digest("base64")}`;
    return {
        id: builtId,
        version,
        tgzName,
        size: tgzBuf.byteLength,
        integrity,
    };
});

let manifest;
if (onlySet && existsSync(manifestPath)) {
    const existing = JSON.parse(readFileSync(manifestPath, "utf8"));
    const merged = new Map();
    if (Array.isArray(existing)) {
        for (const entry of existing) {
            if (entry && typeof entry.id === "string") merged.set(entry.id, entry);
        }
    }
    for (const entry of builtEntries) {
        merged.set(entry.id, entry);
    }
    manifest = [...merged.values()].sort((a, b) => a.id.localeCompare(b.id));
} else {
    manifest = [...builtEntries].sort((a, b) => a.id.localeCompare(b.id));
}

writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
console.log(
    `[build-official] Built and packed ${builtEntries.length} official extension(s) (manifest total: ${manifest.length}, concurrency=${BUILD_CONCURRENCY}) into dist/`,
);
