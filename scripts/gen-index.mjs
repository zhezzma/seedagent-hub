#!/usr/bin/env node
/**
 * gen-index.mjs — Stateless generator for `dist/index.json` (`format: 1`, v16).
 *
 * - Official builds: `dist/official-manifest.json` + `dist/extensions/<id>/package.json`
 *   emitting relative same-directory tarball URL `./<id>.tgz` + `sha256` SRI.
 * - Community entries from `plugins.txt`:
 *   - GitHub URL (`https://github.com/<owner>/<repo>`): reads strictly from GitHub Releases
 *     (`index.json` asset if present, otherwise `.tgz` release asset with in-memory `tar-stream`
 *     `package/package.json` extraction + `sha256` SRI — NEVER raw source tree, NEVER executes code).
 *   - npm package name: fetches packument from `https://registry.npmjs.org` (up to 20 stable versions).
 * - Fails fast on HTTP errors, rate limits, missing release assets, invalid SemVer, or duplicate IDs.
 * - Sorts: `official` first (id asc), then `community` (stars desc, id asc); every `versions` sorted via `semver.rcompare`.
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import { createGunzip } from "node:zlib";
import semver from "semver";
import tar from "tar-stream";
import { resolveManifestId } from "../packages/sdk/dist/index.js";

const __dirname = resolve(fileURLToPath(new URL(".", import.meta.url)));
const hubRoot = resolve(__dirname, "..");
const distDir = join(hubRoot, "dist");
const OFFICIAL_REPO_URL = "https://github.com/zhezzma/seedagent-hub";
const FETCH_TIMEOUT_MS = 30_000;
const FETCH_CONCURRENCY = 6;
const MAX_VERSIONS_PER_ENTRY = 20;
const ARCHIVE_MAX_BYTES = 15 * 1024 * 1024;
const USER_AGENT = "SeedAgent-Hub-GenIndex/1.0";

function readJson(filePath) {
    return JSON.parse(readFileSync(filePath, "utf8"));
}

function assertValidVersion(version, context) {
    const valid = semver.valid(version);
    if (!valid) {
        throw new Error(`Invalid SemVer version ${JSON.stringify(version)} for ${context}`);
    }
    return valid;
}

function sortVersionsDesc(versions) {
    return versions.sort((a, b) => semver.rcompare(a.version, b.version));
}

function githubApiHeaders() {
    const headers = {
        "User-Agent": USER_AGENT,
        Accept: "application/vnd.github+json",
    };
    const token = process.env.GITHUB_TOKEN?.trim();
    if (token) {
        headers.Authorization = `Bearer ${token}`;
    }
    return headers;
}

async function fetchJson(url, headers = {}) {
    const res = await fetch(url, {
        headers: { "User-Agent": USER_AGENT, ...headers },
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (!res.ok) {
        throw new Error(`HTTP ${res.status} for ${url}`);
    }
    return await res.json();
}

async function fetchBuffer(url, maxBytes) {
    const res = await fetch(url, {
        headers: { "User-Agent": USER_AGENT },
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (!res.ok) {
        throw new Error(`HTTP ${res.status} for ${url}`);
    }
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.byteLength > maxBytes) {
        throw new Error(`Asset exceeds ${maxBytes} bytes: ${url}`);
    }
    return buf;
}

async function extractPackageJsonFromTgz(tgzBuffer) {
    return new Promise((resolvePkg, rejectPkg) => {
        const extract = tar.extract();
        let found = null;
        let settled = false;
        const done = (err, val) => {
            if (settled) return;
            settled = true;
            if (err) rejectPkg(err);
            else resolvePkg(val);
        };

        extract.on("entry", (header, stream, next) => {
            const norm = header.name.replace(/\\/g, "/");
            if (header.type === "file" && (norm === "package/package.json" || norm === "./package/package.json")) {
                const chunks = [];
                let total = 0;
                stream.on("data", (c) => {
                    total += c.byteLength;
                    if (total > 1024 * 1024) {
                        stream.destroy(new Error("package.json inside tarball exceeds 1 MB"));
                        return;
                    }
                    chunks.push(c);
                });
                stream.on("error", (err) => done(err));
                stream.on("end", () => {
                    try {
                        found = JSON.parse(Buffer.concat(chunks).toString("utf8"));
                    } catch (err) {
                        done(err);
                        return;
                    }
                    next();
                });
                return;
            }
            stream.resume();
            next();
        });
        extract.on("finish", () => {
            if (!found) done(new Error("Tarball is missing package/package.json"));
            else done(null, found);
        });
        extract.on("error", (err) => done(err));

        const gunzip = createGunzip();
        gunzip.on("error", (err) => done(err));
        Readable.from(tgzBuffer).pipe(gunzip).pipe(extract);
    });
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

async function fetchGitHubEntry(spec) {
    const m = /^https:\/\/github\.com\/((?!\.{1,2}\/)[A-Za-z0-9_.-]+\/(?!\.{1,2}(?:$|\.git$))[A-Za-z0-9_.-]+?)(?:\.git)?$/i.exec(spec);
    if (!m) throw new Error(`Invalid GitHub community entry in plugins.txt: ${spec}`);
    const repo = m[1];
    const ghHeaders = githubApiHeaders();

    const repoMeta = await fetchJson(`https://api.github.com/repos/${repo}`, ghHeaders);
    const stars = Number(repoMeta.stargazers_count ?? 0);

    const releases = await fetchJson(`https://api.github.com/repos/${repo}/releases?per_page=10`, ghHeaders);
    if (!Array.isArray(releases)) {
        throw new Error(`GitHub releases API returned unexpected payload for ${repo}`);
    }
    const release = releases.find((r) => !r.draft && Array.isArray(r.assets) && r.assets.length > 0);
    if (!release) {
        throw new Error(`Community repo "${repo}" has no published GitHub Release with .tgz or index.json assets`);
    }

    const indexAsset = release.assets.find(
        (a) => a?.name === "index.json" && typeof a.browser_download_url === "string" && a.browser_download_url,
    );
    if (indexAsset) {
        const doc = await fetchJson(indexAsset.browser_download_url);
        if (!doc || doc.format !== 1 || !Array.isArray(doc.extensions) || doc.extensions.length !== 1) {
            throw new Error(`Community repo "${repo}" release index.json must be format:1 with exactly 1 extension entry`);
        }
        const rawEntry = doc.extensions[0];
        const baseUrl = indexAsset.browser_download_url;
        const versions = (rawEntry.versions ?? []).map((v) => {
            if (!v?.install || v.install.type !== "tarball" || !v.install.url || !v.install.integrity) {
                throw new Error(`Community repo "${repo}" release index.json entry missing tarball url/integrity`);
            }
            return {
                version: assertValidVersion(String(v.version), `${repo}@${v.version}`),
                ...(v.engines?.seedagent ? { engines: { seedagent: String(v.engines.seedagent) } } : {}),
                install: {
                    type: "tarball",
                    url: new URL(v.install.url, baseUrl).href,
                    integrity: String(v.install.integrity),
                },
            };
        });
        sortVersionsDesc(versions);
        return {
            id: String(rawEntry.id),
            name: String(rawEntry.name ?? rawEntry.id),
            ...(typeof rawEntry.description === "string" && rawEntry.description.trim()
                ? { description: rawEntry.description.trim() }
                : {}),
            ...(typeof rawEntry.category === "string" ? { category: rawEntry.category } : {}),
            ...(typeof rawEntry.icon === "string" ? { icon: rawEntry.icon } : {}),
            source: "community",
            repo: `https://github.com/${repo}`,
            stars,
            versions,
        };
    }

    const tgzAssets = release.assets.filter(
        (a) => typeof a?.name === "string" && /\.(?:tgz|tar\.gz)$/i.test(a.name) && typeof a.browser_download_url === "string",
    );
    if (tgzAssets.length !== 1) {
        throw new Error(
            `Community repo "${repo}" release "${release.tag_name}" must contain exactly 1 .tgz asset (or index.json), found ${tgzAssets.length}`,
        );
    }
    const asset = tgzAssets[0];
    const buf = await fetchBuffer(asset.browser_download_url, ARCHIVE_MAX_BYTES);
    const integrity = `sha256-${createHash("sha256").update(buf).digest("base64")}`;
    const pkg = await extractPackageJsonFromTgz(buf);
    const id = resolveManifestId(pkg);
    const version = assertValidVersion(String(pkg.version), `${repo}@${release.tag_name}`);

    return {
        id,
        name: typeof pkg.pi?.name === "string" && pkg.pi.name.trim() ? pkg.pi.name.trim() : pkg.name,
        ...(typeof pkg.description === "string" && pkg.description.trim() ? { description: pkg.description.trim() } : {}),
        ...(typeof pkg.pi?.category === "string" ? { category: pkg.pi.category } : {}),
        ...(typeof pkg.pi?.icon === "string" ? { icon: pkg.pi.icon } : {}),
        source: "community",
        repo: `https://github.com/${repo}`,
        stars,
        versions: [
            {
                version,
                ...(pkg.engines?.seedagent ? { engines: { seedagent: String(pkg.engines.seedagent) } } : {}),
                install: {
                    type: "tarball",
                    url: asset.browser_download_url,
                    integrity,
                },
            },
        ],
    };
}

async function fetchNpmEntry(spec) {
    const encoded = encodeURIComponent(spec).replace(/^%40/, "@");
    const doc = await fetchJson(`https://registry.npmjs.org/${encoded}`, { Accept: "application/json" });
    const rawVersions = doc.versions && typeof doc.versions === "object" ? doc.versions : {};
    const stableVersions = Object.entries(rawVersions)
        .map(([ver, pkg]) => {
            const valid = semver.valid(ver);
            if (!valid || semver.prerelease(valid)) return null;
            if (!pkg || typeof pkg !== "object" || !pkg.dist?.integrity) return null;
            return { version: valid, pkg };
        })
        .filter(Boolean)
        .sort((a, b) => semver.rcompare(a.version, b.version))
        .slice(0, MAX_VERSIONS_PER_ENTRY);

    if (stableVersions.length === 0) {
        throw new Error(`npm package "${spec}" has no valid stable versions with dist.integrity`);
    }

    const latestTag = doc["dist-tags"]?.latest;
    const latestPkg =
        (typeof latestTag === "string" && rawVersions[latestTag]?.dist?.integrity ? rawVersions[latestTag] : null) ??
        stableVersions[0].pkg;
    const id = resolveManifestId(latestPkg);

    const versions = stableVersions.map(({ version, pkg }) => ({
        version,
        ...(pkg.engines?.seedagent ? { engines: { seedagent: String(pkg.engines.seedagent) } } : {}),
        install: {
            type: "npm",
            package: spec,
            version,
            integrity: String(pkg.dist.integrity),
            registry: "https://registry.npmjs.org",
        },
    }));

    return {
        id,
        name: typeof latestPkg.pi?.name === "string" && latestPkg.pi.name.trim() ? latestPkg.pi.name.trim() : latestPkg.name,
        ...(typeof latestPkg.description === "string" && latestPkg.description.trim()
            ? { description: latestPkg.description.trim() }
            : {}),
        ...(typeof latestPkg.pi?.category === "string" ? { category: latestPkg.pi.category } : {}),
        ...(typeof latestPkg.pi?.icon === "string" ? { icon: latestPkg.pi.icon } : {}),
        source: "community",
        stars: 0,
        versions: sortVersionsDesc(versions),
    };
}

async function fetchCommunityEntry(spec) {
    if (/^https:\/\/github\.com\//i.test(spec)) {
        return fetchGitHubEntry(spec);
    }
    return fetchNpmEntry(spec);
}

const manifestPath = join(distDir, "official-manifest.json");
if (!existsSync(manifestPath)) {
    throw new Error("Missing dist/official-manifest.json — run scripts/build-official.mjs first");
}
const officialManifest = readJson(manifestPath);
const byId = new Map();

for (const item of officialManifest) {
    if (byId.has(item.id)) {
        throw new Error(`Duplicate official extension id: "${item.id}"`);
    }
    const version = assertValidVersion(String(item.version), `official/${item.id}`);
    const pkgPath = join(distDir, "extensions", item.id, "package.json");
    const pkg = readJson(pkgPath);
    const id = resolveManifestId(pkg);
    if (id !== item.id) {
        throw new Error(`Manifest id mismatch: official-manifest has "${item.id}", package.json resolves to "${id}"`);
    }
    byId.set(id, {
        id,
        name: typeof pkg.pi?.name === "string" && pkg.pi.name.trim() ? pkg.pi.name.trim() : pkg.name,
        ...(typeof pkg.description === "string" && pkg.description.trim() ? { description: pkg.description.trim() } : {}),
        ...(typeof pkg.pi?.category === "string" ? { category: pkg.pi.category } : {}),
        ...(typeof pkg.pi?.icon === "string" ? { icon: pkg.pi.icon } : {}),
        source: "official",
        repo: OFFICIAL_REPO_URL,
        versions: [
            {
                version,
                ...(pkg.engines?.seedagent ? { engines: { seedagent: String(pkg.engines.seedagent) } } : {}),
                install: {
                    type: "tarball",
                    url: `./${item.tgzName}`,
                    integrity: item.integrity,
                },
            },
        ],
    });
}

// Parse plugins.txt (community registry) with bounded concurrency.
const pluginsTxtPath = join(hubRoot, "plugins.txt");
if (existsSync(pluginsTxtPath)) {
    const lines = readFileSync(pluginsTxtPath, "utf8")
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter((l) => l && !l.startsWith("#"));
    const communityEntries = await runWithConcurrency(lines, FETCH_CONCURRENCY, async (line) => ({
        line,
        entry: await fetchCommunityEntry(line),
    }));
    for (const { line, entry } of communityEntries) {
        if (byId.has(entry.id)) {
            throw new Error(`Duplicate extension id "${entry.id}" from plugins.txt entry "${line}"`);
        }
        byId.set(entry.id, entry);
    }
}

for (const entry of byId.values()) {
    sortVersionsDesc(entry.versions);
}

const extensions = [...byId.values()].sort((a, b) => {
    if (a.source !== b.source) return a.source === "official" ? -1 : 1;
    if (a.source === "official") return a.id.localeCompare(b.id);
    const starDiff = (b.stars ?? 0) - (a.stars ?? 0);
    return starDiff !== 0 ? starDiff : a.id.localeCompare(b.id);
});

const index = {
    format: 1,
    generatedAt: new Date().toISOString(),
    extensions,
};

writeFileSync(join(distDir, "index.json"), `${JSON.stringify(index, null, 2)}\n`, "utf8");
console.log(`[gen-index] Wrote dist/index.json with ${extensions.length} extension(s)`);
